import { ExternalRunStartRequestSchema, ExternalRunEventsRequestSchema } from '../../../packages/protocol/src/index.js';
import { loadConfig } from '@pixel-net-cafe/config';
import { approvals, eq, tasks } from '@pixel-net-cafe/database';
import { createServer } from '../src/app.js';
import { appendFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import { join, resolve } from 'node:path';
import { ExternalRunStartResponseSchema, WsServerFrameSchema } from '@pixel-net-cafe/protocol';
import type { Task, WsServerFrame } from '@pixel-net-cafe/shared';
import { beforeEach, expect, it } from 'vitest';
import { setup } from './helpers.js';

beforeEach(() => { mkdirSync('test-results', { recursive: true }); });

const api = '/external-runs/';
const start = async (s: Awaited<ReturnType<typeof setup>>, extra = {}) =>
  ExternalRunStartResponseSchema.parse(await s.ok('POST', api + 'start', { title: '外部 Codex', ...extra }));
const done = { status: 'completed' };

it('reserves the watcher source for internal calls and releases workers without a matching live cursor', async () => {
  const s = await setup();
  expect((await s.call('POST', api + 'start', { title:'external', source:'codex-watch' })).statusCode).toBe(400);
  expect(s.manager.store.list()).toHaveLength(0);
  const run = (id: string) => s.manager.startExternal({ title:id, mode:'review', description:'', source:'codex-watch', externalSessionId:id }).taskId;
  const valid = run('valid'), missing = run('missing'), mismatch = run('mismatch');
  const db = s.rooms.db.sqlite;
  const save = db.prepare(`INSERT INTO codex_watch_cursors(thread_id,room_id,path,byte_offset,skipping,active,terminal,task_id,last_activity,metadata)
    VALUES(?,'room-gemini','fixture',0,0,1,0,?,0,'{}')`);
  save.run('valid', valid);
  save.run('wrong-thread', mismatch);
  s.manager.recover(true);
  expect(s.manager.watchTaskStatus('valid', valid)).toBe('running');
  expect([missing,mismatch].map(id => s.manager.store.get(id).status)).toEqual(['failed','failed']);
  expect(s.manager.watchTaskStatus('wrong-thread', mismatch)).toBeUndefined();
  expect((await s.snapshot()).seats.filter(seat => seat.taskId).map(seat => seat.taskId)).toEqual([valid]);
  const cursor = (id: string) => db.prepare('SELECT active,terminal,task_id FROM codex_watch_cursors WHERE thread_id=?').get(id);
  expect(cursor('wrong-thread')).toEqual({ active:0, terminal:1, task_id:null });
  s.manager.finishExternal(valid, { status:'completed' });
  expect(cursor('valid')).toEqual({ active:0, terminal:1, task_id:valid });
  db.prepare("UPDATE codex_watch_cursors SET active=1,terminal=0 WHERE thread_id='valid'").run();
  s.manager.recover(true);
  expect(cursor('valid')).toEqual({ active:0, terminal:1, task_id:valid });
});

it('reconciles workers, seats and saved cursors across auto, disabled and auto restarts', async () => {
  const parent = resolve('test-results');
  mkdirSync(parent, { recursive:true });
  const codexHome = mkdtempSync(join(parent,'watch-recovery-'));
  const dbPath = join(codexHome,'cafe-test.db');
  const root = randomUUID(), child = randomUUID(), dir = join(codexHome,'sessions');
  mkdirSync(dir);
  const add = (id:string, type:string, payload:object) => appendFileSync(join(dir,'rollout-' + id + '.jsonl'),
    JSON.stringify({ type, payload, timestamp:new Date().toISOString() }) + '\n');
  add(root,'session_meta',{ id:root, cwd:codexHome, source:'cli' });
  add(root,'event_msg',{ type:'task_started' });
  add(child,'session_meta',{ id:child, cwd:codexHome, source:{ subagent:{ thread_spawn:{ parent_thread_id:root } } } });
  add(child,'event_msg',{ type:'task_started' });
  const open = (codexWatchMode:'auto'|'disabled') => setup({ dbPath, config:{ codexHome, codexWatchMode, codexWatchPollMs:60000 } });
  const first = await open('auto');
  expect(await first.watcher.scan()).toMatchObject({ trackedWorkers:1, error:null });
  const roomId = first.rooms.findOwnerRoomByCommanderThread(root)!.id;
  const old = first.rooms.scope(roomId).store.list()[0].id;
  await first.close();
  const off = await open('disabled');
  const inactive = off.rooms.scope(roomId);
  expect(inactive.snapshot.read().commander).toMatchObject({ agent:{ status:'idle' }, goal:{ rootTurnOutcome:'aborted' } });
  expect(inactive.store.get(old).status).toBe('failed');
  expect(inactive.seats.list().every(seat => !seat.taskId)).toBe(true);
  expect(off.rooms.db.sqlite.prepare('SELECT count(*) n FROM codex_watch_cursors WHERE active=1').get()).toEqual({ n:0 });
  await off.close();
  const resumed = await open('auto');
  expect(await resumed.watcher.scan()).toMatchObject({ trackedWorkers:0, error:null });
  add(child,'event_msg',{ type:'task_started' });
  expect(await resumed.watcher.scan()).toMatchObject({ trackedWorkers:1, error:null });
  const scope = resumed.rooms.scope(roomId);
  const live = scope.store.list(true);
  expect(live).toHaveLength(1);
  expect(live[0]).toMatchObject({ status:'running', externalSource:'codex-watch' });
  expect(live[0].id).not.toBe(old);
  expect(scope.seats.list().filter(seat => seat.taskId).map(seat => seat.taskId)).toEqual([live[0].id]);
});

it('counts two covered startup failures and six successes as six subtasks, keeping all eight attempts', async () => {
  const s = await setup();
  const run = async (title: string, status: string, extra = {}) => {
    const { taskId } = await start(s, { commanderGoal: 'requests', workspacePath: 'E:/pv', title, ...extra });
    await s.ok('POST', api + taskId + '/finish', { status });
    // Reproduce persisted requests from before logicalTaskId was introduced.
    s.events.db.sqlite.prepare("update tasks set request=json_remove(request,'$.logicalTaskId') where id=?").run(taskId);
  };
  for (const title of ['Phase 1', 'Phase 2']) await run(title, 'failed');
  for (let i = 1; i <= 6; i++) await run('Phase ' + i, 'completed');
  const snap = await s.snapshot();
  const attempts = await s.ok<Task[]>('GET', '/tasks');
  expect(attempts).toHaveLength(8);
  expect(attempts.filter(t => t.status === 'failed')).toHaveLength(2);
  expect(snap.commander.goal).toMatchObject({ completedSubtasks: 6, totalSubtasks: 6,
    updatedAt: Math.max(...attempts.map(t => t.completedAt!)) });
  await run('Phase 1', 'failed', { workspacePath: 'E:/other' });
  await run('Phase 1', 'failed', { externalSessionId: 'started-thread' });
  await run('Phase 1', 'completed');
  await run('Phase 1', 'failed');
  expect((await s.snapshot()).commander.goal).toMatchObject({ completedSubtasks: 7, totalSubtasks: 10 });
  await run('Phase 1', 'failed', { source: 'other-launcher' });
  await run('Phase 1', 'completed', { source: 'other-launcher' });
  expect((await s.snapshot()).commander.goal).toMatchObject({ completedSubtasks: 8, totalSubtasks: 12 });
  await s.ok('POST', '/commander/goal', { goal: 'requests', completedSubtasks: 1, totalSubtasks: 20 });
  await run('Phase 1', 'completed');
  expect((await s.snapshot()).commander.goal).toMatchObject({ completedSubtasks: 1, totalSubtasks: 20 });
});

it.each([false, true])('groups external attempts only by explicit logical identity (retry=%s)', async retry => {
  const s = await setup();
  const input = ExternalRunStartRequestSchema.parse({ title: 'same', commanderGoal: 'goal', ...(retry && { logicalTaskId: 'job' }) });
  for (const status of ['failed', 'completed'] as const) {
    const r = s.manager.startExternal(input);
    s.manager.finishExternal(r.taskId, { status });
  }
  expect((await s.snapshot()).commander.goal).toMatchObject({ completedSubtasks: 1, totalSubtasks: retry ? 1 : 2 });
});

it('rolls back external ownership, PID monitoring and commander leases together', async () => {
  const s = await setup();
  const input = ExternalRunStartRequestSchema.parse({ title: 'test', pid: 99999999 });
  expect(() => s.events.atomic(() => { s.manager.startExternal(input); throw Error('rollback'); })).toThrow('rollback');
  expect(() => s.manager.sweepExternalPids()).not.toThrow();
  const run = s.manager.startExternal(input);
  expect(() => s.events.atomic(() => {
    s.manager.finishExternal(run.taskId, { status: 'completed' });
    throw Error('rollback');
  })).toThrow('rollback');
  s.manager.sweepExternalPids();
  expect(s.manager.store.get(run.taskId).status).toBe('cancelled');
  expect((await s.snapshot()).commander.agent.status).toBe('idle');
  await s.close();
});

it('registers an external run, publishes live activity and goal counts, and reuses the idle session', async () => {
  const s = await setup();
  const frames: WsServerFrame[] = [];
  const ws = await s.app.injectWS('/ws', { headers: { host: s.host }, socket: new Socket() }, {
    onInit: client => client.on('message', data => frames.push(WsServerFrameSchema.parse(JSON.parse(data.toString())))),
  });
  try {
    await expect.poll(() => frames[0]?.kind).toBe('snapshot');
    expect((await s.call('POST', api + 'start', { title: 'invalid', commanderModel: ' ' })).statusCode).toBe(400);
    const { taskId, agentId, sessionId, seatId } = await start(s, {
      workspacePath: 'Z:/unmounted/external', commanderGoal: '委派验收', requestedModel: 'requested',
      commanderModel: ' Gemini request ', commanderReasoningEffort: ' medium ',
    });
    const path = api + taskId;
    expect(s.runner.starts).toHaveLength(0);
    expect((await s.snapshot())).toMatchObject({
      commander: { agent: { id: 'commander-gemini', status: 'running',
        modelMetadata: { requestedModel: 'Gemini request', requestedReasoningEffort: 'medium', actualModel: null } },
        goal: { currentGoal: '委派验收', completedSubtasks: 0, totalSubtasks: 1 } },
      tasks: [{ id: taskId, workerId: agentId, sessionId, status: 'running', externalSource: 'run-codex' }],
    });
    expect(await s.ok('GET', '/tasks/' + taskId + '/diff/summary')).toMatchObject({ files: [], baseRef: null });
    for (const [action, body] of [['steer', { instruction: 'stop' }], ['interrupt', {}], ['retry', {}]] as const)
      expect((await s.call('POST', '/tasks/' + taskId + '/' + action, body)).statusCode).toBe(409);
    expect((await s.call('POST', path + '/events', { events: [{ type: 'seat_change', payload: {} }] })).statusCode).toBe(400);
    const progress = { currentGoal: '验收', completed: ['实现'], inProgress: ['测试'], blockers: [], nextSteps: [] };
    const activity = [
      { type: 'tool_start', payload: { name: 'read' } },
      { type: 'tool_end', payload: { name: 'read' } },
      { type: 'file_change', payload: { changes: [{ path: 'notes.md', kind: 'update' }] } },
      { type: 'plan_update', payload: { items: ['test'] } },
      { type: 'message', payload: { text: '实时消息' } },
      { type: 'error', payload: { message: '可恢复错误' } },
      { type: 'status_change', payload: { runtime: 'turn.completed' } },
    ];
    expect(await s.ok('POST', path + '/events', { externalSessionId: 'codex-thread', actualModel: 'routed', progress,
      events: activity })).toEqual({ accepted: 8, ignored: false });
    await s.ok('POST', path + '/events', { actualReasoningEffort: 'medium' });
    expect((await s.snapshot()).progressByTaskId[taskId]).toMatchObject(progress);
    expect(await s.ok('GET', '/agents/' + agentId)).toMatchObject({
      modelMetadata: { requestedModel: 'requested', actualModel: 'routed', actualReasoningEffort: 'medium', verification: 'confirmed' },
    });
    expect(await s.ok('POST', path + '/finish', { ...done, summary: '最终摘要' })).toMatchObject({
      finished: true, task: { status: 'completed' },
    });
    await expect.poll(() => frames.some(f => f.kind === 'event' && f.data.type === 'status_change' &&
      f.data.agentId === 'commander-gemini' && (f.data.payload as { agent?: { status: string } }).agent?.status === 'idle')).toBe(true);
    const seatFrames = frames.filter(f => f.kind === 'seat_change' && f.seat.id === seatId);
    expect(seatFrames.map(f => f.seat.status)).toEqual(['allocated', 'active', 'releasing', 'free']);
    expect(frames).toContainEqual(expect.objectContaining({ kind: 'event', data: expect.objectContaining({
      type: 'status_change', taskId, payload: expect.objectContaining({ session: expect.objectContaining({ externalSessionId: 'codex-thread' }) }),
    }) }));
    expect(frames).toContainEqual(expect.objectContaining({ kind: 'event', data: expect.objectContaining({
      type: 'message', agentId: 'commander-gemini', payload: expect.objectContaining({ taskId, text: '已派发外部任务：外部 Codex' }),
    }) }));
    const liveEvents = frames.flatMap(f => f.kind === 'event' ? [f.data] : []);
    expect(liveEvents.filter(e => e.type === 'model_change' && e.agentId === 'commander-gemini')).toMatchObject([
      { source: 'gemini', taskId: null, payload: { modelMetadata: {
        requestedModel: 'Gemini request', requestedReasoningEffort: 'medium', actualModel: null,
      } } },
    ]);
    expect(liveEvents.filter(e => e.type === 'plan_update' && !e.taskId).map(e => e.payload)).toMatchObject([
      { goal: { completedSubtasks: 0, totalSubtasks: 1 } }, { goal: { completedSubtasks: 1, totalSubtasks: 1 } },
    ]);
    expect(liveEvents.filter(e => e.source === 'codex' && e.taskId === taskId).map(e => e.type))
      .toEqual(['progress', ...activity.map(e => e.type), 'message']);
    const finishedSequence = s.events.latest();
    expect(await s.ok('POST', path + '/events', { externalSessionId: 'late', events: activity })).toEqual({ ignored: true, accepted: 0 });
    expect(await s.ok('POST', path + '/finish', done)).toEqual({ ignored: true, finished: false });
    expect(s.events.latest()).toBe(finishedSequence);
    const resumed = await start(s, { externalSessionId: 'codex-thread', commanderModel: 'Gemini request', commanderReasoningEffort: null });
    expect(resumed).toMatchObject({ agentId, sessionId, seatId });
    expect(resumed.taskId).not.toBe(taskId);
    expect(s.runner.starts).toHaveLength(0);
    expect(s.events.getAgentEvents('commander-gemini', { types: ['model_change'] }).items).toHaveLength(1);
  } finally {
    ws.close();
  }
});

it('keeps seatless runs visible at capacity and drains internal work when an external seat is freed', async () => {
  const s = await setup();
  await s.concurrency(1);
  const seated = await start(s, { externalSessionId: 'same-thread' });
  const overflow = await start(s, { externalSessionId: 'same-thread', commanderReasoningEffort: 'low' });
  expect(seated.seatId).not.toBeNull();
  expect(overflow.seatId).toBeNull();
  expect(overflow.sessionId).not.toBe(seated.sessionId);
  expect(overflow.agentId).not.toBe(seated.agentId);
  expect((await s.snapshot()).commander.agent.modelMetadata).toMatchObject({
    requestedModel: 'Gemini 4 Neon', requestedReasoningEffort: 'low',
  });
  const internal = await s.create('网吧排队任务');
  expect(internal.status).toBe('queued');
  expect(s.runner.starts).toHaveLength(0);
  await s.ok('POST', api + seated.taskId + '/finish', done);
  expect(s.runner.starts.map(entry => entry.task.id)).toEqual([internal.id]);
  expect((await s.snapshot()).commander.agent.status).toBe('running');
  await s.ok('POST', api + overflow.taskId + '/finish', { status: 'failed', message: 'external exit' });
  expect(await s.ok<Task>('GET', '/tasks/' + overflow.taskId)).toMatchObject({ status: 'failed', errorMessage: 'external exit' });
  expect((await s.call('POST', '/tasks/' + overflow.taskId + '/retry', {})).statusCode).toBe(409);
  expect((await s.call('POST', api + internal.id + '/finish', done)).statusCode).toBe(409);
  expect((await s.snapshot()).commander.agent.status).toBe('running');
  s.runner.controls.get(internal.id)!.complete();
  await Promise.resolve();
  expect((await s.snapshot()).commander.agent.status).toBe('idle');
});

it('recovers after an abrupt restart, releases the lease and seat, and ignores late reports', async () => {
  const first = await setup({ dbPath: join(mkdtempSync(join('test-results', 'external-restart-')), 'cafe.db') });
  const run = await start(first, { commanderGoal: '重启测试', externalSessionId: 'recoverable-thread' });
  const recovered = await setup({ dbPath: first.manager.store.db.sqlite.name });
  const state = await recovered.snapshot();
  expect(state.commander).toMatchObject({
    agent: { status: 'idle' }, goal: { currentGoal: '重启测试', totalSubtasks: 1, completedSubtasks: 0 },
  });
  expect(state.seats.every(seat => seat.status === 'free')).toBe(true);
  expect(await recovered.ok('GET', '/tasks/' + run.taskId)).toMatchObject({ status: 'failed', errorMessage: expect.stringMatching(/重启/) });
  expect(await recovered.ok('POST','/mcp/tools/wait_for_tasks',{taskIds:[run.taskId]}))
    .toMatchObject({unconfirmedTaskIds:[run.taskId],results:[{taskId:run.taskId,status:'unconfirmed'}]});
  expect(await recovered.ok('POST', api + run.taskId + '/events', { events: [] })).toEqual({ ignored: true, accepted: 0 });
  expect(await recovered.ok('POST', api + run.taskId + '/finish', done)).toEqual({ ignored: true, finished: false });
  expect((await recovered.call('POST', '/tasks/' + run.taskId + '/retry')).statusCode).toBe(409);
  const resumed = await start(recovered, { externalSessionId: 'recoverable-thread' });
  expect(resumed.sessionId).toBe(run.sessionId);
  expect(recovered.runner.starts).toHaveLength(0);
});

it('auto-reclaims an external run seat when its reported launcher pid has exited', async () => {
  const s = await setup();
  const run = await start(s, { pid: 99999999 });
  expect((await s.snapshot()).seats.some(seat => seat.taskId === run.taskId)).toBe(true);
  s.manager.sweepExternalPids();
  const after = await s.snapshot();
  expect(after.seats.every(seat => seat.status === 'free')).toBe(true);
  expect(after.commander.agent.status).toBe('idle');
  expect(await s.ok<Task>('GET', '/tasks/' + run.taskId)).toMatchObject({ status: 'cancelled' });
});

it('returns the original registration and applies each numbered batch once', async () => {
  const s = await setup();
  const input = { runKey: 'launcher-run' };
  const first = await start(s, input);
  const before = s.events.latest();
  expect(await start(s, input)).toEqual(first);
  expect(s.events.latest()).toBe(before);
  expect(await s.ok('GET', '/tasks')).toHaveLength(1);
  const body = { batchSeq: 0, events: [{ type: 'message', payload: { text: 'once' } }] };
  const path = api + first.taskId;
  expect(await s.ok('POST', path + '/events', body)).toEqual({ accepted: 1, ignored: false });
  expect(await s.ok('POST', path + '/events', body)).toEqual({ accepted: 0, ignored: true });
  expect(s.events.latest()).toBe(before + 1);
  await s.ok('POST', path + '/finish', done);
  expect(await start(s, input)).toEqual(first);
});

it.each(['finish', 'pid', 'close'])('reclaims a legacy waiting external run on %s', async action => {
  const s = await setup();
  const { taskId, agentId, sessionId } = await start(s, action === 'pid' ? { pid: 99999999 } : {});
  const input = { taskId, agentId, sessionId, category: 'other' as const, title: '确认',
    reasonCode: 'policy', summary: '测试', commandOrPath: 'test' };
  const denied = await s.call('POST', '/approvals', input);
  expect(denied.statusCode).toBe(409);
  expect(denied.json()).toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('原启动器') });
  expect((await s.snapshot()).pendingApprovals).toHaveLength(0);
  const db = s.manager.store.db;
  db.orm.insert(approvals).values({ ...input, id: 'legacy', status: 'pending', createdAt: Date.now() }).run();
  db.orm.update(tasks).set({ status: 'waiting' }).where(eq(tasks.id, taskId)).run();
  if (action === 'pid') s.manager.sweepExternalPids();
  else if (action === 'close') await s.manager.close();
  else await s.ok('POST', api + taskId + '/finish', done);
  const state = await s.snapshot();
  expect(state.seats.every(seat => seat.status === 'free')).toBe(true);
  expect(state.commander.agent.status).toBe('idle');
  expect(db.orm.select().from(approvals).get()?.status).toBe('expired');
  expect(s.manager.store.get(taskId).status).toBe({ pid: 'cancelled', close: 'failed', finish: 'completed' }[action]);
});

it('closing a listener after a port conflict preserves both external runs of the first instance', async () => {
  const dbPath = join(mkdtempSync(join('test-results', 'external-owner-')), 'cafe.db');
  const s = await setup({ dbPath });
  const address = new URL(await s.app.listen({ host: '127.0.0.1', port: 0 }));
  const runs = [await start(s), await start(s, { pid: process.pid })];
  const other = await createServer({ config: { ...loadConfig({ PIXEL_NET_CAFE_CODEX_WATCH_MODE: 'disabled' }), dbPath, quotaMode: 'disabled' }, recoverOnListen: true });
  try {
    await expect(other.app.listen({ host: address.hostname, port: Number(address.port) })).rejects.toMatchObject({ code: 'EADDRINUSE' });
  } finally { await other.app.close(); }
  expect(runs.map(r => s.manager.store.get(r.taskId).status)).toEqual(['running','running']);
  await s.manager.close();
  expect(runs.map(r => s.manager.store.get(r.taskId).status)).toEqual(['failed','failed']);
});


it('rolls back a numbered batch receipt with its events and accepts its retry', async () => {
  const s = await setup();
  const input = ExternalRunStartRequestSchema.parse({ title: 'retry', runKey: 'lost-reply' });
  const receipt = s.manager.startExternal(input);
  expect(s.manager.startExternal(input)).toEqual(receipt);
  expect(s.manager.store.list()).toHaveLength(1);
  const batch = ExternalRunEventsRequestSchema.parse({ batchSeq: 0, events: [{ type: 'message', payload: { text: 'once' } }] });
  const send = () => s.manager.recordExternalEvents(receipt.taskId, batch);
  const before = s.events.latest();
  expect(() => s.events.atomic(() => { send(); throw new Error('rollback'); })).toThrow('rollback');
  expect(s.events.latest()).toBe(before);
  expect(send()).toEqual({ accepted: 1, ignored: false });
  expect(send()).toEqual({ accepted: 0, ignored: true });
  expect(s.events.latest()).toBe(before + 1);
});
