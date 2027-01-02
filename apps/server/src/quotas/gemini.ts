import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProviderQuotaWindow } from '@pixel-net-cafe/shared';
import { z } from 'zod';
import { childEnvironment } from '../adapters/codex/process.js';
import { QuotaReadError, type QuotaReading } from './index.js';

const oauthSchema = z.object({ access_token: z.string().min(1).optional(), expiry_date: z.number().optional() });
const tierSchema = z.object({ id: z.string().optional() }).nullish();
const accountSchema = z.object({
  cloudaicompanionProject: z.union([z.string(), z.object({ id: z.string() })]).nullish(),
  currentTier: tierSchema, paidTier: tierSchema,
});
const quotaSchema = z.object({ buckets: z.array(z.object({
  modelId: z.string().optional(),
  remainingFraction: z.number().min(0).max(1).nullish(),
  resetTime: z.string().nullish(),
  tokenType: z.string().optional(),
})).nullish() });

const modelGroups = [
  { id: 'pro', label: 'Gemini Pro', pattern: /-pro(?:-|$)/ },
  { id: 'flash-lite', label: 'Gemini Flash Lite', pattern: /-flash-lite(?:-|$)/ },
  { id: 'flash', label: 'Gemini Flash', pattern: /-flash(?:-|$)/ },
] as const;
const planLabels = {
  'free-tier': 'Free', 'legacy-tier': 'Legacy', 'standard-tier': 'Code Assist Standard', 'enterprise-tier': 'Code Assist Enterprise',
} as const;
const antigravityWindows = [
  { id: 'gemini-5h', label: 'Gemini 5 小时' },
  { id: 'gemini-weekly', label: 'Gemini 每周' },
  { id: 'gemini-argon-wtu-weekly', label: 'Gemini Argon 每周' },
] as const;
const antigravityQuotaSchema = z.object({
  status: z.literal('SUCCESS'),
  command: z.object({ data: z.object({ groups: z.array(z.object({ buckets: z.array(z.object({
    id: z.string().optional(),
    remaining_fraction: z.number().min(0).max(1).nullish(),
    reset_time: z.string().nullish(),
  })) })) }) }),
});

export async function readGeminiQuota(signal: AbortSignal): Promise<QuotaReading> {
  try {
    return await readCodeAssistQuota(signal);
  } catch (error) {
    if (!(error instanceof QuotaReadError) || !['gemini-login', 'gemini-auth'].includes(error.reason)) throw error;
    const quota = await readAntigravityQuota(signal);
    if (quota) return quota;
    if (error.reason === 'gemini-login') throw new QuotaReadError('gemini-no-login');
    throw error;
  }
}

async function readAntigravityQuota(signal: AbortSignal): Promise<QuotaReading | null> {
  const executable = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const installed = [
    ...(process.platform === 'win32' && process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'agy', 'bin', executable)] : []),
    join(homedir(), '.local', 'bin', executable),
  ].find(path => existsSync(path));
  const env = childEnvironment({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_API_KEY;
  delete env.GOOGLE_GEMINI_BASE_URL;
  const output = await new Promise<string | null>((resolve, reject) => {
    // With piped stdin and no controlling terminal, agy exits when silent auth fails.
    const proc = spawn(installed ?? executable, ['--print', '/usage', '--output-format', 'json'], {
      cwd: homedir(), env, signal, detached: true, windowsHide: true, stdio: 'pipe',
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 512 * 1024) chunks.push(chunk);
      else proc.kill();
    });
    proc.stderr.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(-2048); });
    proc.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') resolve(null);
      else reject(new QuotaReadError('antigravity-query'));
    });
    proc.on('close', code => {
      if (code === 0 && size <= 512 * 1024) resolve(Buffer.concat(chunks).toString('utf8'));
      else reject(new QuotaReadError(/authentication required/i.test(stderr) ? 'antigravity-auth' : 'antigravity-query'));
    });
    proc.stdin.end();
  });
  if (output === null) return null;
  try {
    const reading = antigravityQuotaSchema.parse(JSON.parse(output));
    const buckets = reading.command.data.groups.flatMap(group => group.buckets);
    const windows = antigravityWindows.flatMap(({ id, label }): ProviderQuotaWindow[] => {
      const bucket = buckets.find(item => item.id === id);
      if (bucket?.remaining_fraction == null) return [];
      const reset = bucket.reset_time ? Date.parse(bucket.reset_time) : NaN;
      return [{ id, label, remainingPercent: bucket.remaining_fraction * 100,
        resetAt: Number.isFinite(reset) ? reset : null, detail: null }];
    });
    if (windows.length) return { windows, planLabel: null, source: 'antigravity-cli' };
  } catch { /* Report a fixed error without the CLI output. */ }
  throw new QuotaReadError('antigravity-query');
}

async function readCodeAssistQuota(signal: AbortSignal): Promise<QuotaReading> {
  const path = join(process.env.GEMINI_CLI_HOME || homedir(), '.gemini', 'oauth_creds.json');
  const raw = await readFile(path, { encoding: 'utf8', signal }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new QuotaReadError('gemini-login');
    throw error;
  });
  const credentials = oauthSchema.parse(JSON.parse(raw));
  if (!credentials.access_token) throw new QuotaReadError('gemini-login');
  if (credentials.expiry_date !== undefined && credentials.expiry_date <= Date.now()) throw new QuotaReadError('gemini-auth');
  const headers = { authorization: 'Bearer ' + credentials.access_token, 'content-type': 'application/json' };
  async function query(method: 'loadCodeAssist' | 'retrieveUserQuota', body: object): Promise<unknown> {
    const response = await fetch('https://cloudcode-pa.googleapis.com/v1internal:' + method, {
      method: 'POST', redirect: 'error', headers, body: JSON.stringify(body), signal,
    }).catch(() => { throw new QuotaReadError('gemini-query'); });
    if (response.status === 401 || response.status === 403) throw new QuotaReadError('gemini-auth');
    if (!response.ok) throw new QuotaReadError('gemini-query');
    return response.json();
  }

  const configuredProject = process.env.GOOGLE_CLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT_ID;
  const account = accountSchema.parse(await query('loadCodeAssist', {
    cloudaicompanionProject: configuredProject, metadata: { ideType: 'GEMINI_CLI', pluginType: 'GEMINI' },
  }));
  const serverProject = account.cloudaicompanionProject;
  const project = (typeof serverProject === 'string' ? serverProject : serverProject?.id) || configuredProject;
  const quota = quotaSchema.parse(await query('retrieveUserQuota', { project }));
  const groups = new Map<string, ProviderQuotaWindow>();
  for (const bucket of quota.buckets ?? []) {
    if (!bucket.modelId?.startsWith('gemini-') || (bucket.tokenType && bucket.tokenType !== 'REQUESTS')) continue;
    const group = modelGroups.find(({ pattern }) => pattern.test(bucket.modelId!));
    if (!group) continue;
    const remainingPercent = bucket.remainingFraction == null ? null : bucket.remainingFraction * 100;
    const previous = groups.get(group.id);
    if (previous && (remainingPercent ?? Infinity) >= (previous.remainingPercent ?? Infinity)) continue;
    const reset = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
    groups.set(group.id, { id: group.id, label: group.label, remainingPercent,
      resetAt: reset >= 0 ? reset : null, detail: remainingPercent === 0 ? '已达上限' : '组内模型取最低余量' });
  }
  const plan = account.paidTier?.id ?? account.currentTier?.id ?? '';
  return { windows: modelGroups.flatMap(({ id }) => groups.get(id) ?? []),
    planLabel: Object.hasOwn(planLabels, plan) ? planLabels[plan as keyof typeof planLabels] : null,
    source: 'gemini-code-assist' };
}
