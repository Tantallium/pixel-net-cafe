import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { readGeminiQuota } from '../src/quotas/gemini.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('node:fs/promises', () => ({ readFile: vi.fn() }));

function mockCliExit(code: number, stdout: string, stderr = '') {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  vi.mocked(spawn).mockImplementationOnce(() => {
    queueMicrotask(() => {
      child.stdout.end(stdout);
      child.stderr.end(stderr);
      child.emit('close', code);
    });
    return child as unknown as ReturnType<typeof spawn>;
  });
  return child;
}

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it('asks the installed Antigravity CLI for real Gemini windows when Code Assist OAuth is absent', async () => {
  vi.stubEnv('GEMINI_API_KEY', 'synthetic-value');
  vi.mocked(readFile).mockRejectedValue(Object.assign(new Error(), { code: 'ENOENT' }));
  const reset = '2026-11-30T00:00:00Z';
  const output = { status: 'SUCCESS', command: { data: { groups: [
    { buckets: [
      { id: 'gemini-weekly', remaining_fraction: 0, reset_time: reset },
      { id: 'gemini-5h', remaining_fraction: 0.5 },
      { id: '3p-5h', remaining_fraction: 0.04 },
      { id: 'gemini-argon-wtu-weekly' },
    ] },
  ] } } };
  const child = mockCliExit(0, JSON.stringify(output));
  await expect(readGeminiQuota(AbortSignal.timeout(1000))).resolves.toEqual({
    source: 'antigravity-cli', planLabel: null,
    windows: [
      { id: 'gemini-5h', label: 'Gemini 5 小时', remainingPercent: 50, resetAt: null, detail: null },
      { id: 'gemini-weekly', label: 'Gemini 每周', remainingPercent: 0, resetAt: Date.parse(reset), detail: null },
    ],
  });
  expect(spawn).toHaveBeenCalledWith(expect.stringMatching(/agy(?:\.exe)?$/), ['--print', '/usage', '--output-format', 'json'],
    expect.objectContaining({ env: expect.objectContaining({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }),
      detached: true, windowsHide: true, stdio: 'pipe' }));
  expect(vi.mocked(spawn).mock.calls[0]?.[2]).toMatchObject({ env: expect.not.objectContaining({ GEMINI_API_KEY: expect.anything() }) });
  expect(child.stdin.writableEnded).toBe(true);
});

it('skips the refresh when Code Assist has expired and agy needs interactive login', async () => {
  vi.mocked(readFile).mockResolvedValue(JSON.stringify({ access_token: 'expired', expiry_date: 0 }));
  mockCliExit(1, '', "Error: authentication required. Run 'agy' to log in, then retry.");
  await expect(readGeminiQuota(AbortSignal.timeout(1000))).rejects.toMatchObject({ reason: 'antigravity-auth' });
  expect(spawn).toHaveBeenCalledTimes(1);
});

it('keeps a quota service error distinct from a missing login', async () => {
  vi.mocked(readFile).mockRejectedValue(Object.assign(new Error(), { code: 'ENOENT' }));
  mockCliExit(1, '', 'Failed to retrieve user quota summary: EOF');
  await expect(readGeminiQuota(AbortSignal.timeout(1000))).rejects.toMatchObject({ reason: 'antigravity-query' });
});
