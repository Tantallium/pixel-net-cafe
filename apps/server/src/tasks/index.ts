import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { filePath, workspace } from '../security/policy.js';
import { WorktreeManager } from '../worktree/index.js';
import { agents, and, desc, eq, inArray, progressReports, sessions, sql, tasks, type DispatchOptions } from '@pixel-net-cafe/database';
import {
  CreateTaskRequestSchema, ExternalRunEventsRequestSchema, ExternalRunFinishRequestSchema,
  ExternalRunStartRequestSchema, ProgressReportSchema,
} from '@pixel-net-cafe/protocol';
import type { ApiErrorCode, Seat, Task } from '@pixel-net-cafe/shared';
import type { z } from 'zod';
import { AgentManager } from '../agents/index.js';
import { ApprovalService } from '../approvals/index.js';
import type { WorkerContext, WorkerHandle, WorkerRunner } from '../adapters/codex/index.js';
import { ApiError, unavailable } from '../errors.js';
import { EventEngine } from '../events/index.js';
import type { SnapshotService } from '../routes/snapshot.js';
import { SeatManager } from '../seats/index.js';
import { TaskStore, type StoredDispatchOptions } from './store.js';
import { notifyCommander } from './results.js';
import { codexTokenInfo } from '../usage/index.js';

type Request = z.infer<typeof CreateTaskRequestSchema>;
type ExternalStart = z.infer<typeof ExternalRunStartRequestSchema>;
type ExternalEvents = z.infer<typeof ExternalRunEventsRequestSchema>;
type ExternalFinish = z.infer<typeof ExternalRunFinishRequestSchema>;
type Result = { status: 'failed' | 'completed' | 'cancelled'; message?: string; unconfirmed?: boolean };
type Execution = { handle: WorkerHandle; stopping: boolean; settled?: Result };

function pidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export class TaskManager {
  private running = new Map<string, Execution>();
  private checkouts = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private interrupts = new Map<string, Promise<Task>>();
  private closed = false;
  private ownedExternalTasks = new Set<string>();
  private externalPids = new Map<string, number>();
  private externalWatch?: NodeJS.Timeout;
  private draining = false;
  private closing = false;
  constructor(readonly store: TaskStore, private events: EventEngine, private agents: AgentManager,
    private seats: SeatManager, private approvals: ApprovalService, readonly trees: WorktreeManager,
    private snapshot: SnapshotService, private runner?: WorkerRunner,
    private watchBoundary?: (threadId: string) => { path: string; fileKey: string; offset: number } | undefined,
    private checkThread?: (id: string, taskId?: string, takeObserver?: boolean) => void) {}
  private get orm() { return this.store.db.orm; }
  watchTaskStatus(threadId: string, taskId: string): Task['status'] | undefined {
    return this.orm.select({ status: tasks.status }).from(tasks).innerJoin(sessions, eq(sessions.id, tasks.sessionId))
      .where(and(eq(tasks.id, taskId), eq(tasks.roomId, this.store.roomId), eq(sessions.roomId, this.store.roomId),
        eq(sessions.agentId, tasks.workerId), eq(sessions.externalSessionId, threadId),
        sql`json_extract(${tasks.request}, '$.externalSource') = 'codex-watch'`)).get()?.status;
  }
  recover(resumeWatcher = false, watcher?: {managesCursor(key:string | null,path:string):boolean; managesWatchTask(id:string):boolean}) {
    this.events.atomic(() => {
      const db = this.store.db.sqlite;
      const cursors = db.prepare(`SELECT thread_id, task_id, terminal, path, json_extract(metadata,'$.sourceKey') as sourceKey
        FROM codex_watch_cursors WHERE room_id=? AND (active=1 OR (?=0 AND task_id IS NULL))`)
        .all(this.store.roomId, Number(resumeWatcher)) as { thread_id: string; task_id: string | null; terminal: number; path:string; sourceKey:string|null }[];
      const resumable = new Set<string>();
      const rootId = this.store.session(this.events.room.commanderSessionId).externalSessionId;
      let foreignCommander = false;
      for (const cursor of cursors) {
        if (watcher && !watcher.managesCursor(cursor.sourceKey,cursor.path)) {
          if (cursor.thread_id === rootId && !cursor.terminal) foreignCommander = true;
          continue;
        }
        const status = cursor.task_id && this.watchTaskStatus(cursor.thread_id, cursor.task_id);
        if (resumeWatcher && !cursor.terminal) {
          if (cursor.task_id && (status === 'running' || status === 'waiting')) {
            resumable.add(cursor.task_id);
            continue;
          }
          if (!cursor.task_id && cursor.thread_id === rootId) continue;
        }
        if (!cursor.task_id && cursor.thread_id === rootId && this.snapshot.goalSummary().rootTurnOutcome === 'running')
          this.snapshot.observedProgress(false, false, 'aborted');
        db.prepare('UPDATE codex_watch_cursors SET active=0, terminal=1, task_id=? WHERE room_id=? AND thread_id=?')
          .run(status ? cursor.task_id : null, this.store.roomId, cursor.thread_id);
      }
      const lost = this.orm.select({ id: tasks.id, request: tasks.request }).from(tasks)
        .where(and(eq(tasks.roomId, this.store.roomId), inArray(tasks.status, ['starting', 'running', 'waiting']))).all();
      let reportRecovery = resumable.size > 0;
      for (const task of lost) {
        if (resumable.has(task.id) || ((task.request as StoredDispatchOptions).externalSource === 'codex-watch' &&
            watcher && !watcher.managesWatchTask(task.id))) continue;
        this.finish(task.id, { status: 'failed', unconfirmed:true, message: (task.request as StoredDispatchOptions).externalSource
        ? '服务重启，外部运行同步已断开' : '服务重启，执行句柄已失联' }, false);
        reportRecovery = true;
      }
      if (!foreignCommander) this.agents.resetCommander(this.store.queued().map(task => task.id));
      if (reportRecovery) this.reportGoal();
    });
    this.events.afterCommit(() => {
      this.ownedExternalTasks.clear();
      this.externalPids.clear();
      this.drain();
    });
  }
  create(input: Request, retry?: { goalId: string | null; rootId: string }): Task {
    if (this.closing) throw new ApiError(409, 'CONFLICT', '房间正在关闭');
    const dispatchKey = !retry && input.idempotencyKey;
    const fingerprint = dispatchKey && createHash('sha256').update(JSON.stringify({...input,idempotencyKey:undefined})).digest('hex');
    if (dispatchKey) {
      const existing = this.store.db.sqlite.prepare(`select id, json_extract(request,'$.dispatchFingerprint') fingerprint
        from tasks where room_id=? and json_extract(request,'$.dispatchKey')=?
          and not (status='failed' and started_at is null and coalesce(error_message,'') glob 'RUNTIME_UNAVAILABLE:*')
        limit 1`)
        .get(this.store.roomId,dispatchKey) as {id:string;fingerprint:string} | undefined;
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new ApiError(409,'CONFLICT','派单幂等键已用于其他任务内容');
        return this.store.get(existing.id);
      }
    }
    const defaults = this.store.settings();
    let workerId = input.workerId ?? null;
    const session = input.sessionId != null ? this.store.session(input.sessionId) : undefined;
    if (session) {
      if (session.status === 'archived' || (workerId && workerId !== session.agentId))
        throw new ApiError(409, 'CONFLICT', '会话已归档或所属 Worker 不匹配');
      workerId = session.agentId;
    }
    if (workerId !== null && this.agents.get(workerId).role !== 'worker')
      throw new ApiError(409, 'CONFLICT', '任务需要 Codex Worker');
    if (input.parentTaskId != null) this.store.get(input.parentTaskId);
    const workspacePath = this.store.executionWorkspace(input.workspacePath ?? session?.workspacePath);
    // Keep the failure receipt without reserving a key for a dispatch that never started.
    let unavailableError: { cause: unknown } | undefined;
    try {
      if (!this.runner) throw unavailable('Codex');
      this.runner.checkAvailable?.();
    } catch (cause) { unavailableError = { cause }; }
    const request: StoredDispatchOptions = { workerId, sessionId: session?.id ?? null, workspacePath, mode: input.mode,
      ...(!unavailableError && dispatchKey && fingerprint && { dispatchKey, dispatchFingerprint:fingerprint }),
      ...(retry && { retryRootId: retry.rootId }),
      requestedModel: input.requestedModel ?? defaults.defaultWorkerModel,
      requestedReasoningEffort: input.requestedReasoningEffort ?? defaults.defaultWorkerReasoningEffort };
    const id = randomUUID();
    this.events.atomic(() => {
      if (session?.externalSessionId) this.checkThread?.(session.externalSessionId);
      const inherited = retry ? retry.goalId : input.parentTaskId
        ? this.orm.select({ id: tasks.goalId }).from(tasks).where(eq(tasks.id, input.parentTaskId)).get()?.id : undefined;
      const goalId = this.snapshot.taskGoal(input.title, inherited);
      this.orm.insert(tasks).values({ id, goalId, parentTaskId: input.parentTaskId, roomId: this.store.roomId, commanderId: this.events.room.commanderId, title: input.title,
        description: input.description, priority: input.priority, status: 'queued', createdAt: Date.now(), request }).run();
      this.status(id);
      this.queueChange(id);
      this.reportGoal();
      this.agents.holdCommander('task:' + id, 'backend');
    });
    if (unavailableError) {
      const err = unavailableError.cause;
      this.finish(id, { status: 'failed', message: 'RUNTIME_UNAVAILABLE: ' + String(err) });
      if (err instanceof ApiError) throw new ApiError(err.status, err.code, err.message, { taskId: id });
      throw err;
    }
    this.drain();
    return this.store.get(id);
  }
  private queueChange(taskId: string) {
    const queuedTaskIds = this.store.queued().map(t => t.id);
    this.events.append({ type: 'queue_change', taskId, payload: { queuedTaskIds, queuedTaskCount: queuedTaskIds.length } });
  }
  drain() {
    if (this.draining || this.closing) return;
    this.draining = true;
    try {
      const occupied = new Set(this.seats.list().map(s => s.taskId));
      for (const task of this.store.list(true).reverse()) {
        if (task.externalSource !== 'codex-watch' || !task.workerId || !task.sessionId || occupied.has(task.id)) continue;
        const slot = this.seats.available(this.store.settings().maxConcurrency);
        if (!slot) break;
        this.seats.transition(slot, 'active', task.workerId, task.id, task.sessionId);
      }
      if (!this.runner) return;
      while (true) {
        const seat = this.seats.available(this.store.settings().maxConcurrency);
        if (!seat) break;
        const next = this.store.queued().find(t => !t.request.workerId || !this.agents.get(t.request.workerId).currentTaskId);
        if (!next) break;
        this.start(next.id, next.request, seat);
      }
    } finally { this.draining = false; }
  }
  private start(id: string, options: DispatchOptions, slot: Seat) {
    const { sessionId, agentId } = this.events.atomic(() => {
      const agentId = this.agents.acquire(options).id;
      const now = Date.now();
      const sessionId = options.sessionId ?? randomUUID();
      if (options.sessionId) {
        this.orm.update(sessions).set({ status: 'active', updatedAt: now, workspacePath: options.workspacePath })
          .where(eq(sessions.id, sessionId)).run();
      } else {
        this.orm.insert(sessions).values({ roomId: this.store.roomId, id: sessionId, agentId, title: this.store.get(id).title,
          workspacePath: options.workspacePath, status: 'active', createdAt: now, updatedAt: now }).run();
      }
      this.orm.update(tasks).set({ status: 'starting', startedAt: now, workerId: agentId, sessionId }).where(eq(tasks.id, id)).run();
      this.orm.update(agents).set({ status: 'starting', currentSessionId: sessionId, currentTaskId: id, updatedAt: now })
        .where(eq(agents.id, agentId)).run();
      this.agents.requestModel(agentId, sessionId, id, options);
      this.seats.transition(slot, 'allocated', agentId, id, sessionId);
      this.queueChange(id);
      this.status(id);
      return { sessionId, agentId };
    });
    const settings = this.store.settings();
    try {
      const external = this.store.session(sessionId).externalSessionId;
      if (external) this.checkThread?.(external, id);
      this.store.executionWorkspace(options.workspacePath);
      if (settings.worktreeIsolationEnabled && this.trees.mayHaveRepository(options.workspacePath, settings.defaultWorkspace)) {
        const controller = new AbortController();
        const done = this.trees.createAsync(id, options.workspacePath, settings.defaultWorkspace, controller.signal)
          .then(tree => {
            if (controller.signal.aborted) {
              if (tree) this.trees.cleanup(id, options.workspacePath);
              controller.signal.throwIfAborted();
            }
            if (tree) {
              const { baseRef, subdirectory, ...fields } = tree;
              options = { ...options, baseRef, subdirectory };
              this.orm.update(tasks).set({ ...fields, request: options }).where(eq(tasks.id, id)).run();
              if (subdirectory) mkdirSync(filePath(fields.worktreePath, subdirectory), { recursive: true });
            }
            if (!controller.signal.aborted) this.launch(id, options, slot, sessionId, agentId);
          })
          .catch(err => {
            this.finish(id, controller.signal.aborted && err === controller.signal.reason
              ? { status: 'cancelled', message: String(controller.signal.reason) }
              : { status: 'failed', message: String(err) });
          }).finally(() => { this.checkouts.delete(id); this.drain(); });
        this.checkouts.set(id, { controller, done });
        return;
      }
      this.launch(id, options, slot, sessionId, agentId);
    } catch (err) { this.finish(id, { status: 'failed', message: String(err) }); }
  }
  private launch(id: string, options: DispatchOptions, slot: Seat, sessionId: string, agentId: string) {
    const scope = { taskId: id, sessionId, agentId };
    const live = () => !this.closing && this.agents.get(agentId).currentTaskId === id;
    const context: WorkerContext = {
      meter: this.store.meter,
      budgets: () => this.store.settings(),
      task: this.store.get(id), agent: this.agents.get(agentId), session: this.store.session(sessionId), options,
      event: (type, payload, rawPayload, eventId) => {
        if (live()) this.events.append({ ...scope, source: 'codex', type, payload, rawPayload, id: eventId });
      },
      progress: (report, rawPayload) => {
        if (!live()) return;
        this.events.atomic(() => {
          const data = ProgressReportSchema.parse({ ...report, agentId, taskId: id, updatedAt: Date.now() });
          this.orm.insert(progressReports).values(data).onConflictDoUpdate({ target: progressReports.taskId, set: data }).run();
          this.events.append({ ...scope, source: 'codex', type: 'progress', payload: data, rawPayload });
        });
      },
      modelPending: () => { if (live()) this.agents.requestModel(agentId, sessionId, id, options); },
      externalSession: externalSessionId => {
        if (!live() || this.store.session(sessionId).externalSessionId === externalSessionId) return;
        this.events.atomic(() => {
          this.checkThread?.(externalSessionId, id, true);
          this.orm.update(sessions).set({ externalSessionId, updatedAt: Date.now() }).where(eq(sessions.id, sessionId)).run();
          this.status(id);
        });
      },
      ready: () => !live() ? Promise.reject(new Error('任务已停止')) : this.approvals.waitForTask(id),
      verifiedModel: (model, effort, raw) => {
        if (live()) this.events.atomic(() => this.recordWorkerModel(agentId, sessionId, id, model, effort, raw));
      },
      approval: input => !live() ? Promise.reject(new Error('任务已停止')) : this.approvals.request({ ...input, ...scope }),
    };
    let handle: WorkerHandle;
    try { handle = this.runner!.start(context); }
    catch (err) { this.finish(id, { status: 'failed', message: String(err) }); return; }
    const execution: Execution = { handle, stopping: false };
    this.running.set(id, execution);
    this.events.atomic(() => {
      if (this.store.get(id).status === 'starting') {
        this.orm.update(tasks).set({ status: 'running' }).where(eq(tasks.id, id)).run();
        this.orm.update(agents).set({ status: 'running', updatedAt: Date.now() }).where(eq(agents.id, agentId)).run();
      }
      this.seats.transition(slot, 'active', agentId, id, sessionId);
      this.status(id);
    });
    const settled = (result: Result) => {
      if (this.closed || this.running.get(id) !== execution) return;
      execution.settled = result;
      if (!execution.stopping) { this.finish(id, result); this.drain(); }
    };
    void handle.done.then(() => settled({ status: 'completed' }), err => settled({ status: 'failed', message: String(err) }));
  }
  private status(id: string) {
    const task = this.store.get(id);
    this.events.append({ taskId: id, ...(task.workerId && task.sessionId ? { agentId: task.workerId, sessionId: task.sessionId } : {}),
      type: 'status_change', payload: { task, agent: task.workerId ? this.agents.get(task.workerId) : null,
        session: task.sessionId ? this.store.session(task.sessionId) : null } });
    return task;
  }
  private finish(id: string, result: Result, updateCommander = true) {
    this.events.atomic(() => {
      const task = this.store.get(id);
      const now = Date.now();
      if (task.externalSource === 'codex-watch') {
        this.store.db.sqlite.prepare('UPDATE codex_watch_cursors SET active=0, terminal=1 WHERE room_id=? AND task_id=?')
          .run(this.store.roomId, id);
      }
      if (task.externalSource !== 'codex-watch' && task.sessionId && this.watchBoundary) {
        const thread = this.store.session(task.sessionId).externalSessionId;
        const boundary = thread && this.watchBoundary(thread);
        if (boundary) this.store.db.sqlite.prepare("update tasks set request=json_set(request,'$.watchBoundary',json(?)) where id=?")
          .run(JSON.stringify(boundary), id);
        else if (thread) {
          const receipt = this.store.db.sqlite.prepare(`select coalesce(json_extract(raw_payload,'$.turn_id'),
            json_extract(raw_payload,'$.turn.id'),json_extract(payload,'$.turnId')) as turn from events
            where task_id=? and turn is not null order by sequence desc limit 1`).get(id) as {turn:string} | undefined;
          const { count } = this.store.db.sqlite.prepare(`select count(*) as count from events where task_id=? and type='status_change'
            and json_extract(payload,'$.runtime')='turn.started'`).get(id) as {count:number};
          if (receipt || count) this.store.db.sqlite.prepare("update tasks set request=json_set(request,'$.watchTurnId',?,'$.watchTurnCount',?) where id=?")
            .run(receipt?.turn ?? null,count,id);
        }
      }
      this.orm.update(tasks).set({ status: result.status, errorMessage: result.message ?? null, completedAt: now,
        ...(result.unconfirmed && {request:sql`json_set(${tasks.request},'$.resultUnconfirmed',1)`}) })
        .where(eq(tasks.id, id)).run();
      if (task.sessionId && task.workerId) {
        const metadata = this.agents.get(task.workerId).modelMetadata;
        if (metadata.verification === 'pending') this.agents.setModel(task.workerId, task.sessionId, id, { ...metadata, verification: 'unknown' });
        this.orm.update(sessions).set({ status: result.status === 'failed' ? 'failed' : result.status === 'cancelled' ? 'paused' : 'completed',
          updatedAt: now }).where(eq(sessions.id, task.sessionId)).run();
        this.orm.update(agents).set({ status: 'idle', currentTaskId: null, currentSessionId: null, updatedAt: now })
          .where(eq(agents.id, task.workerId)).run();
        const slot = this.seats.list().find(s => s.taskId === id);
        if (slot) {
          this.seats.transition(slot, 'releasing', task.workerId, id, task.sessionId);
          this.seats.transition(slot, 'free', null, null, task.sessionId);
          this.seats.resize(this.store.settings().maxConcurrency);
        }
      } else this.queueChange(id);
      this.approvals.expire(id);
      if (result.status === 'failed') this.events.append({ taskId: id, ...(task.workerId && task.sessionId ? { agentId: task.workerId, sessionId: task.sessionId } : {}),
        type: 'error', payload: { message: result.message } });
      const terminal = this.status(id);
      notifyCommander(this.events, terminal);
      if (updateCommander) {
        this.reportGoal();
        if (task.externalSource !== 'codex-watch') this.agents.releaseCommander('task:' + id, task.externalSource ? this.events.room.provider : 'backend');
      }
    });
    this.events.afterCommit(() => this.running.delete(id));
  }
  async steer(id: string, instruction: string) {
    const task = this.store.get(id);
    this.requireManagedTask(id, 'TASK_NOT_STEERABLE');
    const execution = this.running.get(id);
    if (!execution || execution.stopping || task.status !== 'running')
      throw new ApiError(409, 'TASK_NOT_STEERABLE', '当前任务无法追加指令');
    await execution.handle.steer(instruction);
    if (this.closing) throw new Error('服务关闭');
    this.events.append({ taskId: id, sessionId: task.sessionId!, agentId: task.workerId!,
      type: 'message', payload: { action: 'steer', instruction } });
    return this.store.get(id);
  }
  interrupt(id: string, reason?: string) {
    const pending = this.interrupts.get(id);
    if (pending) return pending;
    const done = this.stop(id, reason).finally(() => this.interrupts.delete(id));
    this.interrupts.set(id, done);
    return done;
  }
  private async stop(id: string, reason?: string) {
    const task = this.store.get(id);
    this.requireManagedTask(id, 'TASK_NOT_INTERRUPTABLE');
    const checkout = this.checkouts.get(id);
    if (checkout && !this.running.has(id)) {
      checkout.controller.abort(reason ?? '任务中断');
      await checkout.done;
      return this.store.get(id);
    }
    if (task.status !== 'queued') {
      const execution = this.running.get(id);
      if (!execution || execution.stopping) throw new ApiError(409, 'TASK_NOT_INTERRUPTABLE', '当前任务无法中断');
      execution.stopping = true;
      try { await execution.handle.interrupt(reason); }
      catch (err) {
        execution.stopping = false;
        if (execution.settled) { this.finish(id, execution.settled); this.drain(); }
        throw err;
      }
    }
    this.finish(id, { status: 'cancelled', message: reason });
    this.drain();
    return this.store.get(id);
  }
  retry(id: string) {
    const old = this.store.get(id);
    this.requireManagedTask(id, 'CONFLICT');
    if (!['failed','cancelled'].includes(old.status)) throw new ApiError(409, 'CONFLICT', '只能重试失败或已取消的任务');
    const { request, goalId } = this.orm.select().from(tasks).where(eq(tasks.id, id)).get()!;
    return this.create({ ...old, ...request, workerId: old.workerId ?? request.workerId,
      sessionId: old.sessionId ?? request.sessionId }, { goalId, rootId: (request as StoredDispatchOptions).retryRootId ?? id });
  }
  cleanupWorktree(id: string) {
    const task = this.store.get(id);
    if (!task.worktreePath || !['completed','cancelled','failed'].includes(task.status))
      throw new ApiError(409, 'CONFLICT', '只能清理已结束任务的 Worktree');
    this.trees.cleanup(id, workspace(this.store.settings().defaultWorkspace, this.store.options(id).workspacePath));
    this.events.append({ taskId: id, type: 'status_change', payload: { action: 'worktree_removed', worktreePath: task.worktreePath } });
  }
  private requireManagedTask(id: string, code: ApiErrorCode) {
    if (this.store.options(id).externalSource)
      throw new ApiError(409, code, '请在原启动器中管理外部任务');
  }
  private externalTask(id: string) {
    if (!this.store.options(id).externalSource)
      throw new ApiError(409, 'CONFLICT', '该任务由网吧调度');
    return this.store.get(id);
  }
  private reportGoal() {
    this.events.append({ type: 'plan_update', payload: { goal: this.snapshot.goalSummary() } });
  }
  private recordWorkerModel(agentId: string, sessionId: string, taskId: string,
    model: string | null | undefined, effort: string | null | undefined, raw?: unknown) {
    const reportedModel = model?.trim();
    const reportedEffort = effort?.trim();
    if (!reportedModel && !reportedEffort) return;
    const previous = this.agents.get(agentId).modelMetadata;
    const actualModel = reportedModel || previous.actualModel;
    const actualReasoningEffort = effort === undefined
      ? (previous.actualModel === null || actualModel === previous.actualModel ? previous.actualReasoningEffort : null)
      : reportedEffort || null;
    if (actualModel === previous.actualModel && actualReasoningEffort === previous.actualReasoningEffort) return;
    this.agents.setModel(agentId, sessionId, taskId, {
      ...previous, actualModel, actualReasoningEffort,
      verification: actualModel ? 'confirmed' : previous.verification,
      lastVerifiedAt: actualModel ? Date.now() : null,
    }, raw);
  }
  startExternal(input: ExternalStart, sourceKey?:string) {
    if (this.closing) throw new ApiError(409, 'CONFLICT', '房间正在关闭');
    const defaults = this.store.settings();
    const workspacePath = input.workspacePath ?? defaults.defaultWorkspace;
    const requestedModel = input.requestedModel ?? defaults.defaultWorkerModel;
    const requestedReasoningEffort = input.requestedReasoningEffort ?? defaults.defaultWorkerReasoningEffort;
    const id = randomUUID();
    return this.events.atomic(() => {
      if (input.runKey !== undefined) {
        const existing = this.store.externalReceipt(input.runKey);
        if (existing) return existing;
      }
      if (input.externalSessionId) this.checkThread?.(input.externalSessionId, undefined, input.source !== 'codex-watch');
      const changedGoal = input.commanderGoal && this.snapshot.goalSummary().currentGoal !== input.commanderGoal;
      if (changedGoal) this.snapshot.setGoal({ goal: input.commanderGoal! }, false);
      if (input.commanderModel != null || input.commanderReasoningEffort != null)
        this.agents.setCommanderRequestedModel(input.commanderModel, input.commanderReasoningEffort);
      const now = Date.now();
      const reusable = input.externalSessionId
        ? this.orm.select().from(sessions).where(and(eq(sessions.roomId, this.store.roomId), eq(sessions.externalSessionId, input.externalSessionId)))
            .orderBy(desc(sessions.updatedAt), desc(sql`rowid`)).all()
            .find(s => s.status !== 'archived' && s.agentId !== this.events.room.commanderId && !this.agents.get(s.agentId).currentTaskId)
        : undefined;
      const options: DispatchOptions = {
        workerId: reusable?.agentId ?? null, sessionId: reusable?.id ?? null, workspacePath, mode: input.mode,
        requestedModel, requestedReasoningEffort,
      };
      const agent = this.agents.acquire(options);
      const sessionId = reusable?.id ?? randomUUID();
      if (reusable) {
        this.orm.update(sessions).set({ status: 'active', updatedAt: now, workspacePath }).where(eq(sessions.id, sessionId)).run();
      } else {
        this.orm.insert(sessions).values({
          roomId: this.store.roomId, id: sessionId, agentId: agent.id, externalSessionId: input.externalSessionId ?? null,
          title: input.title, workspacePath, status: 'active', createdAt: now, updatedAt: now,
        }).run();
      }
      const goalId = this.snapshot.taskGoal(input.title);
      const slot = this.seats.available(defaults.maxConcurrency);
      const requestKey = input.source === 'run-codex' && !input.logicalTaskId ? input.requestKey : undefined;
      const request = { ...options, workerId: agent.id, sessionId, externalSource: input.source,
        ...(sourceKey && {sourceKey}),
        ...(requestKey && { requestKey }),
        logicalTaskId: input.logicalTaskId ?? (requestKey && this.store.failedRequestTask(goalId ?? null, requestKey)) ?? id,
        ...(input.runKey !== undefined && { runKey: input.runKey, externalSeatId: slot?.id ?? null }) };
      this.orm.insert(tasks).values({
        roomId: this.store.roomId, id, goalId, parentTaskId: null, commanderId: this.events.room.commanderId, workerId: agent.id, sessionId,
        title: input.title, description: input.description, priority: 50,
        status: 'running', createdAt: now, startedAt: now, request,
      }).run();
      this.orm.update(agents).set({ status: 'running', currentSessionId: sessionId, currentTaskId: id, updatedAt: now })
        .where(eq(agents.id, agent.id)).run();
      this.agents.requestModel(agent.id, sessionId, id, options);
      this.events.append({
        agentId: this.events.room.commanderId, sessionId: this.events.room.commanderSessionId, source: this.events.room.provider, type: 'message',
        payload: { text: `已派发外部任务：${input.title}`, taskId: id, workerId: agent.id, source: input.source },
      });
      if (slot) {
        this.seats.transition(slot, 'allocated', agent.id, id, sessionId);
        this.seats.transition(slot, 'active', agent.id, id, sessionId);
      }
      this.status(id);
      if (changedGoal) this.events.append({ type: 'plan_update', payload: { goal: this.snapshot.goal() } });
      else this.reportGoal();
      if (input.source !== 'codex-watch') this.agents.holdCommander('task:' + id);
      this.events.afterCommit(() => {
        if (input.source !== 'codex-watch') this.ownedExternalTasks.add(id);
        if (input.pid) this.watchExternalPid(id, input.pid);
      });
      return { taskId: id, sessionId, agentId: agent.id, seatId: slot?.id ?? null };
    });
  }
  private watchExternalPid(id: string, pid: number) {
    this.externalPids.set(id, pid);
    if (!this.externalWatch && !this.closing) {
      this.externalWatch = setInterval(() => this.sweepExternalPids(), 15_000).unref();
    }
  }
  sweepExternalPids() {
    for (const [id, pid] of [...this.externalPids]) {
      if (!pidAlive(pid)) {
        this.finishExternal(id, { status: 'cancelled', unconfirmed:true, message: '外部启动进程已退出，自动回收席位' });
      }
    }
    if (this.externalPids.size === 0 && this.externalWatch) {
      clearInterval(this.externalWatch);
      this.externalWatch = undefined;
    }
  }
  recordExternalEvents(id: string, input: ExternalEvents) {
    return this.events.atomic(() => {
      const task = this.externalTask(id);
      if (!['running', 'waiting'].includes(task.status) || !task.workerId || !task.sessionId) return { accepted: 0, ignored: true };
      if (input.batchSeq !== undefined) {
        const options = this.store.options(id) as StoredDispatchOptions & { batchSeqs?: number[] };
        if (options.batchSeqs?.includes(input.batchSeq)) return { accepted: 0, ignored: true };
        const request = { ...options, batchSeqs: [...(options.batchSeqs ?? []), input.batchSeq] };
        this.orm.update(tasks).set({ request }).where(eq(tasks.id, id)).run();
      }
      const { workerId: agentId, sessionId } = task;
      const now = Date.now();
      if (input.externalSessionId && input.externalSessionId !== this.store.session(sessionId).externalSessionId) {
        this.checkThread?.(input.externalSessionId, id, task.externalSource !== 'codex-watch');
        this.orm.update(sessions).set({ externalSessionId: input.externalSessionId, updatedAt: now })
          .where(eq(sessions.id, sessionId)).run();
        this.status(id);
      }
      this.recordWorkerModel(agentId, sessionId, id, input.actualModel, input.actualReasoningEffort);
      let accepted = 0;
      if (input.progress) {
        const data = ProgressReportSchema.parse({ ...input.progress, agentId, taskId: id, updatedAt: now });
        this.orm.insert(progressReports).values(data).onConflictDoUpdate({ target: progressReports.taskId, set: data }).run();
        this.events.append({ agentId, sessionId, taskId: id, source: 'codex', type: 'progress', payload: data });
        accepted++;
      }
      for (const item of input.events ?? []) {
        const data = item.payload;
        const usage = item.type === 'status_change' && data.runtime === 'turn.completed'
          ? codexTokenInfo({last_token_usage:data.usage})?.last_token_usage : undefined;
        const payload = item.type === 'status_change' ? { runtime: data.runtime, status: data.status, turnId: data.turnId,
          ...(usage && {usage}) }
          : item.type === 'plan_update' ? { items: data.items }
          : item.type === 'error' ? { message: data.message }
          : data;
        this.events.append({
          agentId, sessionId, taskId: id, source: 'codex',
          type: item.type, payload, rawPayload: item.rawPayload,
        });
        accepted++;
      }
      return { accepted, ignored: false };
    });
  }
  settleReleasedWatch(thread: string, id: string, status: Result['status'], replay = false) {
    const previous = this.watchTaskStatus(thread,id);
    if (!previous || (previous === status && !this.store.get(id).resultUnconfirmed) ||
      (previous !== 'cancelled' && !(replay && ['completed','failed'].includes(previous)))) return;
    this.events.atomic(() => {
      const task = this.store.get(id);
      this.orm.update(tasks).set({ status, completedAt: Date.now(), errorMessage:null,
        request:sql`json_remove(${tasks.request},'$.resultUnconfirmed')` }).where(eq(tasks.id, id)).run();
      const latest = this.orm.select({ id: tasks.id }).from(tasks).where(eq(tasks.sessionId, task.sessionId!))
        .orderBy(desc(sql`rowid`)).limit(1).get();
      if (latest?.id === id) this.orm.update(sessions).set({ updatedAt: Date.now(),
        status: status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'paused' }).where(eq(sessions.id, task.sessionId!)).run();
      notifyCommander(this.events, this.status(id));
      this.reportGoal();
    });
  }
  finishExternal(id: string, input: ExternalFinish & { unconfirmed?: boolean }) {
    const result = this.events.atomic(() => {
      const task = this.externalTask(id);
      if (!['running', 'waiting'].includes(task.status)) return { finished: false, ignored: true };
      if (input.summary?.trim() && task.workerId && task.sessionId) {
        this.events.append({
          agentId: task.workerId, sessionId: task.sessionId, taskId: id, source: 'codex',
          type: 'message', payload: { text: input.summary.trim() },
        });
      }
      this.finish(id, { status: input.status, message: input.message ?? undefined, unconfirmed:input.unconfirmed });
      return { finished: true, ignored: false, task: this.store.get(id) };
    });
    if (result.finished) this.events.afterCommit(() => {
      this.externalPids.delete(id);
      this.ownedExternalTasks.delete(id);
      this.drain();
      if (this.externalPids.size === 0 && this.externalWatch) {
        clearInterval(this.externalWatch);
        this.externalWatch = undefined;
      }
    });
    return result;
  }
  async archive() {
    this.closing = true;
    for (const task of this.store.list(true)) {
      if (task.externalSource === 'codex-watch') this.finishExternal(task.id, { status: 'cancelled', message: '房间已关闭' });
    }
    for (const task of this.store.queued()) this.finish(task.id, { status: 'cancelled', message: '房间已关闭' });
    await this.close();
    this.agents.resetCommander([]);
  }
  async close() {
    this.closing = true;
    clearInterval(this.externalWatch);
    this.externalWatch = undefined;
    for (const id of this.ownedExternalTasks) {
      this.finishExternal(id, { status: 'failed', unconfirmed:true, message: '服务关闭，外部运行同步已断开' });
    }
    const ids = [...new Set([...this.checkouts.keys(), ...this.running.keys(), ...this.interrupts.keys()])];
    const results = await Promise.allSettled(ids.map(id => this.interrupt(id, '服务关闭')));
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') {
        console.error('Worker stop failed', ids[i], result.reason);
        if (this.running.has(ids[i])) this.finish(ids[i], { status: 'failed', message: String(result.reason) });
      }
    }
    this.closed = true;
  }
}
