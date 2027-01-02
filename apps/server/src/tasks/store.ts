import { and, asc, commanderGoals, desc, eq, events, getTableColumns, gt, inArray, or, rooms, runtimeSettings, sessions, sql, tasks, type CafeDatabase, type DispatchOptions } from '@pixel-net-cafe/database';
import { DEFAULT_ROOM_ID, type RuntimeSettings, type Task } from '@pixel-net-cafe/shared';
import { required } from '../errors.js';
import { workspace } from '../security/policy.js';
import type { MeterSource } from '../usage/cli.js';

const { request, goalId, ...columns } = getTableColumns(tasks);
const taskFields = { ...columns, externalSource: sql<string | null>`json_extract(${request}, '$.externalSource')`,
  resultUnconfirmed: sql`coalesce(json_extract(${request}, '$.resultUnconfirmed'),0)`.mapWith(value => value === 1 || undefined),
  archivedAt: sql<number | null>`(select g.archived_at from commander_goals g where g.id=tasks.goal_id)` };
export type StoredDispatchOptions = DispatchOptions & { externalSource?: string; retryRootId?: string; logicalTaskId?: string;
  dispatchKey?: string; dispatchFingerprint?: string };
export const activeStatuses: Task['status'][] = ['queued', 'starting', 'running', 'waiting'];

export class TaskStore {
  constructor(readonly db: CafeDatabase, readonly roomId: string = DEFAULT_ROOM_ID, readonly meter?: MeterSource) {}
  get(id: string): Task {
    return required(this.db.orm.select(taskFields).from(tasks).where(and(eq(tasks.roomId, this.roomId), eq(tasks.id, id))).get(), '任务');
  }
  externalReceipt(runKey: string) {
    const existing = this.db.orm.select({ taskId: tasks.id, sessionId: tasks.sessionId, agentId: tasks.workerId,
      seatId: sql<string | null>`json_extract(${tasks.request}, '$.externalSeatId')` }).from(tasks)
      .where(and(eq(tasks.roomId, this.roomId), sql`json_extract(${tasks.request}, '$.runKey') = ${runKey}`)).get();
    if (existing?.agentId && existing.sessionId) return { ...existing, agentId: existing.agentId, sessionId: existing.sessionId };
  }
  failedRequestTask(currentGoalId: string | null, requestKey: string) {
    const previous = this.db.orm.select({ status: tasks.status, options: request }).from(tasks)
      .where(and(eq(tasks.roomId, this.roomId), sql`${goalId} is ${currentGoalId}`,
        sql`json_extract(${request}, '$.requestKey') = ${requestKey}`))
      .orderBy(desc(sql`rowid`)).limit(1).get();
    if (previous?.status === 'failed') return (previous.options as StoredDispatchOptions).logicalTaskId;
  }
  latestGoal() {
    return this.db.orm.select().from(commanderGoals).where(eq(commanderGoals.roomId, this.roomId)).orderBy(desc(sql`rowid`)).get();
  }
  goalTasks(id: string): Task[] {
    return this.db.orm.select(taskFields).from(tasks)
      .where(and(eq(tasks.roomId, this.roomId), eq(goalId, id))).orderBy(desc(tasks.createdAt), desc(sql`rowid`)).all();
  }
  list(activeOnly = false, changedAfter?: number): Task[] {
    const changed = changedAfter === undefined ? undefined : this.db.orm.select({ id: events.taskId }).from(events)
      .where(and(gt(events.sequence, changedAfter), eq(events.type, 'status_change')));
    return this.db.orm.select(taskFields).from(tasks)
      .where(and(eq(tasks.roomId, this.roomId), activeOnly ? or(inArray(tasks.status, activeStatuses), changed && inArray(tasks.id, changed)) : undefined))
      .orderBy(desc(tasks.createdAt), desc(sql`rowid`)).all();
  }
  visibleSessions(changedAfter?: number) {
    const changed = changedAfter === undefined ? undefined : this.db.orm.select({ id: events.sessionId }).from(events)
      .where(and(gt(events.sequence, changedAfter), eq(events.type, 'status_change')));
    return this.db.orm.select().from(sessions)
      .where(and(eq(sessions.roomId, this.roomId), or(eq(sessions.status, 'active'), changed && inArray(sessions.id, changed)))).all();
  }
  goalProgress(currentGoalId: string | null) {
    const attempts = this.db.orm.select({ id: tasks.id, title: tasks.title, description: tasks.description,
      status: tasks.status, createdAt: tasks.createdAt, completedAt: tasks.completedAt, options: tasks.request,
      thread: sessions.externalSessionId }).from(tasks).leftJoin(sessions, eq(sessions.id, tasks.sessionId))
      .where(and(eq(tasks.roomId, this.roomId), currentGoalId === null ? sql`${goalId} is null` : eq(goalId, currentGoalId)))
      .orderBy(desc(sql`tasks.rowid`)).all();
    const subtasks = new Set<string>();
    const completed = new Set<string>();
    const successfulStarts = new Map<string, number>();
    let updatedAt = 0;
    for (const attempt of attempts) {
      updatedAt = Math.max(updatedAt, attempt.completedAt ?? attempt.createdAt);
      const options: StoredDispatchOptions = attempt.options;
      if (options.logicalTaskId === undefined && currentGoalId && options.externalSource === 'run-codex') {
        const key = JSON.stringify([options.workspacePath, options.mode, attempt.title, attempt.description]);
        if (attempt.status === 'completed')
          successfulStarts.set(key, Math.max(successfulStarts.get(key) ?? 0, attempt.createdAt));
        // run-codex startup failures have no thread ID. A matching success must have started after that failure.
        if (attempt.status === 'failed' && !attempt.thread && attempt.completedAt !== null &&
            (successfulStarts.get(key) ?? -1) >= attempt.completedAt) continue;
      }
      const root = options.logicalTaskId === undefined ? options.retryRootId ?? attempt.id : 'external:' + options.logicalTaskId;
      subtasks.add(root);
      if (attempt.status === 'completed') completed.add(root);
    }
    return { total: subtasks.size, completed: completed.size, updatedAt };
  }
  queued() {
    return this.db.orm.select().from(tasks).where(and(eq(tasks.roomId, this.roomId), eq(tasks.status, 'queued')))
      .orderBy(desc(tasks.priority), asc(tasks.createdAt), asc(sql`rowid`)).all();
  }
  options(id: string): StoredDispatchOptions {
    return required(this.db.orm.select({ request }).from(tasks).where(and(eq(tasks.roomId, this.roomId), eq(tasks.id, id))).get(), '任务').request;
  }
  session(id: string) {
    return required(this.db.orm.select().from(sessions).where(and(eq(sessions.roomId, this.roomId), eq(sessions.id, id))).get(), '会话');
  }
  settings(): RuntimeSettings {
    const { singleton, ...settings } = this.db.orm.select().from(runtimeSettings).get()!;
    const room = required(this.db.orm.select().from(rooms).where(eq(rooms.id, this.roomId)).get(), '房间');
    const defaultWorkspace = room.autoManaged ? room.workerSettings?.defaultWorkspace ?? settings.defaultWorkspace : room.workspacePath;
    return { ...settings, ...room.workerSettings, maxConcurrency: room.maxConcurrency, defaultWorkspace,
      updatedAt: Math.max(settings.updatedAt, room.updatedAt) };
  }
  executionWorkspace(candidate?: string | null) {
    const room = required(this.db.orm.select().from(rooms).where(eq(rooms.id, this.roomId)).get(), '房间');
    const root = room.autoManaged ? workspace(this.settings().defaultWorkspace, room.workspacePath) : room.workspacePath;
    return workspace(root, candidate ?? '.');
  }
}
