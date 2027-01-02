import { and, asc, eq, events, sql } from '@pixel-net-cafe/database';
import type { TaskStore } from '../tasks/store.js';
import { counts, summarizeUsage, type Counts, type UsageEvent } from './index.js';
import { cliMeters, matchMeter, threadDelta, type Boundary } from './cli.js';

// Replay managed CLI and run-codex receipts in memory. Use only a boundary owned by
// this room and session. The raw audit trail and the watcher cursor stay untouched.
function savedBoundary(store: TaskStore, session: string, task: string | null, thread: string) {
  const db = store.db.sqlite;
  if (task) {
    const value = db.prepare(`select json_extract(request,'$.watchBoundary') from tasks
      where room_id=? and session_id=? and id=?`).pluck().get(store.roomId,session,task) as string | null;
    if (value) return JSON.parse(value) as Boundary;
  }
  return db.prepare(`select path, byte_offset as offset, json_extract(metadata,'$.position.fileKey') as fileKey
    from codex_watch_cursors where room_id=? and thread_id=?`).get(store.roomId,thread) as Boundary | undefined;
}

type Row = UsageEvent & { sessionId:string; taskId:string|null; timestamp:number; sequence:number };
async function reconcileCli(store: TaskStore, samples: Row[]) {
  let thread: string | undefined, started = 0, startedSequence = 0;
  let currentTurn: { id?:string; taskId:string|null } | undefined;
  const previous = new Map<string, {taskId:string|null; snapshot:Counts}>();
  const cache = new Map<string, Awaited<ReturnType<typeof cliMeters>>>();
  // One long run can use the full replay allowance. Multiple files share it.
  const budget = {remaining:8 * 1024 * 1024};
  async function meters(row:Row, threadId:string) {
    const key = JSON.stringify([threadId,row.taskId]);
    if (!cache.has(key) && cache.size < 4 && budget.remaining && store.meter &&
      store.session(row.sessionId).externalSessionId === threadId) {
      const boundary = savedBoundary(store,row.sessionId,row.taskId,threadId);
      cache.set(key,await cliMeters(store.meter,threadId,boundary,budget));
    }
    return cache.get(key) ?? [];
  }
  for (const row of samples) {
    if (row.source !== 'codex' || row.type !== 'status_change') continue;
    const raw = row.rawPayload as {type?:string; thread_id?:string; turn_id?:string; usage?:unknown} | null;
    const data = row.payload as {runtime?:string; usageScope?:string; resumed?:boolean; usage?:unknown; turnId?:string};
    if (raw?.type === 'thread.started' && data?.runtime === raw.type) {
      thread = raw.thread_id;
      started = row.timestamp;
      startedSequence = row.sequence;
      currentTurn = undefined;
      continue;
    }
    if (data?.runtime === 'turn.started') currentTurn = {id:data.turnId ?? raw?.turn_id, taskId:row.taskId};
    const turnId = data?.turnId ?? raw?.turn_id ?? (currentTurn?.taskId === row.taskId ? currentTurn.id : undefined);
    if (data?.runtime === 'turn.completed' || data?.runtime === 'turn.failed') currentTurn = undefined;
    if (thread && data?.runtime === 'token_count') previous.delete(thread);
    // The bridge binds the thread to the session, without a thread.started event.
    // Only reconcile an actual CLI receipt, never an estimate from time or file size.
    if (store.meter && row.taskId && data?.runtime === 'turn.completed' && data.usage &&
      !data.usageScope && counts(data.usage).requests === undefined) {
      const task = store.get(row.taskId);
      if (task.externalSource === 'run-codex' && task.sessionId === row.sessionId && task.status === 'completed'
        && task.startedAt != null && !task.resultUnconfirmed) {
        const id = store.session(row.sessionId).externalSessionId;
        const after = store.db.sqlite.prepare(`select max(t.completed_at) from tasks t join sessions s on s.id=t.session_id
          where t.room_id=? and s.external_session_id=? and t.id<>? and t.completed_at<=?`)
          .pluck().get(store.roomId,id,task.id,task.startedAt) as number | null;
        const match = id && matchMeter(await meters(row,id),data.usage,task.startedAt,row.timestamp,turnId,{after:after ?? 0});
        if (match) row.payload = {...data,...match};
      }
      continue;
    }
    if (!thread || raw?.type !== 'turn.completed' || data?.runtime !== raw.type) continue;
    const prior = previous.get(thread);
    previous.set(thread,{taskId:row.taskId,snapshot:counts(raw.usage)});
    if (!raw.usage || (data.usageScope === 'turn' && counts(data.usage).requests !== undefined)) continue;
    const matched = matchMeter(await meters(row,thread),raw.usage,started,row.timestamp,turnId);
    if (matched) { row.payload = { ...data,...matched }; continue; }
    if (data.usageScope === 'turn') continue;
    const resumed = data.resumed ?? (!!prior || !!store.db.sqlite.prepare(`select 1 from events
      where room_id=? and session_id=? and sequence<? and type='status_change'
        and json_extract(payload,'$.runtime')='thread.started' and json_extract(payload,'$.externalSessionId')=? limit 1`)
      .get(store.roomId,row.sessionId,startedSequence,thread));
    if (resumed) row.payload = { ...data, usageScope:'turn',
      usage:threadDelta(raw.usage,prior?.taskId === row.taskId ? prior.snapshot : undefined) };
  }
}

type Summary = ReturnType<typeof summarizeUsage>;
const caches = new WeakMap<TaskStore['db'], Map<string,{expires:number; value:Promise<Summary>}>>();

// Only read metering records from this room, never whole tool logs or other sessions.
export async function readUsage(store: TaskStore, field: 'taskId' | 'sessionId', id: string) {
  const task = field === 'taskId' ? store.get(id) : undefined;
  const session = field === 'sessionId' ? store.session(id) : undefined;
  const incomplete = task ? task.status !== 'completed' || !!task.resultUnconfirmed || !!task.errorMessage
    : session?.status !== 'completed' && !!store.db.sqlite.prepare(`select 1 from agents where room_id=? and id=?
      and (role='worker' or status<>'idle')`).get(store.roomId,session?.agentId);
  const latest = store.db.sqlite.prepare(`select max(sequence) from events where room_id=? and
    ${field === 'taskId' ? 'task_id' : 'session_id'}=?`).pluck().get(store.roomId,id);
  const key = JSON.stringify([store.roomId,field,id,latest,incomplete]);
  let cache = caches.get(store.db);
  if (!cache) caches.set(store.db,cache = new Map());
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const entry = {expires:Infinity, value:computeUsage(store,field,id,incomplete)};
  cache.set(key,entry);
  if (cache.size > 128) cache.delete(cache.keys().next().value!);
  try {
    const result = await entry.value;
    // Incomplete evidence may arrive without a new event when the watcher catches up.
    if (incomplete || result.status !== 'complete') entry.expires = Date.now()+2000;
    return result;
  } catch (error) {
    cache.delete(key);
    throw error;
  }
}

async function computeUsage(store:TaskStore,field:'taskId'|'sessionId',id:string,incomplete:boolean) {
  const samples = store.db.orm.select({ id:events.id, sequence:events.sequence, timestamp:events.timestamp, source:events.source, type:events.type,
    sessionId:events.sessionId, taskId:events.taskId, payload:events.payload, rawPayload:events.rawPayload })
    .from(events).where(and(eq(events.roomId,store.roomId), eq(events[field],id), sql`(
      (${events.type}='status_change' and json_extract(${events.payload},'$.runtime')
        in ('thread.started','turn.started','turn.completed','turn.failed','token_count'))
      or (${events.type}='message' and ${events.source}='gemini' and json_extract(${events.payload},'$.source') is null)
      or ${events.type}='error')`)).orderBy(asc(events.sequence)).all();
  await reconcileCli(store,samples);
  return summarizeUsage(samples,{ incomplete });
}
