import { expect, it, vi } from 'vitest';
import { TaskDiffSummarySchema, TaskFileDiffSchema } from '@pixel-net-cafe/protocol';
import { WORKER_AVATAR_VARIANTS, type Task, type PaginatedEventsResponse, type Session } from '@pixel-net-cafe/shared';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { stopTree } from '../src/adapters/codex/process.js';
import { git } from '../src/worktree/index.js';
import { setup } from './helpers.js';

it('starts an isolated worker asynchronously in an unborn repository', async () => {
  mkdirSync(resolve('test-results'), { recursive: true });
  const dataDir = mkdtempSync(resolve('test-results', 'checkout-w2a-'));
  const defaultWorkspace = join(dataDir, 'project');
  mkdirSync(defaultWorkspace);
  git(defaultWorkspace, ['init', '-b', 'main']);
  const s = await setup({ config: { dataDir, defaultWorkspace } });
  const cancelled = await s.create('interrupt checkout');
  await s.manager.interrupt(cancelled.id, 'cancel checkout');
  expect(s.manager.store.get(cancelled.id).status).toBe('cancelled');
  expect(s.runner.starts).toHaveLength(0);
  const t = await s.create('checkout');
  expect(t.status).toBe('starting');
  expect((await s.snapshot()).seats.find(seat => seat.taskId === t.id)?.status).toBe('allocated');
  await expect.poll(() => s.manager.store.get(t.id).status).toBe('running');
  expect(s.runner.starts[0].task.worktreePath).toBe(join(dataDir, 'worktrees', t.id));
});

it.each(['interrupt', 'close', 'failure'])('releases an outstanding checkout on %s', async action => {
  const s = await setup();
  await s.concurrency(1);
  vi.spyOn(s.manager.trees, 'mayHaveRepository').mockReturnValueOnce(true);
  let fail!: (error: Error) => void;
  vi.spyOn(s.manager.trees, 'createAsync').mockImplementationOnce((_id, _cwd, _root, signal) =>
    new Promise((_resolve, reject) => {
      fail = reject;
      signal!.addEventListener('abort', () => reject(signal!.reason));
    }));
  const t = await s.create('checkout');
  const next = await s.create('next');
  expect(t.status).toBe('starting');
  if (action === 'close') await s.manager.close();
  else if (action === 'interrupt') await s.manager.interrupt(t.id);
  else fail(Error('checkout failed'));
  await expect.poll(() => s.manager.store.get(t.id).status).toBe(action === 'failure' ? 'failed' : 'cancelled');
  expect(s.runner.starts.map(ctx => ctx.task.id)).toEqual(action === 'close' ? [] : [next.id]);
  expect((await s.snapshot()).seats.some(seat => seat.taskId === t.id)).toBe(false);
});

it.runIf(process.platform === 'win32')('forces a child that ignores the stop request to exit by the deadline', async () => {
  const child = spawn(process.execPath, ['-e', "process.on('message', () => {}); process.send('ready')"],
    { windowsHide: true, stdio: ['ignore','ignore','ignore','ipc'] });
  const exited = once(child, 'close');
  try {
    await once(child, 'message');
    await stopTree(child);
    await exited;
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
}, 12000);

it('waits for all workers when one stop rejects and ignores callbacks after close', async () => {
  let release!: () => void, finish!: () => void;
  const slowStop = new Promise<void>(resolve => { release = resolve; });
  let late!: import('../src/adapters/codex/index.js').WorkerContext;
  const s = await setup({ worker: { start(ctx) {
    if (ctx.task.title === 'bad') late = ctx;
    return { done: new Promise<void>(resolve => { if (ctx.task.title === 'bad') finish = resolve; }),
      steer() {}, async interrupt() { if (ctx.task.title === 'bad') throw Error('failed stop'); await slowStop; } };
  } } });
  const a = await s.create('bad'), b = await s.create('slow');
  let closed = false;
  const closing = s.manager.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  expect(closed).toBe(false);
  release();
  await closing;
  expect([a,b].map(t => s.manager.store.get(t.id).status)).toEqual(['failed','cancelled']);
  await s.close();
  finish();
  late.event('message', {});
  await expect(late.ready()).rejects.toThrow('任务已停止');
});

it('applies persisted progress events to the frontend without duplicating goal history', async () => {
  const s = await setup();
  const { installSnapshot, applyDeltas, useEntityStore } = await import('../../web/src/stores/domain');
  await s.ok('POST', '/commander/goal', { goal: 'test' });
  const snapshot = await s.snapshot();
  installSnapshot(snapshot);
  const task = await s.create('summary');
  s.runner.controls.get(task.id)!.complete();
  await Promise.resolve();
  const updates = s.events.getEventsAfter(snapshot.latestSequence).filter(e => e.type === 'plan_update');
  expect(updates).toHaveLength(2);
  for (const event of updates) {
    expect(event.payload).not.toHaveProperty('goal.history');
    applyDeltas([{ kind: 'event', event, sequence: event.sequence }], snapshot.latestSequence);
  }
  expect(useEntityStore.getState().commander?.goal).toEqual((await s.snapshot()).commander.goal);
});

it('keeps the commander running across queued, internal and external work until the last task ends', async () => {
  const s = await setup();
  await s.concurrency(1);
  await s.ok('POST', '/commander/goal', { goal: '共同目标' });
  const before = (await s.snapshot()).latestSequence;
  const running = await s.create('internal worker');
  const queued = await s.create('queued worker');
  expect((await s.snapshot()).commander.agent.status).toBe('running');
  const { taskId } = await s.ok<{ taskId: string }>('POST', '/external-runs/start', { title: 'external worker' });
  await s.ok('POST', '/external-runs/' + taskId + '/finish', { status: 'failed' });
  await s.manager.interrupt(queued.id);
  expect((await s.snapshot()).commander.agent.status).toBe('running');
  s.runner.controls.get(running.id)!.complete();
  await Promise.resolve();
  const finished = await s.snapshot();
  expect(finished).toMatchObject({
    commander: { agent: { status: 'idle' }, goal: { completedSubtasks: 1, totalSubtasks: 3 } },
    tasks: [], queuedTaskCount: 0, pendingApprovals: [],
  });
  const updates = s.events.getEventsAfter(before).filter(e => e.type === 'status_change' && e.taskId === null);
  expect(updates.map(e => e.payload)).toMatchObject([{ agent: { status: 'running' } }, { agent: { status: 'idle' } }]);
});

it('queues without a worker, seat, session or runner, then drains by priority and FIFO', async () => {
  const s = await setup();
  await s.concurrency(1);
  const a = await s.create('first');
  const b = await s.create('low', { priority: 1, parentTaskId: a.id });
  const c = await s.create('high-1', { priority: 90 });
  const d = await s.create('high-2', { priority: 90 });
  expect(s.runner.starts).toHaveLength(1);
  const snap = await s.snapshot();
  expect(snap.queuedTaskCount).toBe(3);
  expect(snap.sessions).toHaveLength(2);
  expect(snap.seats.map(slot => slot.taskId)).toEqual([a.id]);
  for (const task of [b,c,d]) expect(task).toMatchObject({ status: 'queued', workerId: null, sessionId: null, startedAt: null });
  for (const task of [a,c,d,b]) {
    expect(s.runner.starts.at(-1)!.task.id).toBe(task.id);
    s.runner.controls.get(task.id)!.complete();
    await Promise.resolve();
  }
  expect((await s.snapshot()).seats[0].status).toBe('free');
  const historical = await s.ok<Session>('GET','/sessions/' + a.sessionId);
  expect(historical.status).toBe('completed');
  expect((await s.ok<PaginatedEventsResponse>('GET','/sessions/' + a.sessionId + '/events')).items.length).toBeGreaterThan(3);
  expect(new Set(s.runner.starts.map(c => c.agent.id)).size).toBe(1);
});

it('keeps slot indices and worker avatars stable across expansion, shrink and different seats', async () => {
  const s = await setup();
  await s.concurrency(1);
  const first = await s.create('A');
  await s.concurrency(5);
  const active = [];
  for (let i = 0; i < 4; i++) active.push(await s.create('worker-' + i));
  const original = await s.snapshot();
  expect(original.seats.map(s => s.slotIndex)).toEqual([0,1,2,3,4]);
  expect(s.runner.starts.map(c => c.agent.avatarVariant)).toEqual([...WORKER_AVATAR_VARIANTS, WORKER_AVATAR_VARIANTS[0]]);
  await s.concurrency(1);
  expect((await s.snapshot()).seats).toEqual(original.seats);
  const queued = await s.create('reuse', { sessionId: active[3].sessionId });
  for (const t of [first,...active.slice(0,3)]) {
    s.runner.controls.get(t.id)!.complete();
    await Promise.resolve();
  }
  expect((await s.snapshot()).seats.map(s => [s.slotIndex,s.status])).toEqual([[0,'free'],[4,'active']]);
  expect(s.runner.starts).toHaveLength(5);
  s.runner.controls.get(active[3].id)!.complete();
  await Promise.resolve();
  expect((await s.snapshot()).seats).toMatchObject([{ slotIndex: 0, taskId: queued.id, agentId: active[3].workerId }]);
  expect(s.runner.starts.at(-1)!.agent.avatarVariant).toBe(s.runner.starts[4].agent.avatarVariant);
  expect(s.runner.starts.at(-1)!.session.id).toBe(active[3].sessionId);
});

it('records original payloads once, verifies a routed model, pages and filters task and session events', async () => {
  const s = await setup();
  const t = await s.create('归一化', { requestedModel: 'asked', requestedReasoningEffort: 'high' });
  const ctx = s.runner.starts[0];
  expect(ctx.agent.modelMetadata).toMatchObject({ requestedModel: 'asked', actualModel: null, verification: 'pending' });
  ctx.verifiedModel('routed', null);
  ctx.event('plan_update', null);
  ctx.event('tool_start', { name: 'read' }, { op: 'start' }, 'event-1');
  ctx.event('tool_start', { ignore: true }, {}, 'event-1');
  ctx.event('message', { text: 'hello' }, 'raw text', 'event-2');
  ctx.event('tool_end', {}, {}, 'event-3');
  const report = { currentGoal: 'build', completed: [], inProgress: ['compile'], blockers: [], nextSteps: [] };
  ctx.progress(report);
  ctx.progress({ ...report, completed: ['compile'], inProgress: [] });
  const snap = await s.snapshot();
  expect(snap.agents.find(a => a.id === t.workerId)!.modelMetadata).toMatchObject({ actualModel: 'routed', actualReasoningEffort: null, verification: 'confirmed' });
  expect(snap.progressByTaskId[t.id].completed).toEqual(['compile']);
  for (const path of ['/tasks/' + t.id, '/sessions/' + t.sessionId]) {
    const prefix = path + '/events?types=tool_start,message,tool_end&limit=2';
    const p = await s.ok<PaginatedEventsResponse>('GET',prefix);
    expect(p.items.map(x => x.id)).toEqual(['event-3','event-2']);
    expect(p.hasMore).toBe(true);
    const q = await s.ok<PaginatedEventsResponse>('GET',prefix + '&beforeSeq=' + p.nextBeforeSeq);
    expect(q).toMatchObject({ hasMore: false, nextBeforeSeq: null, items: [{ id: 'event-1', payload: { name: 'read' }, rawPayload: { op: 'start' } }] });
  }
  expect((await s.call('GET','/tasks/' + t.id + '/events?types=bad')).statusCode).toBe(400);
  expect((await s.ok<PaginatedEventsResponse>('GET','/tasks/' + t.id + '/events?types=model_change')).items).toHaveLength(2);
  expect((await s.ok<PaginatedEventsResponse>('GET','/tasks/' + t.id + '/events?types=plan_update')).items[0].payload).toBeNull();
});

it('releases a failed startup and schedules the next queued task, skipping a cancelled one', async () => {
  const s = await setup();
  await s.concurrency(1);
  const first = await s.create('busy');
  const cancelled = await s.create('cancel');
  const failed = await s.create('bad start');
  const next = await s.create('next');
  await s.ok('POST', '/tasks/' + cancelled.id + '/interrupt');
  vi.spyOn(s.runner, 'start').mockImplementationOnce(() => { throw new Error('start failed'); });
  s.runner.controls.get(first.id)!.complete();
  await Promise.resolve();
  expect(await s.ok('GET', '/tasks/' + cancelled.id)).toMatchObject({ status: 'cancelled', sessionId: null });
  expect(await s.ok('GET', '/tasks/' + failed.id)).toMatchObject({ status: 'failed', errorMessage: 'Error: start failed' });
  expect((await s.snapshot()).seats[0].taskId).toBe(next.id);
});

it('steers, interrupts, retries under a new task ID, and reports a runner rejection', async () => {
  const s = await setup();
  const t = await s.create('run');
  await s.ok('POST','/tasks/' + t.id + '/steer', { instruction: 'more tests' });
  expect(s.runner.steers).toEqual(['more tests']);
  await s.ok('POST','/tasks/' + t.id + '/interrupt', { reason: 'owner' });
  expect(s.runner.interrupts).toEqual([t.id]);
  expect((await s.call('POST','/tasks/' + t.id + '/interrupt')).statusCode).toBe(409);
  const next = await s.ok<Task>('POST','/tasks/' + t.id + '/retry');
  expect(next.id).not.toBe(t.id);
  expect(next.sessionId).toBe(t.sessionId);
  s.runner.controls.get(next.id)!.fail(new Error('worker exit 7'));
  await Promise.resolve();
  expect(await s.ok('GET','/tasks/' + next.id)).toMatchObject({ status: 'failed', errorMessage: 'Error: worker exit 7' });
  expect((await s.snapshot()).seats.every(s => s.status === 'free')).toBe(true);
});

it('tracks current goal counts and history, serves both empty Diff shapes and validates requests', async () => {
  const s = await setup();
  expect((await s.snapshot()).commander.goal).toMatchObject({ completedSubtasks: 0, totalSubtasks: 0 });
  await s.ok('POST','/commander/goal',{ goal: 'release' });
  const t = await s.ok<Task>('POST','/commander/dispatch',{ title: 'test', description: 'test' });
  expect((await s.snapshot()).commander.goal).toMatchObject({ completedSubtasks: 0, totalSubtasks: 1 });
  const failed = await s.create('failed', { parentTaskId: t.id });
  const cancelled = await s.create('cancelled', { parentTaskId: t.id });
  s.runner.controls.get(t.id)!.complete();
  s.runner.controls.get(failed.id)!.fail(new Error('failed'));
  await s.ok('POST', '/tasks/' + cancelled.id + '/interrupt');
  await Promise.resolve();
  const terminal = await s.snapshot();
  expect(terminal.tasks).toEqual([]);
  expect(terminal.commander.goal).toMatchObject({ completedSubtasks: 1, totalSubtasks: 3 });
  await s.ok('POST', '/commander/goal', { goal: 'release', completedSubtasks: 2 });
  expect((await s.snapshot()).commander.goal).toMatchObject({ completedSubtasks: 2, totalSubtasks: 3 });
  await s.ok('POST','/commander/goal',{ goal: 'next' });
  const goal = (await s.snapshot()).commander.goal;
  expect(goal.history.map(g => g.goal)).toEqual(['next','release']);
  expect(goal).toMatchObject({ completedSubtasks: 0, totalSubtasks: 0 });
  expect(TaskDiffSummarySchema.parse(await s.ok('GET','/tasks/' + t.id + '/diff/summary')).files).toEqual([]);
  expect(TaskFileDiffSchema.parse(await s.ok('GET','/tasks/' + t.id + '/diff/file?path=test.ts')).patch).toBe('');
  expect((await s.call('POST','/tasks',{})).statusCode).toBe(400);
  expect((await s.call('GET','/tasks/missing')).statusCode).toBe(404);
  expect((await s.call('PUT','/settings/runtime',{ maxConcurrency: 33 })).statusCode).toBe(400);
});

it('reports unavailable production adapters without allocating a worker or recording a fake execution', async () => {
  const s = await setup({ production: true });
  for (const [url, input] of [['/tasks', { title: 'x', description: 'x' }], ['/commander/command', { instruction: 'start' }]] as const) {
    const res = await s.call('POST',url,input);
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('RUNTIME_UNAVAILABLE');
  }
  const snap = await s.snapshot();
  expect(snap.agents).toHaveLength(1);
  expect(snap.tasks).toEqual([]);
  expect(snap.commander.agent.modelMetadata.verification).toBe('unknown');
});

it('counts a cancelled and failed retry chain once and keeps independent same-title tasks separate', async () => {
  const s = await setup();
  const original = await s.create('same');
  const other = await s.create('same');
  await s.ok('POST', '/tasks/' + original.id + '/interrupt');
  const retry = (id: string) => s.ok<Task>('POST', '/tasks/' + id + '/retry');
  const second = await retry(original.id);
  s.runner.controls.get(second.id)!.fail(new Error('second attempt'));
  await Promise.resolve();
  const third = await retry(second.id);
  expect((await s.snapshot()).commander.goal).toMatchObject({ completedSubtasks: 0, totalSubtasks: 2 });
  s.runner.controls.get(third.id)!.complete();
  s.runner.controls.get(other.id)!.complete();
  await Promise.resolve();
  expect((await s.snapshot()).commander.goal).toMatchObject({ completedSubtasks: 2, totalSubtasks: 2 });
  expect(await s.ok('GET', '/tasks')).toHaveLength(4);
});
