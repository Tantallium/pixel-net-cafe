import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { RoomIdSchema, WsClientFrameSchema } from '@pixel-net-cafe/protocol';
import type { AgentEvent, ProviderQuotasState, Seat, WsServerFrame } from '@pixel-net-cafe/shared';
import type { RoomManager } from '../rooms/index.js';
import type { QuotaService } from '../quotas/index.js';


const handshake = z.object({ roomId: RoomIdSchema.optional(), rooms: z.literal('1').optional(),
  lastSequence: z.coerce.number().int().nonnegative().optional(), token: z.string().optional() }).strict();

function frame(event: AgentEvent): WsServerFrame {
  const { sequence, timestamp } = event;
  if (event.type === 'seat_change') {
    const { seat, reason } = event.payload as { seat: Seat; reason: string };
    return { kind: 'seat_change', sequence, timestamp, seat, reason, event };
  }
  if (event.type === 'queue_change') {
    const { queuedTaskCount, queuedTaskIds } = event.payload as { queuedTaskCount: number; queuedTaskIds: string[] };
    return { kind: 'queue_change', sequence, timestamp, queuedTaskCount, queuedTaskIds, event };
  }
  return { kind: 'event', data: event };
}
export function registerWebsocket(app: FastifyInstance, rooms: RoomManager, quotas: QuotaService) {
  const sockets = new Map<WebSocket, { roomId: string; wantsRooms: boolean; unsubscribe(): void;
    send(data: WsServerFrame): void; heartbeat(): void }>();
  const bufferLimit = 4 * 1024 * 1024;
  let refresh: NodeJS.Immediate | undefined;
  const broadcastRooms = () => {
    if (refresh || !sockets.size) return;
    const recipients = [...sockets.values()].filter(socket => socket.wantsRooms);
    if (!recipients.length) return;
    refresh = setImmediate(() => {
      refresh = undefined;
      const update: WsServerFrame = { kind: 'rooms_update', rooms: rooms.list(), codexWatcher: rooms.watcherStatus?.() };
      for (const socket of recipients) socket.send(update);
    });
  };
  const broadcastQuotas = (data: ProviderQuotasState) => {
    for (const socket of sockets.values()) socket.send({ kind: 'quota_update', data });
  };
  rooms.listeners.add(broadcastRooms);
  quotas.listeners.add(broadcastQuotas);
  const timer = setInterval(() => { for (const socket of sockets.values()) socket.heartbeat(); }, 15000);
  timer.unref();
  app.addHook('preClose', async () => {
    clearInterval(timer);
    if (refresh) clearImmediate(refresh);
    rooms.listeners.delete(broadcastRooms);
    quotas.listeners.delete(broadcastQuotas);
    for (const socket of sockets.keys()) socket.terminate();
  });
  app.get('/ws', { websocket: true, preValidation: async req => { rooms.scope(handshake.parse(req.query).roomId); } }, (ws, req) => {
    const { roomId, rooms: capability, lastSequence } = handshake.parse(req.query);
    const { events, snapshot } = rooms.scope(roomId);
    let subscribed = true;
    const beat = (): WsServerFrame => ({ kind: 'heartbeat', serverTime: Date.now(), latestSequence: events.latest() });
    const data = snapshot.read(lastSequence);
    let historyFrom = data.latestSequence;
    let pending = Promise.resolve();
    let queuedBytes = 0;
    function enqueue(bytes: number, write: () => Promise<void>) {
      if (!subscribed || ws.readyState !== ws.OPEN) return;
      const backlog = queuedBytes + ws.bufferedAmount;
      if (backlog > 0 && backlog + bytes > bufferLimit) {
        ws.close(1013, 'Slow connection');
        return;
      }
      queuedBytes += bytes;
      pending = pending.then(async () => {
        queuedBytes -= bytes;
        if (subscribed && ws.readyState === ws.OPEN) await write();
      }).catch(() => ws.terminate());
    }
    function write(text: string) {
      if (!subscribed || ws.readyState !== ws.OPEN) return Promise.resolve();
      if (ws.bufferedAmount > bufferLimit) {
        ws.close(1013, 'Slow connection');
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        ws.send(text, err => err ? reject(err) : resolve());
        if (ws.bufferedAmount > bufferLimit) ws.close(1013, 'Slow connection');
      });
    }
    function send(data: WsServerFrame) {
      const text = JSON.stringify(data);
      enqueue(Buffer.byteLength(text) + 64, () => write(text));
    }
    async function replay(cursor: number, refreshSnapshot: boolean) {
      if (cursor > events.latest()) {
        await write(JSON.stringify({ kind: 'error', code: 'VALIDATION_ERROR', message: '恢复游标超出当前序列' }));
        return;
      }
      // All live records after the snapshot are already on this connection.
      // Repeated resume requests can only extend history towards older records.
      const through = historyFrom;
      const from = cursor;
      if (refreshSnapshot && cursor < through)
        await write(JSON.stringify({ kind: 'snapshot', data: snapshot.read(cursor) }));
      while (subscribed && cursor < through && ws.readyState === ws.OPEN) {
        const batch = events.getEventsAfter(cursor, through, 250);
        if (!batch.length) break;
        await write(JSON.stringify({ kind: 'events_batch', data: batch }));
        cursor = batch.at(-1)!.sequence;
        if (cursor < through) await new Promise<void>(resolve => setImmediate(resolve));
      }
      historyFrom = Math.min(from, historyFrom);
    }
    function resume(cursor: number, refreshSnapshot: boolean) {
      enqueue(128, () => replay(cursor, refreshSnapshot));
    }
    pending = write(JSON.stringify({ kind: 'snapshot', data })).catch(() => ws.terminate());
    if (lastSequence !== undefined) resume(lastSequence, false);
    const live = (event: AgentEvent) => send(frame(event));
    events.listeners.add(live);
    const cleanup = () => { subscribed = false; events.listeners.delete(live); sockets.delete(ws); };
    sockets.set(ws, { roomId: events.room.id, wantsRooms: roomId !== undefined || capability === '1',
      unsubscribe: cleanup, send, heartbeat: () => send(beat()) });
    ws.on('close', cleanup);
    ws.on('error', cleanup);
    ws.on('message', bytes => {
      if (!subscribed) return;
      try {
        const input = JSON.parse(bytes.toString());
        const parsed = WsClientFrameSchema.parse(input?.kind === 'ping' && input.clientTime === undefined
          ? { ...input, clientTime: Date.now() } : input);
        if (parsed.kind === 'resume') resume(parsed.lastSequence, true);
        else send(beat());
      } catch { send({ kind: 'error', code: 'VALIDATION_ERROR', message: '无效的客户端帧' }); }
    });
  });
  return (roomId: string) => {
    for (const [ws, subscription] of sockets) {
      if (subscription.roomId !== roomId) continue;
      subscription.unsubscribe();
      ws.close(4001, 'Room archived');
    }
  };
}
