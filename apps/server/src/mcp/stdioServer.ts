import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from '@pixel-net-cafe/config';
import { RoomIdSchema } from '@pixel-net-cafe/protocol';
import { z } from 'zod';
import { launcherPort } from '../../../../scripts/netcafe-bridge.mjs';
import type { definitions } from './tools.js';

type Bridge = (name?: string, args?: Record<string,unknown>, signal?: AbortSignal) => Promise<unknown>;
type Waits = Map<number | string, AbortController>;
const envelope = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.number().int(),z.string()]).optional(),
  method: z.string(), params: z.record(z.unknown()).optional() });
const error = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

export async function handleRpc(line: string, bridge: Bridge, waits: Waits = new Map()) {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return error(null,-32700,'Parse error'); }
  const parsed = envelope.safeParse(raw);
  if (!parsed.success) return error(null,-32600,'Invalid Request');
  const { id, method, params = {} } = parsed.data;
  if (id === undefined) {
    const target = params.requestId;
    if (method === 'notifications/cancelled' && (typeof target === 'number' || typeof target === 'string'))
      waits.get(target)?.abort();
    return;
  }
  if (waits.has(id)) return error(id,-32600,'Duplicate request ID');
  let result: unknown;
  try {
    switch (method) {
      case 'initialize': {
        const supported = ['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
        result = { protocolVersion: supported.find(v => v === params.protocolVersion) ?? supported[0],
          capabilities: { tools: {} }, serverInfo: { name: 'pixel-net-cafe', version: '0.2.0' } };
        break;
      }
      case 'ping': result = {}; break;
      case 'tools/list': result = await bridge(); break;
      case 'tools/call': {
        const p = z.object({ name: z.string().min(1), arguments: z.record(z.unknown()).default({}) }).safeParse(params);
        if (!p.success) return error(id,-32602,'Invalid tool parameters');
        const controller = p.data.name === 'wait_for_tasks' ? new AbortController() : undefined;
        if (controller) waits.set(id, controller);
        try {
          result = { content: [{ type: 'text', text: JSON.stringify(await bridge(p.data.name, p.data.arguments, controller?.signal)) }] };
        } catch (err) {
          if (controller?.signal.aborted) return;
          result = { isError: true, content: [{ type: 'text', text: String(err) }] };
        } finally { if (controller) waits.delete(id); }
        break;
      }
      default: return error(id,-32601,'Method not found');
    }
  } catch (err) { return error(id,-32603,String(err)); }
  return { jsonrpc: '2.0', id, result };
}
export async function serveStdio() {
  const config = loadConfig();
  const { values } = parseArgs({ options: { 'room-id': { type: 'string' } } });
  const defaultRoom = RoomIdSchema.optional().parse(values['room-id'] ?? process.env.PIXEL_NET_CAFE_ROOM_ID);
  const bridge: Bridge = async (name, args, signal) => {
    const { roomId, ...toolArgs } = args ?? {};
    const explicit = process.env.PIXEL_NET_CAFE_URL;
    const base = process.env.PIXEL_NET_CAFE_PORT ? new URL('http://127.0.0.1:' + config.port)
      : new URL(explicit || 'http://127.0.0.1:' + launcherPort());
    if (!['http:', 'https:'].includes(base.protocol) || !['localhost','127.0.0.1','[::1]'].includes(base.hostname)
      || base.username || base.password) throw new Error('PIXEL_NET_CAFE_URL 仅允许本机 HTTP(S) 地址');
    const url = base.origin + '/api/mcp/tools';
    const target = new URL(name ? url + '/' + encodeURIComponent(name) : url);
    const room = RoomIdSchema.optional().parse(roomId) ?? defaultRoom;
    if (name && room) target.searchParams.set('roomId', room);
    const res = await fetch(target, { method: name ? 'POST' : 'GET', signal,
      redirect: 'error', headers: { 'Content-Type': 'application/json', ...(config.token ? { Authorization: 'Bearer ' + config.token } : {}) },
      body: name ? JSON.stringify(toolArgs) : undefined });
    if (!res.ok) throw new Error(res.status + ' ' + await res.text());
    if (name) return res.json();
    const list = await res.json() as { tools: typeof definitions };
    return { ...list, tools: list.tools.map(tool => ({ ...tool, inputSchema: { ...tool.inputSchema,
      properties: { ...tool.inputSchema.properties, roomId: { type: 'string', description: '本次调用的目标房间 ID' } } } })) };
  };
  const waits: Waits = new Map();
  // Leave stdin free for cancellations, ping and interrupt_agent while a wait is pending.
  try {
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      const before = waits.size;
      const response = handleRpc(line, bridge, waits).then(reply => {
        if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
      });
      if (waits.size === before) await response;
    }
  } finally { for (const controller of waits.values()) controller.abort(); }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await serveStdio();
