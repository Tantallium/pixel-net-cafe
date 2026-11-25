import { Socket } from 'node:net';
import { ProviderQuotasStateSchema, WsServerFrameSchema } from '@pixel-net-cafe/protocol';
import { expect, it, vi } from 'vitest';
import { QuotaReadError, QuotaService, type QuotaProvider } from '../src/quotas/index.js';
import { setup } from './helpers.js';

const reading = {
  planLabel: 'Plus', source: 'test-quota',
  windows: [
    { id: '5h', label: '5 小时', remainingPercent: 82, usedPercent: 18, resetAt: 1_900_000_000_000 },
    { id: '7d', label: '7 天', remainingPercent: 31, resetAt: null },
  ],
};

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

it('serves cached snapshots while the background quota lookup is still pending', async () => {
  const pending = gate();
  const provider = vi.fn<QuotaProvider>(async () => { await pending.wait; return reading; });
  const s = await setup({ quotaProvider: provider });
  try {
    await expect.poll(() => provider.mock.calls.length).toBe(2);
    const initial = ProviderQuotasStateSchema.parse(await s.ok('GET', '/quotas'));
    expect(initial.codex).toMatchObject({ status: 'unavailable', fetchedAt: null, windows: [] });
    expect((await s.snapshot()).providerQuotas).toEqual(initial);

    const frames: unknown[] = [];
    const ws = await s.app.injectWS('/ws', { headers: { host: s.host }, socket: new Socket() }, {
      onInit: client => client.on('message', data => frames.push(JSON.parse(data.toString()))),
    });
    await expect.poll(() => frames[0]).toMatchObject({ kind: 'snapshot', data: { providerQuotas: initial } });
    const latestSequence = s.events.latest();
    pending.release();
    const refreshed = ProviderQuotasStateSchema.parse(await s.ok('POST', '/quotas/refresh', {}));
    expect(refreshed.codex).toMatchObject({ status: 'available', primaryRemainingPercent: 31, windows: reading.windows });
    expect(await s.ok('GET', '/quotas')).toEqual(refreshed);
    await expect.poll(() => frames.some(frame => WsServerFrameSchema.parse(frame).kind === 'quota_update')).toBe(true);
    expect(frames).toContainEqual({ kind: 'quota_update', data: refreshed });
    expect(s.events.latest()).toBe(latestSequence);
    ws.close();
  } finally { pending.release(); }
});

it('retains the last successful windows and reports a first failure as unavailable', async () => {
  let failed = false;
  const s = await setup({ quotaProvider: async provider => {
    if (provider === 'gemini' || failed) throw new QuotaReadError(provider === 'gemini' ? 'gemini-login' : 'codex-query');
    return reading;
  } });
  const firstRead = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(firstRead);
  try {
    const initial = ProviderQuotasStateSchema.parse(await s.ok('POST', '/quotas/refresh'));
    expect(initial.gemini).toMatchObject({ status: 'unavailable', primaryRemainingPercent: null, windows: [],
      note: '未找到 Gemini CLI 的本机 OAuth 登录', fetchedAt: expect.any(Number) });
    expect(initial.codex).toMatchObject({ status: 'available', fetchedAt: firstRead });
    failed = true;
    for (const attempt of [firstRead + 60_000, firstRead + 120_000]) {
      clock.mockReturnValue(attempt);
      const stale = ProviderQuotasStateSchema.parse(await s.ok('POST', '/quotas/refresh'));
      expect(stale.updatedAt).toBe(attempt);
      expect(stale.codex).toMatchObject({ status: 'stale', windows: initial.codex.windows, primaryRemainingPercent: 31,
        source: reading.source, note: 'Codex 额度接口查询失败，显示上次查询结果', fetchedAt: firstRead });
      expect(stale.gemini).toMatchObject({ status: 'unavailable', fetchedAt: attempt });
    }
  } finally { clock.mockRestore(); }
});

it('coalesces concurrent HTTP refreshes into one lookup of each provider', async () => {
  const pending = gate();
  let hold = false;
  const provider = vi.fn<QuotaProvider>(async () => { if (hold) await pending.wait; return reading; });
  const s = await setup({ quotaProvider: provider });
  await expect.poll(async () => (await s.snapshot()).providerQuotas.codex.status).toBe('available');
  const refresh = vi.spyOn(QuotaService.prototype, 'refresh');
  provider.mockClear();
  hold = true;
  try {
    const first = s.ok('POST', '/quotas/refresh');
    const second = s.ok('POST', '/quotas/refresh', {});
    await expect.poll(() => refresh.mock.calls.length).toBe(2);
    pending.release();
    const results = await Promise.all([first, second]);
    expect(results[0]).toEqual(results[1]);
    expect(provider.mock.calls.map(([name]) => name).sort()).toEqual(['codex', 'gemini']);
  } finally { pending.release(); refresh.mockRestore(); }
});

it('validates quota requests and omits credentials and raw provider errors from serialized responses', async () => {
  const secret = 'fixture-credential-value';
  const s = await setup({ token: 'frontend-test-token', quotaProvider: async provider => {
    if (provider === 'gemini') throw new Error('Authorization: Bearer ' + secret);
    return { ...reading, access_token: secret, refresh_token: secret, apiKey: secret, cookie: secret,
      windows: reading.windows.map(window => ({ ...window, password: secret })) };
  } });
  const auth = { authorization: 'Bearer frontend-test-token' };
  expect((await s.call('POST', '/quotas/refresh', {})).statusCode).toBe(401);
  expect((await s.call('GET', '/quotas?extra=1')).statusCode).toBe(400);
  expect((await s.call('POST', '/quotas/refresh?extra=1', {}, auth)).statusCode).toBe(400);
  expect((await s.call('POST', '/quotas/refresh', { extra: 1 }, auth)).statusCode).toBe(400);
  const response = await s.call('POST', '/quotas/refresh', {}, auth);
  expect(response.statusCode).toBe(200);
  expect(response.body).not.toMatch(/fixture-credential-value|access_token|refresh_token|apiKey|cookie|password|authorization/i);
  expect(response.json().gemini).toMatchObject({ status: 'unavailable', note: '额度查询失败' });
  expect(response.json().codex.windows).toEqual(reading.windows);
});
