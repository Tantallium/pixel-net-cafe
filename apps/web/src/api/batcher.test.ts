import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSequenceBatcher } from './batcher';

afterEach(() => vi.useRealTimers());

describe('顺序合批', () => {
  it('在第一条记录的 100ms 后提交去重、升序的一批', () => {
    vi.useFakeTimers();
    const consume = vi.fn();
    const incoming = createSequenceBatcher<{ sequence: number; repeated?: boolean }>(consume, 4);
    const first = { sequence: 5 };
    const second = { sequence: 6 };
    incoming.push(second, { sequence: 4 });
    vi.advanceTimersByTime(70);
    incoming.push(first, { sequence: 6, repeated: true });
    vi.advanceTimersByTime(29);
    expect(consume).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(consume).toHaveBeenCalledExactlyOnceWith([first, second]);
    incoming.push(first, second, { sequence: 7 });
    vi.advanceTimersByTime(100);
    expect(consume).toHaveBeenLastCalledWith([{ sequence: 7 }]);
  });
  it('断线丢弃未提交批次，交给下次重连补齐', () => {
    vi.useFakeTimers();
    const consume = vi.fn();
    const incoming = createSequenceBatcher(consume);
    incoming.push({ sequence: 1 });
    incoming.dispose();
    vi.advanceTimersByTime(100);
    expect(consume).not.toHaveBeenCalled();
  });
});
