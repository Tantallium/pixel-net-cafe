import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { ZodError, type input } from 'zod';
import { ConfigSchema, DEFAULT_MAX_CONCURRENCY, SERVER_VERSION, loadConfig } from '@pixel-net-cafe/config';
import { eq, openDatabase, rooms as roomTable, runtimeSettings } from '@pixel-net-cafe/database';
import { CodexCliWorkerRunner } from './adapters/codex/runner.js';
import type { WorkerRunner } from './adapters/codex/index.js';
import type { CommanderAdapter } from './adapters/gemini/index.js';
import { DEFAULT_ROOM_ID } from '@pixel-net-cafe/shared';
import { RoomManager } from './rooms/index.js';
import { CodexAutoWatcher } from './watchers/codex.js';
import { ApiError } from './errors.js';
import { QuotaService, type QuotaProvider } from './quotas/index.js';
import { readCodexQuota } from './quotas/codex.js';
import { readGeminiQuota } from './quotas/gemini.js';
import { registerApi } from './routes/index.js';
import { installSecurity } from './security/index.js';
import { registerWebsocket } from './websocket/index.js';

export async function createServer(options: {
  config?: input<typeof ConfigSchema>; runner?: WorkerRunner; commander?: CommanderAdapter; recoverOnListen?: boolean;
  quotaProvider?: QuotaProvider;
} = {}) {
  const config = ConfigSchema.parse(options.config ?? loadConfig());
  const app = Fastify();
  const { workerTurnBudget, workerInputTokenBudget, workerRepeatLimit } = config;
  const budgets = { workerTurnBudget, workerInputTokenBudget, workerRepeatLimit };
  const db = openDatabase(config.dbPath, budgets);
  const runner = options.runner ?? (config.workerMode === 'cli' ? new CodexCliWorkerRunner(config) : undefined);
  const liveQuotaProvider: QuotaProvider = (provider, signal) =>
    provider === 'codex' ? readCodexQuota(config, signal) : readGeminiQuota(signal);
  const quotas = new QuotaService(options.quotaProvider ?? (config.quotaMode === 'live' ? liveQuotaProvider : undefined));
  const rooms = new RoomManager(db, config, quotas, runner, options.commander);
  const watcher = new CodexAutoWatcher(config, rooms);
  rooms.watcherStatus = () => watcher.status();
  const { events, agents, seats, store, manager, snapshot } = rooms.scope();
  try {
    events.atomic(() => {
      agents.initialize({ ...config, defaultCommanderReasoningEffort: null });
      const created = db.orm.insert(runtimeSettings).values({ singleton: 1, ...budgets, maxConcurrency: DEFAULT_MAX_CONCURRENCY,
        defaultWorkspace: config.defaultWorkspace, defaultWorkerModel: config.defaultWorkerModel,
        defaultWorkerReasoningEffort: config.defaultWorkerReasoningEffort, worktreeIsolationEnabled: true,
        serverVersion: SERVER_VERSION, updatedAt: Date.now() }).onConflictDoNothing().run();
      if (created.changes) db.orm.update(roomTable).set({ workspacePath: config.defaultWorkspace,
        maxConcurrency: DEFAULT_MAX_CONCURRENCY }).where(eq(roomTable.id, DEFAULT_ROOM_ID)).run();
      seats.resize(store.settings().maxConcurrency);
    });
    app.setErrorHandler((error, request, reply) => {
      if (error instanceof ZodError) return reply.code(400).send({ code: 'VALIDATION_ERROR', message: '参数无效', details: error.issues });
      if (error instanceof ApiError) return reply.code(error.status).send({ code: error.code, message: error.message, details: error.details });
      if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' && error.statusCode < 500)
        return reply.code(error.statusCode).send({ code: 'VALIDATION_ERROR', message: error.message });
      request.log.error(error);
      return reply.code(500).send({ code: 'INTERNAL_ERROR', message: '后端操作失败' });
    });
    await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
    await installSecurity(app, config);
    registerApi(app, rooms, quotas, watcher);
    rooms.onArchived = registerWebsocket(app, rooms, quotas);
    // Cancel long HTTP waits before Fastify drains connections and runs onClose.
    app.addHook('preClose', async () => rooms.cancelWaits());
    app.addHook('onClose', async () => {
      quotas.close();
      try { await watcher.stop(); } finally {
        try { await rooms.close(); } finally { db.close(); }
      }
    });
    const start = () => {
      for (const room of rooms.list()) rooms.scope(room.id).manager.recover(config.codexWatchMode === 'auto',watcher);
      watcher.start();
      rooms.startArchives();
    };
    if (options.recoverOnListen) app.addHook('onListen', async () => start());
    await app.ready();
    if (!options.recoverOnListen) start();
    quotas.start();
    return { app, events, manager, snapshot, rooms, watcher };
  } catch (err) { db.close(); throw err; }
}
