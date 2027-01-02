import { randomUUID } from 'node:crypto';
import { and, commanderGoals, desc, eq, progressReports, sql, tasks, type CafeDatabase } from '@pixel-net-cafe/database';
import { UpdateCommanderGoalRequestSchema } from '@pixel-net-cafe/protocol';
import { DEFAULT_ROOM_ID, type CodexWatcherStatus, type CommanderGoalState, type RoomSummary, type SystemSnapshot } from '@pixel-net-cafe/shared';
import type { z } from 'zod';
import { AgentManager } from '../agents/index.js';
import { ApprovalService } from '../approvals/index.js';
import { EventEngine } from '../events/index.js';
import { ApiError } from '../errors.js';
import type { QuotaService } from '../quotas/index.js';
import { redact, redactText } from '../security/redact.js';
import { SeatManager } from '../seats/index.js';
import { TaskStore } from '../tasks/store.js';

// In older databases the watcher wrote 0/1 or 1/1 and a summary-only event.
// The goal endpoint wrote the full history, even when updating the same goal.
export const legacyObservedCounts = `g.root_turn_outcome is not null and g.total_subtasks is 1
  and g.completed_subtasks is (g.root_turn_outcome='completed') and coalesce((
    select json_extract(e.payload,'$.goal.history') is null and json_extract(e.payload,'$.source') is null
    from events e where e.room_id=g.room_id and e.type='plan_update'
      and json_extract(e.payload,'$.goal.updatedAt')=g.updated_at and json_extract(e.payload,'$.goal.currentGoal')=g.goal
    order by e.sequence desc limit 1),0)`;

export class SnapshotService {
  constructor(private db: CafeDatabase, private events: EventEngine, private agents: AgentManager,
    private store: TaskStore, private seats: SeatManager, private approvals: ApprovalService, private quotas: QuotaService,
    private directory: () => { rooms: RoomSummary[]; codexWatcher?: CodexWatcherStatus }) {}
  goal(): CommanderGoalState {
    const history = this.db.orm.select({ id: commanderGoals.id, goal: commanderGoals.goal, updatedAt: commanderGoals.updatedAt })
      .from(commanderGoals).where(eq(commanderGoals.roomId, this.store.roomId)).orderBy(desc(sql`rowid`)).all();
    return { ...this.goalSummary(), history: history.map(row => ({ ...row, goal: redactText(row.goal) })) };
  }
  goalSummary() {
    const current = this.store.latestGoal();
    if (current?.archivedAt != null) return { currentGoal: '', completedSubtasks: 0, totalSubtasks: 0, updatedAt: current.archivedAt };
    const counts = this.store.goalProgress(current?.id ?? null);
    const standalone = !!current?.rootTurnOutcome && counts.total === 0;
    const completed = current?.completedSubtasks ?? (standalone ? Number(current.rootTurnOutcome === 'completed') : counts.completed);
    const total = current?.totalSubtasks ?? (standalone ? 1 : counts.total);
    return { currentGoal: redactText(current?.goal ?? ''), completedSubtasks: completed,
      ...(current?.rootTurnOutcome != null && { rootTurnOutcome: current.rootTurnOutcome }),
      totalSubtasks: Math.max(completed, total), updatedAt: Math.max(current?.updatedAt ?? 0, counts.updatedAt) };
  }
  setGoal(input: z.infer<typeof UpdateCommanderGoalRequestSchema>, announce = true, source?: 'owner' | 'codex-watch') {
    return this.events.atomic(() => {
      const current = this.store.latestGoal();
      if (input.completedSubtasks !== undefined && input.totalSubtasks !== undefined && input.completedSubtasks > input.totalSubtasks)
        throw new ApiError(400, 'VALIDATION_ERROR', '已完成数超过子任务总数');
      const next = { ...input, goal: redactText(input.goal), updatedAt: Date.now() };
      if (current && current.archivedAt == null && redactText(current.goal) === next.goal) {
        this.db.orm.update(commanderGoals).set(next).where(eq(commanderGoals.id, current.id)).run();
      } else this.db.orm.insert(commanderGoals).values({ ...next, roomId: this.store.roomId, id: randomUUID() }).run();
      const goal = this.goal();
      if (announce) this.events.append({ type: 'plan_update', payload: { goal, ...(source && { source }) } });
      return goal;
    });
  }
  taskGoal(title: string, preferred?: string | null) {
    if (preferred === null && this.store.roomId !== DEFAULT_ROOM_ID) return preferred;
    if (preferred != null && !this.db.orm.select({ archivedAt: commanderGoals.archivedAt })
      .from(commanderGoals).where(eq(commanderGoals.id, preferred)).get()?.archivedAt) return preferred;
    const current = this.store.latestGoal();
    if (current && current.archivedAt == null) return current.id;
    if (this.store.roomId !== DEFAULT_ROOM_ID) return preferred;
    return this.setGoal({ goal: title.slice(0, 500) }, false).history[0].id;
  }
  observedProgress(done: boolean, hasWorkers = false, rootTurnOutcome?: CommanderGoalState['rootTurnOutcome']) {
    return this.events.atomic(() => this.updateObservedProgress(done, hasWorkers, rootTurnOutcome));
  }
  private updateObservedProgress(done: boolean, hasWorkers: boolean, rootTurnOutcome: CommanderGoalState['rootTurnOutcome']) {
    const current = this.store.latestGoal();
    if (!current || current.archivedAt != null) return;
    // Old watchers recorded standalone counts alongside a summary-only progress event.
    const legacy = current.totalSubtasks === 1 && !!this.db.sqlite.prepare(
      'select 1 from commander_goals g where g.id=? and '+legacyObservedCounts).get(current.id);
    if (!legacy && (rootTurnOutcome === undefined || current.rootTurnOutcome === rootTurnOutcome)) return;
    this.db.orm.update(commanderGoals).set({ ...(legacy && { completedSubtasks: null, totalSubtasks: null }), rootTurnOutcome, updatedAt: Date.now() })
      .where(eq(commanderGoals.id, current.id)).run();
    this.events.append({ type: 'plan_update', payload: { goal: this.goalSummary(), source: 'codex-watch' } });
  }
  read(lastSequence?: number): SystemSnapshot {
    return this.db.sqlite.transaction(() => {
      const latestEvent = this.events.latestEvent();
      const latestSequence = latestEvent?.sequence ?? 0;
      const changedAfter = lastSequence !== undefined && lastSequence < latestSequence ? lastSequence : undefined;
      const visibleTasks = this.store.list(true, changedAfter);
      const reports = this.db.orm.select().from(progressReports).innerJoin(tasks, eq(progressReports.taskId, tasks.id))
        .where(and(eq(tasks.roomId, this.store.roomId), sql`${tasks.status} in ('starting','running','waiting')`)).all();
      return redact({ activeRoomId: this.store.roomId, ...this.directory(), latestSequence, latestEvent, serverTime: Date.now(),
        commander: { agent: this.agents.get(this.events.room.commanderId), goal: this.goal() },
        agents: this.agents.list().filter(agent => agent.status !== 'offline'),
        sessions: this.store.visibleSessions(changedAfter),
        tasks: visibleTasks, queuedTaskCount: visibleTasks.filter(t => t.status === 'queued').length,
        seats: this.seats.list(), pendingApprovals: this.approvals.list(true),
        progressByTaskId: Object.fromEntries(reports.map(r => [r.progress_reports.taskId, r.progress_reports])),
        runtimeSettings: this.store.settings(), providerQuotas: this.quotas.read() } satisfies SystemSnapshot) as SystemSnapshot;
    })();
  }
}
