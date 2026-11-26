import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { readGeminiQuota } from '../src/quotas/gemini.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
vi.mock('node:fs/promises', () => ({ readFile: vi.fn() }));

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
  const stdin = { end: vi.fn() };
  vi.mocked(execFile).mockImplementation((_file, _args, _options, callback) => {
    callback(null, JSON.stringify(output), '');
    return { stdin } as unknown as ReturnType<typeof execFile>;
  });
  await expect(readGeminiQuota(AbortSignal.timeout(1000))).resolves.toEqual({
    source: 'antigravity-cli', planLabel: null,
    windows: [
      { id: 'gemini-5h', label: 'Gemini 5 小时', remainingPercent: 50, resetAt: null, detail: null },
      { id: 'gemini-weekly', label: 'Gemini 每周', remainingPercent: 0, resetAt: Date.parse(reset), detail: null },
    ],
  });
  expect(execFile).toHaveBeenCalledWith(expect.stringMatching(/agy(?:\.exe)?$/), ['--print', '/usage', '--output-format', 'json'],
    expect.objectContaining({ env: expect.objectContaining({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }), windowsHide: true }), expect.any(Function));
  expect(vi.mocked(execFile).mock.calls[0]?.[2]).toMatchObject({ env: expect.not.objectContaining({ GEMINI_API_KEY: expect.anything() }) });
  expect(stdin.end).toHaveBeenCalled();
});
