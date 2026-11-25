export function createSequenceBatcher<T extends { sequence: number }>(
  consume: (batch: T[]) => void, initialSequence = 0,
) {
  const pending = new Map<number, T>();
  let cursor = initialSequence;
  let timer: ReturnType<typeof setTimeout> | undefined;

  return {
    push(...entries: T[]) {
      for (const entry of entries) {
        if (entry.sequence > cursor && !pending.has(entry.sequence)) pending.set(entry.sequence, entry);
      }
      if (!timer && pending.size) timer = setTimeout(() => {
        timer = undefined;
        const batch = [...pending.values()].sort((a, b) => a.sequence - b.sequence);
        pending.clear();
        cursor = batch[batch.length - 1].sequence;
        consume(batch);
      }, 100);
    },
    dispose() { clearTimeout(timer); pending.clear(); timer = undefined; },
  };
}
