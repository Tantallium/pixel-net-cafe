import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ArchiveSearchSchema, CreateRoomRequestSchema, RoomIdSchema, updateRoomRequestSchemaFor, AgentEventTypeSchema, AgentSchema, ApprovalDecisionRequestSchema, ApprovalSchema, CommanderCommandRequestSchema,
  CreateApprovalRequestSchema, CreateTaskRequestSchema, ExternalRunEventsRequestSchema, ExternalRunFinishRequestSchema,
  ExternalRunStartRequestSchema, InterruptTaskRequestSchema, SessionSchema, SteerTaskRequestSchema,
  TaskEventsQuerySchema, TaskFileDiffSchema, TaskSchema, UpdateCodexWatcherPolicyRequestSchema, UpdateCommanderGoalRequestSchema, UpdateRuntimeSettingsRequestSchema,
} from '@pixel-net-cafe/protocol';
import { eq, sessions } from '@pixel-net-cafe/database';
import { ApiError } from '../errors.js';
import type { QuotaService } from '../quotas/index.js';

import { redact } from '../security/redact.js';
import { definitions } from '../mcp/tools.js';
import { DEFAULT_ROOM_ID } from '@pixel-net-cafe/shared';
import type { RoomManager } from '../rooms/index.js';
import type { CodexAutoWatcher } from '../watchers/codex.js';
import { readUsage } from '../usage/read.js';

const taskId = (r: FastifyRequest) => z.object({ taskId: TaskSchema.shape.id.min(1) }).parse(r.params).taskId;
const sessionId = (r: FastifyRequest) => z.object({ sessionId: SessionSchema.shape.id.min(1) }).parse(r.params).sessionId;
const fileQuery = TaskFileDiffSchema.pick({ path: true }).extend({ path: TaskFileDiffSchema.shape.path.min(1) }).strict();
const empty = z.object({}).strict();
function page(input: unknown) {
  const { types, ...rest } = TaskEventsQuerySchema.strict().parse(input);
  return { ...rest, types: types === undefined ? undefined : types.split(',').map(t => AgentEventTypeSchema.parse(t.trim())) };
}

export function registerApi(app: FastifyInstance, rooms: RoomManager, quotas: QuotaService, watcher: CodexAutoWatcher) {
  const { orm } = rooms.db;
  const roomIds = new WeakMap<FastifyRequest, string>();
  const scope = (r: FastifyRequest) => rooms.scope(roomIds.get(r));
  const workScope = (r: FastifyRequest) => {
    const id = roomIds.get(r) ?? DEFAULT_ROOM_ID;
    rooms.resume(id, true);
    return rooms.scope(id);
  };
  const pathRoom = (r: FastifyRequest) => z.object({ roomId: RoomIdSchema }).strict().parse(r.params).roomId;
  app.addHook('preValidation', async req => {
    const path = req.routeOptions.url ?? '';
    if (path === '/ws' || path === '/api/rooms/archived') return;
    const roomScoped = /^\/api\/(?:rooms\/:roomId|snapshot|agents|sessions|tasks|approvals|settings\/runtime|commander|external-runs|mcp\/tools\/:toolName)(?:\/|$)/.test(path);
    if (!roomScoped) {
      empty.parse(req.query);
      return;
    }
    const { roomId: queryId, ...query } = req.query as Record<string, unknown>;
    const pathId = (req.params as { roomId?: string })?.roomId;
    let bodyId: unknown;
    if (req.body && typeof req.body === 'object' && 'roomId' in req.body &&
        (path.startsWith('/api/commander/') || path.startsWith('/api/external-runs/') || path === '/api/tasks')) {
      const { roomId, ...body } = req.body as Record<string, unknown>;
      bodyId = roomId;
      req.body = body;
    }
    const ids = [pathId, queryId, bodyId].filter(id => id !== undefined).map(id => RoomIdSchema.parse(id));
    if (new Set(ids).size > 1) throw new ApiError(400, 'VALIDATION_ERROR', '房间编号不一致');
    roomIds.set(req, ids[0] ?? DEFAULT_ROOM_ID);
    req.query = query;
    if (path === '/api/rooms/:roomId/archive') return;
    if (!path.endsWith('/events') || req.method !== 'GET') {
      if (!path.endsWith('/diff/file')) empty.parse(query);
    }
  });
  app.get('/api/rooms', async () => rooms.list());
  app.get('/api/rooms/archived', async r => rooms.archived(ArchiveSearchSchema.parse(r.query)));
  app.get('/api/rooms/:roomId/archive', async r => {
    const { goalId } = z.object({ goalId: RoomIdSchema.optional() }).strict().parse(r.query);
    return rooms.archiveDetail(pathRoom(r), goalId);
  });
  app.post('/api/rooms/:roomId/resume', async r => {
    empty.parse(r.body ?? {});
    return redact(rooms.resume(pathRoom(r)));
  });
  app.post('/api/rooms', async r => redact(rooms.create(CreateRoomRequestSchema.parse(r.body))));
  app.get('/api/rooms/:roomId', async r => redact(rooms.get(pathRoom(r))));
  app.patch('/api/rooms/:roomId', async r => {
    const id = pathRoom(r);
    return redact(rooms.update(id, updateRoomRequestSchemaFor(rooms.get(id).provider).parse(r.body)));
  });
  app.delete('/api/rooms/:roomId', async r => { empty.parse(r.body ?? {}); return redact(await rooms.archive(pathRoom(r))); });
  app.get('/api/codex-watcher/status', async () => watcher.status());
  app.post('/api/codex-watcher/scan', async r => { empty.parse(r.body ?? {}); return watcher.scan(); });
  app.patch('/api/codex-watcher/policy', async r =>
    watcher.setAutoRoomPolicy(UpdateCodexWatcherPolicyRequestSchema.parse(r.body).autoRoomPolicy));
  app.get('/api/mcp/tools', async () => ({ tools: definitions }));
  app.post('/api/mcp/tools/:toolName', async (r, reply) => {
    const { toolName } = z.object({ toolName: z.string() }).parse(r.params);
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once('close', abort);
    try { return await scope(r).tools.call(toolName, r.body ?? {}, controller.signal); }
    finally { reply.raw.off('close', abort); }
  });
  app.get('/api/health', async () => ({ status: 'ok', serverVersion: rooms.scope().store.settings().serverVersion }));
  app.get('/api/snapshot', async r => scope(r).snapshot.read());
  app.get('/api/quotas', async () => quotas.read());
  app.post('/api/quotas/refresh', async r => {
    empty.parse(r.body ?? {});
    return quotas.refresh();
  });
  app.get('/api/agents', async r => scope(r).agents.list());
  app.get('/api/agents/:agentId', async r => scope(r).agents.get(z.object({ agentId: AgentSchema.shape.id.min(1) }).parse(r.params).agentId));
  app.get('/api/sessions', async r => orm.select().from(sessions).where(eq(sessions.roomId, scope(r).store.roomId)).all());
  app.get('/api/sessions/:sessionId', async r => scope(r).store.session(sessionId(r)));
  app.get('/api/sessions/:sessionId/usage', async r =>
    readUsage(rooms.history(roomIds.get(r) ?? DEFAULT_ROOM_ID).store,'sessionId',sessionId(r)));
  app.get('/api/sessions/:sessionId/events', async r => {
    const { events, store } = rooms.history(roomIds.get(r) ?? DEFAULT_ROOM_ID);
    return events.getSessionEvents(store.session(sessionId(r)).id, page(r.query));
  });
  app.get('/api/tasks', async r => scope(r).store.list());
  const dispatch = async (r: FastifyRequest) => {
    const input = CreateTaskRequestSchema.strict().parse(r.body);
    // Node joins duplicate custom fields with commas. Reject both representations.
    const header = r.headers['idempotency-key'];
    const parsed = CreateTaskRequestSchema.shape.idempotencyKey.safeParse(header);
    if (!parsed.success || parsed.data?.includes(','))
      throw new ApiError(400, 'VALIDATION_ERROR', 'Idempotency-Key 必须是单个非空值，最长 128 字符且不含逗号');
    const key = parsed.data;
    if (key && input.idempotencyKey && key !== input.idempotencyKey)
      throw new ApiError(400,'VALIDATION_ERROR','派单幂等键不一致');
    if (key) input.idempotencyKey = key;
    return workScope(r).manager.create(input);
  };
  app.post('/api/tasks', dispatch);
  app.get('/api/tasks/:taskId', async r => scope(r).store.get(taskId(r)));
  app.get('/api/tasks/:taskId/usage', async r =>
    readUsage(rooms.history(roomIds.get(r) ?? DEFAULT_ROOM_ID).store,'taskId',taskId(r)));
  app.post('/api/tasks/:taskId/steer', async r => scope(r).manager.steer(taskId(r), SteerTaskRequestSchema.strict().parse(r.body).instruction));
  app.post('/api/tasks/:taskId/interrupt', async r => scope(r).manager.interrupt(taskId(r), InterruptTaskRequestSchema.strict().parse(r.body ?? {}).reason));
  app.post('/api/tasks/:taskId/retry', async r => { empty.parse(r.body ?? {}); return scope(r).manager.retry(taskId(r)); });
  app.get('/api/tasks/:taskId/events', async r => {
    const { events, store } = rooms.history(roomIds.get(r) ?? DEFAULT_ROOM_ID);
    return events.getTaskEvents(store.get(taskId(r)).id, page(r.query));
  });
  app.get('/api/tasks/:taskId/diff/summary', async r => scope(r).diff.summary(taskId(r)));
  app.get('/api/tasks/:taskId/diff/file', async r => scope(r).diff.file(taskId(r), fileQuery.parse(r.query).path));
  app.get('/api/approvals', async r => scope(r).approvals.list());
  app.post('/api/approvals', async r => scope(r).approvals.create(CreateApprovalRequestSchema.strict().parse(r.body)));
  app.post('/api/approvals/:id/decision', async r => scope(r).approvals.decide(ApprovalSchema.pick({ id: true }).parse(r.params).id,
    ApprovalDecisionRequestSchema.strict().parse(r.body)));
  app.get('/api/settings/runtime', async r => scope(r).store.settings());
  app.put('/api/settings/runtime', async r =>
    rooms.updateRuntime(scope(r).store.roomId, UpdateRuntimeSettingsRequestSchema.strict().parse(r.body)));
  const goal = async (r: FastifyRequest) => scope(r).snapshot.setGoal(UpdateCommanderGoalRequestSchema.strict().parse(r.body), true, 'owner');
  for (const base of ['/api/commander', '/api/rooms/:roomId']) {
    app.post(base + '/goal', goal);
    app.post(base + '/dispatch', dispatch);
    app.post(base + '/command', async (r, reply) => {
      const input = CommanderCommandRequestSchema.strict().parse(r.body);
      const controller = new AbortController();
      const abort = () => controller.abort();
      reply.raw.once('close', abort);
      try { return await workScope(r).command(input, controller.signal); }
      finally { reply.raw.off('close', abort); }
    });
  }
  app.post('/api/external-runs/start', async r => {
    const input = ExternalRunStartRequestSchema.strict().parse(r.body);
    const id = roomIds.get(r) ?? DEFAULT_ROOM_ID;
    const room = rooms.get(id);
    if (room.status === 'archived' && room.archiveReason === 'completed' && input.runKey) {
      const receipt = rooms.history(id).store.externalReceipt(input.runKey);
      if (receipt) return receipt;
    }
    return workScope(r).manager.startExternal(input);
  });
  app.post('/api/external-runs/:taskId/events', async r =>
    scope(r).manager.recordExternalEvents(taskId(r), ExternalRunEventsRequestSchema.strict().parse(r.body ?? {})));
  app.post('/api/external-runs/:taskId/finish', async r =>
    scope(r).manager.finishExternal(taskId(r), ExternalRunFinishRequestSchema.strict().parse(r.body)));
}
