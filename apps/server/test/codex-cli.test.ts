import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '@pixel-net-cafe/config';
import type { Room } from '@pixel-net-cafe/shared';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { setup } from './helpers.js';
import { project } from './wave2-fixtures.js';
import { childEnvironment } from '../src/adapters/codex/process.js';
import { TurnEvents } from '../src/adapters/codex/events.js';
import { CodexCliCommander } from '../src/adapters/codex/commander.js';
import { handleAction } from '../src/adapters/codex/actions.js';
import type { WorkerContext } from '../src/adapters/codex/index.js';

it('bounds worker reads and lets workers continue without splitting a surrogate pair',async () => {
  const {defaultWorkspace} = project();
  const content = 'x'.repeat(15999)+'🖥️中文末尾';
  writeFileSync(join(defaultWorkspace,'sample.txt'),content);
  const ctx = {event:vi.fn(),ready:vi.fn(),options:{mode:'review'}} as unknown as WorkerContext;
  const read = (offset:number) => handleAction(JSON.stringify({pncAction:{op:'read',path:'sample.txt',offset}}),ctx,
    defaultWorkspace,new AbortController().signal,vi.fn(),vi.fn());
  expect(await read(0)).toContain('offset=15999');
  expect(ctx.event).toHaveBeenLastCalledWith('tool_end',expect.objectContaining({truncated:true}));
  expect(await read(15999)).toBe('🖥️中文末尾');
  expect(ctx.event).toHaveBeenLastCalledWith('tool_end',expect.objectContaining({truncated:false}));
  writeFileSync(join(defaultWorkspace,'sample.txt'),Buffer.alloc(2*1024*1024+1));
  await expect(read(0)).rejects.toThrow('2 MiB');
  expect(JSON.stringify((ctx.event as ReturnType<typeof vi.fn>).mock.calls)).not.toContain('中文末尾');
});

it('selects the platform null device for approved publish without executing git',async()=>{
  const {defaultWorkspace} = project();
  const ctx = {event:vi.fn(),ready:vi.fn(),options:{mode:'change'},task:{title:'fixture'},
    approval:async()=>({status:'approved'})} as unknown as WorkerContext;
  const command = vi.fn(async()=> 'ok');
  await handleAction('{"pncAction":{"op":"publish"}}',ctx,defaultWorkspace,new AbortController().signal,command,vi.fn());
  expect(command).toHaveBeenCalledWith('git',['-c','core.hooksPath='+(process.platform==='win32'?'NUL':'/dev/null'),'push','origin','HEAD']);
});

it('uses the latest room budgets before a running worker continues and rejects invalid limits',async()=>{
  const s = await setup({production:true,config:{...project(),workerTurnBudget:0,workerRepeatLimit:0}});
  const room = s.rooms.create({name:'budget',provider:'codex'});
  const suffix = '?roomId='+room.id;
  const path = '/settings/runtime'+suffix;
  await s.ok('PUT',path,{worktreeIsolationEnabled:false});
  for (const value of [-1,1.5,Number.MAX_SAFE_INTEGER+1,'10']) {
    for (const name of ['workerTurnBudget','workerInputTokenBudget','workerRepeatLimit'])
      expect((await s.call('PUT',path,{[name]:value})).statusCode).toBe(400);
  }
  const job = await s.ok<{id:string}>('POST','/tasks'+suffix,{title:'budget turns',description:'hot update'});
  const limits = {workerTurnBudget:1,workerInputTokenBudget:512,workerRepeatLimit:1};
  expect(await s.ok('PUT',path,limits)).toMatchObject(limits);
  expect(await s.ok('GET','/settings/runtime')).toMatchObject({workerTurnBudget:0,workerInputTokenBudget:0,workerRepeatLimit:0});
  const scope = s.rooms.scope(room.id);
  await vi.waitFor(()=>expect(scope.store.get(job.id).status).toBe('waiting'),{timeout:15000});
  const [approval] = scope.snapshot.read().pendingApprovals;
  expect(approval.summary).toMatch(/1 轮 CLI.*1024 Token.*连续 1 次/);
  await s.ok('PUT',path,{workerTurnBudget:0,workerInputTokenBudget:0,workerRepeatLimit:0});
  await s.ok('POST','/approvals/'+approval.id+'/decision'+suffix,{decision:'approved',idempotencyKey:'hot'});
  expect(await scope.tools.call('wait_for_tasks',{taskIds:[job.id]})).toMatchObject({results:[{status:'completed'}]});
});

it.each([
  ['budget turns',{workerTurnBudget:1},'approved',1],
  ['budget tokens',{workerInputTokenBudget:1000},'rejected',1],
  ['repeat',{workerRepeatLimit:3},'rejected',3],
] as const)('pauses before continuing on %s and respects the decision', async (title,limits,decision,count) => {
  const config = {...project(),...limits};
  writeFileSync(join(config.defaultWorkspace,'repeat.txt'),'repeat-marker');
  const s = await setup({config,production:true});
  await s.ok('PUT','/settings/runtime',{worktreeIsolationEnabled:false});
  const task = await s.create(title);
  await vi.waitFor(()=>expect(s.manager.store.get(task.id).status).toBe('waiting'),{timeout:12000});
  const [approval] = (await s.snapshot()).pendingApprovals;
  expect(approval.reasonCode).toBe('worker_budget');
  const starts = () => s.events.getTaskEvents(task.id).items.filter(e => (e.payload as any).runtime === 'turn.started');
  expect(starts()).toHaveLength(count);
  const waiting = s.rooms.scope().tools.call('wait_for_tasks',{taskIds:[task.id]});
  await s.ok('POST','/approvals/'+approval.id+'/decision',{decision,idempotencyKey:'continue'});
  expect(await waiting).toMatchObject({results:[{status:decision==='approved'?'completed':'failed'}]});
  expect(starts()).toHaveLength(count + Number(decision==='approved'));
},20000);

it('only inherits allowlisted CLI environment variables', () => {
  const keys = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'ANTHROPIC_API_KEY', 'PIXEL_NET_CAFE_TOKEN',
    'FIXTURE_PARTNER_CREDENTIAL', 'Git_Fixture_Credential', 'SSL_CERT_FIXTURE_CREDENTIAL'];
  try {
    for (const key of keys) vi.stubEnv(key, 'provider-fixture');
    vi.stubEnv('CODEX_HOME', 'fixture-home');
    vi.stubEnv('https_proxy', 'http://proxy.example');
    const env = childEnvironment();
    for (const key of keys) expect(env[key]).toBeUndefined();
    expect(env.CODEX_HOME).toBe('fixture-home');
    expect(childEnvironment({ CODEX_HOME: 'configured-home', FIXTURE_PROJECT: 'explicit' }))
      .toMatchObject({ CODEX_HOME: 'configured-home', FIXTURE_PROJECT: 'explicit' });
    expect(Object.entries(env).find(([key, value]) => key.toLowerCase() === 'https_proxy' && value === 'http://proxy.example')).toBeDefined();
  } finally { vi.unstubAllEnvs(); }
});

const commanderConfig = { codexEntry: fileURLToPath(new URL('./fixtures/codex-commander.mjs', import.meta.url)), windowsDesktop: null };

it('decodes split UTF-8, CRLF and an unterminated final event at the byte boundary', () => {
  const turn = new TurnEvents({ event: vi.fn(), verifiedModel: vi.fn(), externalSession: vi.fn(), progress: vi.fn() });
  const message = Buffer.from(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '中文' } }));
  const split = message.indexOf(Buffer.from('中')) + 1;
  turn.write(message.subarray(0, split));
  turn.write(Buffer.concat([message.subarray(split), Buffer.alloc(512 * 1024 - message.length, 32), Buffer.from('\r')]));
  turn.write(Buffer.from('\n{"type":"turn.completed"}'));
  turn.flushLine();
  expect(turn.lastMessage).toBe('中文');
  expect(turn.completed).toBe(true);
});

it.each([['long line', '512 KiB'], ['stdout budget', '4 MiB'], ['event budget', '1024']])(
  'stops the live commander on %s and settles its lease and unverified model', async (instruction, limit) => {
    const s = await setup({ config: commanderConfig });
    const room = await s.ok<Room>('POST', '/rooms', { provider: 'codex', name: 'bounded' });
    const scope = s.rooms.scope(room.id);
    const response = await s.call('POST', '/rooms/' + room.id + '/command', { instruction });
    expect(response.statusCode).toBe(503);
    expect(response.json().message).toContain(limit);
    expect(scope.agents.get(room.commanderId)).toMatchObject({ status: 'idle', modelMetadata: { verification: 'unknown', actualModel: null } });
    const events = scope.events.getEventsAfter(0).filter(event => event.source === 'codex');
    const started = events.find(event => (event.payload as { runtime?: string }).runtime === 'process.started');
    const pid = (started!.payload as { pid: number }).pid;
    expect(() => process.kill(pid, 0)).toThrow();
    if (instruction === 'event budget') expect(events.filter(e => e.type === 'message')).toHaveLength(1023);
  }, 15_000);

it('settles a missing CLI and preserves a receipt when the CLI later exits nonzero', async () => {
  for (const [config, verification, actualModel] of [
    [{ windowsDesktop: null }, 'unknown', null], [commanderConfig, 'confirmed', 'fixture-confirmed'],
  ] as const) {
    const s = await setup({ config });
    const room = await s.ok<Room>('POST', '/rooms', { provider: 'codex', name: 'failed' });
    const response = await s.call('POST', '/rooms/' + room.id + '/command', { instruction: 'confirmed then exit' });
    expect(response.statusCode).toBe(503);
    expect(s.rooms.scope(room.id).agents.get(room.commanderId)).toMatchObject({ status: 'idle', modelMetadata: { verification, actualModel } });
  }
});

it('exposes the active thread in its room and clears it and pending metadata after cancellation', async () => {
  const s = await setup({ config: commanderConfig });
  const room = await s.ok<Room>('POST', '/rooms', { provider: 'codex', name: 'cancel' });
  const scope = s.rooms.scope(room.id);
  const commander = new CodexCliCommander({ ...loadConfig({}), ...commanderConfig }, scope.store, scope.agents, scope.events, scope.snapshot, s.rooms.pendingCommands,
    id => s.rooms.claimCommanderThread(room.id, id));
  const controller = new AbortController();
  let observed: string | null = null;
  scope.events.listeners.add(event => {
    if ((event.payload as { runtime?: string }).runtime === 'thread.started') {
      observed = commander.activeThreadId;
      controller.abort();
    }
  });
  await expect(commander.command({ instruction: 'wait for cancellation' }, undefined, controller.signal)).rejects.toMatchObject({ status: 503 });
  expect(observed).toEqual(expect.any(String));
  expect(scope.store.session(room.commanderSessionId).externalSessionId).toBe(observed);
  expect(commander.activeThreadId).toBeNull();
  expect(scope.agents.get(room.commanderId)).toMatchObject({ status: 'idle', modelMetadata: { verification: 'unknown' } });
});

it('keeps raw tool arguments internal and tags the stored reply with its CLI thread and item', async () => {
  const s = await setup({ config: commanderConfig });
  const room = await s.ok<Room>('POST', '/rooms', { provider: 'codex', name: 'reply' });
  const scope = s.rooms.scope(room.id), route = '/rooms/' + room.id + '/command';
  scope.manager.startExternal({ title:'redaction', source:'bridge', description:'', mode:'review', requestedModel:'sk-fixture-worker' });
  const call = vi.spyOn(scope.tools, 'call');
  const reply = await s.ok<{ sessionId: string; response: string; result: { currentGoal: string } }>('POST', route, { instruction: 'sensitive goal' });
  expect(call).toHaveBeenCalledWith('report_commander_goal', { goal: 'Bearer synthetic-codex-marker' });
  expect(reply.result.currentGoal).toBe('Bearer [REDACTED]');
  expect(JSON.stringify(reply)).not.toMatch(/synthetic-codex-marker|sk-fixture-worker/);
  expect(JSON.stringify(scope.snapshot.goal())).not.toContain('synthetic-codex-marker');
  expect(JSON.stringify(s.rooms.list())).not.toContain('synthetic-codex-marker');
  const message = scope.events.getSessionEvents(room.commanderSessionId, { types: ['message'] }).items[0];
  expect(message.payload).toMatchObject({ text: reply.response, externalSessionId: reply.sessionId, itemId: 'item-1' });
  vi.stubEnv('FIXTURE_PARTNER_CREDENTIAL', 'synthetic-partner-value');
  try {
    const inspect = await s.ok<{ response: string }>('POST', route, { instruction: 'inspect' });
    expect(JSON.parse(inspect.response)).toMatchObject({ resumed: true, hasUnlistedCredential: false });
  } finally { vi.unstubAllEnvs(); }
});

it('parses real pipe traffic, verifies routed metadata, persists external ID and resumes a steer', async () => {
  const config = project(), s = await setup({ config, production: true });
  const t = await s.create('verified',{ requestedModel: 'requested', requestedReasoningEffort: 'high' });
  expect((await s.snapshot()).agents.find(a => a.id === t.workerId)?.modelMetadata.verification).toBe('pending');
  await vi.waitFor(() => expect(s.manager.store.get(t.id).status).toBe('running'));
  await s.ok('POST','/tasks/'+t.id+'/steer',{ instruction:'follow-up' });
  await vi.waitFor(() => expect(s.manager.store.get(t.id).status).toBe('completed'),{ timeout:6000 });
  const history = s.events.getTaskEvents(t.id).items;
  for (const type of ['tool_start','tool_end','file_change','message','plan_update','progress','model_change','status_change'])
    expect(history.some(e=>e.type===type)).toBe(true);
  expect(history.find(e=>e.type==='tool_end')?.rawPayload).toMatchObject({ type:'item.completed' });
  expect(history.some(e=>e.type==='message' && JSON.stringify(e.payload).includes('resumed follow-up'))).toBe(true);
  expect(s.manager.store.session(t.sessionId!).externalSessionId).toBeTruthy();
  expect(history.map(e=>e.payload)).toContainEqual(expect.objectContaining({ modelMetadata: expect.objectContaining({
    requestedModel:'requested', actualModel:'routed-model', requestedReasoningEffort:'high', actualReasoningEffort:'medium', verification:'confirmed' }) }));
  // The resumed turn gave no receipt.
  expect((await s.snapshot()).agents.find(a => a.id === t.workerId)?.modelMetadata).toMatchObject({
    actualModel:null,actualReasoningEffort:null,lastVerifiedAt:null,verification:'unknown' });
});

it('links a missing CLI 503 to its persisted failed task without allocating a seat', async () => {
  const s = await setup({production:true});
  const res = await s.call('POST','/tasks',{title:'unavailable',description:'test'});
  expect(res.statusCode).toBe(503);
  const err = res.json();
  expect(err.code).toBe('RUNTIME_UNAVAILABLE');
  expect(s.manager.store.get(err.details.taskId)).toMatchObject({ status:'failed',workerId:null });
});

it.each(['exit','incomplete'])('persists failed on %s and releases the seat', async name => {
  const s = await setup({ config:project(), production:true });
  const task = await s.create(name);
  await vi.waitFor(()=>expect(s.manager.store.get(task.id).status).toBe('failed'),{ timeout:6000 });
  expect(s.events.getTaskEvents(task.id).items.some(e=>e.type==='error')).toBe(true);
  expect((await s.snapshot()).seats.every(seat=>!seat.taskId)).toBe(true);
});

it('interrupts both launcher and grandchild before releasing the task', async () => {
  const s = await setup({ config: project(), production:true });
  const task = await s.create('hang');
  await vi.waitFor(() => expect(s.manager.store.get(task.id).worktreePath).toBeTruthy());
  const file = join(s.manager.store.get(task.id).worktreePath!, 'children.json');
  await vi.waitFor(()=>expect(existsSync(file)).toBe(true),{ timeout:6000 });
  const pids = JSON.parse(readFileSync(file,'utf8'));
  await s.ok('POST','/tasks/'+task.id+'/interrupt');
  for (const pid of pids) expect(()=>process.kill(pid,0)).toThrow();
  expect(s.manager.store.get(task.id).status).toBe('cancelled');
});

it('reaps worker and descendant when the backend exits abruptly', async () => {
  const config = project();
  const parent = fork(fileURLToPath(new URL('./fixtures/orphan-parent.mjs', import.meta.url)), [JSON.stringify(config)],
    { execArgv:['--import','tsx'], stdio:['ignore','ignore','inherit','ipc'] });
  const [task] = await once(parent,'message');
  const file = join(config.dataDir, 'worktrees', task.id, 'children.json');
  try {
    await vi.waitFor(()=>expect(existsSync(file)).toBe(true),{ timeout:8000 });
    const pids = JSON.parse(readFileSync(file,'utf8'));
    const exited = once(parent,'exit');
    parent.send('crash');
    await exited;
    await vi.waitFor(()=>{ for (const pid of pids) expect(()=>process.kill(pid,0)).toThrow(); },{ timeout:8000 });
  } finally { if (parent.connected) parent.send('crash'); }
}, 20000);

const desktopLauncher = process.env.PIXEL_NET_CAFE_DESKTOP_LAUNCHER;
it.skipIf(process.platform !== 'win32' || !desktopLauncher || !existsSync(desktopLauncher))('runs the CLI fixture through the installed WinSta0 Default launcher', async () => {
  const config = { ...project(), desktopLauncher, windowsDesktop: 'WinSta0\\Default' };
  const s = await setup({config,production:true});
  const task = await s.create('desktop');
  await vi.waitFor(()=>expect(s.manager.store.get(task.id)).toMatchObject({status:'completed',errorMessage:null}),{timeout:15000});
}, 20000);

it.each(['approved','rejected'] as const)('gates actual workspace write on owner decision %s', async decision => {
  const config = project(), s = await setup({ config, production:true });
  await s.ok('PUT','/settings/runtime',{worktreeIsolationEnabled:false});
  const t = await s.create('write');
  await vi.waitFor(()=>expect(s.manager.store.get(t.id).status).toBe('waiting'),{timeout:6000});
  const [a] = (await s.snapshot()).pendingApprovals;
  const file = join(config.defaultWorkspace,'from-agent.txt');
  expect(existsSync(file)).toBe(false);
  expect(a.category).toBe('modify_main_branch');
  await s.ok('POST','/approvals/'+a.id+'/decision',{decision,idempotencyKey:'test'});
  await vi.waitFor(()=>expect(s.manager.store.get(t.id).status).toBe(decision==='approved'?'completed':'failed'),{timeout:6000});
  expect(existsSync(file)).toBe(decision==='approved');
});

it('reaps a background helper when its launcher exits successfully first', async () => {
  const { dataDir } = project();
  const supervisor = fork(new URL('../scripts/worker-supervisor.mjs', import.meta.url), [], {
    cwd: dataDir, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const closed = once(supervisor, 'close');
  supervisor.send({ exe: process.execPath, args: ['-e', `
    const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'],
      { detached: process.platform === 'win32', stdio: 'ignore' });
    require('node:fs').writeFileSync('helper.pid', String(helper.pid));
    helper.unref();
  `] });
  expect((await closed)[0]).toBe(0);
  const pid = Number(readFileSync(join(dataDir, 'helper.pid'), 'utf8'));
  await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }).toBe(false);
});

it('reaps the commander once when its deadline and room archive coincide', async () => {
  const s=await setup({config:commanderConfig});
  const room=s.rooms.create({name:'deadline',provider:'codex'});
  const scope=s.rooms.scope(room.id), deadline=new AbortController();
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  const clock=vi.spyOn(AbortSignal,'timeout').mockImplementation(ms=>ms===120000?deadline.signal:timeout(ms));
  try {
    const ready=new Promise<void>(resolve=>scope.events.listeners.add(e=>{
      if ((e.payload as {runtime?:string}).runtime==='thread.started') resolve();
    }));
    const response=s.call('POST','/rooms/'+room.id+'/command',{instruction:'wait for cancellation'});
    const command=Promise.resolve(response);
    await ready;
    const started=scope.events.getEventsAfter(0).find(e=>(e.payload as {runtime?:string}).runtime==='process.started')!;
    const pid=(started.payload as {pid:number}).pid;
    deadline.abort(new DOMException('deadline','TimeoutError'));
    const archived=s.rooms.archive(room.id);
    expect((await command).statusCode).toBe(503);
    expect((await archived).status).toBe('archived');
    expect(scope.agents.get(room.commanderId)).toMatchObject({status:'idle',modelMetadata:{verification:'unknown'}});
    expect(()=>process.kill(pid,0)).toThrow();
  } finally { clock.mockRestore(); }
},15000);
