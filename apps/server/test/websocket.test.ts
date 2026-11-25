import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { WsServerFrameSchema } from '@pixel-net-cafe/protocol';
import type { WsServerFrame } from '@pixel-net-cafe/shared';
import { setup } from './helpers.js';

async function connect(url: string) {
  const frames: WsServerFrame[] = [];
  const ws = new WebSocket(url);
  ws.on('message', data => frames.push(WsServerFrameSchema.parse(JSON.parse(data.toString())) as WsServerFrame));
  await once(ws, 'open');
  await expect.poll(() => frames[0]?.kind).toBe('snapshot');
  return { ws, frames, async barrier() {
    const n = frames.filter(x => x.kind === 'heartbeat').length;
    ws.send(JSON.stringify({ kind: 'ping' }));
    await expect.poll(() => frames.filter(x => x.kind === 'heartbeat').length).toBe(n + 1);
  } };
}
function sequences(frames: WsServerFrame[]) {
  return frames.flatMap(f => {
    if (f.kind === 'event') return [f.data.sequence];
    if (f.kind === 'events_batch') return f.data.map(e => e.sequence);
    if (f.kind === 'seat_change' || f.kind === 'queue_change') return [f.sequence];
    return [];
  });
}
it('sends room directory updates only to clients that negotiated them', async () => {
  const s = await setup();
  const url = (await s.app.listen({ host:'127.0.0.1', port:0 })).replace('http:', 'ws:') + '/ws';
  const [baseline, explicit, scoped] = await Promise.all([connect(url), connect(url + '?rooms=1'), connect(url + '?roomId=room-gemini')]);
  try {
    const room = await s.ok<{id:string}>('POST','/rooms',{ provider:'codex', name:'directory change' });
    for (const subscriber of [explicit,scoped]) {
      await expect.poll(() => subscriber.frames.some(f => f.kind === 'rooms_update' && f.rooms.some(r => r.id === room.id))).toBe(true);
    }
    await baseline.barrier();
    expect(baseline.frames.map(f => f.kind)).toEqual(['snapshot','heartbeat']);
  } finally { baseline.ws.close(); explicit.ws.close(); scoped.ws.close(); }
});

it('redacts saved model fields and titles in the full HTTP and WebSocket snapshots', async () => {
  const s = await setup();
  const room = s.rooms.create({ provider:'codex', name:'snapshot' });
  const scope = s.rooms.scope(room.id);
  scope.manager.startExternal({ source:'bridge', title:'visible task', description:'', mode:'review' });
  const db = s.rooms.db.sqlite;
  const fields = ['requestedModel','actualModel','requestedReasoningEffort','actualReasoningEffort'];
  for (const field of fields) db.prepare('update agents set model_metadata=json_set(model_metadata,?,?) where room_id=?')
    .run('$.' + field, 'sk-test-' + field, room.id);
  db.prepare("update sessions set title='Bearer session-marker' where room_id=?").run(room.id);
  db.prepare("update tasks set title='Bearer task-marker' where room_id=?").run(room.id);
  const http = await s.ok('GET','/snapshot?roomId=' + room.id);
  const url = (await s.app.listen({ host:'127.0.0.1', port:0 })).replace('http:', 'ws:') + '/ws?roomId=' + room.id;
  const client = await connect(url);
  try {
    const frame = client.frames[0];
    for (const snapshot of [http, frame.kind === 'snapshot' && frame.data]) {
      expect(JSON.stringify(snapshot)).not.toMatch(/sk-test-|session-marker|task-marker/);
      const meta = Object.fromEntries(fields.map(key => [key,'[REDACTED]']));
      expect(snapshot).toMatchObject({commander:{agent:{modelMetadata:meta}},
        agents:expect.arrayContaining([expect.objectContaining({role:'worker',modelMetadata:expect.objectContaining(meta)})]),
        sessions:expect.arrayContaining([expect.objectContaining({title:'Bearer [REDACTED]'})]),
        tasks:[expect.objectContaining({title:'Bearer [REDACTED]'})]});
    }
  } finally {client.ws.close();}
});

it('closes all archived room subscriptions and cancels both in-progress and queued replays', async () => {
  const s = await setup();
  const room = s.rooms.create({ provider:'codex', name:'archive' });
  const { events } = s.rooms.scope(room.id);
  events.atomic(() => {
    for (let i = 0; i < 510; i++) events.append({ type:'message', payload:{ i } });
  });
  const url = (await s.app.listen({ host:'127.0.0.1', port:0 })).replace('http:', 'ws:') + '/ws';
  const [first,second,lobby] = await Promise.all([connect(url + '?roomId=' + room.id), connect(url + '?roomId=' + room.id), connect(url + '?rooms=1')]);
  try {
    const closed = [once(first.ws,'close'),once(second.ws,'close')];
    const read = events.getEventsAfter.bind(events);
    let archive: ReturnType<typeof s.rooms.archive> | undefined;
    const batches = vi.spyOn(events,'getEventsAfter').mockImplementation((...args) => {
      const batch = read(...args);
      archive ??= s.rooms.archive(room.id);
      return batch;
    });
    first.ws.send(JSON.stringify({ kind:'resume', lastSequence:0 }));
    first.ws.send(JSON.stringify({ kind:'resume', lastSequence:0 }));
    for (const [code,reason] of await Promise.all(closed)) {
      expect(code).toBe(4001);
      expect(reason.toString()).toBe('Room archived');
    }
    expect((await archive)?.status).toBe('archived');
    expect(batches).toHaveBeenCalledTimes(1);
    expect(first.frames.filter(f => f.kind === 'events_batch')).toHaveLength(1);
    expect(first.frames.filter(f => f.kind === 'snapshot')).toHaveLength(2);
    expect(second.frames.map(f => f.kind)).toEqual(['snapshot']);
    await lobby.barrier();
    expect(lobby.frames.some(f => f.kind === 'rooms_update' && !f.rooms.some(r => r.id === room.id))).toBe(true);
  } finally { first.ws.close(); second.ws.close(); lobby.ws.close(); }
});

it('broadcasts each live sequence once and resumes both by URL and by frame across a real disconnect', async () => {
  const s = await setup();
  await s.concurrency(1);
  const address = (await s.app.listen({ host: '127.0.0.1', port: 0 })).replace('http:', 'ws:') + '/ws';
  const first = await connect(address);
  const baseline = (await s.snapshot()).latestSequence;
  const task = await s.create('live');
  const pending = await s.create('queued');
  await first.barrier();
  expect(first.frames.some(f => f.kind === 'seat_change' && f.seat.taskId === task.id && f.seat.status === 'active')).toBe(true);
  expect(first.frames.some(f => f.kind === 'queue_change' && f.queuedTaskIds.includes(pending.id))).toBe(true);
  expect(sequences(first.frames)).toEqual(s.events.getEventsAfter(baseline).map(e => e.sequence));
  const cursor = s.events.latest();
  const closed = once(first.ws, 'close');
  first.ws.close();
  await closed;
  for (let n = 0; n < 260; n++) s.runner.starts[0].event('message', n);
  const beforeConnect = s.events.latest();
  for (const query of [true,false]) {
    const c = await connect(query ? address + '?lastSequence=' + cursor : address);
    const initial = c.frames[0];
    expect(initial).toMatchObject({ kind: 'snapshot', data: { latestSequence: s.events.latest() } });
    s.runner.starts[0].event('message', 'live');
    c.ws.send(JSON.stringify({ kind: 'resume', lastSequence: cursor }));
    c.ws.send(JSON.stringify({ kind: 'resume', lastSequence: cursor }));
    await c.barrier();
    const seq = sequences(c.frames);
    const expected = s.events.getEventsAfter(cursor).map(e => e.sequence);
    if (query) expect(seq).toEqual(expected);
    expect(seq.toSorted((a,b) => a-b)).toEqual(expected);
    expect(c.frames.filter(f => f.kind === 'events_batch').flatMap(f => f.data.map(e => e.sequence)))
      .toEqual(expected.filter(n => initial.kind === 'snapshot' && n <= initial.data.latestSequence));
    expect(beforeConnect - cursor).toBe(260);
    const end = once(c.ws, 'close');
    c.ws.close();
    await end;
  }
});

it('publishes internal goal counts and restores missed terminal tasks and the latest event in the reconnect snapshot', async () => {
  const s = await setup();
  expect((await s.snapshot()).latestEvent?.sequence).toBe(s.events.latest());
  await s.ok('POST', '/commander/goal', { goal: 'release' });
  const address = (await s.app.listen({ host: '127.0.0.1', port: 0 })).replace('http:', 'ws:') + '/ws';
  const first = await connect(address);
  try {
    expect(first.frames[0]).toMatchObject({ kind: 'snapshot', data: {
      latestEvent: { sequence: s.events.latest(), type: 'plan_update' },
    } });
    const live = await s.create('live');
    s.runner.controls.get(live.id)!.complete();
    await first.barrier();
    expect(first.frames.flatMap(f => f.kind === 'event' && f.data.type === 'plan_update' ? [f.data.payload] : [])).toMatchObject([
      { goal: { completedSubtasks: 0, totalSubtasks: 1 } }, { goal: { completedSubtasks: 1, totalSubtasks: 1 } },
    ]);
    const missed = await s.create('missed', { parentTaskId: live.id });
    const cursor = s.events.latest();
    const closed = once(first.ws, 'close');
    first.ws.close();
    await closed;
    s.runner.controls.get(missed.id)!.fail(new Error('offline'));
    await Promise.resolve();
    const snapshot = await s.snapshot();
    expect(snapshot.tasks).toEqual([]);
    expect(snapshot.latestEvent).toEqual(s.events.latestEvent());
    expect(snapshot.latestSequence).toBe(snapshot.latestEvent?.sequence);
    const byFrame = await connect(address);
    try {
      expect(byFrame.frames[0]).toMatchObject({ kind: 'snapshot', data: { tasks: [] } });
      byFrame.ws.send(JSON.stringify({ kind: 'resume', lastSequence: cursor }));
      byFrame.ws.send(JSON.stringify({ kind: 'resume', lastSequence: cursor }));
      await byFrame.barrier();
      expect(byFrame.frames[1]).toMatchObject({ kind: 'snapshot', data: {
        tasks: [{ id: missed.id, status: 'failed' }],
        sessions: expect.arrayContaining([expect.objectContaining({ id: missed.sessionId, status: 'failed' })]),
      } });
      expect(byFrame.frames[2].kind).toBe('events_batch');
      expect(byFrame.frames.filter(f => f.kind === 'snapshot')).toHaveLength(2);
      expect(sequences(byFrame.frames)).toEqual(s.events.getEventsAfter(cursor).map(e => e.sequence));
      const count = byFrame.frames.length;
      byFrame.ws.send(JSON.stringify({ kind: 'resume', lastSequence: 0 }));
      byFrame.ws.send(JSON.stringify({ kind: 'resume', lastSequence: s.events.latest() + 1 }));
      await byFrame.barrier();
      expect(sequences(byFrame.frames.slice(count))).toEqual(s.events.getEventsAfter(0, cursor).map(e => e.sequence));
      expect(byFrame.frames.at(-2)).toMatchObject({ kind: 'error', code: 'VALIDATION_ERROR' });
    } finally { byFrame.ws.close(); }
    const resumed = await connect(address + '?lastSequence=' + cursor);
    try {
      expect(resumed.frames[0]).toMatchObject({ kind: 'snapshot', data: {
        tasks: [{ id: missed.id, parentTaskId: live.id, status: 'failed' }],
        sessions: expect.arrayContaining([expect.objectContaining({ id: missed.sessionId, status: 'failed' })]),
        latestEvent: snapshot.latestEvent,
        commander: { goal: { completedSubtasks: 1, totalSubtasks: 2 } },
      } });
    } finally { resumed.ws.close(); }
  } finally { first.ws.close(); }
});

it('rejects foreign Host and Origin and requires the configured token on writes and socket upgrades', async () => {
  const token = randomUUID();
  const s = await setup({ token });
  for (const headers of [{ host: 'untrusted.test:4310' }, { origin: 'https://foreign.test' }, { origin: 'null' }]) {
    expect((await s.call('GET','/health',undefined,headers)).statusCode).toBe(403);
  }
  expect((await s.call('GET','/health',undefined,{ origin: 'http://localhost:5173' })).statusCode).toBe(200);
  expect((await s.call('PUT','/settings/runtime',{ maxConcurrency: 2 })).statusCode).toBe(401);
  await s.concurrency(2);
  const url = (await s.app.listen({ host: '127.0.0.1', port: 0 })).replace('http:', 'ws:') + '/ws';
  for (const [endpoint,headers,status] of [[url,{},401],[url + '?token=' + token,{ Origin: 'https://foreign.test' },403],
    [url + '?token=' + token,{ Host: 'untrusted.test' },403]] as const) {
    const bad = new WebSocket(endpoint, { headers });
    await expect(once(bad,'open')).rejects.toThrow(String(status));
  }
  const c = await connect(url + '?token=' + token);
  await c.barrier();
});

it('gives online and returning clients the same task, session, seat and goal after concurrent work finishes', async () => {
  const s = await setup();
  const address = (await s.app.listen({ host: '127.0.0.1', port: 0 })).replace('http:', 'ws:') + '/ws';
  const online = await connect(address);
  const away = await connect(address);
  try {
    const external = await s.ok<{ taskId: string; sessionId: string }>('POST', '/external-runs/start', { title: 'A', commanderGoal: '共同目标' });
    const internal = await s.create('B');
    await away.barrier();
    const cursor = s.events.latest();
    const closed = once(away.ws, 'close');
    away.ws.close();
    await closed;
    s.runner.controls.get(internal.id)!.complete();
    await s.ok('POST', '/external-runs/' + external.taskId + '/finish', { status: 'completed' });
    await online.barrier();
    const expected = s.events.getEventsAfter(cursor);
    const live = online.frames.flatMap(frame => frame.kind === 'event' ? [frame.data] : []).filter(e => e.sequence > cursor);
    const goals = live.filter(e => e.type === 'plan_update');
    expect(goals.map(e => e.payload)).toMatchObject([
      { goal: { completedSubtasks: 1, totalSubtasks: 2 } }, { goal: { completedSubtasks: 2, totalSubtasks: 2 } },
    ]);
    for (const [index, id] of [internal.id, external.taskId].entries()) {
      const terminal = live.find(e => e.taskId === id && e.type === 'status_change');
      expect(terminal?.payload).toMatchObject({ task: { id, status: 'completed' }, session: { status: 'completed' } });
      expect(terminal!.sequence).toBeLessThan(goals[index].sequence);
    }
    const back = await connect(address + '?lastSequence=' + cursor);
    try {
      await back.barrier();
      const first = back.frames[0];
      if (first.kind !== 'snapshot') throw new Error('expected snapshot');
      expect(first.data.tasks).toHaveLength(2);
      expect(first.data.tasks.every(t => t.status === 'completed')).toBe(true);
      expect(first.data.sessions.filter(s => s.status === 'completed').map(s => s.id).sort())
        .toEqual([internal.sessionId, external.sessionId].sort());
      expect(first.data.seats.every(seat => seat.status === 'free')).toBe(true);
      expect(first.data.commander).toMatchObject({ agent: { status: 'idle' }, goal: { completedSubtasks: 2, totalSubtasks: 2 } });
      expect(sequences(back.frames)).toEqual(expected.map(e => e.sequence));
    } finally { back.ws.close(); }
  } finally { away.ws.close(); online.ws.close(); }
});

it('accepts a 64 KiB control message and disconnects on an oversized message', async () => {
  const s = await setup();
  const address = (await s.app.listen({ host: '127.0.0.1', port: 0 })).replace('http:', 'ws:') + '/ws';
  const { ws, frames } = await connect(address);
  const ping = JSON.stringify({ kind: 'ping' });
  ws.send(ping.padEnd(64 * 1024));
  await expect.poll(() => frames.some(f => f.kind === 'heartbeat')).toBe(true);
  const closed = once(ws, 'close');
  ws.send(ping.padEnd(64 * 1024 + 1));
  await closed;
  expect(frames.filter(f => f.kind === 'heartbeat')).toHaveLength(1);
});

it('closes only the client whose outbound buffer is over 4 MiB', async () => {
  const s = await setup();
  const address = (await s.app.listen({ host: '127.0.0.1', port: 0 })).replace('http:', 'ws:') + '/ws';
  const slow = await connect(address);
  const [serverSocket] = s.app.websocketServer.clients;
  const healthy = await connect(address);
  Object.defineProperty(serverSocket, 'bufferedAmount', { get: () => 4 * 1024 * 1024 + 1 });
  const closed = once(slow.ws, 'close');
  slow.ws.send(JSON.stringify({ kind: 'ping' }));
  expect((await closed)[0]).toBe(1013);
  await healthy.barrier();
});
