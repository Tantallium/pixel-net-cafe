import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { openDatabase, runtimeSettings } from '@pixel-net-cafe/database';
import type { PaginatedEventsResponse, Task } from '@pixel-net-cafe/shared';
import { setup } from './helpers.js';

it('keeps one SQLite read snapshot when a second WAL connection commits mid-read', async () => {
  const path = join('test-results', randomUUID() + '.db');
  const s = await setup({ dbPath: path });
  const other = openDatabase(path);
  const previous = await s.snapshot();
  try {
    const original = s.events.latestEvent.bind(s.events);
    vi.spyOn(s.events,'latestEvent').mockImplementationOnce(() => {
      const event = original();
      other.sqlite.transaction(() => {
        other.orm.update(runtimeSettings).set({ defaultWorkerModel: 'next' }).run();
        other.sqlite.prepare(`insert into events (id,agent_id,session_id,source,type,timestamp,payload,raw_payload)
          values ('external','commander-gemini','session-commander-gemini','backend','status_change',1,'{}','{}')`).run();
      })();
      return event;
    });
    const during = await s.snapshot();
    expect(during.latestSequence).toBe(previous.latestSequence);
    expect(during.latestEvent).toEqual(previous.latestEvent);
    expect(during.runtimeSettings.defaultWorkerModel).toBe(previous.runtimeSettings.defaultWorkerModel);
    const after = await s.snapshot();
    expect(after.latestSequence).toBe(previous.latestSequence + 1);
    expect(after.latestEvent).toMatchObject({ id: 'external', sequence: after.latestSequence });
    expect(after.runtimeSettings.defaultWorkerModel).toBe('next');
  } finally { other.close(); }
});

it('runs committed effects in order, isolates failures and preserves event order when a callback appends', async () => {
  const s = await setup();
  const effects: number[] = [], seen: number[] = [];
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  s.events.listeners.add(event => { seen.push(event.sequence); });
  try {
    const before = s.events.latest();
    s.events.atomic(() => {
      s.events.append({ type: 'message', payload: 'first' });
      s.events.afterCommit(() => { effects.push(1); throw Error('effect failed'); });
      s.events.atomic(() => s.events.afterCommit(() => {
        effects.push(2);
        s.events.append({ type: 'message', payload: 'second' });
      }));
      expect(effects).toEqual([]);
    });
    expect(effects).toEqual([1, 2]);
    expect(seen).toEqual([before + 1, before + 2]);
    expect(logged).toHaveBeenCalledTimes(1);
  } finally { logged.mockRestore(); }
});

it('rolls back event sequence, state and notifications together', async () => {
  const s = await setup();
  const before = s.events.latest();
  const listener = vi.fn();
  s.events.listeners.add(listener);
  expect(() => s.events.atomic(() => {
    s.events.append({ type: 'message', payload: 'uncommitted' });
    s.events.db.orm.update(runtimeSettings).set({ maxConcurrency: 0 }).run();
  })).toThrow();
  expect(s.events.latest()).toBe(before);
  expect(listener).not.toHaveBeenCalled();
});

it('restarts after a process exits with a running worker, restores queue, slots, history and settings', async () => {
  const dbPath = resolve('test-results', randomUUID() + '.db');
  const child = fork(fileURLToPath(new URL('./fixtures/crash.mjs', import.meta.url)), [dbPath],
    { execArgv: ['--import','tsx'], stdio: ['ignore','ignore','inherit','ipc'] });
  let saved: { running: Task; queued: Task; lastSequence: number } | undefined;
  child.on('message', msg => { saved = msg as typeof saved; });
  const [exit] = await once(child, 'exit');
  expect(exit).toBe(0);
  expect(saved).toBeDefined();
  const { running, queued, lastSequence } = saved!;
  const s = await setup({ dbPath });
  const snapshot = await s.snapshot();
  expect(snapshot.runtimeSettings).toMatchObject({ maxConcurrency: 1, defaultWorkerModel: 'persisted' });
  expect(snapshot.seats).toMatchObject([{ slotIndex: 0, taskId: queued.id, status: 'active' }]);
  expect(snapshot.latestSequence).toBeGreaterThan(lastSequence);
  expect(snapshot.commander.goal).toMatchObject({ completedSubtasks: 0, totalSubtasks: 3 });
  expect(snapshot.commander.agent.status).toBe('running');
  expect(s.events.getEventsAfter(lastSequence)[0].sequence).toBe(lastSequence + 1);
  expect(s.events.getAgentEvents(snapshot.commander.agent.id, { types: ['status_change'] }).items
    .filter(event => event.sequence > lastSequence && event.taskId === null)).toEqual([]);
  expect(s.events.getEventsAfter(lastSequence).filter(event => event.type === 'plan_update')).toMatchObject([
    { payload: { goal: { completedSubtasks: 0, totalSubtasks: 3 } } },
  ]);
  expect(await s.ok('GET','/tasks/' + running.id)).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining('失联') });
  expect(await s.ok('GET','/sessions/' + running.sessionId)).toMatchObject({ id: running.sessionId, status: 'failed' });
  const history = await s.ok<PaginatedEventsResponse>('GET','/sessions/' + running.sessionId + '/events?types=message');
  expect(history.items).toMatchObject([{ payload: 'before exit', rawPayload: { raw: true } }]);
  expect(s.runner.starts.map(c => c.task.id)).toEqual([queued.id]);
  await s.close();
  const reopened = await setup({ dbPath, production: true });
  const idle = await reopened.snapshot();
  expect(idle.seats).toMatchObject([{ slotIndex: 0, status: 'free' }]);
  expect(idle.commander.agent).toMatchObject({ id: 'commander-gemini', status: 'idle' });
});
