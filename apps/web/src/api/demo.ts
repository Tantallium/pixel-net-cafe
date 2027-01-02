import { SystemSnapshotSchema } from '@pixel-net-cafe/protocol';
import { DEFAULT_ROOM_ID, type RoomSummary } from '@pixel-net-cafe/shared';
import type { Agent, AgentEvent, Approval, Seat, SystemSnapshot, Task } from '@pixel-net-cafe/shared';
import { applyDeltas, installSnapshot, updateRoomDirectory, useConnectionStore, useEntityStore, useEventStore, type Delta } from '../stores/domain';
import { eventDelta } from './wsClient';

const names = ['紫藤', '青羽', '琥珀', '晴岚'];
const variants = ['dragon_violet', 'dragon_emerald', 'dragon_amber', 'dragon_sky'];
const titles = ['打磨工位状态机', '验证重连与事件补齐', '整理运行配置与交接记录', '核对全场景验收清单'];
const going = ['核对换人和释放的动画边界', '运行快照与增量重放测试', '等待运行命令获得批准', '核对昼夜切换与分屏交互'];
const workspace = 'demo-workspace';
let emitSequence = 0;
let timers = new Set<ReturnType<typeof setTimeout>>();

function makeSnapshot(now: number): SystemSnapshot {
  const agents: Agent[] = ['店长', ...names].map((name, n) => {
    const manager = n === 0;
    const model = manager ? 'gemini-3-pro' : 'gpt-6.2-sol';
    const known = n !== 3 && n !== 4;
    return {
      id: manager ? 'manager' : 'worker-' + n, name, role: manager ? 'commander' : 'worker',
      provider: manager ? 'gemini' : 'codex', avatarVariant: manager ? 'commander_catgirl' : variants[n - 1],
      status: n === 3 ? 'waiting' : n === 4 ? 'idle' : 'running',
      modelMetadata: { requestedModel: n === 2 ? 'gpt-6.2-astra' : model, actualModel: known ? model : null,
        requestedReasoningEffort: 'high', actualReasoningEffort: known ? 'high' : null,
        verification: known ? 'confirmed' : n === 3 ? 'pending' : 'unknown', lastVerifiedAt: known ? now - 12_000 : null },
      currentSessionId: manager ? 'session-manager' : n < 4 ? 'session-' + n : null, currentTaskId: n > 0 && n < 4 ? 'task-' + n : null,
      createdAt: now - 900_000, updatedAt: now - 2000,
    };
  });
  const tasks: Task[] = titles.map((title, i) => ({
    id: 'task-' + (i + 1), parentTaskId: i === 1 || i === 2 ? 'task-1' : null, commanderId: 'manager',
    workerId: i < 3 ? agents[i + 1].id : null, sessionId: i < 3 ? 'session-' + (i + 1) : null,
    title, description: going[i], status: i === 2 ? 'waiting' : i === 3 ? 'queued' : 'running',
    priority: 50, worktreePath: i < 3 ? workspace : null, branchName: null, errorMessage: null,
    createdAt: now - 800_000 + i * 102_000, startedAt: i < 3 ? now - 682_000 + i * 112_000 : null, completedAt: null,
  }));
  const approval: Approval = {
    id: 'approval-1', taskId: 'task-3', agentId: 'worker-3', sessionId: 'session-3',
    category: 'system_command', title: '运行本地配置检查', reasonCode: 'LOCAL_COMMAND', summary: '在项目目录运行配置检查并读取运行设置。',
    commandOrPath: 'npm run typecheck', diffPreview: null, status: 'pending', decisionNote: null, idempotencyKey: null,
    decidedBy: null, createdAt: now - 24_000, decidedAt: null,
  };
  const pastTasks: Task[] = [
    { ...tasks[1], id: 'task-replay-check', title: '核对事件序号与快照', description: '验证断线补齐边界。',
      status: 'completed', createdAt: now - 920_000, startedAt: now - 884_000, completedAt: now - 721_000 },
    { ...tasks[0], id: 'task-layout-audit', sessionId: 'session-layout-audit', title: '核对分屏与画布尺寸',
      description: '复核总览和工位工作台的视口切换。', status: 'completed', createdAt: now - 3_600_000,
      startedAt: now - 3_597_000, completedAt: now - 3_120_000 },
  ];
  const snapshot = SystemSnapshotSchema.parse({
    latestSequence: 0, serverTime: now,
    commander: { agent: agents[0], goal: { currentGoal: '完成网吧基础架构', completedSubtasks: 2,
      totalSubtasks: 4, updatedAt: now - 150_000, history: [
        { id: 'goal-1', goal: '梳理网吧运行契约', updatedAt: now - 800_000 },
        { id: 'goal-2', goal: '完成网吧基础架构', updatedAt: now - 150_000 },
      ] } },
    agents,
    sessions: [
      ...tasks.slice(0, 3).map((t) => ({ id: t.sessionId, agentId: t.workerId, title: t.title, workspacePath: workspace,
        externalSessionId: null, status: 'active', createdAt: t.createdAt, updatedAt: now, archivedAt: null })),
      { id: 'session-manager', agentId: 'manager', title: '店长调度', workspacePath: workspace, status: 'active',
        externalSessionId: null, createdAt: now - 900_000, updatedAt: now, archivedAt: null },
      { id: 'session-layout-audit', agentId: 'worker-1', title: '分屏布局核对', workspacePath: workspace, status: 'archived',
        externalSessionId: null, createdAt: now - 3_600_000, updatedAt: now - 3_120_000, archivedAt: now - 3_100_000 },
    ],
    tasks: [...tasks, ...pastTasks], queuedTaskCount: 1,
    seats: tasks.map((t, slotIndex) => ({ id: 'seat-' + slotIndex, slotIndex, status: slotIndex < 3 ? 'active' : 'free',
      agentId: t.workerId, taskId: t.workerId ? t.id : null, updatedAt: now })),
    pendingApprovals: [approval],
    progressByTaskId: Object.fromEntries(tasks.slice(0, 3).map((t, i) => [t.id, {
      taskId: t.id, agentId: t.workerId, currentGoal: t.title,
      completed: [['梳理分配与归还流程', '接入工位变更事件'], ['实现重连快照读取', '接入事件按序去重'], ['整理运行设置字段', '汇总检查命令']][i],
      inProgress: [going[i]], blockers: i === 2 ? ['配置检查命令待审批'] : [],
      nextSteps: [['复核并发分配', '整理验收结果'], ['检查断线时的工作台', '记录测试结论'], ['检查配置输出', '提交交接记录']][i],
      updatedAt: now - 18_000 * (i + 1),
    }])),
    runtimeSettings: { workerTurnBudget: 0, workerInputTokenBudget: 0, workerRepeatLimit: 3,
      maxConcurrency: 4, defaultWorkspace: workspace, defaultWorkerModel: 'gpt-6.2-sol',
      defaultWorkerReasoningEffort: 'high', worktreeIsolationEnabled: true, serverVersion: '0.1.0', updatedAt: now },
    providerQuotas: {
      gemini: {
        provider: 'gemini', status: 'available', planLabel: 'Code Assist Standard', primaryRemainingPercent: 78,
        windows: [
          { id: 'pro', label: 'Gemini Pro', remainingPercent: 78, resetAt: now + 4 * 3_600_000, detail: '演示数据' },
          { id: 'flash', label: 'Gemini Flash', remainingPercent: 94, resetAt: now + 4 * 3_600_000, detail: '演示数据' },
        ],
        source: 'demo-preview', note: null, fetchedAt: now,
      },
      codex: {
        provider: 'codex', status: 'available', planLabel: 'Pro Lite', primaryRemainingPercent: 62,
        windows: [
          { id: '5h', label: '5 小时', remainingPercent: 82, usedPercent: 18, resetAt: now + 2 * 3_600_000, detail: null },
          { id: '7d', label: '7 天', remainingPercent: 62, usedPercent: 38, resetAt: now + 72 * 3_600_000, detail: null },
        ],
        source: 'demo-preview', note: null, fetchedAt: now,
      },
      updatedAt: now,
    },
  });
  return { ...snapshot, latestEvent: null };
}

function roomCounts({ seats, queuedTaskCount }: Pick<SystemSnapshot, 'seats' | 'queuedTaskCount'>) {
  return { activeSeats: seats.filter(seat => seat.status !== 'free').length, queuedTaskCount };
}

function emit(events: Delta[]) {
  applyDeltas(events, 0);
  if (events.some(delta => delta.kind === 'seat_change' || delta.kind === 'queue_change')) {
    const state = useEntityStore.getState();
    const counts = roomCounts(state);
    const rooms = state.rooms?.map(room => room.id === state.activeRoomId ? { ...room, ...counts } : room);
    if (rooms) updateRoomDirectory(rooms, state.codexWatcher);
  }
  useConnectionStore.setState({ lastSequence: emitSequence });
}
function activity(task: Task, type: AgentEvent['type'], payload: unknown, timestamp = Date.now()): Delta {
  return eventDelta({ id: 'preview-' + (emitSequence + 1), sequence: ++emitSequence,
    agentId: task.workerId ?? 'manager', sessionId: task.sessionId ?? '', taskId: task.id,
    source: 'codex', type, timestamp, payload });
}
const seatDelta = (seat: Seat, reason: string): Delta =>
  ({ kind: 'seat_change', sequence: ++emitSequence, seat, reason, timestamp: Date.now() });

function later(callback: () => void, duration: number) {
  const timer = setTimeout(() => { timers.delete(timer); callback(); }, duration);
  timers.add(timer);
}

export const demoGptRoom = 'room-demo-gpt';

export function startDemo(roomId: string = DEFAULT_ROOM_ID) {
  emitSequence = 0;
  const now = Date.now();
  const demo = makeSnapshot(now);
  useEventStore.setState({ byTask: {}, unassignedBySession: {}, latest: null, sceneEvents: [], dispatchPulses: [] });
  useConnectionStore.setState({ status: 'demo', lastSequence: 0, heartbeat: null });
  const owner = demo.commander.agent;
  const main: RoomSummary = { id: DEFAULT_ROOM_ID, name: '主店', provider: 'gemini', commanderId: owner.id,
    commanderSessionId: owner.currentSessionId!, workspacePath: workspace, externalThreadId: null,
    autoManaged: false, status: 'active', maxConcurrency: 4, createdAt: now, updatedAt: now,
    commanderStatus: owner.status, avatarVariant: owner.avatarVariant, modelMetadata: owner.modelMetadata,
    currentGoal: demo.commander.goal.currentGoal, ...roomCounts(demo), pendingApprovalCount: demo.pendingApprovals.length };
  const gpt: RoomSummary = { ...main, id: demoGptRoom, provider: 'codex', name: '夜班维护室', commanderId: 'demo-gpt',
    commanderSessionId: 'demo-gpt-session', externalThreadId: 'demo-night-shift', autoManaged: true,
    avatarVariant: 'commander_gpt', maxConcurrency: 2, activeSeats: 0, queuedTaskCount: 0, pendingApprovalCount: 0,
    currentGoal: '检查夜班终端日志', modelMetadata: { ...owner.modelMetadata, actualModel: 'gpt-6.2-sol', requestedModel: 'gpt-6.2-sol' } };
  demo.rooms = [main, gpt];
  demo.codexWatcher = { mode: 'auto', autoRoomPolicy: 'subagents', running: true, trackedRooms: 1, trackedWorkers: 0, lastScanAt: now, error: null };
  if (roomId === demoGptRoom) {
    const agent: Agent = { ...owner, id: gpt.commanderId, currentSessionId: gpt.commanderSessionId,
      name: 'GPT Commander', provider: gpt.provider, avatarVariant: gpt.avatarVariant, modelMetadata: gpt.modelMetadata };
    installSnapshot({ ...demo, activeRoomId: roomId, commander: { agent, goal: {
      currentGoal: gpt.currentGoal, completedSubtasks: 0, totalSubtasks: 1, updatedAt: now, history: [] } },
      agents: [agent], sessions: [{ ...demo.sessions[0], id: gpt.commanderSessionId, agentId: agent.id, title: gpt.currentGoal,
        externalSessionId: gpt.externalThreadId }], tasks: [], seats: [0, 1].map(slotIndex => ({ id: 'night-' + slotIndex,
        slotIndex, status: 'free', agentId: null, taskId: null, updatedAt: now })),
      pendingApprovals: [], queuedTaskCount: 0, progressByTaskId: {}, runtimeSettings: { ...demo.runtimeSettings, maxConcurrency: 2 } });
    useConnectionStore.setState({ status: 'demo' });
    emit([eventDelta({ id: 'night-log', roomId, sequence: ++emitSequence, sessionId: gpt.commanderSessionId,
      agentId: agent.id, taskId: null, source: 'codex', type: 'tool_start', timestamp: now,
      payload: { name: '读取终端日志', id: 'night-scan' } })]);
    return () => {};
  }
  demo.activeRoomId = DEFAULT_ROOM_ID;
  installSnapshot(demo);
  useConnectionStore.setState({ status: 'demo' });
  const source = demo.pendingApprovals[0];
  useEntityStore.setState({ queuedTaskIds: ['task-4'], approvalReceipts: [{
    ...source, id: 'receipt-workspace', agentId: 'worker-1', taskId: 'task-1', category: 'outside_workspace',
    title: '读取共享构建配置', status: 'rejected', decidedBy: 'owner', decidedAt: now - 670_000,
  }, {
    ...source, id: 'receipt-test', agentId: 'worker-2', taskId: 'task-2',
    title: '运行回归检查', status: 'approved', decidedBy: 'owner', decidedAt: now - 388_000,
  }] });
  emit([eventDelta({ id: 'preview-' + (emitSequence + 1), sequence: ++emitSequence,
    agentId: 'manager', sessionId: 'session-manager', taskId: null, source: 'gemini',
    type: 'message', timestamp: now - 150_000,
    payload: { text: '已安排三项工作。先核对席位的分配与释放，再完成重连测试和配置检查。' },
  })]);
  emit(demo.tasks.slice(4).flatMap((task) => [
    activity(task, 'message', { text: '开始核对工作台与画布的尺寸变化。' }, task.createdAt),
    activity(task, 'tool_start', { name: 'command_execution', command: 'npm --workspace @pixel-net-cafe/web run test' }, task.startedAt!),
    activity(task, 'tool_end', { name: 'command_execution', command: 'npm --workspace @pixel-net-cafe/web run test',
      aggregated_output: 'Test Files  4 passed\nTests  12 passed', exit_code: 0 }, task.completedAt!),
  ]));
  emit(demo.tasks.slice(0, 3).flatMap((task, i) => [
    activity(task, 'message', { text: '已梳理任务目标与交付范围' }, now - 302_000 + i * 30_000),
    activity(task, 'tool_start', { id: 'check-' + i, name: 'command_execution', command: 'npm --workspace @pixel-net-cafe/web run typecheck',
      arguments: ['--workspace', '@pixel-net-cafe/web', 'run', 'typecheck'] }, now - 112_500 + i * 22_000),
    activity(task, 'tool_end', { id: 'check-' + i, name: 'command_execution', command: 'npm --workspace @pixel-net-cafe/web run typecheck',
      aggregated_output: '> tsc --noEmit\n', exit_code: 0 }, now - 108_000 + i * 22_000),
    activity(task, 'file_change', { path: 'src/seats/lifecycle.ts' }, now - 85_000 + i * 22_000),
    activity(task, 'file_change', { path: 'src/seats/lifecycle.test.ts' }, now - 78_000 + i * 22_000),
    activity(task, i === 2 ? 'approval' : 'progress', i === 2
      ? { approval: demo.pendingApprovals[0], text: '配置检查命令待审批' }
      : demo.progressByTaskId[task.id], now - 18_000),
  ]));
  let cursor = 0;
  const timer = setInterval(() => {
    const tasks = useEntityStore.getState().tasks.filter((task) => task.status === 'running');
    if (!tasks.length) return;
    const task = tasks[cursor % tasks.length];
    const notes = [
      ['tool_start', '开始检查当前步骤'],
      ['file_change', '更新实现与检查记录'],
      ['tool_end', '完成一轮本地检查'],
      ['message', '已记录本轮检查结果'],
    ] as const;
    const [kind, text] = notes[cursor++ % notes.length];
    emit([activity(task, kind, { text })]);
  }, 4800);
  return () => { clearInterval(timer); timers.forEach(clearTimeout); timers = new Set(); };
}

export function toggleDemoSeat() {
  if (useConnectionStore.getState().status !== 'demo') return;
  const s = useEntityStore.getState();
  const seat = s.seats.find((item) => item.slotIndex === 3);
  const task = s.tasks.find((item) => item.id === (seat?.taskId ?? 'task-4'));
  const agent = s.agents.find((item) => item.id === 'worker-4');
  if (!seat || !task || !agent || seat.status === 'allocated') return;
  const now = Date.now();
  if (seat.status === 'free' || seat.status === 'releasing') {
    const sessionId = 'session-4';
    const active = { ...task, id: task.completedAt === null ? task.id : 'task-4-' + (emitSequence + 1),
      workerId: agent.id, sessionId, startedAt: now, completedAt: null, status: 'starting' as const };
    const member = { ...agent, currentTaskId: active.id, currentSessionId: sessionId, status: 'starting' as const };
    const allocated = { ...seat, agentId: agent.id, taskId: active.id, status: 'allocated' as const, updatedAt: now };
    emit([
      activity(active, 'status_change', { task: active, agent: member, session: { id: sessionId, agentId: member.id, title: task.title,
        workspacePath: workspace, externalSessionId: null, status: 'active', createdAt: now, updatedAt: now, archivedAt: null } }),
      seatDelta(allocated, 'dispatch_task'),
      { kind: 'queue_change', sequence: ++emitSequence, queuedTaskCount: 0, queuedTaskIds: [], timestamp: now },
    ]);
    later(() => {
      const running = { ...active, status: 'running' as const };
      emit([activity(running, 'status_change', { task: running, agent: { ...member, status: 'running' }, text: '演示任务已开始' }),
        seatDelta({ ...allocated, status: 'active', updatedAt: Date.now() }, 'active'),
        activity(running, 'progress', { taskId: active.id, agentId: member.id, currentGoal: task.title,
          completed: ['加载演示任务'], inProgress: [going[3]], blockers: [], nextSteps: ['整理检查结论'], updatedAt: Date.now() })]);
    }, seat.status === 'releasing' ? 300 : 600);
  } else {
    const released = { ...task, status: 'completed' as const, completedAt: now };
    emit([activity(released, 'status_change', { task: released, agent: { ...agent, status: 'idle', currentTaskId: null }, text: '席位四已完成演示任务' }),
      seatDelta({ ...seat, status: 'releasing', updatedAt: now }, 'completed')]);
    later(() => {
      const latest = useEntityStore.getState().seats.find((item) => item.id === seat.id);
      if (latest?.status !== 'releasing' || latest.updatedAt !== now) return;
      emit([seatDelta({ ...seat, status: 'free', agentId: null, taskId: null, updatedAt: Date.now() }, 'free')]);
    }, 650);
  }
}
