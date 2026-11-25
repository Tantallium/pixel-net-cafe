import { afterEach, expect, it, vi } from 'vitest';
import { useRoomSelection } from '../stores/roomSelection';
import { client } from './client';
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
  expect(JSON.parse(String(options.body))).toEqual({ name: '夜班', provider, maxConcurrency: 2,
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
