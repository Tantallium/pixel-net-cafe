import type { Task } from '@pixel-net-cafe/shared';

export const isTerminalTask = (task: Task) => task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled';

export function preferTask(previous: Task, incoming: Task) {
  return (previous.archivedAt != null && incoming.archivedAt == null) || (isTerminalTask(previous) && !isTerminalTask(incoming)) ? previous : incoming;
}

export function preferUpdated<T extends { updatedAt: number }>(previous: T, incoming: T) {
  return previous.updatedAt > incoming.updatedAt ? previous : incoming;
}

export function mergeRecords<T extends { id: string }>(history: T[] = [], live: T[] = [],
  prefer: (previous: T, incoming: T) => T = (_, incoming) => incoming) {
  const records = new Map(history.map(item => [item.id, item]));
  for (const item of live) {
    const previous = records.get(item.id);
    records.set(item.id, previous ? prefer(previous, item) : item);
  }
  return [...records.values()];
}
