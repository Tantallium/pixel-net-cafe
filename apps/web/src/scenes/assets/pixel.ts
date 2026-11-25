export type Point = readonly [number, number];
export function bitmap(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export function pixel(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  const rect = (x: number, y: number, w: number, h: number, color: string) => {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
  };
  const poly = (points: readonly Point[], color: string) => {
    const ys = points.map((p) => p[1]);
    ctx.fillStyle = color;
    for (let y = Math.floor(Math.min(...ys)); y < Math.ceil(Math.max(...ys)); y++) {
      const scan = y + .5;
      const edges: number[] = [];
      points.forEach(([ax, ay], i) => {
        const [bx, by] = points[(i + 1) % points.length];
        if ((ay > scan) !== (by > scan)) edges.push(ax + (bx - ax) * (scan - ay) / (by - ay));
      });
      edges.sort((a, b) => a - b);
      for (let i = 0; i + 1 < edges.length; i += 2) {
        const x = Math.ceil(edges[i] - .5);
        ctx.fillRect(x, y, Math.ceil(edges[i + 1] - .5) - x, 1);
      }
    }
  };
  const line = (points: readonly Point[], color: string, width = 1) => {
    for (let i = 1; i < points.length; i++) {
      const [x, y] = points[i - 1];
      const [u, v] = points[i];
      const steps = Math.max(1, Math.ceil(Math.max(Math.abs(u - x), Math.abs(v - y))));
      for (let j = 0; j <= steps; j++) rect(x + (u - x) * j / steps, y + (v - y) * j / steps, width, width, color);
    }
  };
  return { ctx, rect, poly, line };
}
export type Painter = ReturnType<typeof pixel>;

export function random(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}
