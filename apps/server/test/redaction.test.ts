import { readFileSync, realpathSync } from 'node:fs';
import { dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import type { PaginatedEventsResponse } from '@pixel-net-cafe/shared';
import { handleAction } from '../src/adapters/codex/actions.js';
import { TurnEvents } from '../src/adapters/codex/events.js';
import { redact } from '../src/security/redact.js';
import { setup } from './helpers.js';

it('redacts CLI events before delivery, snapshot and persisted task history', async () => {
  const s = await setup();
  const task = await s.create('redaction');
  const turn = new TurnEvents(s.runner.starts[0]);
  const delivered = vi.fn();
  s.events.listeners.add(delivered);
  vi.stubEnv('PIXEL_NET_CAFE_TOKEN', 'local-fixture-value');
  try {
    turn.line(JSON.stringify({ type: 'item.completed', token: 'raw-only-value', item: {
      type: 'command_execution', output: 'Bearer bearer-fixture\nCookie: sid=cookie-one; user=cookie-two\n' +
        'Set-Cookie: session=cookie-three\nAuthorization: Basic basic-fixture\n' +
        'sk-key-fixture ya29.oauth-fixture AIzaGoogleFixture local-fixture-value',
      nested: [{ access_token: 'access-fixture', refresh_token: 'refresh-fixture', api_key: 'api-fixture',
        client_secret: 'client-fixture', password: 'pass-fixture', secret: 'secret-fixture',
        cookie: 'cookie-fixture', authorization: 'auth-fixture', count: 3 }],
    } }));
    const event = (await s.snapshot()).latestEvent!;
    const history = await s.ok<PaginatedEventsResponse>('GET', '/tasks/' + task.id + '/events');
    expect(history.items[0]).toEqual(event);
    expect(delivered).toHaveBeenCalledWith(event);
    expect(event).toMatchObject({ type: 'tool_end', payload: { nested: [{ count: 3, api_key: '[REDACTED]' }] },
      rawPayload: { token: '[REDACTED]', type: 'item.completed' } });
    expect(JSON.stringify(event)).not.toMatch(/fixture|raw-only-value|cookie-(one|two|three)/);
  } finally { vi.unstubAllEnvs(); }
});

it('returns the complete file to the worker and persists only read metadata', async () => {
  const s = await setup();
  const task = await s.create('read metadata');
  const file = realpathSync.native(fileURLToPath(import.meta.url));
  const contents = readFileSync(file, 'utf8');
  const result = await handleAction(JSON.stringify({ pncAction: { op: 'read', path: basename(file) } }),
    s.runner.starts[0], dirname(file), new AbortController().signal, vi.fn(), vi.fn());
  expect(result).toBe(contents);
  const event = (await s.snapshot()).latestEvent!;
  const metadata = { name: 'read', target: file, truncated: false, length: contents.length };
  expect(event).toMatchObject({ type: 'tool_end' });
  expect(event.payload).toEqual(metadata);
  expect(event.rawPayload).toEqual(metadata);
  expect(s.events.getTaskEvents(task.id).items[0]).toEqual(event);
});

it('keeps null, shared branches and scalar types, and bounds cycles and depth', async () => {
  const s = await setup();
  expect(s.events.append({ type: 'message', payload: null })).toMatchObject({ payload: null, rawPayload: null });
  const shared = { value: 4, flag: false };
  const cyclic: Record<string, unknown> = { list: [shared, shared] };
  cyclic.self = cyclic;
  expect(redact(cyclic)).toEqual({ list: [shared, shared], self: '[REDACTED]' });
  let nested: unknown = 'deep-value';
  for (let i = 0; i < 50; i++) nested = [nested];
  expect(JSON.stringify(redact(nested))).not.toContain('deep-value');
});

it('returns the committed result and delivers every event after a listener throws', async () => {
  const { events } = await setup();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const received: number[] = [];
  const before = events.latest();
  events.listeners.add(() => { throw new Error('listener fixture'); });
  events.listeners.add(event => received.push(event.sequence));
  try {
    expect(events.atomic(() => {
      events.append({ type: 'message', payload: 'one' });
      events.append({ type: 'message', payload: 'two' });
      return 42;
    })).toBe(42);
    expect(received).toEqual([before + 1, before + 2]);
    expect(events.getEventsAfter(before).map(event => event.sequence)).toEqual(received);
    expect(log).toHaveBeenCalledTimes(2);
  } finally { log.mockRestore(); }
});
