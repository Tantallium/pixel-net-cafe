import { describe, expect, it } from 'vitest';
import { depth, project, roomDimensions, seatPosition } from './iso';

describe('等距布局', () => {
  it('默认席位为稳定的两行两列，保持宽过道', () => {
    const [a, b, c, d] = [0, 1, 2, 3].map(seatPosition);
    expect(a.x).toBe(b.x);
    expect(c.x).toBe(d.x);
    expect(a.y).toBe(d.y);
    expect(b.y).toBe(c.y);
    expect(d.x - a.x).toBeCloseTo(3.15);
    expect(a.y - b.y).toBeCloseTo(3.15);
  });

  it('容量至 32 时各席位唯一并处于地板内，扩容沿正轴推进', () => {
    const positions = Array.from({ length: 32 }, (_, i) => seatPosition(i));
    expect(new Set(positions.map(({ x, y }) => x + '/' + y)).size).toBe(32);
    for (const capacity of [1, 4, 6, 8, 12, 32]) {
      const { width, height } = roomDimensions(capacity);
      expect(positions.slice(0, capacity).every((p) => p.x > 0 && p.y > 0 && p.x < width - 1 && p.y < height - 1)).toBe(true);
    }
    expect(roomDimensions(8).width).toBeGreaterThan(roomDimensions(4).width);
    expect(roomDimensions(12).height).toBeGreaterThan(roomDimensions(4).height);
  });

  it('使用标准 2:1 变换与景深', () => {
    expect(project({ x: 1, y: 0 })).toEqual({ x: 32, y: 16 });
    expect(project({ x: 0, y: 1 })).toEqual({ x: -32, y: 16 });
    expect(depth({ x: 2, y: 3 }, 40)).toBe(540);
  });
});
