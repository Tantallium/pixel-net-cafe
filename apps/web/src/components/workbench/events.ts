import type { AgentEvent } from '@pixel-net-cafe/shared';

export type EventType = AgentEvent['type'];
export const noEvents: readonly AgentEvent[] = [];
export const eventGroups = [
  { label: '消息', types: ['message'] },
  { label: '工具', types: ['tool_start', 'tool_end'] },
  { label: '文件', types: ['file_change'] },
  { label: '进度', types: ['progress', 'plan_update'] },
  { label: '模型', types: ['model_change'] },
  { label: '审批', types: ['approval'] },
  { label: '错误', types: ['error'] },
] as const;

const lowLevel = new Set<EventType>(['tool_start', 'tool_end', 'file_change', 'status_change', 'seat_change', 'queue_change']);
export function groupEvents(events: readonly AgentEvent[]) {
  const groups: { key: number; events: AgentEvent[] }[] = [];
  for (const event of events) {
    const previous = groups.at(-1);
    if (lowLevel.has(event.type) && previous?.events[0].type === event.type) previous.events.push(event);
    else groups.push({ key: event.sequence, events: [event] });
  }
  return groups;
}

export function mergeEvents(history: readonly AgentEvent[], live: readonly AgentEvent[], types?: string) {
  const accept = types ? new Set(types.split(',')) : null;
  const unique = new Map<number, AgentEvent>();
  for (const source of [history, live]) {
    for (const event of source) if (!accept || accept.has(event.type)) unique.set(event.sequence, event);
  }
  return [...unique.values()].sort((a, b) => a.sequence - b.sequence);
}

export function eventPayload(payload: unknown): Record<string, unknown> {
  return payload !== null && typeof payload === 'object' ? payload as Record<string, unknown> : {};
}

export function toolRuns(events: readonly AgentEvent[]) {
  type Run = { start?: AgentEvent; end?: AgentEvent; key: number };
  const runs: Run[] = [];
  const open = new Map<unknown, Run[]>();
  for (const event of events) {
    if (event.type !== 'tool_start' && event.type !== 'tool_end') continue;
    const p = eventPayload(event.payload);
    const key = p.id ?? p.callId ?? p.command ?? p.target ?? p.name ?? p.text;
    const pending = open.get(key) ?? [];
    if (event.type === 'tool_start') {
      const run = { start: event, key: event.sequence };
      runs.push(run);
      pending.push(run);
      open.set(key, pending);
    } else {
      const run = pending.shift();
      if (run) run.end = event;
      else runs.push({ end: event, key: event.sequence });
    }
  }
  return runs.reverse();
}
