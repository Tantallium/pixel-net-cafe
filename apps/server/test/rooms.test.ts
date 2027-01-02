import { tmpdir } from 'node:os';
import { SQLite } from '@pixel-net-cafe/database';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { expect, it } from 'vitest';
import type { Approval, Room, RoomSummary, SystemSnapshot, Task, WsServerFrame } from '@pixel-net-cafe/shared';
import { setup } from './helpers.js';

it('seeds existing rooms once on a partial budget migration and keeps limits isolated after restart',async()=>{
  const dbPath = resolve(mkdtempSync(resolve(tmpdir(),'pnc-upgrade-')),'fixture.db');
  const original = await setup({dbPath});
  const room = original.rooms.create({provider:'codex',name:'existing'});
  const route = '/settings/runtime?roomId='+room.id;
  await original.ok('PUT',route,{workerRepeatLimit:1,defaultWorkerModel:'preserve'});
  await original.close();
  const fixture = new SQLite(dbPath);
  try {
    fixture.exec(`ALTER TABLE runtime_settings DROP COLUMN worker_turn_budget;
      UPDATE rooms SET worker_settings=json_remove(worker_settings,'$.workerTurnBudget') WHERE worker_settings IS NOT NULL`);
  } finally { fixture.close(); }
  const upgraded = await setup({dbPath,config:{workerTurnBudget:7}});
  await upgraded.ok('PUT','/settings/runtime',{workerTurnBudget:4});
  await upgraded.close();
  const reopened = await setup({dbPath,config:{workerTurnBudget:9}});
  expect(await reopened.ok('GET',route)).toMatchObject({workerTurnBudget:7,workerRepeatLimit:1,defaultWorkerModel:'preserve'});
  expect(await reopened.ok('GET','/settings/runtime')).toMatchObject({workerTurnBudget:4});
});

it('isolates commands, identities, goals, queue, seats, approvals and archive across providers', async () => {
  const s = await setup();
  const open = (provider: string) => s.ok<Room>('POST', '/rooms', { name: provider, provider, maxConcurrency: 1 });
  const gpt = await open('codex'), gem = await open('gemini');
  const route = '/rooms/' + gpt.id, query = '?roomId=' + gpt.id;
  expect((await s.ok<RoomSummary[]>('GET','/rooms')).map(r => r.provider)).toEqual(['gemini','codex','gemini']);
  expect(await s.ok('GET', route)).toMatchObject(gpt);
  expect((await s.call('POST', '/rooms', { provider: 'codex', name: 'bad', typo: true })).statusCode).toBe(400);
  expect((await s.call('PATCH', route, { status: 'archived' })).statusCode).toBe(400);
  expect(await s.ok('PATCH', route, { name: '夜班', model: 'room-model', reasoningEffort: 'medium' })).toMatchObject({ name: '夜班' });
  await s.ok('PUT','/settings/runtime' + query,{ defaultWorkerModel:'night-worker', worktreeIsolationEnabled:false });
  expect((await s.snapshot()).runtimeSettings.defaultWorkerModel).not.toBe('night-worker');
  await s.ok('POST', route + '/goal', { goal: '夜班目标' });
  await s.ok('POST', '/commander/goal', { goal: '日班目标' });
  const one = await s.ok<Task>('POST', route + '/dispatch', { title: '第一项', description: 'GPT' });
  const two = await s.ok<Task>('POST', '/tasks', { roomId: gpt.id, title: '第二项', description: 'GPT' });
  const other = await s.ok<Task>('POST', '/tasks?roomId=' + gem.id, { title: '对照', description: 'Gemini' });
  const snap = () => s.ok<SystemSnapshot>('GET','/snapshot' + query);
  const ask = await s.ok<Approval>('POST','/approvals' + query, { taskId: one.id, agentId: one.workerId,
    category: 'other', title: '确认任务', summary: '核对', reasonCode: 'test', commandOrPath: 'test' });
  expect(await snap()).toMatchObject({ activeRoomId: gpt.id, commander: { agent: { id: gpt.commanderId, avatarVariant: 'commander_gpt',
    status: 'running', modelMetadata: { requestedModel: 'room-model' } }, goal: { currentGoal: '夜班目标' } },
    pendingApprovals: [{ id: ask.id }], queuedTaskCount: 1, seats: [{ slotIndex: 0, taskId: one.id }] });
  expect(await s.snapshot()).toMatchObject({ commander: { agent: { status: 'idle' }, goal: { currentGoal: '日班目标' } }, tasks: [], pendingApprovals: [] });
  expect((await s.call('GET','/tasks/' + one.id)).statusCode).toBe(404);
  expect((await s.call('POST',route + '/dispatch',{ parentTaskId: other.id, title:'x', description:'x' })).statusCode).toBe(404);
  expect((await s.call('POST','/approvals/' + ask.id + '/decision', { decision:'approved', idempotencyKey:'x' })).statusCode).toBe(404);
  await s.ok('PATCH', route, { maxConcurrency: 2 });
  expect((await snap()).seats.map(seat => seat.taskId)).toEqual([one.id,two.id]);
  await s.ok('POST', '/external-runs/start' + query, { title:'外部运行', runKey:'same' });
  const defaultRun = await s.ok<{taskId:string}>('POST','/external-runs/start', { title:'默认', runKey:'same' });
  expect(await s.ok('DELETE', route)).toMatchObject({ status:'archived' });
  expect((await s.snapshot()).tasks[0].id).toBe(defaultRun.taskId);
  expect(s.rooms.scope(gem.id).agents.get(gem.commanderId).status).toBe('running');
  expect((await s.call('GET','/snapshot' + query)).statusCode).toBe(409);
  expect((await s.call('DELETE','/rooms/room-gemini')).statusCode).toBe(409);
  expect(s.rooms.db.sqlite.prepare("select count(*) n from seats where room_id=? and status<>'free'").get(gpt.id)).toEqual({ n:0 });
});

it('runs the Codex commander under the supervisor, routes its tool and resumes the actual session', async () => {
  const config = { codexEntry: fileURLToPath(new URL('./fixtures/codex-commander.mjs', import.meta.url)), windowsDesktop: null,
    codexHome: resolve('test-results','fixture-codex-home') };
  const s = await setup({ config });
  const room = await s.ok<Room>('POST','/rooms', { name:'GPT', provider:'codex', model:'requested', reasoningEffort:'low' });
  const command = (instruction:string) => s.ok<{sessionId:string;response:string}>('POST','/rooms/' + room.id + '/command', { instruction });
  const first = await command('set goal');
  const duplicate = await s.call('POST','/rooms',{name:'另一房间',provider:'codex',externalThreadId:first.sessionId});
  expect(duplicate.statusCode).toBe(409);
  expect(duplicate.json().code).toBe('CONFLICT');
  const second = await command('inspect');
  expect(JSON.parse(second.response)).toMatchObject({ resumed:true, id:first.sessionId, model:'requested', home:config.codexHome });
  const scope = s.rooms.scope(room.id);
  expect(scope.snapshot.read().commander).toMatchObject({ agent:{status:'idle',modelMetadata:{actualModel:'fixture-confirmed',
    actualReasoningEffort:'high',verification:'confirmed'}},goal:{currentGoal:'GPT 房间目标'} });
  expect(scope.events.getSessionEvents(room.commanderSessionId).items.map(e => e.type)).toEqual(expect.arrayContaining(['message','model_change','tool_end']));
  expect((await s.snapshot()).commander.goal.currentGoal).toBe('');
});

it('delivers only the subscribed room on live and replay frames with interleaved global sequence numbers', async () => {
  const s = await setup();
  const room = await s.ok<Room>('POST','/rooms',{ name:'订阅房间', provider:'codex' });
  const scope = s.rooms.scope(room.id);
  const cursor = scope.events.latest();
  scope.snapshot.setGoal({goal:'离线期间'});
  s.events.append({ type:'message', payload:{text:'默认大厅'} });
  const address = (await s.app.listen({port:0,host:'127.0.0.1'})).replace('http:','ws:');
  const socket = new WebSocket(address + '/ws?roomId=' + room.id + '&lastSequence=' + cursor);
  const frames: WsServerFrame[] = [];
  socket.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
  await once(socket,'open');
  try {
    scope.events.append({type:'message',payload:{text:'实时消息'}});
    s.events.append({type:'message',payload:{text:'另一个房间'}});
    await expect.poll(() => frames.some(f => f.kind === 'event')).toBe(true);
    const events = frames.flatMap(f => f.kind === 'events_batch' ? f.data : f.kind === 'event' ? [f.data] : []);
    expect(events.map(e => e.sequence)).toEqual(scope.events.getEventsAfter(cursor).map(e => e.sequence));
    expect(events.every(e => e.roomId === room.id)).toBe(true);
    expect(frames[0]).toMatchObject({kind:'snapshot',data:{activeRoomId:room.id}});
  } finally { socket.close(); }
});

it('claims both commander thread columns atomically and releases ownership on archive', async () => {
  const s = await setup();
  const a = s.rooms.create({ provider: 'codex', name: 'A', externalThreadId: 'thread-A' });
  const b = s.rooms.create({ provider: 'codex', name: 'B' });
  const session = (room: Room) => s.rooms.scope(room.id).store.session(room.commanderSessionId);
  const count = s.rooms.list().length;
  expect(() => s.rooms.claimCommanderThread(b.id, 'thread-A')).toThrow(expect.objectContaining({ status: 409 }));
  expect(() => s.rooms.create({ provider: 'codex', name: 'C', externalThreadId: 'thread-A' }, true))
    .toThrow(expect.objectContaining({ code: 'CONFLICT' }));
  expect(s.rooms.list()).toHaveLength(count);
  expect(s.rooms.get(b.id).externalThreadId).toBeNull();
  expect(session(b).externalSessionId).toBeNull();
  await s.rooms.archive(a.id);
  expect(s.rooms.findOwnerRoomByCommanderThread('thread-A')).toBeUndefined();
  s.rooms.claimCommanderThread(b.id, 'thread-A');
  expect(s.rooms.findOwnerRoomByCommanderThread('thread-A')?.id).toBe(b.id);
  expect(session(b).externalSessionId).toBe('thread-A');
  expect(s.rooms.get(a.id).externalThreadId).toBe('thread-A');
});

it('rejects Gemini reasoning effort on create and patch and keeps historical rooms readable', async () => {
  const s = await setup();
  const invalid = await s.call('POST','/rooms',{ provider:'gemini', name:'unused', reasoningEffort:'high' });
  expect(invalid.statusCode).toBe(400);
  expect(invalid.json().code).toBe('VALIDATION_ERROR');
  const g = s.rooms.create({ provider:'gemini', name:'Gemini', reasoningEffort:null });
  expect(s.rooms.scope(g.id).agents.get(g.commanderId).modelMetadata.requestedReasoningEffort).toBeNull();
  const patch = await s.call('PATCH','/rooms/' + g.id,{ name:'changed', reasoningEffort:'high' });
  expect(patch.statusCode).toBe(400);
  expect(patch.json().code).toBe('VALIDATION_ERROR');
  expect(s.rooms.get(g.id).name).toBe('Gemini');
  s.rooms.db.sqlite.prepare("UPDATE rooms SET reasoning_effort='legacy' WHERE id='room-gemini'").run();
  expect(await s.ok('GET','/rooms/room-gemini')).toMatchObject({ reasoningEffort:'legacy' });
  expect((await s.snapshot()).activeRoomId).toBe('room-gemini');
});

it('requires an authorized existing observed workspace for commands and dispatch', async () => {
  const s = await setup();
  const root = s.manager.store.settings().defaultWorkspace;
  const outside = mkdtempSync(resolve('test-results', 'observed-'));
  const inside = mkdtempSync(resolve(root, 'observed-'));
  const room = s.rooms.create({ provider:'codex', name:'watch', workspacePath:outside }, true);
  const api = '/rooms/' + room.id;
  const scope = s.rooms.scope(room.id);
  for (const [cwd, status] of [[outside,403],[resolve(inside, 'missing'),400]] as const) {
    s.rooms.update(room.id, { workspacePath:cwd });
    expect(scope.snapshot.read().runtimeSettings.defaultWorkspace).toBe(root);
    expect((await s.call('POST', api + '/command', { instruction:'inspect' })).statusCode).toBe(status);
    expect((await s.call('POST', api + '/dispatch', { title:'dispatch', description:'check' })).statusCode).toBe(status);
    expect((await s.call('POST', '/tasks?roomId=' + room.id, { title:'absolute', description:'check', workspacePath:root })).statusCode).toBe(status);
  }
  expect(s.runner.starts).toHaveLength(0);
  expect(scope.store.list()).toHaveLength(0);
  await s.ok('PUT','/settings/runtime?roomId=' + room.id,{ defaultWorkspace:outside, worktreeIsolationEnabled:false });
  expect(s.rooms.get(room.id).workspacePath).toBe(resolve(inside, 'missing'));
  const subdir = resolve(outside,'child');
  mkdirSync(subdir);
  s.rooms.update(room.id, { workspacePath:subdir });
  await s.ok('POST', api + '/dispatch', { title:'authorized', description:'check' });
  expect(s.runner.starts[0].options.workspacePath).toBe(subdir);
});

it('preserves root turn outcome alongside successful children and resets it for a new goal', async () => {
  const s = await setup();
  const { snapshot, manager } = s.rooms.scope();
  snapshot.setGoal({ goal:'root' });
  expect(snapshot.goal()).not.toHaveProperty('rootTurnOutcome');
  const child = manager.startExternal({ title:'child', description:'', mode:'review', source:'codex-watch' });
  manager.finishExternal(child.taskId, { status:'completed' });
  for (const outcome of ['running','aborted','failed','completed'] as const) {
    snapshot.observedProgress(outcome === 'completed', true, outcome);
    snapshot.observedProgress(false, true);
    expect((await s.snapshot()).commander.goal).toMatchObject({ rootTurnOutcome:outcome, completedSubtasks:1, totalSubtasks:1 });
  }
  expect(snapshot.setGoal({ goal:'next' })).not.toHaveProperty('rootTurnOutcome');
});

it('rejects roomId on each global endpoint and still checks conflicting scoped IDs', async () => {
  const s = await setup();
  for (const [method, path] of [
    ['GET','/health'], ['GET','/quotas'], ['POST','/quotas/refresh'], ['GET','/rooms'], ['POST','/rooms'],
    ['GET','/mcp/tools'], ['GET','/codex-watcher/status'], ['POST','/codex-watcher/scan'],
  ] as const) {
    const response = await s.call(method, path + '?roomId=room-gemini');
    expect(response.statusCode, path).toBe(400);
    expect(response.json().code).toBe('VALIDATION_ERROR');
  }
  expect((await s.call('GET','/rooms/room-gemini?roomId=other')).statusCode).toBe(400);
  expect((await s.call('GET','/snapshot?roomId=room-gemini')).statusCode).toBe(200);
});

it('rejects cross-room Worker and commander ownership on create, patch, receipt, external start and event batches', async () => {
  const s=await setup(), room=s.rooms.create({name:'manual',provider:'codex'}), route='/rooms/'+room.id;
  const run=await s.ok<{taskId:string}>('POST','/external-runs/start',{title:'bridge',externalSessionId:'worker-thread'});
  const worker=await s.create('internal');
  s.runner.starts.find(c=>c.task.id===worker.id)!.externalSession('internal-thread');
  for (const thread of ['worker-thread','internal-thread']) {
    expect((await s.call('POST','/rooms',{name:'contender',provider:'codex',externalThreadId:thread})).statusCode).toBe(409);
    expect((await s.call('PATCH',route,{externalThreadId:thread})).statusCode).toBe(409);
    expect(()=>s.rooms.claimCommanderThread(room.id,thread)).toThrow(expect.objectContaining({status:409}));
    expect((await s.call('POST','/external-runs/start?roomId='+room.id,{title:'duplicate',externalSessionId:thread})).statusCode).toBe(409);
  }
  await s.ok('PATCH',route,{externalThreadId:'boss-thread'});
  expect((await s.call('POST','/external-runs/start',{title:'duplicate',externalSessionId:'boss-thread'})).statusCode).toBe(409);
  const unsynced=await s.ok<{taskId:string;sessionId:string}>('POST','/external-runs/start',{title:'late'});
  expect((await s.call('POST','/external-runs/'+unsynced.taskId+'/events',{batchSeq:1,externalSessionId:'boss-thread'})).statusCode).toBe(409);
  expect(s.manager.store.session(unsynced.sessionId).externalSessionId).toBe(null);
  await s.ok('POST','/external-runs/'+unsynced.taskId+'/events',{batchSeq:1,externalSessionId:'independent'});
  await s.ok('POST','/external-runs/'+run.taskId+'/finish',{status:'completed'});
  await s.ok('PATCH',route,{externalThreadId:'worker-thread'});
  expect(s.rooms.findOwnerRoomByCommanderThread('worker-thread')?.id).toBe(room.id);
});

it('redacts room directory display fields and previously stored goal history', async () => {
  const s=await setup(), room=s.rooms.create({name:'sk-room-fixture',provider:'codex',model:'sk-model-fixture'});
  const scope=s.rooms.scope(room.id);
  const goal=await s.ok<{history:{id:string}[]}>('POST','/mcp/tools/report_commander_goal?roomId='+room.id,{goal:'Bearer synthetic-history'});
  expect(s.rooms.db.sqlite.prepare('select goal from commander_goals where id=?').get(goal.history[0].id)).toEqual({goal:'Bearer [REDACTED]'});
  s.rooms.db.sqlite.prepare("update commander_goals set goal='Bearer synthetic-legacy' where id=?").run(goal.history[0].id);
  for (const value of [scope.snapshot.goal(),s.rooms.list(),await s.ok('GET','/rooms/'+room.id)])
    expect(JSON.stringify(value)).not.toMatch(/sk-room-fixture|sk-model-fixture|synthetic-legacy/);
});


it('reserves the external thread of a queued Worker continuation until the task ends', async () => {
  const s=await setup(); await s.concurrency(1);
  const previous=await s.ok<{taskId:string;sessionId:string}>('POST','/external-runs/start',{title:'previous',externalSessionId:'queued-thread'});
  await s.ok('POST','/external-runs/'+previous.taskId+'/finish',{status:'completed'});
  await s.ok('POST','/external-runs/start',{title:'occupy seat'});
  const queued=await s.create('resume',{sessionId:previous.sessionId});
  expect(queued.status).toBe('queued');
  const input={provider:'codex',name:'contender',externalThreadId:'queued-thread'};
  expect((await s.call('POST','/rooms',input)).statusCode).toBe(409);
  await s.ok('POST','/tasks/'+queued.id+'/interrupt',{reason:'cancel'});
  expect((await s.call('POST','/rooms',input)).statusCode).toBe(200);
});



it('archives a finished Gemini room after its worker settles and resumes its original session', async () => {
  const geminiEntry = fileURLToPath(new URL('./fixtures/gemini-cli.mjs', import.meta.url));
  const s = await setup({ config: { geminiEntry } });
  const room = await s.ok<Room>('POST', '/rooms', { provider: 'gemini', name: '夜间巡检' });
  const base = '/rooms/' + room.id;
  const first = await s.ok<{ sessionId: string; result: Task }>('POST', base + '/command', { instruction: 'dispatch' });
  await expect.poll(() => s.rooms.scope(room.id).store.get(first.result.id).status).toBe('running');
  await s.rooms.archiveCompleted(Date.now() + 61_000);
  expect(s.rooms.get(room.id).status).toBe('active');
  s.runner.controls.get(first.result.id)!.complete();
  await expect.poll(() => s.rooms.scope(room.id).store.get(first.result.id).status).toBe('completed');
  await s.rooms.archiveCompleted();
  expect(s.rooms.get(room.id).status).toBe('active');
  await s.rooms.archiveCompleted(Date.now() + 61_000);
  expect(s.rooms.get(room.id)).toMatchObject({ status: 'archived', archiveReason: 'completed' });
  expect(await s.ok('GET', '/rooms/archived?provider=gemini&q=from%20commander')).toMatchObject([{ id: room.id, taskCount: 1 }]);
  expect(await s.ok('GET', '/rooms/archived?provider=codex')).toEqual([]);
  expect(await s.ok('GET', base + '/archive')).toMatchObject({ room: { id: room.id }, tasks: [{ id: first.result.id, status: 'completed' }] });
  expect(await s.ok('GET', '/sessions/' + room.commanderSessionId + '/events?roomId=' + room.id)).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ source: 'gemini', type: 'message' })]),
  });
  const next = await s.ok<{ sessionId: string }>('POST', base + '/command', { instruction: 'follow-up' });
  expect(next.sessionId).toBe(first.sessionId);
  expect(s.rooms.get(room.id)).toMatchObject({ status: 'active', commanderSessionId: room.commanderSessionId });
  expect(s.rooms.scope(room.id).store.get(first.result.id).status).toBe('completed');
  expect(s.rooms.list().map(entry => entry.id)).toEqual(['room-gemini', room.id]);
});

it('keeps the main room open and resumes extra rooms only for new work or explicit restore', async () => {
  const s = await setup();
  const room = await s.ok<Room>('POST', '/rooms', { provider: 'gemini', name: '并行房间' });
  const query = '?roomId=' + room.id, base = '/rooms/' + room.id;
  const start = (runKey: string) => s.ok<{ taskId: string }>('POST', '/external-runs/start' + query, { title: runKey, runKey });
  const first = await start('first');
  await s.ok('POST', '/external-runs/' + first.taskId + '/finish' + query, { status: 'completed' });
  await s.rooms.archiveCompleted(Date.now() + 61_000);
  expect(s.rooms.get(room.id).status).toBe('archived');
  expect(await start('first')).toMatchObject(first);
  expect(s.rooms.get(room.id).status).toBe('archived');
  const next = await start('second');
  expect(next.taskId).not.toBe(first.taskId);
  expect(s.rooms.get(room.id).status).toBe('active');
  await s.ok('POST', '/external-runs/' + next.taskId + '/finish' + query, { status: 'completed' });
  await s.ok('PATCH', base, { autoArchive: false });
  await s.rooms.archiveCompleted(Date.now() + 61_000);
  expect(s.rooms.get(room.id).status).toBe('active');
  await s.ok('DELETE', base);
  expect((await s.call('POST', '/external-runs/start' + query, { title: 'third' })).statusCode).toBe(409);
  expect(await s.ok('POST', base + '/resume', {})).toMatchObject({ id: room.id, status: 'active' });
  expect((await s.call('DELETE', '/rooms/room-gemini')).statusCode).toBe(409);
  expect(s.rooms.get('room-gemini')).toMatchObject({ status: 'active', autoArchive: false });
});


it('archives completed main-room tasks, keeps its Gemini identity and starts a fresh group for the same goal', async () => {
  const s = await setup();
  const start = (title: string) => s.ok<{taskId:string}>('POST', '/external-runs/start', { title, commanderGoal: '例行核对' });
  const old = await start('已结束的核对');
  const original = await s.snapshot();
  const goalId = original.commander.goal.history[0].id;
  await s.rooms.archiveCompleted(Date.now() + 61_000);
  expect(await s.ok('GET', '/rooms/archived')).toEqual([]);
  await s.ok('POST', '/external-runs/' + old.taskId + '/finish', { status: 'completed' });
  await s.rooms.archiveCompleted();
  expect(await s.ok('GET', '/rooms/archived')).toEqual([]);
  await s.rooms.archiveCompleted(Date.now() + 61_000);
  const idle = await s.snapshot();
  expect(idle.activeRoomId).toBe(original.activeRoomId);
  expect(idle.commander.agent).toMatchObject({ id: original.commander.agent.id, provider: 'gemini', status: 'idle',
    currentSessionId: original.commander.agent.currentSessionId });
  expect(idle.commander.goal).toMatchObject({ currentGoal: '', completedSubtasks: 0, totalSubtasks: 0 });
  expect(idle.rooms?.find(room => room.id === original.activeRoomId)).toMatchObject({ status: 'active', archivedGoalCount: 1 });
  const detail = '/rooms/room-gemini/archive?goalId=' + goalId;
  expect(await s.ok('GET', '/rooms/archived?q=' + encodeURIComponent('已结束的核对'))).toMatchObject([
    { id: 'room-gemini', goal: { id: goalId, title: '例行核对' }, taskCount: 1 },
  ]);
  expect(await s.ok('GET', detail)).toMatchObject({ tasks: [{ id: old.taskId, status: 'completed', archivedAt: expect.any(Number) }] });
  const next = await start('下一轮核对');
  const active = await s.snapshot();
  expect(active.commander.goal.history[0].id).not.toBe(goalId);
  expect(active.commander.goal).toMatchObject({ completedSubtasks: 0, totalSubtasks: 1 });
  expect(active.tasks.map(task => task.id)).toEqual([next.taskId]);
  expect(await s.ok('GET', detail)).toMatchObject({ tasks: [{ id: old.taskId }] });
  expect((await s.call('GET', '/rooms/room-gemini/archive?goalId=' + active.commander.goal.history[0].id)).statusCode).toBe(404);
});
