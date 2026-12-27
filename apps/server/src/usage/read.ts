import { and, asc, eq, events, sql } from '@pixel-net-cafe/database';
import type { TaskStore } from '../tasks/store.js';
import { summarizeUsage } from './index.js';

// Only read metering records from this room, never whole tool logs or other sessions.
export function readUsage(store: TaskStore, field: 'taskId' | 'sessionId', id: string) {
  const task = field === 'taskId' ? store.get(id) : undefined;
  const session = field === 'sessionId' ? store.session(id) : undefined;
  const incomplete = task ? task.status !== 'completed' || !!task.resultUnconfirmed || !!task.errorMessage
    : session?.status !== 'completed' && !!store.db.sqlite.prepare(`select 1 from agents where room_id=? and id=?
      and (role='worker' or status<>'idle')`).get(store.roomId,session?.agentId);
  const samples = store.db.orm.select({ id:events.id, sequence:events.sequence, source:events.source, type:events.type,
    sessionId:events.sessionId, taskId:events.taskId, payload:events.payload, rawPayload:events.rawPayload })
    .from(events).where(and(eq(events.roomId,store.roomId), eq(events[field],id), sql`(
      (${events.type}='status_change' and json_extract(${events.payload},'$.runtime')
        in ('turn.started','turn.completed','turn.failed','token_count'))
      or (${events.type}='message' and ${events.source}='gemini' and json_extract(${events.payload},'$.source') is null)
      or ${events.type}='error')`)).orderBy(asc(events.sequence)).all();
  return summarizeUsage(samples,{ incomplete });
}
