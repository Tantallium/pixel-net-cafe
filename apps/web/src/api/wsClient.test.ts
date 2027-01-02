import { afterEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_ROOM_ID, type Agent, type AgentEvent, type RoomSummary, type Seat, type Session, type SystemSnapshot, type Task, type WsServerFrame } from '@pixel-net-cafe/shared';
import { client, saveAccessToken } from './client';
import { installSnapshot, recordTask, resetLiveState, useConnectionStore, useEntityStore, useEventStore } from '../stores/domain';
import { mergeRecords, preferTask, preferUpdated } from '../stores/records';
import { TasksPage } from '../pages/TasksPage';
import { HistoryPage } from '../pages/HistoryPage';
import { roomKey, useRoomSelection } from '../stores/roomSelection';
import { selectRoom, useUiStore } from '../stores/ui';
import { BottomEventTicker, TopStatusBar } from '../components/Status';
import { QuotaLowBanner, QuotaPopover } from '../components/QuotaStatus';
import { CommanderWorkbench } from '../components/workbench/CommanderWorkbench';
import { WorkerWorkbench } from '../components/workbench/WorkerWorkbench';
import { RoomBar, scanRoomDirectory } from '../components/RoomBar';
import { CompactRosterFallback } from '../components/Overview';
import { CafeScene } from '../scenes/CafeScene';
import { SeatController } from '../scenes/SeatController';
import { bindScene } from '../scenes/SceneSyncBridge';
import { seatPosition } from '../scenes/iso';
import { startDemo, toggleDemoSeat } from './demo';
import { startSocket } from './wsClient';

vi.mock('phaser', () => ({ default: {
  Scene: class {}, BlendModes: { ADD: 1 }, Scenes: { Events: { SHUTDOWN: 'shutdown' } }, Core: { Events: { DESTROY: 'destroy' } },
} }));
vi.mock('../scenes/assets/register', () => ({ registerArt: vi.fn() }));
vi.mock('../scenes/assets/characters', async (importOriginal) => ({
  ...await importOriginal<typeof import('../scenes/assets/characters')>(),
  portrait: () => 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
}));

vi.mock('../stores/domain', async (importOriginal) => {
  const domain = await importOriginal<typeof import('../stores/domain')>();
  // Render the status bar against the current client state in the Node test environment.
  const current = <State>(store: { getState: () => State }) =>
    Object.assign(<Slice>(select: (state: State) => Slice) => select(store.getState()), store);
  return { ...domain, useConnectionStore: current(domain.useConnectionStore), useEntityStore: current(domain.useEntityStore),
    useEventStore: current(domain.useEventStore) };
});

vi.mock('../stores/ui', async (importOriginal) => {
  const ui = await importOriginal<typeof import('../stores/ui')>();
  const current = <State>(store: { getState: () => State }) =>
    Object.assign(<Slice>(select: (state: State) => Slice) => select(store.getState()), store);
  return { ...ui, useUiStore: current(ui.useUiStore) };
});

class Socket {
  static OPEN = 1;
  static CLOSED = 3;
  static sockets: Socket[] = [];
  readyState = Socket.OPEN;
  onmessage: ((message: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  sent: string[] = [];
  constructor(readonly url: URL) { Socket.sockets.push(this); }
  send(data: string) { this.sent.push(data); }
  close(code = 1000) { this.readyState = 3; this.onclose?.({ code }); }
  frame(frame: WsServerFrame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}

const snapshot: SystemSnapshot = {
  latestSequence: 1, serverTime: 1,
  commander: {
    agent: { id: 'm', name: '店长', role: 'commander', provider: 'gemini', status: 'idle', avatarVariant: 'commander_catgirl',
      currentSessionId: null, currentTaskId: null, createdAt: 0, updatedAt: 0,
      modelMetadata: { requestedModel: null, actualModel: null, requestedReasoningEffort: null, actualReasoningEffort: null,
        verification: 'unknown', lastVerifiedAt: null } },
    goal: { currentGoal: '当前目标', completedSubtasks: 0, totalSubtasks: 1, updatedAt: 0, history: [] },
  },
  agents: [], sessions: [], tasks: [], queuedTaskCount: 0, seats: [], pendingApprovals: [], progressByTaskId: {},
  runtimeSettings: { workerTurnBudget: 0, workerInputTokenBudget: 0, workerRepeatLimit: 3,
      maxConcurrency: 4, defaultWorkspace: 'c:/project', serverVersion: '0.1.0', defaultWorkerModel: 'model',
    defaultWorkerReasoningEffort: 'high', worktreeIsolationEnabled: false, updatedAt: 0 },
  providerQuotas: {
    gemini: { provider: 'gemini', status: 'unavailable', planLabel: null, primaryRemainingPercent: null,
      windows: [], source: null, note: '等待首次额度查询', fetchedAt: null },
    codex: { provider: 'codex', status: 'available', planLabel: 'Pro Lite', primaryRemainingPercent: 58,
      windows: [{ id: '7d', label: '7 天', remainingPercent: 58, usedPercent: 42, resetAt: 1_900_000_000_000, detail: null }],
      source: 'codex-app-server', note: null, fetchedAt: 1000 },
    updatedAt: 1000,
  },
};

const task: Task = {
  id: 'task', parentTaskId: null, commanderId: 'm', workerId: 'a', sessionId: 's', title: '测试任务', description: '',
  status: 'running', priority: 50, worktreePath: null, branchName: null, errorMessage: null,
  createdAt: 0, startedAt: 1, completedAt: null,
};
const mainRoom: RoomSummary = {
  id: DEFAULT_ROOM_ID, name: '主店', provider: 'gemini', commanderId: 'm', commanderSessionId: 'ms',
  workspacePath: 'c:/project', externalThreadId: null, autoManaged: false, status: 'active', maxConcurrency: 4,
  createdAt: 0, updatedAt: 0, commanderStatus: 'idle', avatarVariant: 'commander_catgirl',
  modelMetadata: snapshot.commander.agent.modelMetadata, currentGoal: '', activeSeats: 0, queuedTaskCount: 0, pendingApprovalCount: 0,
};
const secondRoom = { ...mainRoom, id: 'room-b', name: '夜班' };
const occupiedSeat: Seat = { id: 'seat-0', slotIndex: 0, status: 'active', agentId: 'a', taskId: task.id, updatedAt: 0 };
const event = (sequence: number): AgentEvent => ({
  id: String(sequence), sequence, agentId: 'a', sessionId: 's', taskId: 'task', source: 'codex',
  type: 'message', timestamp: sequence, payload: {},
});
const topbar = () => renderToStaticMarkup(createElement(TopStatusBar, { onDemo: () => {}, onExitDemo: () => {} }));
const reconnectText = '<span>正在重新连接本地服务，等待数据同步。</span>';

function storageForReload() {
  const values = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  return {
    values,
    reload: () => {
      const saved = [...values];
      useEntityStore.setState(useEntityStore.getInitialState());
      useUiStore.setState(useUiStore.getInitialState());
      for (const [key, value] of saved) values.set(key, value);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  useUiStore.setState(useUiStore.getInitialState());
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Socket.sockets = [];
  useRoomSelection.setState(useRoomSelection.getInitialState());
  useConnectionStore.setState(useConnectionStore.getInitialState());
  useEntityStore.setState(useEntityStore.getInitialState());
  useEventStore.setState(useEventStore.getInitialState());
});

it('切换房间保存选择并丢弃旧套接字及已入队的增量，重连使用本房间游标', () => {
  vi.useFakeTimers();
  const storage = storageForReload();
  vi.stubGlobal('location', new URL('http://localhost/'));
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('WebSocket', Socket);
  const stopFirst = startSocket();
  const first = Socket.sockets[0];
  expect(first.url.searchParams.get('roomId')).toBe(DEFAULT_ROOM_ID);
  expect(first.url.searchParams.get('rooms')).toBe('1');
  first.frame({ kind:'snapshot',data:{...snapshot, seats:[occupiedSeat], tasks:[task]} });
  useUiStore.getState().select(0);
  first.frame({ kind:'event',data:event(80) });
  selectRoom('room-b');
  expect(storage.values.get(roomKey)).toBe('room-b');
  expect(useUiStore.getState().selected).toBeNull();
  expect(useEntityStore.getState().tasks).toEqual([]);
  const stopSecond = startSocket('room-b');
  try {
    const second = Socket.sockets[1];
    expect(second.url.searchParams.get('roomId')).toBe('room-b');
    expect(second.url.searchParams.get('rooms')).toBe('1');
    expect(second.url.searchParams.has('lastSequence')).toBe(false);
    second.frame({ kind:'snapshot',data:{...snapshot, activeRoomId:'room-b', latestSequence:4} });
    first.frame({ kind:'event',data:event(81) });
    vi.advanceTimersByTime(110);
    expect(useConnectionStore.getState().lastSequence).toBe(4);
    expect(useEventStore.getState().byTask).toEqual({});
    window.dispatchEvent(new Event('online'));
    expect(Socket.sockets[2].url.searchParams.get('roomId')).toBe('room-b');
    expect(Socket.sockets[2].url.searchParams.get('lastSequence')).toBe('4');
    expect(Socket.sockets[2].url.searchParams.get('rooms')).toBe('1');
  } finally { stopFirst(); stopSecond(); }
});

it.each([4001, 1006])('订阅房间归档后收到关闭码 %s 时切回主店', async code => {
  vi.stubGlobal('location', new URL('http://localhost/'));
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('WebSocket', Socket);
  selectRoom(secondRoom.id);
  const lookup = vi.spyOn(client, 'rooms').mockResolvedValue([mainRoom]);
  const stop = startSocket(secondRoom.id);
  try {
    Socket.sockets[0].frame({ kind: 'snapshot', data: { ...snapshot, activeRoomId: secondRoom.id, rooms: [mainRoom, secondRoom] } });
    Socket.sockets[0].close(code);
    expect(lookup).toHaveBeenCalledTimes(code === 4001 ? 0 : 1);
    await Promise.resolve();
    expect(useRoomSelection.getState().id).toBe(DEFAULT_ROOM_ID);
  } finally { stop(); }
});

it.each(['rooms_update', 'snapshot', 'switch', 'no-change', 'policy'] as const)('扫描期间 %s 到达时按目录版本接收 HTTP 响应', async change => {
  vi.stubGlobal('location', new URL('http://localhost/'));
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('WebSocket', Socket);
  const oldRooms = [mainRoom, secondRoom];
  const watcher = { mode: 'auto' as const, autoRoomPolicy: 'subagents' as const, running: true, trackedRooms: 0, trackedWorkers: 0, lastScanAt: 1, error: null };
  vi.spyOn(client, 'scan').mockResolvedValue(watcher);
  const changePolicy = vi.spyOn(client, 'updateWatcherPolicy').mockResolvedValue({ ...watcher, autoRoomPolicy: 'all' });
  let respond!: (rooms: RoomSummary[]) => void;
  const lookup = vi.spyOn(client, 'rooms').mockImplementation(() => new Promise(resolve => { respond = resolve; }));
  const stop = startSocket();
  try {
    const socket = Socket.sockets[0];
    socket.frame({ kind: 'snapshot', data: { ...snapshot, rooms: oldRooms } });
    const scanning = scanRoomDirectory(change === 'policy' ? 'all' : undefined);
    if (change === 'policy') expect(changePolicy).toHaveBeenCalledWith('all');
    await Promise.resolve();
    expect(lookup).toHaveBeenCalledOnce();
    const newWatcher = { ...watcher, lastScanAt: 2 };
    if (change === 'rooms_update' || change === 'policy') socket.frame({ kind: 'rooms_update', rooms: [mainRoom], codexWatcher: newWatcher });
    if (change === 'snapshot') socket.frame({ kind: 'snapshot', data: { ...snapshot, rooms: [mainRoom], codexWatcher: newWatcher } });
    if (change === 'switch') selectRoom(secondRoom.id);
    respond(oldRooms);
    await scanning;
    const { rooms, codexWatcher } = useEntityStore.getState();
    expect(rooms).toEqual(change === 'no-change' ? oldRooms : change === 'switch' ? [] : [mainRoom]);
    expect(codexWatcher).toEqual(change === 'no-change' ? watcher : change === 'switch' ? undefined : newWatcher);
  } finally { stop(); }
});

it('R8 缺策略的 PATCH 响应报错，保留目录和切换按钮', async () => {
  const status = {mode:'auto' as const,running:true,trackedRooms:1,trackedWorkers:0,lastScanAt:1,error:null};
  const watcher = {...status,autoRoomPolicy:'subagents' as const};
  installSnapshot({...snapshot,rooms:[mainRoom,secondRoom],codexWatcher:watcher});
  useConnectionStore.setState({status:'connected'});
  const fetch = vi.fn(async (url:string) => Response.json(url.endsWith('/policy') ? status : [mainRoom]));
  vi.stubGlobal('fetch',fetch);
  await expect(scanRoomDirectory('all')).rejects.toThrow('数据格式有误');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(useEntityStore.getState()).toMatchObject({rooms:[mainRoom,secondRoom],codexWatcher:watcher});
  expect(renderToStaticMarkup(createElement(RoomBar))).toContain('自动开房切换为全部会话');
});

it.each(['subagents', 'all'] as const)('房间栏显示 %s 监听范围、切换目标和 Demo 状态', policy => {
  installSnapshot({ ...snapshot, rooms: [mainRoom], codexWatcher: { mode: 'auto', autoRoomPolicy: policy, running: true,
    trackedRooms: 0, trackedWorkers: 0, lastScanAt: null, error: null } });
  useConnectionStore.setState({ status: 'connected' });
  const html = renderToStaticMarkup(createElement(RoomBar));
  expect(html).toContain((policy === 'subagents' ? '子母代理监听中' : '全量监听中') + '，立即扫描');
  expect(html).toContain('自动开房切换为' + (policy === 'subagents' ? '全部会话' : '仅子母代理'));
  useConnectionStore.setState({ status: 'demo' });
  expect(renderToStaticMarkup(createElement(RoomBar))).not.toContain('自动开房切换为');
});

it('接收旧服务端的首份快照和目录更新，按全部会话显示且隐藏切换按钮', () => {
  vi.stubGlobal('location',new URL('http://localhost/'));
  vi.stubGlobal('window',new EventTarget());
  vi.stubGlobal('WebSocket',Socket);
  const watcher = {mode:'auto' as const,running:true,trackedRooms:1,trackedWorkers:0,lastScanAt:1,error:null};
  const stop = startSocket();
  try {
    const socket = Socket.sockets[0];
    socket.frame({kind:'snapshot',data:{...snapshot,rooms:[mainRoom],codexWatcher:watcher}});
    expect(useEntityStore.getState().codexWatcher).toEqual(watcher);
    const html = renderToStaticMarkup(createElement(RoomBar));
    expect(html).toContain('全量监听中');
    expect(html).not.toContain('自动开房切换为');
    const next = {...watcher,trackedRooms:2,lastScanAt:2};
    socket.frame({kind:'rooms_update',rooms:[mainRoom,secondRoom],codexWatcher:next});
    expect(useEntityStore.getState()).toMatchObject({rooms:[mainRoom,secondRoom],codexWatcher:next});
    const invalid = {...next,autoRoomPolicy:'invalid'};
    socket.onmessage?.({data:JSON.stringify({kind:'rooms_update',rooms:[],codexWatcher:invalid})});
    socket.onmessage?.({data:JSON.stringify({kind:'snapshot',data:{...snapshot,rooms:[],codexWatcher:invalid}})});
    expect(useEntityStore.getState()).toMatchObject({rooms:[mainRoom,secondRoom],codexWatcher:next});
  } finally { stop(); }
});

it.each([
  ['connected','disabled',false,'监听已关闭（仅子母代理）'],
  ['connected','auto',false,'监听待机（仅子母代理）'],
  ['offline','auto',true,'子母代理监听中，连接离线'],
] as const)('扫描不可用时按 %s / %s 显示准确的标题与无障碍名称', (connection,mode,running,label) => {
  installSnapshot({...snapshot,rooms:[mainRoom],codexWatcher:{mode,autoRoomPolicy:'subagents',running,trackedRooms:0,trackedWorkers:0,lastScanAt:null,error:null}});
  useConnectionStore.setState({status:connection});
  const tag = renderToStaticMarkup(createElement(RoomBar)).match(/<button[^>]*aria-label="GPT [^"]+"[^>]*>/)?.[0];
  expect(tag).toContain('disabled');
  expect(tag).toContain('title="GPT '+label+'"');
  expect(tag).toContain('aria-label="GPT '+label+'"');
  expect(tag).not.toContain('立即扫描');
});

it.each([
  ['aborted', false], ['failed', false], ['running', false], ['completed', true], [null, true], [undefined, true],
] as const)('子任务已完成 1/1，老板根轮次为 %s 时的最近完成标签', (rootTurnOutcome, complete) => {
  const goal = { ...snapshot.commander.goal, completedSubtasks: 1, rootTurnOutcome };
  installSnapshot({ ...snapshot, commander: { ...snapshot.commander, goal }, tasks: [{ ...task, status: 'completed' }] });
  expect(renderToStaticMarkup(createElement(CommanderWorkbench)).includes('最近完成')).toBe(complete);
});

it.each([
  ['starting', '运行中 · 等待空位'], ['running', '运行中 · 等待空位'], ['waiting', '运行中 · 等待空位'],
  ['queued', '排队中 · 未占席位'], ['completed', '席位已释放'], ['failed', '席位已释放'], ['cancelled', '席位已释放'],
] as const)('无席位 Worker 在 %s 状态显示 %s', (status, label) => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  installSnapshot({ ...snapshot, tasks: [{ ...task, status }] });
  expect(renderToStaticMarkup(createElement(WorkerWorkbench, { taskId: task.id, readOnly: false }))).toContain(label);
});

it('顶栏在首帧快照前显示席位占位，随后直接显示真实水位', () => {
  expect(topbar()).toContain('<span>活跃席位</span><b>--</b>');
  expect(topbar()).toContain('<span>排队</span><b>—</b>');
  expect(topbar()).toContain('<span>待审批</span><b>—</b>');
  expect(topbar()).not.toContain('0/4');
  installSnapshot({ ...snapshot, runtimeSettings: { ...snapshot.runtimeSettings, maxConcurrency: 3 },
    seats: [occupiedSeat, { ...occupiedSeat, id: 'seat-1', slotIndex: 1 }, { ...occupiedSeat, id: 'seat-2', slotIndex: 2 }] });
  expect(topbar()).toContain('<span>活跃席位</span><b>3/3</b>');
});

it('刷新等快照后恢复工位和会话历史，主动关闭清除会话记录', () => {
  const { values, reload } = storageForReload();
  const active = { ...snapshot, tasks: [task], seats: [occupiedSeat] };
  installSnapshot(active);
  useUiStore.getState().select(0);
  useUiStore.setState({ workbenchTab: '会话历史' });
  expect(JSON.parse([...values.values()][0])).toMatchObject({ type: 'worker', taskId: 'task', seatId: 'seat-0', tab: '会话历史' });
  reload();
  expect(useUiStore.getState().selected).toBeNull();
  expect(values.size).toBe(1);
  installSnapshot(active);
  expect(useUiStore.getState()).toMatchObject({ selected: 0, selectedTaskId: 'task', workbenchTab: '会话历史' });
  useUiStore.getState().close();
  expect(values.size).toBe(0);
  reload();
  installSnapshot(active);
  expect(useUiStore.getState().selected).toBeNull();
});

it('刷新恢复店长和原标签，店长标识变化时清除旧工作台', () => {
  const { values, reload } = storageForReload();
  installSnapshot(snapshot);
  useUiStore.getState().select('commander');
  useUiStore.setState({ workbenchTab: '历史目标' });
  reload();
  installSnapshot(snapshot);
  expect(useUiStore.getState()).toMatchObject({ selected: 'commander', workbenchTab: '历史目标' });
  reload();
  installSnapshot({ ...snapshot, commander: { ...snapshot.commander, agent: { ...snapshot.commander.agent, id: 'other' } } });
  expect(useUiStore.getState().selected).toBeNull();
  expect(values.size).toBe(0);
});

it('快照缺少历史任务时查询详情，临时失败保留记录，明确 404 才清除', async () => {
  const { values, reload } = storageForReload();
  const archived = { ...task, status: 'completed' as const, completedAt: 2 };
  const request = vi.fn().mockResolvedValueOnce(Response.json(archived))
    .mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', request);
  useUiStore.getState().selectTask(task.id, true);
  useUiStore.setState({ workbenchTab: '文件改动' });
  reload();
  expect(request).not.toHaveBeenCalled();
  installSnapshot(snapshot);
  expect(request).toHaveBeenCalledWith('/api/tasks/task', expect.anything());
  await vi.waitFor(() => expect(useUiStore.getState()).toMatchObject({ selected: 'task', selectedTaskId: task.id,
    readOnlyTask: true, workbenchTab: '文件改动' }));
  reload();
  installSnapshot(snapshot);
  await Promise.resolve();
  await Promise.resolve();
  expect(useUiStore.getState().selected).toBeNull();
  expect(values.size).toBe(1);
  installSnapshot(snapshot);
  await vi.waitFor(() => expect(values.size).toBe(0));
  expect(useUiStore.getState().selected).toBeNull();
});

it('断线到时才提示，重连先装快照再合并旧事件和新事件', () => {
  vi.useFakeTimers();
  vi.stubGlobal('location', new URL('http://127.0.0.1:5173/'));
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('window', new EventTarget());
  const stop = startSocket();
  try {
    const initial = { ...event(1), payload: { text: '快照中的历史活动' } };
    Socket.sockets[0].frame({ kind: 'snapshot', data: { ...snapshot, latestEvent: initial } });
    expect(useEventStore.getState().latest).toEqual(initial);
    expect(renderToStaticMarkup(createElement(BottomEventTicker))).toContain('快照中的历史活动');
    Socket.sockets[0].close();
    vi.advanceTimersByTime(700);
    const opening = Socket.sockets[1];
    opening.frame({ kind: 'snapshot', data: snapshot });
    opening.frame({ kind: 'event', data: event(2) });
    vi.advanceTimersByTime(100);
    expect(useConnectionStore.getState().lastSequence).toBe(2);
    opening.close();
    vi.advanceTimersByTime(1499);
    expect(useConnectionStore.getState().status).toBe('connected');
    expect(topbar()).not.toContain(reconnectText);
    vi.advanceTimersByTime(1);
    expect(useConnectionStore.getState().status).toBe('reconnecting');
    expect(topbar()).toContain(reconnectText);
    const fresh = Socket.sockets[2];
    expect(fresh.url.searchParams.get('lastSequence')).toBe('2');
    fresh.frame({ kind: 'snapshot', data: { ...snapshot, latestSequence: 4, latestEvent: event(4), queuedTaskCount: 5 } });
    expect(useEventStore.getState().latest).toEqual(event(4));
    expect(useEntityStore.getState().queuedTaskCount).toBe(5);
    expect(JSON.parse(fresh.sent[0])).toEqual({ kind: 'resume', lastSequence: 2 });
    fresh.frame({ kind: 'event', data: event(5) });
    fresh.frame({ kind: 'events_batch', data: [
      event(2), event(3), { ...event(4), type: 'queue_change', payload: { queuedTaskCount: 99 } }, event(5),
    ] });
    vi.advanceTimersByTime(100);
    expect(useEntityStore.getState().queuedTaskCount).toBe(5);
    expect(useEventStore.getState().byTask.task.map((item) => item.sequence)).toEqual([2, 3, 4, 5]);
    expect(useEventStore.getState().latest).toEqual(event(5));
    expect(useConnectionStore.getState().lastSequence).toBe(5);
    expect(useConnectionStore.getState().status).toBe('connected');
    expect(topbar()).not.toContain(reconnectText);
  } finally { stop(); }
});

it('保留比快照更新的活动，旧协议省略字段时兼容，游标回退后恢复新事件流', () => {
  vi.useFakeTimers();
  vi.stubGlobal('location', new URL('http://127.0.0.1:5173/'));
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('window', new EventTarget());
  const stop = startSocket();
  try {
    const first = Socket.sockets[0];
    first.frame({ kind: 'snapshot', data: snapshot });
    const queue = { ...event(2), type: 'queue_change' as const, payload: { queuedTaskCount: 0, queuedTaskIds: [] } };
    first.frame({ kind: 'queue_change', sequence: 2, timestamp: 2, queuedTaskCount: 0, queuedTaskIds: [], event: queue });
    vi.advanceTimersByTime(100);
    expect(useEventStore.getState().latest).toEqual(queue);
    installSnapshot({ ...snapshot, latestEvent: event(1) });
    installSnapshot(snapshot);
    expect(useEventStore.getState().latest).toEqual(queue);
    first.close();
    vi.advanceTimersByTime(700);
    const restarted = { ...event(1), id: 'after-reset' };
    Socket.sockets[1].frame({ kind: 'snapshot', data: { ...snapshot, latestEvent: restarted } });
    expect(useEventStore.getState()).toMatchObject({ latest: restarted, byTask: {}, dispatchPulses: [] });
  } finally { stop(); }
});

it('按标识移除缩容席位，并保留尚未释放的越界席位', () => {
  vi.useFakeTimers();
  vi.stubGlobal('location', new URL('http://127.0.0.1:5173/'));
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('window', new EventTarget());
  const stop = startSocket();
  const free: Seat = { id: 'seat-3', slotIndex: 3, status: 'free', agentId: null, taskId: null, updatedAt: 0 };
  const active: Seat = { ...free, id: 'seat-4', slotIndex: 4, status: 'active', agentId: 'agent', taskId: 'task' };
  try {
    const socket = Socket.sockets[0];
    socket.frame({ kind: 'snapshot', data: { ...snapshot, seats: [free, active] } });
    socket.frame({ kind: 'seat_change', seat: free, sequence: 2, reason: 'removed', timestamp: 0 });
    vi.advanceTimersByTime(100);
    expect(useEntityStore.getState().seats).toEqual([active]);
    socket.frame({ kind: 'events_batch', data: [{ ...event(3), type: 'seat_change', payload: { seat: active, reason: 'removed' } }] });
    vi.advanceTimersByTime(100);
    expect(useEntityStore.getState().seats).toEqual([]);
  } finally { stop(); }
});

it('100 毫秒合批保留普通分席、短任务和快速换人的光脉，排除快照和历史帧', () => {
  vi.useFakeTimers();
  vi.stubGlobal('location', new URL('http://127.0.0.1:5173/'));
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('window', new EventTarget());
  const stop = startSocket();
  const controller: SeatController = Object.assign(Object.create(SeatController.prototype), {
    scene: { stamp: 100 }, pos: { x: 0, y: 0 },
    hit: { setSize: vi.fn().mockReturnThis(), setPosition: vi.fn(), input: { hitArea: { setTo: vi.fn() } } },
    label: { setY: vi.fn().mockReturnThis(), setText: vi.fn() },
  });
  const pulse = vi.fn();
  const scene = {
    sync: (state: ReturnType<typeof useEntityStore.getState>, reset: boolean) =>
      controller.sync(state.seats[0], undefined, undefined, false, reset),
    syncUi: vi.fn(), activity: vi.fn(CafeScene.prototype.activity), connection: vi.fn(),
    pulse, bindings: new Map(),
  };
  const unbind = bindScene(scene as unknown as CafeScene);
  const active = occupiedSeat;
  const free: Seat = { ...active, status: 'free', taskId: null, agentId: null };
  let socket = Socket.sockets[0];
  const seatFrame = (sequence: number, seat: Seat) =>
    socket.frame({ kind: 'seat_change', sequence, seat, reason: seat.status, timestamp: sequence });
  try {
    socket.frame({ kind: 'snapshot', data: { ...snapshot, latestSequence: 8, seats: [active] } });
    expect(pulse).not.toHaveBeenCalled();
    socket.close();
    vi.advanceTimersByTime(700);
    socket = Socket.sockets[1];
    socket.frame({ kind: 'snapshot', data: { ...snapshot, latestSequence: 10, seats: [active] } });
    socket.frame({ kind: 'events_batch', data: [{ ...event(9), type: 'seat_change', payload: { seat: active } }] });
    vi.advanceTimersByTime(100);
    expect(scene.activity).toHaveBeenLastCalledWith([], []);
    expect(controller).toMatchObject({ transition: 'none' });

    const swapped: Seat = { ...active, taskId: 'taskB', agentId: 'agentB' };
    seatFrame(11, { ...active, status: 'releasing' });
    seatFrame(12, free);
    seatFrame(13, { ...swapped, status: 'allocated' });
    seatFrame(14, swapped);
    vi.advanceTimersByTime(100);
    expect(scene.activity).toHaveBeenLastCalledWith([], [{ slotIndex: 0, taskId: 'taskB' }]);
    expect(controller).toMatchObject({ transition: 'swap', taskId: 'taskB' });

    const short: Seat = { ...active, taskId: 'short' };
    seatFrame(15, free);
    vi.advanceTimersByTime(100);
    seatFrame(16, { ...short, status: 'allocated' });
    seatFrame(17, short);
    seatFrame(18, { ...short, status: 'releasing' });
    seatFrame(19, free);
    vi.advanceTimersByTime(100);
    expect(scene.activity).toHaveBeenLastCalledWith([], [{ slotIndex: 0, taskId: 'short' }]);
    expect(useEntityStore.getState().seats).toEqual([free]);

    seatFrame(20, { ...active, status: 'allocated' });
    vi.advanceTimersByTime(100);
    expect(scene.activity).toHaveBeenLastCalledWith([], [{ slotIndex: 0, taskId: active.taskId }]);
    seatFrame(21, active);
    vi.advanceTimersByTime(100);
    expect(scene.activity).toHaveBeenLastCalledWith([], []);
    expect(scene.activity.mock.calls.flatMap(([, pulses]) => pulses ?? []).map(pulse => pulse.taskId))
      .toEqual(['taskB', 'short', active.taskId]);
    expect(pulse.mock.calls).toEqual([[seatPosition(0)], [seatPosition(0)], [seatPosition(0)]]);
  } finally {
    unbind();
    stop();
  }
});

it('场景首帧使用主店老板纹理，收到 GPT 快照后换装，切房等待时恢复主店纹理', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const display = {
    setOrigin: vi.fn().mockReturnThis(), setDepth: vi.fn().mockReturnThis(), setScale: vi.fn().mockReturnThis(),
    setPosition: vi.fn().mockReturnThis(), setDisplaySize: vi.fn().mockReturnThis(), setTint: vi.fn().mockReturnThis(),
    setRotation: vi.fn().mockReturnThis(), setResolution: vi.fn().mockReturnThis(), setBlendMode: vi.fn().mockReturnThis(),
    setInteractive: vi.fn().mockReturnThis(), on: vi.fn().mockReturnThis(), setText: vi.fn(),
  };
  const body = { ...display, texture: { key: '' }, setTexture(key: string) { this.texture.key = key; } };
  const sprite = vi.fn((_x: number, _y: number, key: string) => { body.texture.key = key; return body; });
  const shutdown = vi.fn();
  const scene = new CafeScene();
  Object.assign(scene, {
    add: { image: () => display, graphics: () => display, text: () => display, zone: () => display, sprite },
    cameras: { main: { centerOn: vi.fn() } }, input: { on: vi.fn() }, scale: { on: vi.fn(), off: vi.fn() },
    game: { canvas: { parentElement: {} }, events: { once: vi.fn() } }, events: { once: shutdown },
    rebuildRoom: vi.fn(), paintGoal: vi.fn(), syncUi: vi.fn(),
  });
  scene.create();
  try {
    expect(sprite.mock.calls[0][2]).toBe('commander_catgirl');
    expect(body.texture.key).toBe('commander_catgirl');
    const agent = { ...snapshot.commander.agent, avatarVariant: 'commander_gpt' };
    installSnapshot({ ...snapshot, commander: { ...snapshot.commander, agent } });
    expect(body.texture.key).toBe('commander_gpt');
    resetLiveState();
    expect(body.texture.key).toBe('commander_catgirl');
  } finally { shutdown.mock.calls[0][1](); }
});

it('店长运行状态通过同一实体更新推送给场景和工作台', () => {
  vi.useFakeTimers();
  vi.stubGlobal('location', new URL('http://127.0.0.1:5173/'));
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('window', new EventTarget());
  const stop = startSocket();
  const scene: CafeScene = Object.assign(Object.create(CafeScene.prototype), {
    capacity: snapshot.runtimeSettings.maxConcurrency, bindings: new Map(), seats: new Map(),
    goal: { setText: vi.fn() }, score: { setText: vi.fn() }, queue: { setText: vi.fn() },
    focusedSeat: vi.fn(), paintGoal: vi.fn(), syncUi: vi.fn(),
  });
  const unbind = bindScene(scene);
  try {
    const socket = Socket.sockets[0];
    socket.frame({ kind: 'snapshot', data: snapshot });
    for (const [index, status] of (['running', 'idle'] as const).entries()) {
      const agent = { ...snapshot.commander.agent, status };
      socket.frame({ kind: 'event', data: { ...event(index + 2), agentId: agent.id, taskId: null, type: 'status_change', payload: { agent } } });
      vi.advanceTimersByTime(100);
      expect(scene).toMatchObject({ commanderStatus: status });
      expect(renderToStaticMarkup(createElement(CommanderWorkbench))).toContain(
        '调度与总进度 · ' + (status === 'running' ? '运行中' : '待命'),
      );
    }
    socket.frame({ kind: 'event', data: { ...event(4), agentId: snapshot.commander.agent.id, taskId: null,
      type: 'model_change', source: 'gemini', payload: { modelMetadata: { ...snapshot.commander.agent.modelMetadata,
        requestedModel: 'Gemini 4 Neon', requestedReasoningEffort: 'high',
      } } } });
    vi.advanceTimersByTime(100);
    const updated = renderToStaticMarkup(createElement(CommanderWorkbench));
    expect(updated).toContain('<small>请求模型</small> <code>Gemini 4 Neon</code>');
    expect(updated).toContain('<small>推理强度</small> 高');
  } finally {
    unbind();
    stop();
  }
});

it('区分店长待命和目标完成，并在同名下一波与重连后更新各处展示', () => {
  vi.useFakeTimers();
  vi.stubGlobal('location', new URL('http://127.0.0.1:5173/'));
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('window', new EventTarget());
  const stop = startSocket();
  const scene: CafeScene = Object.assign(Object.create(CafeScene.prototype), {
    capacity: snapshot.runtimeSettings.maxConcurrency, bindings: new Map(), seats: new Map(),
    goal: { setText: vi.fn() }, score: { setText: vi.fn() }, queue: { setText: vi.fn() },
    focusedSeat: vi.fn(), paintGoal: vi.fn(), syncUi: vi.fn(),
  });
  const unbind = bindScene(scene);
  try {
    const first = Socket.sockets[0];
    const { agent, goal } = snapshot.commander;
    const history = [{ id: 'goal', goal: '发版', updatedAt: 1 }];
    const activeGoal = { ...goal, currentGoal: '发版', completedSubtasks: 1, history };
    first.frame({ kind: 'snapshot', data: { ...snapshot, tasks: [task], commander: {
      agent: { ...agent, status: 'running' }, goal: activeGoal,
    } } });
    const workbench = () => renderToStaticMarkup(createElement(CommanderWorkbench));
    const roster = () => renderToStaticMarkup(createElement(CompactRosterFallback));
    expect(workbench()).not.toContain('最近完成');
    expect(scene['goal'].setText).toHaveBeenLastCalledWith('发版');
    const emit = (sequence: number, type: AgentEvent['type'], payload: unknown) =>
      first.frame({ kind: 'event', data: { ...event(sequence), type, payload } });
    const { history: _, ...summary } = activeGoal;
    emit(2, 'status_change', { task: { ...task, status: 'completed', completedAt: 2 } });
    emit(3, 'plan_update', { goal: { ...summary, updatedAt: 3 } });
    emit(4, 'status_change', { agent });
    vi.advanceTimersByTime(100);
    expect(workbench()).toContain('<small>最近完成</small>');
    expect(workbench()).toContain('goal-progress completed');
    expect(roster()).toContain('最近完成 · 发版');
    expect(roster()).toContain('class="state idle">待命');
    expect(scene['goal'].setText).toHaveBeenLastCalledWith('✓ 发版');
    expect(useEntityStore.getState().commander?.goal.history).toEqual(history);

    const nextGoal = { ...summary, totalSubtasks: 2, updatedAt: 5 };
    emit(5, 'plan_update', { goal: nextGoal });
    emit(6, 'status_change', { agent: { ...agent, status: 'running' } });
    vi.advanceTimersByTime(100);
    expect(workbench()).not.toContain('最近完成');
    expect(roster()).toContain('class="state running">运行中');
    expect(scene).toMatchObject({ goalProgress: 0.5 });
    expect(scene['goal'].setText).toHaveBeenLastCalledWith('发版');
    first.close();
    vi.advanceTimersByTime(700);
    Socket.sockets[1].frame({ kind: 'snapshot', data: { ...snapshot, latestSequence: 7, commander: {
      agent, goal: { ...nextGoal, history, updatedAt: 7 },
    } } });
    expect(workbench()).not.toContain('最近完成');
    expect(roster()).toContain('class="state idle">待命');
    expect(scene['score'].setText).toHaveBeenLastCalledWith('1/2');
  } finally {
    unbind();
    stop();
  }
});

it('调度总览按席位显示当前任务，并在目标切换和重连时保留终态任务层级', () => {
  vi.useFakeTimers();
  vi.stubGlobal('location', new URL('http://127.0.0.1:5173/'));
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('window', new EventTarget());
  const stop = startSocket();
  const idle: Agent = { ...snapshot.commander.agent, id: 'idle', name: '待命成员', role: 'worker', provider: 'codex', avatarVariant: 'dragon_emerald' };
  const busyWorker: Agent = { ...idle, id: 'a', name: '当前成员', status: 'running', currentTaskId: task.id, currentSessionId: 's' };
  const parent: Task = { ...task, id: 'parent', workerId: idle.id, title: '上一项任务', status: 'completed', completedAt: 2 };
  const scene: CafeScene = Object.assign(Object.create(CafeScene.prototype), {
    capacity: snapshot.runtimeSettings.maxConcurrency, bindings: new Map(), seats: new Map(),
    goal: { setText: vi.fn() }, score: { setText: vi.fn() }, queue: { setText: vi.fn() },
    focusedSeat: vi.fn(), paintGoal: vi.fn(), syncUi: vi.fn(), pulse: vi.fn(),
  });
  const sync = scene.sync.bind(scene);
  scene.sync = (state, reset) => sync({ ...state, seats: [] }, reset);
  const unbind = bindScene(scene);
  const markup = () => renderToStaticMarkup(createElement(CommanderWorkbench));
  try {
    const first = Socket.sockets[0];
    first.frame({ kind: 'snapshot', data: { ...snapshot, agents: [idle], tasks: [parent] } });
    const child = { ...task, parentTaskId: parent.id };
    first.frame({ kind: 'seat_change', sequence: 2, timestamp: 2, seat: occupiedSeat, reason: 'active' });
    first.frame({ kind: 'event', data: { ...event(3), type: 'status_change', payload: { task: child, agent: busyWorker } } });
    const goal = { ...snapshot.commander.goal, completedSubtasks: 1, totalSubtasks: 2 };
    first.frame({ kind: 'event', data: { ...event(4), type: 'plan_update', payload: { goal } } });
    vi.advanceTimersByTime(100);
    expect(scene).toMatchObject({ goalProgress: 0.5 });
    expect(scene['score'].setText).toHaveBeenLastCalledWith('1/2');
    const active = markup();
    expect(active).toContain('在席工位 <span>1</span>');
    expect(active).toContain('席位 #1');
    expect(active).toContain('当前成员');
    expect(active).not.toMatch(/待命成员|全部成员/);
    expect(active).toContain('<strong>上一项任务</strong>');
    const next = { ...goal, currentGoal: '下一目标', completedSubtasks: 0, totalSubtasks: 0, updatedAt: 5 };
    first.frame({ kind: 'event', data: { ...event(5), type: 'plan_update', payload: { goal: next } } });
    vi.advanceTimersByTime(100);
    expect(scene['score'].setText).toHaveBeenLastCalledWith('0/0');
    expect(markup()).toContain('下一目标');
    first.close();
    vi.advanceTimersByTime(700);
    const finished = { ...child, status: 'failed' as const, completedAt: 6 };
    const freed = { ...occupiedSeat, agentId: null, taskId: null, status: 'free' as const };
    const reconnect = Socket.sockets[1];
    reconnect.frame({ kind: 'snapshot', data: { ...snapshot, latestSequence: 7, tasks: [finished], seats: [freed],
      agents: [idle, { ...busyWorker, status: 'idle', currentTaskId: null, currentSessionId: null }],
      commander: { ...snapshot.commander, goal: next } } });
    expect(useEntityStore.getState().tasks).toEqual([parent, finished]);
    const recovered = markup();
    expect(recovered).toContain('在席工位 <span>0</span>');
    expect(recovered).toContain('当前无在席工位。');
    expect(recovered).toContain('<strong>测试任务</strong><span class="state failed">失败</span>');
    expect(recovered).not.toMatch(/席位 #1|当前成员|待命成员/);
  } finally {
    unbind();
    stop();
  }
});

it('会话凭据保存后重连，并按后端契约附到实时连接', () => {
  vi.useFakeTimers();
  vi.stubGlobal('location', new URL('http://127.0.0.1:5173/'));
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('window', new EventTarget());
  const values = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  const stop = startSocket();
  try {
    expect(Socket.sockets[0].url.searchParams.has('token')).toBe(false);
    const token = crypto.randomUUID();
    saveAccessToken(token);
    vi.advanceTimersByTime(700);
    expect(Socket.sockets[1].url.searchParams.get('token')).toBe(token);
    saveAccessToken('');
    vi.advanceTimersByTime(700);
    expect(Socket.sockets[2].url.searchParams.has('token')).toBe(false);
  } finally { stop(); }
});

it('在线终态更新列表、会话和目标，页面切回及网络恢复保留历史并从已应用序号补齐', () => {
  vi.useFakeTimers();
  vi.stubGlobal('location', new URL('http://127.0.0.1:5173/'));
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('window', new EventTarget());
  const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
  vi.stubGlobal('document', doc);
  const stop = startSocket();
  const session = { id: 's', title: '会话甲', agentId: 'a', workspacePath: null, externalSessionId: null,
    status: 'active' as const, createdAt: 1, updatedAt: 1, archivedAt: null };
  const finished = { ...task, status: 'completed' as const, completedAt: 2 };
  const ended = { ...session, status: 'completed' as const, updatedAt: 2 };
  const goal = { ...snapshot.commander.goal, completedSubtasks: 1 };
  try {
    const first = Socket.sockets[0];
    first.frame({ kind: 'snapshot', data: { ...snapshot, tasks: [task], sessions: [session], seats: [occupiedSeat] } });
    first.frame({ kind: 'events_batch', data: [
      { ...event(2), type: 'status_change', payload: { task: finished, session: ended } },
      { ...event(3), type: 'seat_change', payload: { seat: { ...occupiedSeat, agentId: null, taskId: null, status: 'free' } } },
      { ...event(4), type: 'plan_update', payload: { goal } },
    ] });
    vi.advanceTimersByTime(100);
    const state = useEntityStore.getState();
    expect(state.historyRevision).toBe(1);
    expect(state.seats[0].status).toBe('free');
    useUiStore.setState({ taskScope: 'completed' });
    expect(renderToStaticMarkup(createElement(TasksPage))).toMatch(/测试任务.*class="state completed">已完成/);
    expect(renderToStaticMarkup(createElement(HistoryPage))).toMatch(/会话甲.*已完成/);
    expect(renderToStaticMarkup(createElement(CommanderWorkbench))).toContain('1/1');
    recordTask(task);
    expect(mergeRecords([finished], [task], preferTask)).toEqual([finished]);
    expect(mergeRecords<Session>([ended], [session], preferUpdated)).toEqual([ended]);
    expect(useEntityStore.getState().tasks).toEqual([finished]);

    doc.dispatchEvent(new Event('visibilitychange'));
    expect(Socket.sockets).toHaveLength(1);
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    const visible = Socket.sockets[1];
    expect(visible.url.searchParams.get('lastSequence')).toBe('4');
    const settled = { ...snapshot, latestSequence: 4, commander: { ...snapshot.commander, goal } };
    visible.frame({ kind: 'snapshot', data: settled });
    expect(useEntityStore.getState()).toMatchObject({ tasks: [finished], sessions: [ended] });
    window.dispatchEvent(new Event('online'));
    const online = Socket.sockets[2];
    const resumed = { ...session, updatedAt: 3 };
    online.frame({ kind: 'snapshot', data: { ...settled, latestSequence: 5, sessions: [resumed] } });
    online.frame({ kind: 'events_batch', data: [{ ...event(5), type: 'status_change', payload: { session } }] });
    visible.frame({ kind: 'snapshot', data: snapshot });
    vi.advanceTimersByTime(100);
    expect(useEntityStore.getState()).toMatchObject({ tasks: [finished], sessions: [resumed], commander: { goal } });
    online.frame({ kind: 'heartbeat', serverTime: 6, latestSequence: 6 });
    expect(Socket.sockets[3].url.searchParams.get('lastSequence')).toBe('5');
  } finally { stop(); }
  window.dispatchEvent(new Event('online'));
  doc.dispatchEvent(new Event('visibilitychange'));
  expect(Socket.sockets).toHaveLength(4);
});

it('接收 quota_update 帧并同步顶栏、弹层与低余量提示', () => {
  vi.useFakeTimers();
  vi.stubGlobal('location', new URL('http://127.0.0.1:5173/'));
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('window', new EventTarget());
  const stop = startSocket();
  try {
    const socket = Socket.sockets[0];
    socket.frame({ kind: 'snapshot', data: snapshot });
    expect(topbar()).toContain('58%');
    expect(topbar()).toContain('--');
    const lowQuotas = {
      ...snapshot.providerQuotas,
      codex: { ...snapshot.providerQuotas.codex, primaryRemainingPercent: 12,
        windows: [{ id: '7d', label: '7 天', remainingPercent: 12, usedPercent: 88, resetAt: 1_900_000_000_000, detail: null }] },
      updatedAt: 2000,
    };
    socket.frame({ kind: 'quota_update', data: lowQuotas });
    expect(useEntityStore.getState().providerQuotas?.codex.primaryRemainingPercent).toBe(12);
    expect(topbar()).toContain('12%');
    useUiStore.getState().toggleQuota(true);
    const popoverHtml = renderToStaticMarkup(createElement(QuotaPopover));
    expect(popoverHtml).toContain('Pro Lite');
    expect(popoverHtml).toContain('等待首次额度查询');
    const bannerHtml = renderToStaticMarkup(createElement(QuotaLowBanner));
    expect(bannerHtml).toContain('Codex 剩余 12%');
  } finally { stop(); }
});

it('演示模式展示退出演示按钮，退出重置清理全部演示数据', () => {
  const stopDemo = startDemo();
  try {
    expect(useConnectionStore.getState().status).toBe('demo');
    expect(topbar()).toContain('退出演示');
    expect(useEntityStore.getState().hasSnapshot).toBe(true);
    expect(useEntityStore.getState().providerQuotas?.codex.primaryRemainingPercent).toBe(62);
    resetLiveState();
    expect(useConnectionStore.getState().status).toBe('offline');
    expect(useEntityStore.getState().hasSnapshot).toBe(false);
    expect(useEntityStore.getState().seats).toEqual([]);
    expect(useEntityStore.getState().providerQuotas).toBeNull();
    expect(useEventStore.getState().latest).toBeNull();
    expect(topbar()).not.toContain('退出演示');
    expect(topbar()).toContain('进入演示预览');
  } finally { stopDemo(); }
});

it('演示席位再次派单时保留已完成任务并绑定新的运行记录', () => {
  vi.useFakeTimers();
  const stop = startDemo();
  try {
    const summary = () => useEntityStore.getState().rooms?.find(room => room.id === DEFAULT_ROOM_ID);
    expect(summary()).toMatchObject({ activeSeats: 3, queuedTaskCount: 1 });
    toggleDemoSeat();
    expect(summary()).toMatchObject({ activeSeats: 4, queuedTaskCount: 0 });
    vi.advanceTimersByTime(600);
    toggleDemoSeat();
    expect(summary()).toMatchObject({ activeSeats: 4, queuedTaskCount: 0 });
    vi.advanceTimersByTime(650);
    expect(summary()).toMatchObject({ activeSeats: 3, queuedTaskCount: 0 });
    toggleDemoSeat();
    vi.advanceTimersByTime(600);
    const state = useEntityStore.getState();
    expect(summary()).toMatchObject({ activeSeats: 4, queuedTaskCount: 0 });
    expect(state.rooms?.find(room => room.id !== DEFAULT_ROOM_ID)).toMatchObject({ activeSeats: 0, queuedTaskCount: 0 });
    const next = state.seats.find(seat => seat.slotIndex === 3)?.taskId;
    expect(state.tasks.find(task => task.id === 'task-4')?.status).toBe('completed');
    expect(next).not.toBe('task-4');
    expect(state.tasks.find(task => task.id === next)?.status).toBe('running');
  } finally { stop(); }
});
