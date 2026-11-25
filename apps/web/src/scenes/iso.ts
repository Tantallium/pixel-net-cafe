export type Iso = { x: number; y: number };
export const project = ({ x, y }: Iso) => ({ x: (x - y) * 32, y: (x + y) * 16 });
export const depth = ({ x, y }: Iso, layer: number) => (x + y) * 100 + layer;
export const managerPosition = { x: 2.32, y: 6.85 };
const first = [[0, 1], [0, 0], [1, 0], [1, 1]];

export function seatPosition(index: number): Iso {
  let coordinates = first[index];
  if (!coordinates) {
    const ring = Math.floor(Math.sqrt(index));
    const offset = index - ring * ring;
    coordinates = offset <= ring ? [ring, offset] : [offset - ring - 1, ring];
  }
  return { x: 5.05 + 3.15 * coordinates[0], y: 4.55 + 3.15 * coordinates[1] };
}

export function roomDimensions(capacity: number) {
  const positions = Array.from({ length: Math.max(4, capacity) }, (_, i) => seatPosition(i));
  return {
    width: Math.ceil(Math.max(...positions.map((p) => p.x)) + 2.25),
    height: Math.ceil(Math.max(...positions.map((p) => p.y)) + 2.1),
  };
}
