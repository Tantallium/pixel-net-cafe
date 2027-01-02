import { create } from 'zustand';
import { AgentSchema, ApprovalSchema, CommanderGoalStateSchema, ProgressReportSchema, RuntimeSettingsSchema, SessionSchema, TaskSchema, ModelMetadataSchema } from '@pixel-net-cafe/protocol';
import { DEFAULT_ROOM_ID } from '@pixel-net-cafe/shared';
import type { AgentEvent, Approval, ProviderQuotasState, RuntimeSettings, SystemSnapshot, Task } from '@pixel-net-cafe/shared';
import { isTerminalTask, mergeRecords, preferTask } from './records';
export { isTerminalTask } from './records';

export const useConnectionStore = create<{
  status: 'connecting' | 'connected' | 'reconnecting' | 'offline' | 'demo';
  lastSequence: number;
  heartbeat: number | null;
}>(() => ({ status: 'offline', lastSequence: 0, heartbeat: null }));

type Entities = Omit<SystemSnapshot, 'latestSequence' | 'latestEvent' | 'serverTime' | 'commander' | 'runtimeSettings' | 'providerQuotas'> & {
  commander: SystemSnapshot['commander'] | null;
  runtimeSettings: RuntimeSettings | null;
  providerQuotas: ProviderQuotasState | null;
  hasSnapshot: boolean;
  snapshotRevision: number;
  roomsRevision: number;
  historyRevision: number;
  approvalReceipts: Approval[];
  queuedTaskIds: string[] | null;
};
export const useEntityStore = create<Entities>(() => ({
  activeRoomId: DEFAULT_ROOM_ID, rooms: [], codexWatcher: undefined,
  commander: null, agents: [], sessions: [], tasks: [], queuedTaskCount: 0,
  seats: [], pendingApprovals: [], progressByTaskId: {}, runtimeSettings: null, providerQuotas: null,
  hasSnapshot: false, snapshotRevision: 0, roomsRevision: 0, historyRevision: 0, approvalReceipts: [], queuedTaskIds: null,
}));

export function isCommanderGoalComplete({ commander, tasks, queuedTaskCount, pendingApprovals }:
  Pick<Entities, 'commander' | 'tasks' | 'queuedTaskCount' | 'pendingApprovals'>) {
  if (!commander || commander.agent.status !== 'idle') return false;
  const { rootTurnOutcome } = commander.goal;
  if (rootTurnOutcome === 'running' || rootTurnOutcome === 'aborted' || rootTurnOutcome === 'failed') return false;
  const { currentGoal, totalSubtasks, completedSubtasks } = commander.goal;
  return Boolean(currentGoal) && totalSubtasks > 0 && completedSubtasks === totalSubtasks
    && !queuedTaskCount && !pendingApprovals.length && tasks.every(isTerminalTask);
}

export function installSnapshot({ latestSequence, latestEvent, serverTime: _, ...snapshot }: SystemSnapshot, keepHistory = false) {
  const room = snapshot.activeRoomId ?? DEFAULT_ROOM_ID;
  if (useEntityStore.getState().activeRoomId !== room) {
    resetLiveState();
    keepHistory = false;
  }
  useEntityStore.setState((s) => {
    const tasks = keepHistory
      ? mergeRecords(s.tasks.filter(isTerminalTask), snapshot.tasks, preferTask)
      : snapshot.tasks;
    const sessions = keepHistory
      ? mergeRecords(s.sessions.filter(session => session.status !== 'active'), snapshot.sessions)
      : snapshot.sessions;
    return { ...snapshot, activeRoomId: room, rooms: snapshot.rooms ?? [], roomsRevision: s.roomsRevision + 1,
      tasks, sessions, hasSnapshot: true, approvalReceipts: [], queuedTaskIds: null, snapshotRevision: s.snapshotRevision + 1 };
  });
  useEventStore.setState((s) => ({
    latest: latestEvent === undefined || (s.latest && s.latest.sequence > (latestEvent?.sequence ?? latestSequence)) ? s.latest : latestEvent,
    sceneEvents: [], dispatchPulses: [],
  }));
}

export function updateRoomDirectory(rooms: NonNullable<SystemSnapshot['rooms']>, codexWatcher: SystemSnapshot['codexWatcher'], expectedRevision?: number) {
  useEntityStore.setState(s => {
    if (expectedRevision !== undefined && s.roomsRevision !== expectedRevision) return s;
    return { rooms, codexWatcher, roomsRevision: s.roomsRevision + 1 };
  });
}

export function updateQuotas(providerQuotas: ProviderQuotasState) {
  useEntityStore.setState({ providerQuotas });
}

export function resetLiveState() {
  useConnectionStore.setState({ status: 'offline', lastSequence: 0, heartbeat: null });
  useEntityStore.setState((s) => ({
    activeRoomId: DEFAULT_ROOM_ID, rooms: [], roomsRevision: s.roomsRevision + 1, codexWatcher: undefined,
    commander: null, agents: [], sessions: [], tasks: [], queuedTaskCount: 0,
    seats: [], pendingApprovals: [], progressByTaskId: {}, runtimeSettings: null, providerQuotas: null,
    hasSnapshot: false, approvalReceipts: [], queuedTaskIds: null, snapshotRevision: s.snapshotRevision + 1,
  }));
  useEventStore.setState({ byTask: {}, unassignedBySession: {}, latest: null, sceneEvents: [], dispatchPulses: [] });
}

const limit = 2000;
export interface DispatchPulse { slotIndex: number; taskId: string }
export const useEventStore = create<{
  byTask: Record<string, readonly AgentEvent[]>;
  latest: AgentEvent | null;
  sceneEvents: readonly AgentEvent[];
  dispatchPulses: readonly DispatchPulse[];
  unassignedBySession: Record<string, readonly AgentEvent[]>;
}>(() => ({ byTask: {}, latest: null, sceneEvents: [], dispatchPulses: [], unassignedBySession: {} }));

const insert = <T extends { id: string }>(items: T[], item: T, prefer = (_: T, incoming: T) => incoming) => {
  const i = items.findIndex(({ id }) => id === item.id);
  return i < 0 ? [...items, item] : items.map((old, j) => i === j ? prefer(old, item) : old);
};

export function recordTask(task: Task) {
  useEntityStore.setState((s) => ({
    tasks: insert(s.tasks, task, (previous, incoming) => isTerminalTask(incoming) ? incoming : previous),
  }));
}

export function recordApproval(approval: Approval) {
  useEntityStore.setState((s) => ({
    pendingApprovals: s.pendingApprovals.filter((a) => a.id !== approval.id),
    approvalReceipts: insert(s.approvalReceipts, approval),
  }));
}

export type Delta =
  | { kind: 'event'; sequence: number; event: AgentEvent }
  | Extract<import('@pixel-net-cafe/shared').WsServerFrame, { kind: 'seat_change' | 'queue_change' }>;

export function applyDeltas(batch: Delta[], snapshotSequence: number) {
  const liveEvents: AgentEvent[] = [];
  const events: AgentEvent[] = [];
  const dispatchPulses: DispatchPulse[] = [];
  useEntityStore.setState((initial) => {
    let state = initial;
    for (const delta of batch) {
      const room = delta.event?.roomId;
      if (room && room !== initial.activeRoomId) continue;
      const live = delta.sequence > snapshotSequence;
      if (delta.kind === 'event') {
        const { event } = delta;
        events.push(event);
        if (!live) continue;
        liveEvents.push(event);
        const p = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {};
        if (event.type === 'progress') {
          const progress = ProgressReportSchema.safeParse(p.progress ?? p.report ?? p);
          if (progress.success) state = { ...state, progressByTaskId: { ...state.progressByTaskId, [progress.data.taskId]: progress.data } };
        }
        if (event.type === 'plan_update') {
          const goal = CommanderGoalStateSchema.partial({ history: true }).safeParse(p.goal);
          if (goal.success && state.commander) state = { ...state, commander: { ...state.commander, goal: { ...goal.data, history: goal.data.history ?? state.commander.goal.history } } };
          if (Array.isArray(p.archivedTaskIds) && typeof p.archivedAt === 'number') {
            const archivedIds = new Set(p.archivedTaskIds);
            const archivedAt = p.archivedAt;
            state = { ...state, tasks: state.tasks.map(task => archivedIds.has(task.id) ? { ...task, archivedAt } : task),
              historyRevision: initial.historyRevision + 1 };
          }
        }
        if (event.type === 'status_change' || event.type === 'model_change' || event.type === 'approval' || event.type === 'error') {
          const agent = AgentSchema.safeParse(p.agent);
          const session = SessionSchema.safeParse(p.session);
          const task = TaskSchema.safeParse(p.task);
          const approval = ApprovalSchema.safeParse(p.approval ?? p);
          const model = ModelMetadataSchema.safeParse(p.modelMetadata ?? p);
          if (agent.success) state = {
            ...state, agents: insert(state.agents, agent.data),
            commander: state.commander?.agent.id === agent.data.id ? { ...state.commander, agent: agent.data } : state.commander,
          };
          if (session.success) state = { ...state, sessions: insert(state.sessions, session.data) };
          if (task.success) state = { ...state, tasks: insert(state.tasks, task.data, preferTask) };
          if ((task.success && isTerminalTask(task.data)) || (session.success && session.data.status !== 'active'))
            state = { ...state, historyRevision: initial.historyRevision + 1 };
          if (approval.success) {
            const { data } = approval;
            if (data.status !== 'pending') state = {
              ...state, pendingApprovals: state.pendingApprovals.filter((a) => a.id !== data.id),
              approvalReceipts: insert(state.approvalReceipts, data),
            };
            else if (!state.approvalReceipts.some((a) => a.id === data.id)) state = {
              ...state, pendingApprovals: insert(state.pendingApprovals, data),
            };
          }
          if (model.success) {
            const update = (a: SystemSnapshot['agents'][number]) => a.id === event.agentId ? { ...a, modelMetadata: model.data } : a;
            state = { ...state, agents: state.agents.map(update), commander: state.commander && { ...state.commander, agent: update(state.commander.agent) } };
          }
          if (event.type === 'status_change' && p.runtimeSettings) {
            const settings = RuntimeSettingsSchema.safeParse(p.runtimeSettings);
            if (settings.success) state = { ...state, runtimeSettings: settings.data };
          }
        }
      } else if (live && delta.kind === 'seat_change') {
        const { id, slotIndex, taskId, status } = delta.seat;
        const previous = state.seats.find((seat) => seat.id === id);
        if (delta.reason !== 'removed' && taskId && taskId !== previous?.taskId && (status === 'allocated' || status === 'active'))
          dispatchPulses.push({ slotIndex, taskId });
        state = { ...state, seats: delta.reason === 'removed' ? state.seats.filter((seat) => seat.id !== delta.seat.id) : insert(state.seats, delta.seat) };
      } else if (live && delta.kind === 'queue_change') {
        state = { ...state, queuedTaskCount: delta.queuedTaskCount,
          queuedTaskIds: delta.queuedTaskIds.length === delta.queuedTaskCount ? delta.queuedTaskIds : null };
      }
      if (delta.kind !== 'event' && delta.event) {
        events.push(delta.event);
        if (live) liveEvents.push(delta.event);
      }
    }
    return state;
  });
  if (batch.length) useEventStore.setState((state) => {
    const byTask = { ...state.byTask };
    const unassignedBySession = { ...state.unassignedBySession };
    const additions = new Map<string, AgentEvent[]>();
    for (const event of events) {
      const key = event.taskId ? 't:' + event.taskId : 's:' + event.sessionId;
      const group = additions.get(key);
      if (group) group.push(event);
      else additions.set(key, [event]);
    }
    for (const [key, group] of additions) {
      const target = key.startsWith('t:') ? byTask : unassignedBySession;
      const id = key.slice(2);
      const existing = target[id] ?? [];
      if (!existing.length || existing[existing.length - 1].sequence < group[0].sequence) {
        target[id] = [...existing, ...group].slice(-limit);
      } else {
        const unique = new Map([...existing, ...group].map((event) => [event.sequence, event]));
        target[id] = [...unique.values()].sort((a, b) => a.sequence - b.sequence).slice(-limit);
      }
    }
    const latest = liveEvents.at(-1);
    return {
      byTask, unassignedBySession, latest: latest && latest.sequence > (state.latest?.sequence ?? 0) ? latest : state.latest,
      sceneEvents: liveEvents.filter((e) => ['tool_start', 'tool_end', 'file_change', 'approval', 'error'].includes(e.type)),
      dispatchPulses,
    };
  });
}
