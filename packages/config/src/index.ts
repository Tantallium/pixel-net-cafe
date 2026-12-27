import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { z } from 'zod';

export const DEFAULT_SERVER_HOST = '127.0.0.1';
export const DEFAULT_SERVER_PORT = 4320;
export const DEFAULT_MAX_CONCURRENCY = 4;
export const DEFAULT_COMMANDER_MODEL = 'Gemini 4 Neon';
export const DEFAULT_COMMANDER_REASONING_EFFORT = null;
export const SERVER_VERSION = '0.1.0';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const origin = z.string().url().refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && url.origin === value;
}, 'Expected an exact HTTP origin');

export const ConfigSchema = z.object({
  host: z.literal(DEFAULT_SERVER_HOST),
  port: z.coerce.number().int().min(1).max(65535),
  dataDir: z.string().min(1),
  dbPath: z.string().min(1),
  defaultWorkspace: z.string().min(1),
  defaultWorkerModel: z.string().min(1),
  defaultWorkerReasoningEffort: z.string().min(1),
  defaultCommanderModel: z.string().trim().min(1).max(200).default(DEFAULT_COMMANDER_MODEL),
  defaultCommanderReasoningEffort: z.string().trim().min(1).max(64).nullable().default(DEFAULT_COMMANDER_REASONING_EFFORT),
  allowedOrigins: z.array(origin),
  token: z.string().min(1).optional(),
  workerMode: z.enum(['cli', 'disabled']).default('cli'),
  workerTurnBudget: z.coerce.number().int().nonnegative().safe().default(0),
  workerInputTokenBudget: z.coerce.number().int().nonnegative().safe().default(0),
  workerRepeatLimit: z.coerce.number().int().nonnegative().safe().default(3),
  quotaMode: z.enum(['live', 'disabled']).default('live'),
  codexWatchMode: z.enum(['auto', 'disabled']).default('auto'),
  codexWatchAutoRoomPolicy: z.enum(['subagents', 'all']).default('subagents'),
  codexWatchPollMs: z.coerce.number().int().min(100).max(60000).default(2000),
  codexWatchActiveWindowMs: z.coerce.number().int().min(1000).max(86400000).default(300000),
  codexEntry: z.string().optional(),
  codexHome: z.string().optional(),
  preferMxc: z.boolean().default(true),
  windowsDesktop: z.string().nullable().default(null),
  desktopLauncher: z.string().min(1).optional(),
  geminiEntry: z.string().optional(),
});
export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = env.PIXEL_NET_CAFE_PORT ?? DEFAULT_SERVER_PORT;
  const dataDir = resolve(root, env.PIXEL_NET_CAFE_DATA_DIR ?? 'data');
  const origins = ['127.0.0.1', 'localhost'].flatMap(host =>
    [port, 5173, 4173].map(p => `http://${host}:${p}`));
  return ConfigSchema.parse({
    host: env.PIXEL_NET_CAFE_HOST ?? DEFAULT_SERVER_HOST, port, dataDir,
    dbPath: env.PIXEL_NET_CAFE_DB_PATH === ':memory:' ? ':memory:'
      : resolve(dataDir, env.PIXEL_NET_CAFE_DB_PATH ?? 'pixel-net-cafe.db'),
    defaultWorkspace: resolve(root, env.PIXEL_NET_CAFE_DEFAULT_WORKSPACE ?? '.'),
    defaultWorkerModel: env.PIXEL_NET_CAFE_DEFAULT_WORKER_MODEL ?? 'gpt-6.2-sol',
    defaultWorkerReasoningEffort: env.PIXEL_NET_CAFE_DEFAULT_WORKER_REASONING_EFFORT ?? 'xhigh',
    defaultCommanderModel: env.PIXEL_NET_CAFE_COMMANDER_MODEL,
    defaultCommanderReasoningEffort: env.PIXEL_NET_CAFE_COMMANDER_REASONING_EFFORT,
    allowedOrigins: env.PIXEL_NET_CAFE_ALLOWED_ORIGINS?.split(',').map(s => s.trim()) ?? origins,
    token: env.PIXEL_NET_CAFE_TOKEN,
    workerMode: env.PIXEL_NET_CAFE_WORKER_MODE,
    workerTurnBudget: env.PIXEL_NET_CAFE_WORKER_TURN_BUDGET,
    workerInputTokenBudget: env.PIXEL_NET_CAFE_WORKER_INPUT_TOKEN_BUDGET,
    workerRepeatLimit: env.PIXEL_NET_CAFE_WORKER_REPEAT_LIMIT,
    quotaMode: env.PIXEL_NET_CAFE_QUOTA_MODE,
    codexWatchMode: env.PIXEL_NET_CAFE_CODEX_WATCH_MODE,
    codexWatchAutoRoomPolicy: env.PIXEL_NET_CAFE_CODEX_WATCH_AUTO_ROOM_POLICY,
    codexWatchPollMs: env.PIXEL_NET_CAFE_CODEX_WATCH_POLL_MS,
    codexWatchActiveWindowMs: env.PIXEL_NET_CAFE_CODEX_WATCH_ACTIVE_WINDOW_MS,
    codexEntry: env.PIXEL_NET_CAFE_CODEX_ENTRY ?? (process.platform === 'win32' && env.APPDATA
      ? resolve(env.APPDATA, 'npm/node_modules/@openai/codex/bin/codex.js') : undefined),
    codexHome: env.PIXEL_NET_CAFE_CODEX_HOME ?? env.CODEX_HOME,
    preferMxc: env.PIXEL_NET_CAFE_PREFER_MXC === undefined ? true : z.enum(['true','false']).parse(env.PIXEL_NET_CAFE_PREFER_MXC) === 'true',
    windowsDesktop: env.PIXEL_NET_CAFE_WINDOWS_DESKTOP === 'inherit' ? null : env.PIXEL_NET_CAFE_WINDOWS_DESKTOP ??
      (process.platform === 'win32' && env.PIXEL_NET_CAFE_DESKTOP_LAUNCHER ? 'WinSta0\\Default' : null),
    desktopLauncher: env.PIXEL_NET_CAFE_DESKTOP_LAUNCHER,
    geminiEntry: env.PIXEL_NET_CAFE_GEMINI_ENTRY,
  });
}
