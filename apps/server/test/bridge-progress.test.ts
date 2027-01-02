import { afterEach, expect, it, vi } from 'vitest';
import { createNetCafeBridge } from '../../../scripts/netcafe-bridge.mjs';
import { setup } from './helpers.js';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('synchronizes retries of the same request file without merging independent dispatches', async () => {
  const s = await setup();
  vi.stubEnv('PIXEL_NET_CAFE_BRIDGE', undefined);
  vi.stubEnv('PIXEL_NET_CAFE_ROOM_ID', undefined);
  vi.stubGlobal('fetch', async (url: URL, options: RequestInit) => {
    const reply = await s.call('POST', url.pathname.slice(4) + url.search, JSON.parse(String(options.body)));
    return new Response(reply.body, { status: reply.statusCode });
  });
  const dispatch = async (requestPath: string, prompt = '# Shared title\nFirst assignment', logicalTaskId?: string) => {
    const bridge = createNetCafeBridge({ requestPath, promptFile: 'brief.md', prompt, workspace: s.manager.store.settings().defaultWorkspace,
      taskDirectory: 'assignments', request: { goal: 'release', mode: 'review', logicalTaskId } });
    await bridge.start();
    return bridge;
  };
  const finish = (bridge: Awaited<ReturnType<typeof dispatch>>, status = 'completed') => bridge.finish({ status });
  const { installSnapshot, applyDeltas, useEntityStore, isCommanderGoalComplete } = await import('../../web/src/stores/domain');
  const initial = await s.snapshot();
  installSnapshot(initial);
  await finish(await dispatch('first.json'), 'failed');
  await finish(await dispatch('first.json'));
  await finish(await dispatch('second.json'), 'failed');
  const retry = await dispatch('second.json');
  retry.onLine(JSON.stringify({ type: 'thread.started', thread_id: 'retried-thread' }));
  await finish(retry);
  const snapshot = await s.snapshot();
  expect(s.manager.store.list()).toHaveLength(4);
  expect(snapshot.commander.goal).toMatchObject({ completedSubtasks: 2, totalSubtasks: 2 });
  const updates = s.events.getEventsAfter(initial.latestSequence);
  applyDeltas(updates.map(event => ({ kind: 'event', event, sequence: event.sequence })), initial.latestSequence);
  expect(useEntityStore.getState().commander?.goal).toEqual(snapshot.commander.goal);
  expect(isCommanderGoalComplete(useEntityStore.getState())).toBe(true);

  const parallel = await dispatch('second.json');
  const other = await dispatch('second.json');
  await finish(parallel);
  await finish(other);
  await finish(await dispatch('third.json'), 'failed');
  await finish(await dispatch('fourth.json'));
  await finish(await dispatch('third.json', '# Shared title\nChanged assignment'));
  await finish(await dispatch('third.json', undefined, 'explicit-assignment'));
  expect((await s.snapshot()).commander.goal).toMatchObject({ completedSubtasks: 7, totalSubtasks: 8 });
});
