import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from '@pixel-net-cafe/config';
import { RoomIdSchema } from '@pixel-net-cafe/protocol';
import { z } from 'zod';
import type { definitions } from './tools.js';

type Bridge = (name?: string, args?: Record<string,unknown>) => Promise<unknown>;
const envelope = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.number().int(),z.string()]).optional(),
  method: z.string(), params: z.record(z.unknown()).optional() });
const error = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

export async function handleRpc(line: string, bridge: Bridge) {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return error(null,-32700,'Parse error'); }
  const parsed = envelope.safeParse(raw);
  if (!parsed.success) return error(null,-32600,'Invalid Request');
  const { id, method, params = {} } = parsed.data;
  if (id === undefined) return;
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
        try {
          result = { content: [{ type: 'text', text: JSON.stringify(await bridge(p.data.name, p.data.arguments)) }] };
        } catch (err) { result = { isError: true, content: [{ type: 'text', text: String(err) }] }; }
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
  const url = 'http://127.0.0.1:' + config.port + '/api/mcp/tools';
  const bridge: Bridge = async (name, args) => {
    const { roomId, ...toolArgs } = args ?? {};
    const target = new URL(name ? url + '/' + encodeURIComponent(name) : url);
    const room = RoomIdSchema.optional().parse(roomId) ?? defaultRoom;
    if (name && room) target.searchParams.set('roomId', room);
    const res = await fetch(target, { method: name ? 'POST' : 'GET',
      redirect: 'error', headers: { 'Content-Type': 'application/json', ...(config.token ? { Authorization: 'Bearer ' + config.token } : {}) },
      body: name ? JSON.stringify(toolArgs) : undefined });
    if (!res.ok) throw new Error(res.status + ' ' + await res.text());
    if (name) return res.json();
    const list = await res.json() as { tools: typeof definitions };
    return { ...list, tools: list.tools.map(tool => ({ ...tool, inputSchema: { ...tool.inputSchema,
      properties: { ...tool.inputSchema.properties, roomId: { type: 'string', description: '本次调用的目标房间 ID' } } } })) };
  };
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const reply = await handleRpc(line, bridge);
    if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await serveStdio();
