import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Room } from '@pixel-net-cafe/shared';
import { ExternalRunEventsRequestSchema, ExternalRunStartRequestSchema } from '@pixel-net-cafe/protocol';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launcherPort, createNetCafeBridge } from '../../../scripts/netcafe-bridge.mjs';
import { setup } from './helpers.js';

it('discovers custom backend ports only while the launcher PID is live', () => {
  const dir = mkdtempSync(join(tmpdir(),'pnc-ports-'));
  vi.stubEnv('PIXEL_NET_CAFE_DATA_DIR', dir);
  const write = (file:string, n:number) => writeFileSync(join(dir,file+'.pid'),String(n));
  write('web-backend-port',15321);
  expect(launcherPort()).toBe(4320);
  write('server',process.pid);
  expect(launcherPort()).toBe(15321);
  for (const port of [1,4320,65535,0,65536]) {
    write('server-port',port);
    expect(launcherPort()).toBe(port > 0 && port <= 65535 ? port : 15321);
  }
  write('server',2147483647);
  expect(launcherPort()).toBe(4320);
});

async function loopback(listener: RequestListener) {
  const server = createServer(listener).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP address');
  return {
    url: 'http://127.0.0.1:' + address.port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

beforeEach(() => vi.stubEnv('PIXEL_NET_CAFE_ROOM_ID', undefined));
afterEach(() => vi.unstubAllEnvs());

it('reconnects a local run after offline startup and drains the buffered message once', async () => {
  for (const suffix of ['BRIDGE','URL','PORT']) vi.stubEnv('PIXEL_NET_CAFE_'+suffix, undefined);
  vi.useFakeTimers();
  const calls: {url:string; body:any}[] = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    calls.push({url:url.pathname,body:JSON.parse(String(init.body))});
    if (calls.length <= 2) throw new TypeError('offline');
    return Response.json({taskId:'reconnected'});
  });
  try {
    const bridge = createNetCafeBridge({});
    await bridge.start();
    bridge.onLine(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'training'}}));
    await vi.advanceTimersByTimeAsync(10001);
    await bridge.finish({status:'completed'});
    expect(new Set(calls.slice(0,3).map(c=>c.body.runKey)).size).toBe(1);
    expect(calls.filter(c=>c.url.endsWith('/events')).map(c=>c.body.events)).toEqual([
      [{type:'message',payload:{text:'training'}}],
    ]);
    expect(calls.at(-1)?.url).toMatch(/reconnected\/finish$/);
  } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
});

it.each(['request', 'config', 'environment'])('routes start, events and finish to the %s room', async source => {
  vi.stubEnv('PIXEL_NET_CAFE_BRIDGE', undefined);
  const s = await setup();
  const room = await s.ok<Room>('POST', '/rooms', { name: 'bridge', provider: 'codex' });
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const listener = await loopback(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    calls.push({ path: req.url!, body });
    const result = await s.call('POST', req.url!.slice(4), body);
    res.writeHead(result.statusCode).end(result.body);
  });
  try {
    vi.stubEnv('PIXEL_NET_CAFE_ROOM_ID', source === 'environment' ? room.id : 'room-gemini');
    const bridge = createNetCafeBridge({
      request: { title: 'room task', roomId: source === 'request' ? room.id : undefined },
      config: { netCafeUrl: listener.url, roomId: source === 'environment' ? undefined : source === 'config' ? room.id : 'room-gemini' },
    });
    await bridge.start();
    bridge.onLine(JSON.stringify({type:'thread.started',thread_id:'room-thread'}));
    bridge.onLine(JSON.stringify({type:'turn.started',turn:{id:'native-room-turn'}}));
    bridge.onLine(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'room event' } }));
    await bridge.finish({ status: 'completed' });
    const scope = s.rooms.scope(room.id);
    const [task] = scope.store.list();
    expect(task).toMatchObject({ roomId: room.id, title: 'room task', status: 'completed' });
    expect(scope.store.options(task.id)).toMatchObject({watchTurnId:'native-room-turn'});
    const suffix = '?roomId=' + room.id;
    expect(calls.map(c => c.path)).toEqual(['/api/external-runs/start' + suffix,
      '/api/external-runs/' + task.id + '/events' + suffix, '/api/external-runs/' + task.id + '/finish' + suffix]);
    for (const call of calls) expect(call.body).not.toHaveProperty('roomId');
    expect(scope.events.getTaskEvents(task.id, { types: ['message'] }).items).toEqual(
      expect.arrayContaining([expect.objectContaining({ roomId: room.id, payload: { text: 'room event' } })]));
    expect(s.manager.store.list()).toHaveLength(0);
  } finally { await listener.close(); }
});

it('passes numeric CLI usage through the real HTTP bridge once and keeps missing counts unknown', async () => {
  vi.stubEnv('PIXEL_NET_CAFE_BRIDGE',undefined);
  const s = await setup();
  const address = await s.app.listen({host:'127.0.0.1',port:0});
  const bridge = createNetCafeBridge({config:{netCafeUrl:address}});
  await bridge.start();
  const [task] = s.manager.store.list();
  const waiting = s.rooms.scope().tools.call('wait_for_tasks',{taskIds:[task.id]});
  bridge.onLine(JSON.stringify({type:'turn.started',turn_id:'audit'}));
  const receipt = JSON.stringify({type:'turn.completed',turn_id:'audit',usage:{input_tokens:203414,
    cached_input_tokens:0,output_tokens:119,reasoning_output_tokens:40,unexpected:'never-forward'}});
  bridge.onLine(receipt);
  bridge.onLine(receipt);
  await bridge.finish({status:'completed'});
  expect(await waiting).toMatchObject({results:[{status:'completed',taskId:task.id}]});
  const usage = await s.ok('GET','/tasks/'+task.id+'/usage');
  expect(usage).toEqual({status:'partial',requests:null,inputTokens:203414,cachedInputTokens:0,uncachedInputTokens:203414,
    outputTokens:119,reasoningOutputTokens:40,cacheHitRate:0});
  expect(await s.ok('GET','/sessions/'+task.sessionId+'/usage')).toEqual(usage);
  const other = s.rooms.create({provider:'codex',name:'other'});
  expect((await s.call('GET','/tasks/'+task.id+'/usage?roomId='+other.id)).statusCode).toBe(404);
  expect(JSON.stringify(s.events.getEventsAfter(0))).not.toContain('never-forward');
});

it.each([false, true])('completes both waves across a strict older API (commander metadata: %s)', async (metadata) => {
  vi.stubEnv('PIXEL_NET_CAFE_BRIDGE', undefined);
  const token = randomUUID();
  const s = await setup({ token });
  const goal = '两波任务';
  const previousStart = ExternalRunStartRequestSchema.omit({ runKey: true, logicalTaskId: true });
  const startSchema = (metadata ? previousStart : previousStart.omit({
    commanderModel: true, commanderReasoningEffort: true,
  })).strict();
  const eventSchema = ExternalRunEventsRequestSchema.omit({ batchSeq: true }).strict();
  const calls: [string | undefined, number][] = [];
  const mock = await loopback(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    const checked = req.url?.endsWith('/start') ? startSchema.safeParse(body)
      : req.url?.endsWith('/events') ? eventSchema.safeParse(body) : undefined;
    if (checked && !checked.success) {
      calls.push([req.url, 400]);
      res.writeHead(400).end(JSON.stringify({ code: 'VALIDATION_ERROR', details: checked.error.issues }));
      return;
    }
    const result = await s.call('POST', req.url!.slice(4), body, { authorization: req.headers.authorization ?? '' });
    calls.push([req.url, result.statusCode]);
    res.writeHead(result.statusCode).end(result.body);
  });
  try {
    for (let n = 1; n <= 3; n++) {
      const { taskId } = await s.ok<{ taskId: string }>('POST', '/external-runs/start', {
        title: 'Wave 1-' + n, commanderGoal: goal,
      });
      await s.ok('POST', '/external-runs/' + taskId + '/finish', { status: 'completed' });
    }
    const bridges = Array.from({ length: 3 }, (_, n) => createNetCafeBridge({
      request: { goal, title: 'Wave 2-' + (n + 1), commanderModel: 'Gemini test', commanderReasoningEffort: 'high' },
      config: { netCafeUrl: mock.url, netCafeToken: token },
    }));
    vi.stubEnv('PIXEL_NET_CAFE_TOKEN', token);
    await Promise.all(bridges.map(async (bridge, n) => {
      await bridge.start();
      bridge.onLine(JSON.stringify({ type: 'thread.started', thread_id: 'wave-2-thread-' + n }));
      for (let i = 0; i < 21; i++) bridge.onLine('{"type":"turn.started"}');
    }));
    expect((await s.snapshot()).commander).toMatchObject({
      agent: { status: 'running' }, goal: { currentGoal: goal, completedSubtasks: 3, totalSubtasks: 6 },
    });
    await Promise.all(bridges.map(bridge => bridge.finish({ status: 'completed' })));
    expect((await s.snapshot()).commander).toMatchObject({
      agent: { status: 'idle' }, goal: { currentGoal: goal, completedSubtasks: 6, totalSubtasks: 6 },
    });
    expect(s.manager.store.list()).toHaveLength(6);
    expect(calls.filter(([path, status]) => path?.endsWith('/start') && status === 400)).toHaveLength(3);
    expect(calls.filter(([path, status]) => path?.endsWith('/events') && status === 400)).toHaveLength(3);
    expect(calls.filter(([path, status]) => path?.endsWith('/events') && status === 200)).toHaveLength(6);
  } finally { await mock.close(); }
});

it.each(['start', 'finish'])('reports a rejected %s without retrying an authorization error', async route => {
  vi.stubEnv('PIXEL_NET_CAFE_BRIDGE', undefined);
  const calls: string[] = [];
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const mock = await loopback((req, res) => {
    const endpoint = req.url!.split('/').at(-1)!;
    calls.push(endpoint);
    if (endpoint === route) res.writeHead(401).end('sensitive response content');
    else res.end('{"taskId":"task"}');
  });
  try {
    const bridge = createNetCafeBridge({ config: { netCafeUrl: mock.url } });
    await bridge.start();
    await bridge.finish({ status: 'completed' });
    expect(calls).toEqual(route === 'start' ? ['start'] : ['start', 'finish']);
    expect(warning).toHaveBeenCalledExactlyOnceWith(`[Net Cafe] ${route} 上报失败（HTTP 401）`);
  } finally { warning.mockRestore(); await mock.close(); }
});

it('posts start, ordered throttled event batches and finish to a loopback server', async () => {
  const calls: { path?: string; authorized: boolean; body: Record<string, unknown> }[] = [];
  const token = randomUUID();
  const mock = await loopback(async (request, response) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    calls.push({ path: request.url, authorized: request.headers.authorization === 'Bearer ' + token, body: JSON.parse(data) });
    response.end(request.url?.endsWith('/start') ? JSON.stringify({ taskId: 'mapped-task' }) : '{}');
  });
  try {
    vi.stubEnv('PIXEL_NET_CAFE_BRIDGE', undefined);
    vi.stubEnv('PIXEL_NET_CAFE_TOKEN', token);
    vi.stubEnv('PIXEL_NET_CAFE_URL', 'http://127.0.0.1:1');
    vi.stubEnv('PIXEL_NET_CAFE_COMMANDER_MODEL', 'Gemini environment');
    vi.stubEnv('PIXEL_NET_CAFE_COMMANDER_REASONING_EFFORT', 'low');
    const bridge = createNetCafeBridge({
      request: { logicalTaskId: 'explicit-job', netCafeUrl: mock.url + '/override', mode: 'review', commanderModel: ' Gemini request ' },
      config: { netCafeUrl: mock.url, model: 'requested', reasoningEffort: 'high', commanderModel: 'Gemini config', commanderReasoningEffort: 'medium' },
      prompt: 'intro\n## 同步标题', promptFile: 'instruction.md', workspace: 'E:\\project', taskDirectory: 'E:\\work\\同步目标',
    });
    const started = bridge.start();
    bridge.onLine('this is not JSONL');
    const line = (data: unknown) => bridge.onLine(JSON.stringify(data));
    line({ type: 'thread.started', thread_id: 'thread' });
    line({ type: 'turn.started' });
    line({ type: 'model.changed', actualModel: 'routed', actualReasoningEffort: 'medium' });
    line({ type: 'item.started', item: { type: 'command_execution', id: 'command', command: 'fixture' } });
    line({ type: 'item.completed', item: { type: 'command_execution', id: 'command',
      aggregated_output: 'plain prefix ' + token + ' ' + 'x'.repeat(20_000), exit_code: 0 } });
    line({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'item.txt', kind: 'update' }] } });
    line({ type: 'item.updated', item: { type: 'todo_list', items: [{ text: 'check', completed: true }] } });
    await started;
    await expect.poll(() => calls.length).toBe(2);
    line({ type: 'item.completed', item: { type: 'agent_message', text: 'live message' } });
    line({ type: 'error', message: 'retry' });
    line({ type: 'turn.completed', model: 'requested', reasoning_effort: 'high' });
    const answerFile = fileURLToPath(new URL('../../../README.md', import.meta.url));
    await bridge.finish({ status: 'completed', answerFile });
    await bridge.finish({ status: 'completed' });
    expect(calls.map(call => call.path)).toEqual([
      '/api/external-runs/start', '/api/external-runs/mapped-task/events',
      '/api/external-runs/mapped-task/events', '/api/external-runs/mapped-task/finish',
    ]);
    expect(calls.every(call => call.authorized)).toBe(true);
    expect(JSON.stringify(calls.map(call => call.body))).not.toContain(token);
    expect(calls[0].body).toMatchObject({ logicalTaskId: 'explicit-job', title: '同步标题', commanderGoal: '同步目标', workspacePath: 'E:\\project',
      mode: 'review', requestedModel: 'requested', requestedReasoningEffort: 'high',
      commanderModel: 'Gemini request', commanderReasoningEffort: 'medium' });
    expect(calls[1].body).toMatchObject({ externalSessionId: 'thread', actualModel: 'routed', actualReasoningEffort: 'medium' });
    const activity = calls[1].body.events as { type: string; payload: { output?: string } }[];
    expect(activity.map(event => event.type)).toEqual(['status_change', 'tool_start', 'tool_end', 'file_change', 'plan_update']);
    expect(activity[2].payload.output).toHaveLength(1200);
    expect(calls[2].body.events).toMatchObject([
      { type: 'message', payload: { text: 'live message' } },
      { type: 'error', payload: { message: 'retry' } },
      { type: 'status_change', payload: { runtime: 'turn.completed' } },
    ]);
    expect(calls[2].body).not.toHaveProperty('actualModel');
    expect(calls[2].body).not.toHaveProperty('actualReasoningEffort');
    expect(calls[3].body).toMatchObject({ status: 'completed', summary: expect.stringContaining('本地多智能体像素网吧管理系统') });
    const fallback = createNetCafeBridge({ request: { netCafeUrl: mock.url, commanderModel: null } });
    await fallback.start();
    expect(calls[4].body).toMatchObject({ logicalTaskId: calls[4].body.runKey, commanderModel: 'Gemini environment', commanderReasoningEffort: 'low' });
    expect(calls[4].authorized).toBe(false);
    await fallback.finish({ status: 'completed' });
    vi.stubEnv('PIXEL_NET_CAFE_URL', 'http://127.0.0.1:1');
    vi.stubEnv('PIXEL_NET_CAFE_PORT', new URL(mock.url).port);
    const byPort = createNetCafeBridge();
    await byPort.start();
    expect(calls[6].body.logicalTaskId).not.toBe(calls[4].body.logicalTaskId);
    expect(calls[6].authorized).toBe(true);
    await byPort.finish({ status: 'completed' });
  } finally { await mock.close(); }
});

it('is a no-op in dry run, and stops after connection refusal or a non-success response', async () => {
  vi.stubEnv('PIXEL_NET_CAFE_BRIDGE', undefined);
  vi.stubEnv('PIXEL_NET_CAFE_TOKEN', undefined);
  let calls = 0;
  const mock = await loopback((_request, response) => { calls++; response.writeHead(503).end(); });
  const exercise = async (url: string, dryRun = false) => {
    const bridge = createNetCafeBridge({ config: { netCafeUrl: url }, dryRun });
    void bridge.start();
    bridge.onLine('{"type":"turn.completed"}');
    await bridge.finish({ status: 'completed' });
  };
  try {
    await exercise(mock.url, true);
    expect(calls).toBe(0);
    await exercise(mock.url);
    expect(calls).toBe(2);
    vi.stubEnv('PIXEL_NET_CAFE_BRIDGE', '0');
    await exercise(mock.url);
    expect(calls).toBe(2);
  } finally { await mock.close(); }
  vi.stubEnv('PIXEL_NET_CAFE_BRIDGE', undefined);
  await expect(exercise(mock.url)).resolves.toBeUndefined();
  expect(calls).toBe(2);
});

it('stops after retrying when the server never replies', async () => {
  vi.stubEnv('PIXEL_NET_CAFE_BRIDGE', undefined);
  let calls = 0;
  const mock = await loopback(() => { calls++; });
  try {
    const bridge = createNetCafeBridge({ request: { netCafeUrl: mock.url } });
    void bridge.start();
    bridge.onLine('{"type":"turn.started"}');
    await expect(bridge.finish({ status: 'failed' })).resolves.toBeUndefined();
    expect(calls).toBe(2);
  } finally { await mock.close(); }
}, 8000);

it.each([
  ['E:\\work\\01-示例项目PV\\codex-tasks\\Requests\\', undefined, '01-示例项目PV'],
  ['/work/topic/tasks/request/prompts/', undefined, 'topic'],
  ['/work/topic/requests', '手动目标', '手动目标'],
  ['C:\\codex-tasks\\requests', undefined, undefined],
])('extracts the topic from %s', async (taskDirectory, goal, expected) => {
  vi.stubEnv('PIXEL_NET_CAFE_BRIDGE', undefined);
  let actual;
  const mock = await loopback(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    actual = JSON.parse(data).commanderGoal;
    res.end('{"taskId":"task"}');
  });
  try {
    await createNetCafeBridge({ taskDirectory, request: { goal, netCafeUrl: mock.url } }).start();
    expect(actual).toBe(expected);
  } finally { await mock.close(); }
});

it.each(['http failure', 'timeout', 'backlog'])('delivers the terminal result after an event %s', async (failure) => {
  vi.stubEnv('PIXEL_NET_CAFE_BRIDGE', undefined);
  let batches = 0;
  const finishes: unknown[] = [];
  const mock = await loopback(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    if (req.url?.endsWith('/events')) {
      batches++;
      if (failure === 'http failure') res.writeHead(503).end();
      if (failure === 'backlog') setTimeout(() => res.end('{}'), 1700).unref();
    } else if (req.url?.endsWith('/finish')) {
      finishes.push(JSON.parse(data));
      res.writeHead(finishes.length === 1 ? 503 : 200).end('{}');
    } else res.end('{"taskId":"task"}');
  });
  try {
    const bridge = createNetCafeBridge({ request: { netCafeUrl: mock.url } });
    await bridge.start();
    for (let n = 0; n < 65; n++) bridge.onLine('{"type":"turn.started"}');
    await Promise.all([bridge.finish({ status: 'failed', error: 'worker exited' }), bridge.finish({ status: 'completed' })]);
    expect(batches).toBe(failure === 'http failure' ? 8 : 2);
    expect(finishes).toEqual(Array(2).fill({ status: 'failed', message: expect.stringContaining('worker exited；活动同步缺口') }));
  } finally { await mock.close(); }
}, 10_000);

it('retries lost start and event replies with the same keys and continues reporting', async () => {
  vi.stubEnv('PIXEL_NET_CAFE_BRIDGE', undefined);
  const starts: unknown[] = [], batches: { batchSeq: number; events: unknown[] }[] = [], finishes: unknown[] = [];
  const mock = await loopback(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    if (req.url?.endsWith('/start')) {
      starts.push(body);
      if (starts.length === 1) return res.destroy();
      res.end('{"taskId":"task"}');
    } else if (req.url?.endsWith('/events')) {
      batches.push(body);
      if (batches.length === 1) return res.writeHead(503).end();
      res.end('{}');
    } else { finishes.push(body); res.end('{}'); }
  });
  try {
    const bridge = createNetCafeBridge({ config: { netCafeUrl: mock.url } });
    await bridge.start();
    for (let n = 0; n < 21; n++) bridge.onLine('{"type":"turn.started"}');
    await bridge.finish({ status: 'completed' });
    expect(starts).toHaveLength(2);
    expect(starts[0]).toMatchObject({ runKey: expect.any(String) });
    expect(starts[1]).toEqual(starts[0]);
    expect(batches.map(b => [b.batchSeq, b.events.length])).toEqual([[1,20],[1,20],[2,1]]);
    expect(batches[1]).toEqual(batches[0]);
    expect(finishes).toEqual([{ status: 'completed' }]);
  } finally { await mock.close(); }
});
