import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Config } from '@pixel-net-cafe/config';
import type { ProviderQuotaWindow } from '@pixel-net-cafe/shared';
import { z } from 'zod';
import { childEnvironment, stopTree } from '../adapters/codex/process.js';
import { QuotaReadError, type QuotaReading } from './index.js';

const windowSchema = z.object({
  usedPercent: z.number().min(0).max(100).nullish(),
  windowDurationMins: z.number().int().positive().nullish(),
  resetsAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER / 1000).nullish(),
});
const planLabels = {
  free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite',
  team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu',
} as const;
const bucketSchema = z.object({ primary: windowSchema.nullish(), secondary: windowSchema.nullish(),
  planType: z.string().nullish() });
const rateLimitsSchema = z.object({ rateLimits: z.unknown(), rateLimitsByLimitId: z.object({ codex: z.unknown() }).nullish() });
const rpcSchema = z.object({ id: z.number(), result: z.unknown(), error: z.object({ message: z.string() }).optional() });

function decodeRateLimits(input: unknown): QuotaReading {
  const rateLimits = rateLimitsSchema.parse(input);
  const bucket = bucketSchema.parse(rateLimits.rateLimitsByLimitId?.codex ?? rateLimits.rateLimits);
  const windows: ProviderQuotaWindow[] = [];
  for (const key of ['primary', 'secondary'] as const) {
    const window = bucket[key];
    if (!window) continue;
    const duration = window.windowDurationMins;
    const usedPercent = window.usedPercent ?? null;
    const label = duration == null ? (key === 'primary' ? '主窗口' : '次窗口')
      : duration % 1440 === 0 ? duration / 1440 + ' 天' : duration % 60 === 0 ? duration / 60 + ' 小时' : duration + ' 分钟';
    windows.push({
      id: duration === 300 ? '5h' : duration === 10080 ? '7d' : key,
      label, usedPercent, remainingPercent: usedPercent === null ? null : 100 - usedPercent,
      resetAt: window.resetsAt == null ? null : window.resetsAt * 1000,
      detail: usedPercent === 100 ? '已达上限' : null,
    });
  }
  const plan = bucket.planType ?? '';
  return { windows, planLabel: Object.hasOwn(planLabels, plan) ? planLabels[plan as keyof typeof planLabels] : null,
    source: 'codex-app-server' };
}

export async function readCodexQuota(config: Config, signal: AbortSignal): Promise<QuotaReading> {
  signal.throwIfAborted();
  const entry = config.codexEntry ?? 'codex';
  const js = /\.[cm]?js$/i.test(entry);
  const env = childEnvironment();
  if (config.codexHome) env.CODEX_HOME = config.codexHome;
  const supervisor = fileURLToPath(new URL('../../scripts/worker-supervisor.mjs', import.meta.url));
  const child = spawn(process.execPath, [supervisor], {
    cwd: homedir(), env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
  });
  const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  const abort = () => { lines.close(); void stopTree(child).catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  child.once('error', () => lines.close());
  child.stdin!.on('error', () => {});
  const send = (frame: object) => child.stdin!.write(JSON.stringify(frame) + '\n');
  child.send({ exe: js ? process.execPath : entry, args: [...(js ? [entry] : []), 'app-server', '--listen', 'stdio://'] },
    error => { if (error) lines.close(); });
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'pixel-net-cafe', version: '0.1.0' } } });
  try {
    for await (const line of lines) {
      let input: unknown;
      try { input = JSON.parse(line); } catch { continue; }
      const rpc = rpcSchema.safeParse(input);
      if (!rpc.success) continue;
      const { id, result, error } = rpc.data;
      if (id === 1) {
        if (error) throw new QuotaReadError('codex-cli');
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read' });
      }
      if (id === 2) {
        if (error) throw new QuotaReadError(/chatgpt.*(auth|login)|sign.?in|unauthorized|\b401\b/i.test(error.message)
          ? 'codex-auth' : 'codex-query');
        return decodeRateLimits(result);
      }
    }
    throw new QuotaReadError('codex-cli');
  } finally {
    signal.removeEventListener('abort', abort);
    lines.close();
    child.stdin!.end();
  }
}
