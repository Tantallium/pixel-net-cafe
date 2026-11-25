import { bitmap, pixel, random, type Painter, type Point } from './pixel';
import { project } from '../iso';

const wood = ['#c08556', '#c99362', '#b77a50', '#d29c6a', '#c48c5c', '#bd8457', '#cb8c5c'];
export function floorTile(index: number) {
  const canvas = bitmap(64, 32);
  const { poly, line, rect } = pixel(canvas);
  const rand = random(7919 * (index + 1));
  const at = (u: number, v: number): Point => [32 + (u - v) * 32, (u + v) * 16];
  for (let i = 0; i < 4; i++) {
    const v = i / 4;
    const end = v + .25;
    const seam = .12 + rand() * .74;
    for (const [a, b] of [[0, seam], [seam, 1]]) {
      poly([at(a, v), at(b, v), at(b, end), at(a, end)], wood[Math.floor(rand() * wood.length)]);
      for (let j = 0; j < 3; j++) {
        const u = a + (b - a) * rand() * .77;
        const g = v + .045 + rand() * .16;
        line([at(u, g), at(Math.min(b, u + .08 + rand() * .22), g)], j === 1 ? '#e0a976' : '#b57c58');
      }
      const nail = at(b - .025, end - .045);
      rect(nail[0], nail[1], 1, 1, '#9a6445');
    }
    line([at(0, v), at(.965, v)], '#9f6849');
    line([at(seam, v), at(seam, end)], '#9f6849');
  }
  return canvas;
}

function wall(art: Painter, side: 1 | -1, length: number) {
  const { poly, line } = art;
  const at = (u: number, h = 0): Point => [side * u * 32, u * 16 - h];
  const panel = (a: number, b: number, top: number, bottom: number, fill: string) =>
    poly([at(a, top), at(b, top), at(b, bottom), at(a, bottom)], fill);
  panel(0, length, 140, 0, side < 0 ? '#e6c4a3' : '#ba917d');
  panel(0, length, 22, 10, side < 0 ? '#d0a583' : '#a87a69');
  panel(0, length, 9, 0, '#6d443a');
  panel(0, length, 11, 8, '#e2af82');
  panel(0, length, 144, 139, '#764c44');
  panel(0, length, 140, 135, '#f7d4b5');
  for (let u = .14; u < length; u += .8) {
    line([at(u, 20), at(u, 11)], '#ab775e');
  }
  for (let u = .3; u < length; u += 1.34) {
    line([at(u, 135), at(u, 132)], '#94644e');
  }
  poly([at(0, 144), at(length, 144), [at(length, 144)[0] + side * 7, at(length, 144)[1] - 3], [side * 7, -148]], '#a67c6b');
  const [x, y] = at(length);
  poly([[x,y], [x,y - 144], [x + side * 6,y - 147], [x + side * 6,y - 3]], side < 0 ? '#82584a' : '#7e564e');
  line([at(0, 139), at(length, 139)], '#f8ceaa', 1);
}

const sky = [
  { top: '#89cbd4', low: '#fbeac2', far: '#a9c7a7', near: '#729f99', lit: '#d4e4b9', sun: '#fff3c9' },
  { top: '#af7c9b', low: '#ffb476', far: '#b37c84', near: '#775769', lit: '#ffca9c', sun: '#ffda94' },
  { top: '#172842', low: '#445579', far: '#3a4d68', near: '#283b57', lit: '#94d8d2', sun: '#bce5ee' },
];

function windowArt(art: Painter, side: 1 | -1, a: number, b: number, scene: number, seed: number) {
  const { poly, line } = art;
  const g = sky[scene];
  const at = (u: number, h: number): Point => [side * u * 32, u * 16 - h];
  const panel = (l: number, r: number, top: number, bottom: number, color: string) =>
    poly([at(l, top), at(r, top), at(r, bottom), at(l, bottom)], color);
  panel(a - .08, b + .08, 125, 21, '#8d6254');
  panel(a, b, 123, 25, '#493b43');
  panel(a + .07, b - .07, 120, 30, g.top);
  panel(a + .08, b - .08, 88, 30, g.low);
  if (scene !== 2) {
    panel(a + .16, b - .15, 92, 84, scene === 0 ? '#bfe3d6' : '#ea9f91');
    panel(a + (b - a) * .37, a + (b - a) * .62, 100, 87, g.sun);
    panel(a + (b - a) * .24, a + (b - a) * .65, 87, 84, g.sun);
  }
  const rand = random(seed);
  for (let pass = 0; pass < 2; pass++) {
    for (let u = a + .11; u < b - .14;) {
      const w = Math.min(b - .12 - u, .14 + rand() * .26);
      const top = 41 + rand() * (pass ? 26 : 43);
      panel(u, u + w, top, 30, pass ? g.near : g.far);
      if (w > .19) panel(u + .05, u + w - .04, top + 3, top, pass ? g.near : g.far);
      if (pass) for (let h = 34; h < top - 2; h += 6) {
        if (rand() > .4) panel(u + .034, u + .09, h + 2, h, g.lit);
        if (w > .24 && rand() > .55) panel(u + .145, u + .2, h + 2, h, g.lit);
      }
      u += w + .025;
    }
  }
  if (scene === 2) for (let i = 0; i < 11; i++) {
    const u = a + .16 + (b - a - .4) * rand();
    const h = 67 + rand() * 50;
    panel(u, u + .034, h, h - 1, '#96b4c7');
  }
  for (const u of [a + .1, (a + b) / 2, b - .11]) {
    panel(u - .03, u + .04, 121, 28, '#8b675a');
    panel(u + .037, u + .065, 121, 28, '#e0af91');
  }
  panel(a + .05, b - .04, 93, 89, '#9c7160');
  panel(a + .05, b - .04, 93, 92, '#e4b698');
  panel(a - .11, b + .11, 31, 25, '#dbab8e');
  panel(a - .11, b + .11, 25, 21, '#99705e');
  line([at(a - .07, 31), at(b + .06, 31)], '#ffddba');
  if (scene === 0) {
    const u = a + (b - a) * .29;
    poly([at(u - .08,114),at(u + .03,114),at(u - .22,96),at(u - .35,96)], '#e6f3e5');
  }
}

export function roomWindows(width: number, height: number) {
  const windows: { side: 1 | -1; a: number; b: number; seed: number }[] = [];
  for (const [a, b] of [[.25, 2.37], [2.61, 5.05], [5.29, 7.64], [7.87, 9.68]]) windows.push({ side: -1, a, b, seed: Math.round(a * 100) });
  for (const [a, b] of [[.32, 2.25], [2.48, 4.58]]) windows.push({ side: 1, a, b, seed: Math.round(b * 110) });
  for (let a = 10.18; a < width - .95; a += 2.2) windows.push({ side: 1, a, b: Math.min(a + 1.94, width - .17), seed: 4901 });
  for (let a = 10.17; a < height - .95; a += 2.2) windows.push({ side: -1, a, b: Math.min(a + 1.94, height - .17), seed: 1171 });
  return windows;
}

export function buildRoom(width: number, height: number) {
  const ox = height * 32 + 12;
  const oy = 150;
  const w = (width + height) * 32 + 24;
  const h = oy + (width + height) * 16 + 17;
  const base = bitmap(w, h);
  const art = pixel(base);
  art.ctx.translate(ox, oy);
  const e = project({ x: width, y: 0 });
  const s = project({ x: width, y: height });
  const l = project({ x: 0, y: height });
  art.poly([[l.x,l.y],[s.x,s.y],[s.x,s.y + 12],[l.x,l.y + 12]], '#81503d');
  art.poly([[e.x,e.y],[s.x,s.y],[s.x,s.y + 12],[e.x,e.y + 12]], '#573d37');
  art.line([[l.x,l.y + 9],[s.x,s.y + 9],[e.x,e.y + 9]], '#503333');
  art.line([[l.x,l.y + 2],[s.x,s.y + 2],[e.x,e.y + 2]], '#e7af7c');
  const tiles = Array.from({ length: 9 }, (_, i) => floorTile(i));
  const rand = random(571);
  for (let x = 0; x < width; x++) for (let y = 0; y < height; y++) {
    const pos = project({ x, y });
    art.ctx.drawImage(tiles[Math.floor(rand() * tiles.length)], pos.x - 32, pos.y);
  }
  wall(art, 1, width);
  wall(art, -1, height);
  const panes = roomWindows(width, height);
  const windows = [0, 1, 2].map((phase) => {
    const canvas = bitmap(w, h);
    const painter = pixel(canvas);
    painter.ctx.translate(ox, oy);
    for (const { side, a, b, seed } of panes) windowArt(painter, side, a, b, phase, seed);
    return canvas;
  });
  return { base, windows, panes, x: -ox, y: -oy };
}

export const beam = (warm: boolean) => {
  const canvas = bitmap(465, 320);
  const art = pixel(canvas);
  const alpha = warm ? '#ffb875' : '#fff1b6';
  for (const i of [0, 1, 2, 4, 5, 6]) {
    const x = 17 + 38 * i;
    const y = 65 - 11 * i;
    const dx = warm ? 164 : 112;
    art.poly([[x,y],[x + 27,y - 13],[x + dx + 30,y + 119],[x + dx,y + 135]], alpha);
    art.poly([[x + dx,y + 135],[x + dx + 30,y + 119],[x + dx + 96,y + 150],[x + dx + 61,y + 167]], alpha);
  }
  return canvas;
};
