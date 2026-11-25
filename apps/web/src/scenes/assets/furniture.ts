import { bitmap, pixel, random, type Painter, type Point } from './pixel';

const outline = '#322630';
type BoxColors = [string, string, string, string];
export function block(art: Painter, x: number, y: number, u: number, v: number, h: number, [top, left, right, rim]: BoxColors) {
  const a: Point = [x, y];
  const b: Point = [x + u, y + u / 2];
  const c: Point = [x + u - v, y + (u + v) / 2];
  const d: Point = [x - v, y + v / 2];
  const down = ([i, j]: Point): Point => [i, j + h];
  art.poly([a,b,c,d], top);
  art.poly([d,c,down(c),down(d)], left);
  art.poly([b,c,down(c),down(b)], right);
  art.line([a,b,c,d,a], rim);
  art.line([down(d),down(c),down(b)], outline);
  art.line([d,down(d)], outline);
  art.line([c,down(c)], outline);
  art.line([b,down(b)], outline);
}

const deskColors: BoxColors = ['#dfa574', '#a96d53', '#754a45', '#ffce95'];
const lift: BoxColors = ['#d19b68', '#a66c4d', '#794d43', '#edbc8b'];
const steel: BoxColors = ['#546171', '#394754', '#252e3d', '#7d8793'];

export function managerPlatform() {
  const canvas = bitmap(165, 102);
  const art = pixel(canvas);
  block(art, 77, 5, 77, 68, 9, lift);
  block(art, 61, 35, 64, 37, 5, lift);
  block(art, 50, 48, 58, 30, 4, lift);
  for (let i = 0; i < 5; i++) art.line([[68-i*10,12+i*5],[139-i*10,47+i*5]], '#bb805a');
  art.line([[19,54],[82,86],[125,64]], '#f5bf8c');
  return canvas;
}

export function chair(manager = false) {
  const canvas = bitmap(116, 100);
  const art = pixel(canvas);
  const x = manager ? 71 : 69;
  art.poly([[x - 30,70],[x - 1,57],[x + 29,71],[x + 9,88],[x - 15,89]], '#80513e88');
  art.line([[x + 2,64],[x + 2,76],[x - 9,81]], outline, 3);
  art.line([[x + 2,75],[x + 17,81]], outline, 3);
  art.rect(x - 9, 82, 4, 3, '#292b39'); art.rect(x + 16, 82, 4, 3, '#292b39');
  block(art, x + 2, 54, 15, 16, 5, steel);
  art.poly([[x - 7,35],[x + 9,27],[x + 17,31],[x + 17,54],[x + 3,63],[x - 5,59]], outline);
  art.poly([[x - 5,36],[x + 9,29],[x + 15,32],[x + 14,53],[x + 3,60],[x - 3,57]], manager ? '#53446a' : '#4e546d');
  art.line([[x - 4,36],[x + 9,30],[x + 14,32]], manager ? '#a083b5' : '#7b8498');
  art.line([[x + 4,37],[x + 3,54]], '#33374a');
  return canvas;
}

export const screenModes = ['boot', 'code', 'terminal', 'diff', 'lock', 'error', 'done'] as const;
export type ScreenMode = typeof screenModes[number];
const colors: Record<ScreenMode, [string, string, string]> = {
  boot: ['#182b3c', '#d0e4ff', '#7aabc2'], code: ['#172b39','#67d7b4','#baace4'],
  terminal: ['#17344b','#77e3ea','#8fbcff'], diff: ['#2b2840','#81e8ac','#f090a3'],
  lock: ['#322735','#ffc978','#d99167'], error: ['#381e30','#f88c8f','#be596c'],
  done: ['#203d39','#97f0b4','#5faa8c'],
};

function screen(
  art: Painter, x: number, y: number, dir: 1 | -1, mode: ScreenMode, frame: number,
  width = 24, height = 19, palette = colors[mode],
) {
  const [back, main, accent] = palette;
  const at = (u: number, v: number): Point => [x + dir * u, y + u * .47 + v];
  const panel = (l: number, t: number, w: number, h: number, c: string) =>
    art.poly([at(l,t),at(l+w,t),at(l+w,t+h),at(l,t+h)], c);
  const stand = at(width * .5, height + 1);
  art.rect(stand[0] - 1, stand[1], 3, 7, '#272839');
  art.poly([[stand[0],stand[1]+5],[stand[0]+5,stand[1]+8],[stand[0]-1,stand[1]+11],[stand[0]-7,stand[1]+8]], '#484251');
  panel(-2, -2, width + 4, height + 4, '#292b38');
  panel(-1, -1, width + 2, height + 1, '#717382');
  panel(0, 0, width, height, back);
  panel(1, 1, width - 2, 1, main);
  const cx = Math.floor(width / 2);
  const cy = Math.floor(height / 2);
  if (mode === 'lock') {
    panel(cx - 4, cy - 1, 8, 6, accent);
    panel(cx - 3, cy - 4, 6, 1, main);
    panel(cx - 3, cy - 3, 1, 2, main);
    panel(cx + 2, cy - 3, 1, 2, main);
    panel(cx - 1, cy, 2, 3, back);
  } else if (mode === 'done') {
    art.line([at(cx - 5, cy), at(cx - 1, cy + 4), at(cx + 5, cy - 3)], main, 2);
  } else if (mode === 'error') {
    panel(cx - 1, cy - 5, 3, 7, main);
    panel(cx - 1, cy + 3, 3, 2, accent);
  } else {
    const rand = random(428 + frame * 7919 + width);
    const rows = Math.max(4, Math.floor((height - 5) / 2));
    for (let i = 0; i < rows; i++) {
      const start = mode === 'boot' ? 2 : 2 + (i % 3);
      const size = mode === 'boot' ? (width - 4) * (i % 2 ? .8 : 1) : 4 + rand() * Math.max(3, width - 11);
      const rowY = i * 2 + 4;
      panel(start, rowY, size, 1, i % 2 ? main : accent);
      if (mode !== 'boot' && i % 2 && start + size + 3 < width) panel(start + size + 1, rowY, 2, 1, '#f8d79d');
    }
  }
  panel(width - 3, height - 2, 1, 1, main);
}

function screenBack(
  art: Painter, x: number, y: number, dir: 1 | -1, slope: number,
  width: number, height: number, palette: [string, string, string], frame: number,
) {
  const [, main, accent] = palette;
  const at = (u: number, v: number): Point => [x + dir * u, y + u * slope + v];
  const panel = (l: number, t: number, w: number, h: number, c: string) =>
    art.poly([at(l,t),at(l+w,t),at(l+w,t+h),at(l,t+h)], c);
  panel(0, -3, width, 1, main);
  panel(-2, -2, width + 4, height + 4, '#232433');
  panel(-1, -2, width + 2, 2, '#717382');
  panel(-1, 0, width + 2, height + 1, '#3c3e52');
  panel(2, 2, width - 4, height - 3, '#303244');
  panel(4, 3, width - 8, 1, '#242636');
  panel(4, 5, width - 8, 1, frame % 2 ? accent : main);
  const base = at(width * .5, height);
  const mount = at(width * .5, height * .45);
  art.poly([[base[0],base[1]+3],[base[0]+6,base[1]+6],[base[0],base[1]+9],[base[0]-6,base[1]+6]], '#484251');
  art.poly([[base[0],base[1]+4],[base[0]+4,base[1]+6],[base[0],base[1]+8],[base[0]-4,base[1]+6]], '#666173');
  art.rect(mount[0] - 3, mount[1] - 1, 7, 5, '#232433');
  art.rect(mount[0] - 2, mount[1], 5, 3, '#53566d');
  const spineH = Math.max(4, Math.round(base[1] + 6 - (mount[1] + 2)));
  art.rect(base[0] - 2, mount[1] + 2, 5, spineH, '#232433');
  art.rect(base[0] - 1, mount[1] + 2, 3, spineH, '#4a4c60');
  art.rect(base[0], mount[1] + 3, 1, Math.max(2, spineH - 2), '#75778c');
  art.rect(mount[0], mount[1] + 1, 2, 1, frame % 2 ? main : accent);
}

export function desk(manager = false) {
  const canvas = bitmap(manager ? 144 : 116, 100);
  const art = pixel(canvas);
  if (manager) {
    block(art, 70, 47, 38, 59, 25, ['#c48768', '#8d6052', '#654253', '#ffe0a6']);
    block(art, 84, 37, 33, 34, 20, ['#bd7d61', '#92594e', '#5b3a49', '#f9ce99']);
    art.line([[11,77],[49,96],[106,67],[117,55]], '#443043', 2);
    art.line([[12,73],[49,91],[103,64],[116,53]], '#956699', 2);
    art.line([[12,72],[49,89],[102,63],[116,52]], '#ffca8d');
    art.line([[13,69],[49,86],[91,65]], '#613f49');
    art.line([[12,78],[49,96],[49,100]], '#daa480');
    art.line([[32,70],[49,78],[72,66]], '#a46754');
    art.line([[22,71],[37,79]], '#e6ad7e');
    art.line([[39,66],[54,73]], '#e6ad7e');
    art.line([[78,58],[92,65]], '#e8b17b');
    art.line([[93,51],[108,59]], '#a67163');
    for (const [i, j] of [[15,82], [29,89], [43,96]]) art.rect(i, j, 7, 1, '#a47863');
  } else {
    for (const [x, y] of [[23,55],[69,77],[96,62]]) {
      art.line([[x,y],[x,y+15]], outline, 4);
      art.line([[x+1,y],[x+1,y+13]], '#7f7884');
    }
    art.line([[24,68],[69,91],[96,76]], '#524343', 2);
    block(art, 53, 36, 43, 33, 5, deskColors);
    art.line([[22,54],[63,75],[94,60]], '#f7c290');
    art.line([[27,58],[67,77]], '#784843');
    art.line([[71,71],[89,62]], '#9b604e');
    art.line([[74,68],[85,62]], '#f4bb86');
  }
  return canvas;
}

export function screens(mode: ScreenMode, frame: number, manager = false) {
  const canvas = bitmap(manager ? 144 : 116, 100);
  const art = pixel(canvas);
  const { poly, rect, line } = art;
  if (manager) {
    poly([[35,63],[62,76],[52,82],[24,69]], '#b98cf038');
  } else {
    poly([[38,52],[61,63],[54,67],[31,56]], colors[mode][1] + '33');
  }
  const k = manager ? 80 : 60;
  const ky = manager ? 50 : 47;
  poly([[k,ky],[k+19,ky+9],[k+11,ky+14],[k-8,ky+4]], '#433b4b');
  poly([[k,ky+1],[k+17,ky+9],[k+11,ky+12],[k-6,ky+4]], '#666371');
  for (let row = 0; row < 3; row++) for (let i = 0; i < 7; i++) rect(k - 2 * row + i * 2.4, ky + 2 + row + i * 1.15, 1, 1, '#c6bbba');
  const mx = k - 10;
  const my = manager ? ky : ky - 1;
  line([[mx,my],[mx+4,my+2]], '#504254', 3);
  rect(mx+1,my,1,2,'#ddd0d6');
  const cup = manager ? 98 : 76;
  const cupY = manager ? 50 : 52;
  if (manager) poly([[cup-4,cupY+6],[cup+2,cupY+3],[cup+10,cupY+7],[cup+4,cupY+10]], '#d7b7b5');
  rect(cup, cupY, 6, 8, '#80504d'); rect(cup+1,cupY,5,5,'#f3dfbe'); rect(cup+2,cupY,3,1,'#6b463e');
  rect(cup+6,cupY+1,2,3,'#eacfae'); rect(cup+6,cupY+2,1,1,'#99715f');
  if (manager) {
    screen(art, 46, 39, -1, mode, frame, 21, 18, ['#2b2240', '#c2a3f4', '#db8bb9']);
    screenBack(art, 27, 54, 1, .47, 25, 17, ['#2e273e', '#ead0a1', '#bf9ce4'], frame);
    screenBack(art, 55, 65, 1, -.47, 20, 17, ['#242741', '#9ca8ef', '#d79ad9'], frame);
  } else {
    screen(art, 42, 26, -1, mode, frame, 18, 16);
    screenBack(art, 37, 44, 1, .47, 22, 15, colors[mode], frame);
  }
  return canvas;
}

export function blueprint(frame: number) {
  const canvas = bitmap(116, 100);
  const art = pixel(canvas);
  const c = '#64eee4';
  const top = 80 - 11 * frame;
  const legs = 3 + 4 * frame;
  const a: Point = [52,top], b: Point = [96,top+22], d: Point = [18,top+17], e: Point = [62,top+39];
  art.line([a,b,e,d,a], c);
  for (const [x,y] of [b,e,d]) art.line([[x,y],[x,y+legs]], '#9cf6ec');
  art.line([[42,top+4],[42,top-3-frame*3],[24,top+5-frame*3],[24,top+12],[42,top+4]], c);
  art.line([[37,top+23],[37,top+16-frame*3],[59,top+27-frame*3],[59,top+34],[37,top+23]], c);
  return canvas;
}

export function floorSocket() {
  const canvas = bitmap(76, 38);
  const art = pixel(canvas);
  const edge = [[38,0],[75,18],[38,37],[1,18],[38,0]] as const;
  art.poly(edge, '#6b51342e');
  art.line(edge, '#5d412bbe');
  art.line([[38,3],[70,18],[38,34],[6,18],[38,3]], '#f5ce908b');
  for (let i = 0; i < 12; i++) {
    const x = 8 + i * 5.4;
    const y = Math.abs(x - 38) * .49;
    art.rect(x, 3 + y, 2, 1, '#395952a0');
    art.rect(x, 19 + (15 - y), 2, 1, i % 2 ? '#bcdfb1' : '#f5db9d');
  }
  art.poly([[38,13],[47,18],[38,23],[29,18]], '#544e47');
  art.poly([[38,14],[45,18],[38,22],[31,18]], '#b0b999');
  art.rect(36,17,1,2,'#365b54'); art.rect(40,17,1,2,'#365b54');
  art.rect(38,20,1,1,'#caffd7');
  return canvas;
}

export function plant(seed: number, isPalm = false) {
  const canvas = bitmap(72, 88);
  const art = pixel(canvas);
  const { line, poly, rect } = art;
  const rand = random(seed);
  poly([[14,72],[34,65],[60,76],[50,83],[28,86]], '#69493866');
  poly([[23,62],[48,61],[46,77],[40,82],[30,82],[25,77]], '#764b46');
  poly([[24,65],[45,67],[43,77],[39,80],[31,80],[27,76]], isPalm ? '#c38a5f' : '#ece0c7');
  poly([[25,65],[31,68],[32,79],[28,77]], isPalm ? '#f1b976' : '#fff3d7');
  poly([[22,62],[31,58],[43,59],[50,63],[46,68],[32,70],[23,67]], '#e8bc9b');
  poly([[26,63],[34,60],[44,61],[45,65],[36,67]], '#634b39');
  for (let i = 0; i < 9; i++) {
    const dx = (i - 4) * (isPalm ? 5 : 6);
    const x = 36 + dx;
    const y = 12 + Math.abs(dx) * .68 + rand() * 15;
    const mid = (x + 36) / 2;
    line([[36,64],[mid,41],[x,y]], '#3c613e', 2);
    if (isPalm) {
      poly([[mid,43],[x-5,y+8],[x,y],[x+5,y+6],[mid+5,42]], '#527b4b');
      line([[mid,40],[x,y+2]], '#95af59');
      line([[mid+2,41],[x+2,y+9]], '#68924d');
    } else {
      poly([[x-12,y+7],[x-10,y],[x-3,y-5],[x+6,y-5],[x+12,y+1],[x+12,y+11],[x+6,y+18],[x,y+16],[x-5,y+20],[x-10,y+15]], '#304f39');
      poly([[x-10,y+7],[x-7,y],[x-2,y-3],[x+6,y-3],[x+10,y+3],[x+9,y+11],[x+5,y+15],[x+2,y+13],[x-5,y+18],[x-8,y+14]], i % 2 ? '#7d9e4f' : '#557f45');
      line([[x+2,y+14],[x+2,y+5],[x+1,y]], '#acba63');
      for (const k of [0, 5, 10]) {
        line([[x-7,y+k+2],[x,y+k+4]], '#3b633d');
        rect(x+7,y+k+1,3,1,'#3b633d');
      }
    }
  }
  return canvas;
}

export function coffeeBar() {
  const canvas = bitmap(178, 124);
  const art = pixel(canvas);
  const { line, rect, poly } = art;
  art.poly([[4,69],[97,53],[162,83],[102,119],[43,105]], '#744a4066');
  block(art, 84, 37, 69, 43, 30, ['#aa6b50','#98604c','#724641','#e4a578']);
  for (let i = 0; i < 5; i++) {
    const x = 43 + i * 10, y = 64 + i * 5;
    line([[x,y],[x,y+22]], '#71473e'); line([[x+1,y],[x+1,y+21]], '#c48663');
    if (i % 2 === 0) rect(x+5,y+3,3,1,'#e5af73');
  }
  block(art, 67, 48, 62, 38, 26, ['#e2ab77','#bd8057','#96604c','#ffce97']);
  for (let i = 0; i < 12; i++) {
    const x = 30 + i * 5, y = 69 + i * 2.5;
    line([[x,y],[x,y+24]], i % 2 ? '#a4674c' : '#d5996b');
  }
  line([[31,68],[87,96],[123,78]], '#f3b986', 2);
  block(art, 88, 27, 28, 21, 13, ['#777984','#555462','#2f2c39','#c2bdba']);
  block(art, 92, 17, 26, 20, 13, ['#cc8a66','#a46854','#58414b','#edb989']);
  poly([[74,29],[98,41],[98,50],[74,38]], '#282832');
  line([[74,33],[97,44]], '#e0d4c8');
  line([[75,39],[97,50]], '#94939b');
  for (const [x, y] of [[81,36], [92,42]]) {
    rect(x,y,6,2,'#a9a3a7'); rect(x+2,y+2,2,5,'#282636'); line([[x+4,y+1],[x+8,y-1]],'#3b333e',2);
  }
  rect(104,32,2,2,'#a9d9b7'); rect(109,34,1,2,'#e8ab74');
  block(art, 89, 41, 5, 4, 3, ['#e6d7bd','#b7a390','#7d6765','#f4e6c6']);
  block(art, 96, 44, 5, 4, 3, ['#e6d7bd','#b7a390','#7d6765','#f4e6c6']);
  block(art, 119, 43, 13, 12, 8, ['#626875','#474a54','#30303c','#9b949c']);
  rect(116,32,7,13,'#302e37'); rect(117,34,4,7,'#867475'); rect(117,43,2,2,'#c6ddb2');
  poly([[112,24],[119,21],[126,25],[124,32],[119,36],[114,32]], '#51414a');
  poly([[113,25],[119,22],[125,25],[119,28]], '#978278');
  line([[114,27],[117,33],[120,34]], '#a56f53');
  line([[116,25],[121,24]], '#d1ab91');
  for (let i = 0; i < 3; i++) {
    const x = 41 + i * 8, y = 61 + i * 4;
    rect(x,y,5,7,'#7c4c46'); rect(x+1,y,4,5,i === 1 ? '#e5bd87' : '#f1e2bb');
    rect(x+2,y,3,1,'#965741'); rect(x+5,y+1,2,3,'#e5c49f');
  }
  block(art, 61, 52, 12, 8, 3, ['#f0d39d','#8e6155','#824d48','#fce3b0']);
  line([[57,54],[64,58]], '#986e58');
  return canvas;
}

export function coffeeWallArt(menu: boolean) {
  const w = menu ? 58 : 26, h = menu ? 27 : 23;
  const canvas = bitmap(w + 4, Math.ceil(h + w / 2) + 4);
  const art = pixel(canvas);
  const at = (x: number, y: number): Point => [x + 1, 1 + x * .5 + y];
  const panel = (x: number, y: number, width: number, height: number, color: string) =>
    art.poly([at(x,y),at(x+width,y),at(x+width,y+height),at(x,y+height)], color);
  panel(2, 2, w, h, '#59393988');
  panel(0, 0, w, h, '#68483f');
  panel(1, 1, w - 2, h - 2, '#d09b74');
  panel(3, 3, w - 6, h - 6, menu ? '#37343b' : '#674b46');
  if (menu) {
    panel(7, 6, 43, 1, '#eac594');
    panel(29, 10, 1, 13, '#8e7163');
    for (let i = 0; i < 4; i++) {
      panel(7, 11 + i * 3, 9 + i % 3 * 3, 1, '#e7d0b2'); panel(22, 11 + i * 3, 3, 1, '#cbb7a2');
      panel(33, 11 + i * 3, 7 + i % 2 * 4, 1, '#e7d0b2'); panel(47, 11 + i * 3, 4, 1, '#cbb7a2');
    }
  } else {
    panel(6, 17, 15, 1, '#dba97b');
    panel(8, 11, 8, 5, '#e6c4a0'); panel(9, 15, 6, 2, '#ebd4b2');
    panel(16, 12, 4, 3, '#deb58d'); panel(17, 13, 1, 1, '#674b46');
    panel(11, 7, 1, 3, '#dfb99b'); panel(14, 6, 1, 3, '#dfb99b');
  }
  return canvas;
}

export function cabinet() {
  const canvas = bitmap(69, 86);
  const art = pixel(canvas);
  block(art, 38, 7, 27, 30, 49, ['#535369','#333444','#252d40','#7e7681']);
  art.line([[39, 36], [39,82]], '#73707e');
  for (let j = 0; j < 7; j++) {
    const y = 25 + j * 6;
    art.poly([[11,y],[34,y+11],[34,y+15],[11,y+4]], '#1e2935');
    art.line([[12,y],[33,y+10]], '#54536a');
    for (let k = 0; k < 3; k++) art.rect(15 + k * 5, y + 3 + k * 2, 2, 1, k === 2 ? '#c4ab76' : '#6bcaab');
  }
  return canvas;
}

export function doorway() {
  const canvas = bitmap(113, 61);
  const art = pixel(canvas);
  art.poly([[46,5],[105,34],[64,54],[6,25]], '#4d4246');
  art.line([[46,6],[103,34],[64,53],[7,25],[46,6]], '#e1ac7f', 2);
  for (let j = 1; j < 6; j++) art.line([[7+j*7,25-j*3.4],[65+j*6.5,52-j*3.4]], j % 2 ? '#72605f' : '#59494e');
  art.line([[51,32],[62,38],[58,31]], '#e5b991',2);
  art.line([[62,38],[52,36]], '#e5b991',2);
  return canvas;
}

export function softLight(width: number, height: number) {
  const canvas = bitmap(width, height);
  const ctx = canvas.getContext('2d')!;
  ctx.scale(width, height);
  const light = ctx.createRadialGradient(.5, .5, .014, .5, .5, .5);
  light.addColorStop(0, 'rgba(255,255,255,.96)');
  light.addColorStop(.24, 'rgba(255,255,255,.72)');
  light.addColorStop(.53, 'rgba(255,255,255,.27)');
  light.addColorStop(.8, 'rgba(255,255,255,.051)');
  light.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = light;
  ctx.fillRect(0, 0, 1, 1);
  return canvas;
}
