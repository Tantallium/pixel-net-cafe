import { randomUUID } from 'node:crypto';
import type { Config } from '@pixel-net-cafe/config';
import { agents, and, commanderGoals, desc, eq, or, rooms, sessions, sql, runtimeSettings, type CafeDatabase } from '@pixel-net-cafe/database';
import { roomEffortSupported, type ArchiveSearchSchema, type CreateRoomRequestSchema, type UpdateRoomRequestSchema } from '@pixel-net-cafe/protocol';
import { DEFAULT_ROOM_ID, type CodexWatcherStatus, type Room, type RoomSummary, type RuntimeSettings } from '@pixel-net-cafe/shared';
import type { z } from 'zod';
import { CodexCliCommander, type PendingFirstCommand } from '../adapters/codex/commander.js';
import type { WorkerRunner } from '../adapters/codex/index.js';
import { GeminiCliCommander } from '../adapters/gemini/cli.js';
import type { CommanderAdapter } from '../adapters/gemini/index.js';
import { AgentManager } from '../agents/index.js';
import { ApprovalService } from '../approvals/index.js';
import { DiffService } from '../diff/index.js';
import { ApiError, required } from '../errors.js';
import { EventEngine } from '../events/index.js';
import { CommanderTools } from '../mcp/tools.js';
import type { QuotaService } from '../quotas/index.js';
import { legacyObservedCounts, SnapshotService } from '../routes/snapshot.js';
import { existingDirectory, sameDirectory } from '../security/policy.js';
import { redact } from '../security/redact.js';
import { SeatManager } from '../seats/index.js';
import { TaskManager } from '../tasks/index.js';
import { TaskStore } from '../tasks/store.js';
import { WorktreeManager } from '../worktree/index.js';
import type { MeterSource } from '../usage/cli.js';

const archiveDelayMs = 60_000;

export class RoomManager {
  readonly pendingCommands = new Map<string, PendingFirstCommand>();
  meter?: MeterSource;
  readonly listeners = new Set<() => void>();
  watchBoundary?: (threadId: string) => { path: string; fileKey: string; offset: number } | undefined;
  onWatcherReplay?: () => void;
  onArchived?: (roomId: string) => void;
  watcherStatus?: () => CodexWatcherStatus;
  private scopes = new Map<string, ReturnType<RoomManager['makeScope']>>();
  private closing = new Set<string>();
  private archiveTimer?: ReturnType<typeof setInterval>;
  private archiveSweep?: Promise<void>;
  constructor(readonly db: CafeDatabase, private config: Config, private quotas: QuotaService,
    private runner?: WorkerRunner, private adapter?: CommanderAdapter) {}

  get(id: string): Room {
    const room = required(this.db.orm.select().from(rooms).where(eq(rooms.id, id)).get(), '房间');
    if (room.status === 'archived' && !room.externalThreadId) {
      room.externalThreadId = this.db.orm.select({ thread: sessions.externalSessionId }).from(sessions)
        .where(eq(sessions.id, room.commanderSessionId)).get()?.thread ?? null;
    }
    return room;
  }
  findOwnerRoomByCommanderThread(externalThreadId: string): Room | undefined {
    const owners = this.db.orm.select().from(rooms).where(and(eq(rooms.status, 'active'), or(
      eq(rooms.externalThreadId, externalThreadId),
      sql`exists (select 1 from sessions s where s.room_id=${rooms.id} and s.agent_id=${rooms.commanderId}
        and (s.status='active' or s.id=${rooms.commanderSessionId}) and s.external_session_id=${externalThreadId})`,
    ))).limit(2).all();
    if (owners.length > 1) throw new ApiError(409, 'CONFLICT', '多个活跃房间已占用该老板线程');
    return owners[0];
  }
  hasIndependentWork(roomId: string) {
    return !!this.db.sqlite.prepare(`select 1 from tasks where room_id=? and coalesce(json_extract(request,'$.externalSource'),'')<>'codex-watch'
      union all select 1 from events where room_id=? and ((type='message' and json_extract(payload,'$.role')='owner')
      or (type='plan_update' and (json_extract(payload,'$.source')='owner' or json_extract(payload,'$.manual')=1)))
      union all select 1 from commander_goals g where g.room_id=? and
        (g.completed_subtasks is not null or g.total_subtasks is not null) and not (${legacyObservedCounts})
      union all select 1 from commander_goals g join events e on e.room_id=g.room_id
        and json_extract(e.payload,'$.goal.history[0].id')=g.id
        where g.room_id=? and e.type='plan_update' and e.source='backend'
        and coalesce(json_extract(e.payload,'$.source'),'backend')='backend'
        and not coalesce(json_extract(e.payload,'$.observed'),0)
        -- Both legacy writers used backend events with full history. The observer
        -- seeded the first goal. Only its durable current title confirms a rename;
        -- an intervening settings event alone can also precede an owner's goal.
        and e.sequence<>(select min(first.sequence) from events first where first.room_id=e.room_id
          and first.type='plan_update' and json_type(first.payload,'$.goal.history')='array')
        and not (g.rowid=(select max(rowid) from commander_goals where room_id=g.room_id)
          and exists (select 1 from rooms r join codex_watch_cursors c on c.room_id=r.id and c.thread_id=r.external_thread_id
            where r.id=g.room_id and g.goal=r.name and g.goal=json_extract(c.metadata,'$.title'))
          and not exists (select 1 from events earlier where earlier.room_id=g.room_id and earlier.sequence<e.sequence
            and earlier.type='plan_update' and json_extract(earlier.payload,'$.goal.history[0].id')=g.id)
          and coalesce((select prev.type='status_change' and json_type(prev.payload,'$.runtimeSettings')='object'
            from events prev where prev.room_id=e.room_id and prev.sequence<e.sequence order by prev.sequence desc limit 1),0))
      limit 1`).get(roomId, roomId, roomId, roomId);
  }
  private activeWorkers(thread: string) {
    return this.db.sqlite.prepare(`select t.id,t.room_id as roomId,json_extract(t.request,'$.externalSource') as source from tasks t
      join sessions s on s.id=coalesce(t.session_id,json_extract(t.request,'$.sessionId')) and s.room_id=t.room_id
      where s.external_session_id=? and t.status in ('queued','starting','running','waiting')`)
      .all(thread) as { id: string; roomId: string; source: string | null }[];
  }
  hasExternalWorker(thread: string) {
    return this.activeWorkers(thread).some(task => task.source !== 'codex-watch');
  }
  private retireObserver(room: Room, events: EventEngine, commanderTarget?: string) {
    const scope = this.scope(room.id);
    if (commanderTarget) {
      // Replay followed workers in the claiming room, including output already read in the observer.
      const replay = this.db.sqlite.prepare(`update codex_watch_cursors set room_id=?,byte_offset=0,skipping=0,active=0,terminal=0,task_id=null,
        last_activity=max(last_activity,?),metadata=json_object('sourceKey',json_extract(metadata,'$.sourceKey'),'thread',json_extract(metadata,'$.thread'),
          'title','','position',json_object('fileKey',json_extract(metadata,'$.position.fileKey')))
        where room_id=? and thread_id<>? and (active=1 or (last_activity>=? and coalesce(json_extract(metadata,'$.staleReleased'),0)=0))`)
        .run(commanderTarget,Date.now(),room.id,room.externalThreadId,Date.now()-this.config.codexWatchActiveWindowMs);
      if (replay.changes) events.afterCommit(() => this.onWatcherReplay?.());
    }
    for (const task of scope.store.list(true)) if (task.externalSource === 'codex-watch')
      scope.manager.finishExternal(task.id, { status: 'cancelled' });
    scope.agents.releaseCommander('codex-watch');
    this.db.sqlite.prepare('update codex_watch_cursors set active=0,terminal=1 where room_id=?').run(room.id);
    this.db.orm.update(rooms).set({ status: 'archived', externalThreadId: null, updatedAt: Date.now() }).where(eq(rooms.id,room.id)).run();
    events.afterCommit(() => { this.scopes.delete(room.id); this.onArchived?.(room.id); this.notify(); });
  }
  private checkWorkerThread(thread: string, roomId: string, events: EventEngine, taskId?: string, takeObserver = false) {
    const owner = this.findOwnerRoomByCommanderThread(thread);
    if (owner && (!takeObserver || !owner.autoManaged || this.hasIndependentWork(owner.id)))
      throw new ApiError(409, 'CONFLICT', '线程已绑定老板');
    const workers = this.activeWorkers(thread).filter(t => t.roomId !== roomId && t.id !== taskId);
    if (workers.some(t => !takeObserver || t.source !== 'codex-watch'))
      throw new ApiError(409, 'CONFLICT', '线程已有活跃 Worker');
    if (owner && owner.id === roomId) throw new ApiError(409, 'CONFLICT', '线程已绑定本房老板');
    for (const t of workers) this.scope(t.roomId).manager.finishExternal(t.id, { status: 'cancelled' });
    if (owner) this.retireObserver(owner, events);
  }
  claimCommanderThread(roomId: string, externalThreadId: string, commandId?: string): void {
    this.db.sqlite.transaction(() => {
      const room = this.get(roomId);
      if (room.status !== 'active' || this.closing.has(roomId)) throw new ApiError(409, 'CONFLICT', '房间已关闭');
      const owner = this.findOwnerRoomByCommanderThread(externalThreadId);
      if (this.activeWorkers(externalThreadId).length) throw new ApiError(409, 'CONFLICT', '线程已有活跃 Worker');
      if (owner && owner.id !== roomId) {
        const pending = commandId && this.pendingCommands.get(commandId);
        if (!owner.autoManaged || room.externalThreadId || !pending || pending.roomId !== roomId ||
            this.hasIndependentWork(owner.id) || (pending.observedThread !== externalThreadId &&
            (owner.createdAt < pending.startedAt || !sameDirectory(owner.workspacePath, pending.workspace))))
          throw new ApiError(409, 'CONFLICT', '老板线程已绑定其他房间');
        this.retireObserver(owner, this.scope(roomId).events, roomId);
      }
      if (room.externalThreadId === externalThreadId &&
          this.db.orm.select().from(sessions).where(eq(sessions.id, room.commanderSessionId)).get()?.externalSessionId === externalThreadId) return;
      const now = Date.now();
      // The legacy unique column also covers archives. Their session records retain the original thread.
      this.db.orm.update(rooms).set({ externalThreadId: null }).where(and(eq(rooms.status, 'archived'),
        eq(rooms.externalThreadId, externalThreadId))).run();
      this.db.orm.update(rooms).set({ externalThreadId, updatedAt: now }).where(eq(rooms.id, roomId)).run();
      this.db.orm.update(sessions).set({ externalSessionId: externalThreadId, updatedAt: now })
        .where(eq(sessions.id, room.commanderSessionId)).run();
    }).immediate();
  }
  findArchivedByThread(id: string) {
    return this.db.orm.select().from(rooms).where(and(eq(rooms.status, 'archived'), eq(rooms.externalThreadId, id))).get();
  }
  findExternal(id: string) {
    return this.findOwnerRoomByCommanderThread(id) ?? this.findArchivedByThread(id);
  }
  list(): RoomSummary[] {
    const rows = this.db.orm.select({
      room: rooms, commanderStatus: agents.status, avatarVariant: agents.avatarVariant, modelMetadata: agents.modelMetadata,
      currentGoal: sql<string>`coalesce((select case when archived_at is null then goal end from commander_goals where room_id=${rooms.id} order by rowid desc limit 1),'')`,
      archivedGoalCount: sql<number>`(select count(*) from commander_goals where room_id=${rooms.id} and archived_at is not null)`,
      activeSeats: sql<number>`(select count(*) from seats where room_id=${rooms.id} and status<>'free')`,
      queuedTaskCount: sql<number>`(select count(*) from tasks where room_id=${rooms.id} and status='queued')`,
      pendingApprovalCount: sql<number>`(select count(*) from approvals a join tasks t on t.id=a.task_id where t.room_id=${rooms.id} and a.status='pending')`,
    }).from(rooms).innerJoin(agents, eq(rooms.commanderId, agents.id)).where(eq(rooms.status, 'active')).orderBy(rooms.createdAt, rooms.id).all();
    return rows.map(({room, ...summary}) => redact({ ...room, ...summary }) as RoomSummary);
  }
  archived({ provider, q }: z.infer<typeof ArchiveSearchSchema>) {
    const term = q?.toLowerCase();
    const extra = this.db.orm.select({
      room: rooms,
      taskCount: sql<number>`(select count(*) from tasks t where t.room_id=rooms.id)`,
    }).from(rooms).where(and(eq(rooms.status, 'archived'), provider && eq(rooms.provider, provider),
      term ? sql`(instr(lower(${rooms.name}), ${term}) > 0 or instr(lower(${rooms.workspacePath}), ${term}) > 0
        or exists (select 1 from tasks t where t.room_id=${rooms.id} and instr(lower(t.title), ${term}) > 0))` : undefined,
    )).orderBy(desc(sql`coalesce(${rooms.archivedAt}, ${rooms.updatedAt})`), rooms.id)
      .all().map(({ room, taskCount }) => ({ ...room, taskCount }));
    if (provider === 'codex') return redact(extra);
    const main = this.get(DEFAULT_ROOM_ID);
    const goals = this.db.sqlite.prepare(`select g.id, g.goal as title, g.archived_at as archivedAt,
      (select count(*) from tasks t where t.room_id=g.room_id and t.goal_id=g.id) as taskCount
      from commander_goals g where g.room_id=? and g.archived_at is not null
      and (?='' or instr(lower(g.goal),?)>0 or instr(lower(?),?)>0 or instr(lower(?),?)>0
        or exists (select 1 from tasks t where t.room_id=g.room_id and t.goal_id=g.id and instr(lower(t.title),?)>0))`)
      .all(main.id, term ?? '', term, main.name, term, main.workspacePath, term, term) as
      {id:string;title:string;archivedAt:number;taskCount:number}[];
    return redact([...extra, ...goals.map(({ id, title, archivedAt, taskCount }) => ({ ...main, archivedAt, taskCount, goal: { id, title } }))]
      .sort((a,b) => (b.archivedAt ?? b.updatedAt) - (a.archivedAt ?? a.updatedAt)));
  }
  history(id: string) {
    const room = this.get(id);
    return { events: new EventEngine(this.db, room), store: new TaskStore(this.db, id, this.meter) };
  }
  archiveDetail(id: string, mainGoalId?: string) {
    const room = this.get(id);
    if (mainGoalId) {
      const goal = required(this.db.orm.select().from(commanderGoals).where(and(eq(commanderGoals.id, mainGoalId),
        eq(commanderGoals.roomId, DEFAULT_ROOM_ID), eq(commanderGoals.roomId, id), sql`${commanderGoals.archivedAt} is not null`)).get(), '归档任务');
      return redact({ room, reply: null, tasks: this.history(id).store.goalTasks(mainGoalId), goal: { id: goal.id, title: goal.goal } });
    }
    const reply = this.db.sqlite.prepare(`select json_extract(payload,'$.text') from events
      where room_id=? and session_id=? and type='message' and source=?
        and coalesce(json_extract(payload,'$.role'),'assistant')='assistant'
        and json_type(payload,'$.text')='text' order by sequence desc limit 1`)
      .pluck().get(id, room.commanderSessionId, room.provider) as string | undefined;
    return redact({ room, reply: reply ?? null, tasks: this.history(id).store.list() });
  }
  noteCompletion(id: string, at: number | null) {
    if (id === DEFAULT_ROOM_ID) return;
    this.db.orm.update(rooms).set({ completionAt: at })
      .where(and(eq(rooms.id, id), eq(rooms.status, 'active'))).run();
  }
  private taskOnlyCompletion(id: string, status: unknown, at: number) {
    if (id === DEFAULT_ROOM_ID || !['completed', 'failed', 'cancelled'].includes(String(status))) return;
    const hasCommanderWork = this.db.sqlite.prepare(`select 1 from rooms r where r.id=? and
      (exists (select 1 from codex_watch_cursors c where c.room_id=r.id and c.thread_id=r.external_thread_id)
      or exists (select 1 from events e where e.room_id=r.id and e.session_id=r.commander_session_id
        and e.type='message' and json_extract(e.payload,'$.role')='owner'))`).get(id);
    if (!hasCommanderWork) this.noteCompletion(id, status === 'completed' ? at : null);
  }
  startArchives() {
    this.archiveTimer = setInterval(() => {
      if (this.archiveSweep) return;
      this.archiveSweep = this.archiveCompleted().catch(error => console.error('Room archive sweep failed', error))
        .finally(() => { this.archiveSweep = undefined; });
    }, 2000).unref();
  }
  private archiveMainTasks(cutoff: number) {
    const scope = this.scope();
    if (scope.hasCommands() || scope.store.list(true).length || scope.approvals.list(true).length) return;
    const eligible = this.db.sqlite.prepare(`select g.id,g.completed_subtasks as plannedDone,g.total_subtasks as plannedTotal
      from commander_goals g where g.room_id=? and g.archived_at is null and g.updated_at<=?
      and exists (select 1 from tasks t where t.room_id=g.room_id and t.goal_id=g.id)`)
      .all(DEFAULT_ROOM_ID, cutoff) as {id:string;plannedDone:number|null;plannedTotal:number|null}[];
    const finished = eligible.filter(goal => {
      const progress = scope.store.goalProgress(goal.id);
      return progress.total > 0 && progress.completed === progress.total && progress.updatedAt <= cutoff &&
        (goal.plannedDone ?? progress.completed) >= (goal.plannedTotal ?? progress.total);
    });
    if (!finished.length) return;
    scope.events.atomic(() => {
      const now = Date.now();
      for (const goal of finished) this.db.orm.update(commanderGoals).set({ archivedAt: now }).where(eq(commanderGoals.id, goal.id)).run();
      const archivedTaskIds = finished.flatMap(goal => scope.store.goalTasks(goal.id).map(task => task.id));
      scope.events.append({ type: 'plan_update', payload: { goal: scope.snapshot.goal(), archivedTaskIds, archivedAt: now } });
    });
  }
  async archiveCompleted(now = Date.now()) {
    this.archiveMainTasks(now - archiveDelayMs);
    const candidates = this.db.sqlite.prepare(`select id from rooms
      where id<>? and status='active' and auto_archive=1 and completion_at<=?`)
      .pluck().all(DEFAULT_ROOM_ID, now - archiveDelayMs) as string[];
    for (const id of candidates) {
      if (this.closing.has(id)) continue;
      const scope = this.scope(id);
      const ready = this.db.sqlite.prepare(`select 1 from rooms r where r.id=? and r.status='active' and r.auto_archive=1
        and r.completion_at<=? and
        not exists (select 1 from tasks t where t.room_id=r.id and
          (t.status in ('queued','starting','running','waiting') or t.completed_at>?)) and
        not exists (select 1 from approvals a join tasks t on t.id=a.task_id where t.room_id=r.id and a.status='pending') and
        not exists (select 1 from codex_watch_cursors c where c.room_id=r.id and
          (c.active=1 or (c.terminal=0 and json_extract(c.metadata,'$.staleReleased')=1)
            or json_extract(c.metadata,'$.position.backtrack') is not null))`).get(id, now - archiveDelayMs, now - archiveDelayMs);
      if (ready && !scope.hasCommands()) await this.archive(id, 'completed');
    }
  }
  resume(id: string, fromActivity = false) {
    const room = this.get(id);
    if (room.status === 'active' || (fromActivity && room.archiveReason !== 'completed')) return room;
    const resumed = this.db.sqlite.transaction(() => {
      this.db.orm.update(rooms).set({ status: 'active', completionAt: null, archiveReason: null, archivedAt: null, updatedAt: Date.now() })
        .where(eq(rooms.id, id)).run();
      if (room.externalThreadId) this.claimCommanderThread(id, room.externalThreadId);
      return this.get(id);
    }).immediate();
    this.notify();
    if (!fromActivity && room.provider === 'codex') this.onWatcherReplay?.();
    return resumed;
  }
  notify() { for (const listener of this.listeners) listener(); }
  private makeScope(room: Room) {
    const events = new EventEngine(this.db, room);
    const agents = new AgentManager(this.db, events);
    const seats = new SeatManager(this.db, events);
    const store = new TaskStore(this.db, room.id, this.meter);
    const approvals = new ApprovalService(this.db, events, store);
    const snapshot = new SnapshotService(this.db, events, agents, store, seats, approvals, this.quotas,
      () => ({ rooms: this.list(), codexWatcher: this.watcherStatus?.() }));
    const manager = new TaskManager(store, events, agents, seats, approvals, new WorktreeManager(this.config.dataDir), snapshot, this.runner,
      threadId => this.watchBoundary?.(threadId),
      (id, taskId, takeObserver) => this.checkWorkerThread(id, room.id, events, taskId, takeObserver));
    const diff = new DiffService(store, manager.trees);
    const tools = new CommanderTools(manager, agents, events, approvals, snapshot, diff);
    const commander = this.adapter ?? (room.provider === 'codex'
      ? new CodexCliCommander(this.config, store, agents, events, snapshot, this.pendingCommands, (id, receipt) => this.claimCommanderThread(room.id, id, receipt))
      : new GeminiCliCommander(this.config, store, agents, events, snapshot, id => this.claimCommanderThread(room.id,id)));
    const commands = new Map<AbortController, Promise<unknown>>();
    const command = (input: Parameters<CommanderAdapter['command']>[0], signal: AbortSignal) => {
      const controller = new AbortController();
      const workspacePath = store.executionWorkspace(input.workspacePath);
      if (room.provider === 'codex') {
        const external = store.session(room.commanderSessionId).externalSessionId;
        if (external) this.claimCommanderThread(room.id, external);
      }
      const done = commander.command({ ...input, workspacePath }, tools, AbortSignal.any([signal, controller.signal]))
        .then(result => {
          if ((result as { status?: string } | null)?.status === 'available') this.noteCompletion(room.id, Date.now());
          return result;
        });
      if (!commands.size) this.noteCompletion(room.id, null);
      const tracked = done.finally(() => commands.delete(controller));
      commands.set(controller, tracked);
      return tracked;
    };
    const stopCommands = async () => {
      tools.close();
      for (const controller of commands.keys()) controller.abort();
      await Promise.allSettled(commands.values());
    };
    events.listeners.add(event => {
      if (event.type === 'status_change' && event.taskId) {
        const { task } = event.payload as { task?: { status: string } };
        if (task) this.taskOnlyCompletion(room.id, task.status, event.timestamp);
      }
      if (['seat_change','queue_change','status_change','approval','model_change','plan_update'].includes(event.type)) this.notify();
    });
    return { events, agents, seats, store, approvals, snapshot, manager, diff, tools, command, stopCommands, hasCommands: () => commands.size > 0 };
  }
  scope(id: string = DEFAULT_ROOM_ID) {
    if (this.closing.has(id)) throw new ApiError(409, 'CONFLICT', '房间正在关闭');
    let scope = this.scopes.get(id);
    if (!scope) {
      const room = this.get(id);
      if (room.status !== 'active') throw new ApiError(409, 'CONFLICT', '房间已归档');
      scope = this.makeScope(room);
      this.scopes.set(id, scope);
    }
    return scope;
  }
  create(input: z.infer<typeof CreateRoomRequestSchema>, autoManaged = false, initialize?: (room: Room) => void): Room {
    if (!roomEffortSupported(input.provider, input.reasoningEffort))
      throw new ApiError(400, 'VALIDATION_ERROR', 'Gemini CLI 不支持配置推理强度');
    const now = Date.now(), id = randomUUID();
    const defaults = this.scope().store.settings();
    const room: Room = { id, name: input.name, provider: input.provider, commanderId: 'commander-' + id,
      commanderSessionId: 'session-commander-' + id, externalThreadId: input.externalThreadId ?? null,
      workspacePath: autoManaged ? input.workspacePath ?? defaults.defaultWorkspace : existingDirectory(input.workspacePath ?? defaults.defaultWorkspace),
      autoManaged, autoArchive: input.autoArchive ?? true, status: 'active', maxConcurrency: input.maxConcurrency ?? defaults.maxConcurrency, createdAt: now, updatedAt: now };
    const { defaultWorkerModel, defaultWorkerReasoningEffort, worktreeIsolationEnabled,
      workerTurnBudget, workerInputTokenBudget, workerRepeatLimit } = defaults;
    const scope = this.makeScope(room);
    scope.events.atomic(() => {
      const codex = room.provider === 'codex';
      scope.agents.initialize({ defaultCommanderModel: input.model ?? (codex ? defaults.defaultWorkerModel : this.config.defaultCommanderModel),
        defaultCommanderReasoningEffort: codex ? input.reasoningEffort ?? defaults.defaultWorkerReasoningEffort : null });
      this.db.orm.insert(rooms).values({ ...room, externalThreadId: null, model: input.model, reasoningEffort: input.reasoningEffort,
        workerSettings: { defaultWorkerModel, defaultWorkerReasoningEffort, worktreeIsolationEnabled,
          workerTurnBudget, workerInputTokenBudget, workerRepeatLimit } }).run();
      if (room.externalThreadId) this.claimCommanderThread(room.id, room.externalThreadId);
      this.db.orm.update(sessions).set({ workspacePath: room.workspacePath })
        .where(eq(sessions.id, room.commanderSessionId)).run();
      scope.seats.resize(room.maxConcurrency);
      scope.events.afterCommit(() => this.scopes.set(room.id, scope));
      if (initialize) {
        this.scopes.set(room.id, scope);
        try { initialize(room); } finally { this.scopes.delete(room.id); }
      }
    });
    return this.get(room.id);
  }
  update(id: string, input: z.infer<typeof UpdateRoomRequestSchema> & { workspacePath?: string }) {
    const scope = this.scope(id);
    const { model, reasoningEffort, externalThreadId, autoArchive, ...changes } = input;
    if (!roomEffortSupported(scope.events.room.provider, reasoningEffort))
      throw new ApiError(400, 'VALIDATION_ERROR', 'Gemini CLI 不支持配置推理强度');
    const room = scope.events.atomic(() => {
      if (externalThreadId) this.claimCommanderThread(id, externalThreadId);
      const updated = this.db.orm.update(rooms).set({ ...changes, model, reasoningEffort, autoArchive: id === DEFAULT_ROOM_ID ? false : autoArchive, updatedAt: Date.now() }).where(eq(rooms.id, id)).returning().get();
      if (changes.workspacePath) this.db.orm.update(sessions).set({ workspacePath: changes.workspacePath, updatedAt: Date.now() })
        .where(eq(sessions.id, updated.commanderSessionId)).run();
      if (reasoningEffort === null) {
        const metadata = scope.agents.get(updated.commanderId).modelMetadata;
        scope.agents.setModel(updated.commanderId, updated.commanderSessionId, null, { ...metadata,
          requestedModel: model ?? metadata.requestedModel,
          requestedReasoningEffort: updated.provider === 'codex' ? scope.store.settings().defaultWorkerReasoningEffort : null });
      } else if (model || reasoningEffort) scope.agents.setCommanderRequestedModel(model, reasoningEffort);
      if (id === DEFAULT_ROOM_ID && (changes.maxConcurrency || changes.workspacePath))
        this.db.orm.update(runtimeSettings).set({ maxConcurrency: changes.maxConcurrency, defaultWorkspace: changes.workspacePath, updatedAt: Date.now() }).run();
      if (changes.maxConcurrency) scope.seats.resize(changes.maxConcurrency);
      scope.events.append({ type: 'status_change', payload: { runtimeSettings: scope.store.settings() } });
      return updated;
    });
    scope.events.afterCommit(() => scope.manager.drain());
    return room;
  }
  updateRuntime(id: string, input: Partial<Omit<RuntimeSettings, 'updatedAt' | 'serverVersion'>>) {
    const scope = this.scope(id);
    const { maxConcurrency, defaultWorkspace, ...worker } = input;
    const workspacePath = defaultWorkspace === undefined ? undefined : existingDirectory(defaultWorkspace);
    return scope.events.atomic(() => {
      const current = this.db.orm.select().from(rooms).where(eq(rooms.id, id)).get()!;
      if (id === DEFAULT_ROOM_ID) {
        this.db.orm.update(runtimeSettings).set({ ...worker, updatedAt: Date.now() }).run();
      } else {
        const { defaultWorkerModel, defaultWorkerReasoningEffort, worktreeIsolationEnabled } = scope.store.settings();
        this.db.orm.update(rooms).set({ workerSettings: { defaultWorkerModel, defaultWorkerReasoningEffort,
          worktreeIsolationEnabled, ...current.workerSettings, ...worker,
          ...(current.autoManaged && workspacePath && { defaultWorkspace: workspacePath }) } }).where(eq(rooms.id, id)).run();
      }
      this.update(id, { maxConcurrency, workspacePath: current.autoManaged ? undefined : workspacePath });
      return scope.store.settings();
    });
  }
  async archive(id: string, reason: 'completed' | 'manual' = 'manual') {
    if (id === DEFAULT_ROOM_ID) throw new ApiError(409, 'CONFLICT', '默认房间必须保留');
    const room = this.get(id);
    if (room.status === 'archived') return room;
    const scope = this.scope(id);
    this.closing.add(id);
    try {
      await scope.stopCommands();
      await scope.manager.archive();
      const now = Date.now();
      const updated = this.db.orm.update(rooms).set({ status: 'archived', archiveReason: reason, archivedAt: now, updatedAt: now })
        .where(eq(rooms.id, id)).returning().get();
      this.scopes.delete(id);
      this.onArchived?.(id);
      this.notify();
      return updated;
    } finally { this.closing.delete(id); }
  }
  cancelWaits() {
    for (const scope of this.scopes.values()) scope.tools.close();
  }
  async close() {
    clearInterval(this.archiveTimer);
    await this.archiveSweep;
    await Promise.all([...this.scopes.values()].map(async scope => { await scope.stopCommands(); await scope.manager.close(); }));
    this.scopes.clear();
  }
}
