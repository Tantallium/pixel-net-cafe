import { afterEach, expect, it, vi } from 'vitest';
import { useRoomSelection } from '../stores/roomSelection';
import { client } from './client';
import { dispatchFromForm } from '../components/TaskControls';
import { createRoomFromForm } from '../components/RoomBar';

afterEach(() => { vi.unstubAllGlobals(); useRoomSelection.setState(useRoomSelection.getInitialState()); });

it.each(['codex', 'gemini'] as const)('开房表单按 %s 提供方提交推理强度', async provider => {
  const data = new FormData();
  data.set('provider', provider);
  data.set('name', '夜班');
  data.set('capacity', '2');
  data.set('effort', 'high');
  const post = vi.fn(async (_path: string, _options: RequestInit) => Response.json({
    id: 'room-night', name: '夜班', provider, commanderId: 'boss', commanderSessionId: 's', workspacePath: 'c:/project',
    status: 'active', autoManaged: false, maxConcurrency: 2, externalThreadId: null, createdAt: 1, updatedAt: 1,
  }));
  vi.stubGlobal('fetch', post);
  await createRoomFromForm(data);
  const [path, options] = post.mock.calls[0];
  expect([path, options.method]).toEqual(['/api/rooms', 'POST']);
  expect(JSON.parse(String(options.body))).toEqual({ name: '夜班', provider, maxConcurrency: 2, autoArchive: false,
    ...(provider === 'codex' ? { reasoningEffort: 'high' } : {}) });
});

it('routes task history and a dispatched command to the selected room', async () => {
  useRoomSelection.setState({ id:'room-gpt', revision:1 });
  const request = vi.fn(async (path:string) => Response.json(path.includes('command') ? { response:'好',sessionId:'s' } : []));
  vi.stubGlobal('fetch',request);
  await client.tasks();
  await client.command('进度');
  expect(request.mock.calls.map(c=>c[0])).toEqual(['/api/tasks?roomId=room-gpt','/api/commander/command?roomId=room-gpt']);
});

it.each([400, 503])('网络中断重用派单键，明确收到 %i 后重新生成', async status => {
  const keys: (string|null)[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_path: string, options: RequestInit) => {
    keys.push((options.headers as Headers).get('Idempotency-Key'));
    if (keys.length === 1) throw new TypeError('offline');
    return Response.json({}, { status });
  }));
  const attempt = {current:null};
  for (let i=0; i<3; i++) await expect(dispatchFromForm(attempt, 'room-gemini',
    { title:'重试', description:'检查' }, false)).rejects.toThrow();
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});

it('按当前房间提交工作代理预算，允许关闭，并在发出请求前拒绝负数', async () => {
  useRoomSelection.setState({id:'budget-room',revision:1});
  const limits = {workerTurnBudget:0,workerInputTokenBudget:4096,workerRepeatLimit:3};
  const request = vi.fn(async (_path:string,_options:RequestInit) => Response.json({...limits,maxConcurrency:4,
    defaultWorkerModel:'model',defaultWorkerReasoningEffort:'high',worktreeIsolationEnabled:true,
    defaultWorkspace:'.',serverVersion:'1',updatedAt:1}));
  vi.stubGlobal('fetch',request);
  expect(await client.updateRuntime(limits)).toMatchObject(limits);
  expect(() => client.updateRuntime({workerTurnBudget:-1})).toThrow();
  expect(request).toHaveBeenCalledTimes(1);
  const [[path, init]] = request.mock.calls;
  expect([path,init.method,JSON.parse(String(init.body))]).toEqual(['/api/settings/runtime?roomId=budget-room','PUT',limits]);
});

it('归档回放内任务和店长时间线都使用归档房间', async () => {
  useRoomSelection.setState({id:'active',revision:1});
  const request = vi.fn(async (_path:string) => Response.json({items:[],hasMore:false,nextBeforeSeq:null}));
  vi.stubGlobal('fetch',request);
  await client.sessionEvents('boss',{},'archived');
  await client.events('worker',{},'archived');
  expect(request.mock.calls.map(([url])=>url)).toEqual([
    '/api/sessions/boss/events?limit=100&roomId=archived','/api/tasks/worker/events?limit=100&roomId=archived']);
});

it('归档回放按原房间读取店长与工位用量，普通工作台沿用当前房间', async () => {
  useRoomSelection.setState({id:'active-room',revision:1});
  const report = {status:'complete',requests:2,inputTokens:26172,cachedInputTokens:24145,uncachedInputTokens:2027,
    outputTokens:62,reasoningOutputTokens:0,cacheHitRate:24145/26172};
  const request = vi.fn(async (_path:string) => Response.json(report));
  vi.stubGlobal('fetch',request);
  expect(await client.usage('tasks','live')).toEqual(report);
  await client.usage('sessions','boss','archived');
  await client.usage('tasks','worker','archived');
  await client.usage('tasks','old','room-gemini');
  expect(request.mock.calls.map(([path])=>path)).toEqual(['/api/tasks/live/usage?roomId=active-room',
    '/api/sessions/boss/usage?roomId=archived','/api/tasks/worker/usage?roomId=archived','/api/tasks/old/usage']);
});

it('切换自动开房策略使用全局 PATCH 并校验返回的策略', async () => {
  useRoomSelection.setState({ id: 'room-gpt', revision: 1 });
  const status = { mode: 'auto', autoRoomPolicy: 'all', running: true, trackedRooms: 2, trackedWorkers: 1, lastScanAt: 2, error: null };
  const fetch = vi.fn(async (_path: string, _options: RequestInit) => Response.json(status));
  vi.stubGlobal('fetch', fetch);
  await expect(client.updateWatcherPolicy('all')).resolves.toEqual(status);
  const [path, options] = fetch.mock.calls[0];
  expect([path, options.method, JSON.parse(String(options.body))]).toEqual(['/api/codex-watcher/policy', 'PATCH', { autoRoomPolicy: 'all' }]);
  fetch.mockResolvedValueOnce(Response.json({ ...status, autoRoomPolicy: 'other' }));
  await expect(client.updateWatcherPolicy('subagents')).rejects.toThrow('数据格式有误');
});

it('读取旧服务端扫描结果保留缺失策略的状态，拒绝显式非法值', async () => {
  const status = {mode:'auto',running:true,trackedRooms:1,trackedWorkers:1,lastScanAt:4,error:null};
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(status)).mockResolvedValueOnce(Response.json({...status,autoRoomPolicy:null}));
  vi.stubGlobal('fetch',fetch);
  await expect(client.scan()).resolves.toEqual(status);
  await expect(client.scan()).rejects.toThrow('数据格式有误');
});

it('事件回溯编码排他序号与事件类型，并在 HTTP 请求附带当前会话凭据', async () => {
  const token = crypto.randomUUID();
  vi.stubGlobal('sessionStorage', { getItem: () => token });
  const page = { items: [], nextBeforeSeq: 14, hasMore: true };
  const request = vi.fn(async (_path: string, _options: RequestInit) => Response.json(page));
  vi.stubGlobal('fetch', request);
  await expect(client.events('task/1', { beforeSeq: 40, limit: 30, types: 'message,progress' })).resolves.toEqual(page);
  await client.sessionEvents('session/1', { beforeSeq: 14 });
  const [[taskPath, options], [sessionPath]] = request.mock.calls;
  expect(taskPath).toBe('/api/tasks/task%2F1/events?beforeSeq=40&limit=30&types=message%2Cprogress');
  expect(sessionPath).toBe('/api/sessions/session%2F1/events?beforeSeq=14&limit=100');
  expect((options.headers as Headers).get('Authorization')).toBe('Bearer ' + token);
});

it('文件差异请求编码路径，保留补丁截断标记', async () => {
  const diff = { taskId: 'task', path: 'src/a #1.ts', status: 'modified', additions: 12, deletions: 2,
    patch: '@@ -1,2 +1,12 @@', truncated: true };
  const request = vi.fn(async (_path: string) => Response.json(diff));
  vi.stubGlobal('fetch', request);
  await expect(client.diffFile('task', diff.path)).resolves.toEqual(diff);
  expect(request.mock.calls[0][0]).toBe('/api/tasks/task/diff/file?path=src%2Fa%20%231.ts');
});

it('读取与手动刷新两家订阅额度接口符合契约', async () => {
  const quotas = {
    gemini: { provider: 'gemini', status: 'unavailable', planLabel: null, primaryRemainingPercent: null,
      windows: [], source: null, note: '未找到 Gemini CLI 的本机 OAuth 登录', fetchedAt: 1000 },
    codex: { provider: 'codex', status: 'available', planLabel: 'Pro Lite', primaryRemainingPercent: 58,
      windows: [{ id: '7d', label: '7 天', remainingPercent: 58, usedPercent: 42, resetAt: 2000, detail: null }],
      source: 'codex-app-server', note: null, fetchedAt: 1000 },
    updatedAt: 1000,
  };
  const request = vi.fn(async (_path: string, _options?: RequestInit) => Response.json(quotas));
  vi.stubGlobal('fetch', request);
  await expect(client.quotas()).resolves.toEqual(quotas);
  await expect(client.refreshQuotas()).resolves.toEqual(quotas);
  expect(request.mock.calls[0][0]).toBe('/api/quotas');
  expect(request.mock.calls[1][0]).toBe('/api/quotas/refresh');
  expect(request.mock.calls[1][1]?.method).toBe('POST');
});
