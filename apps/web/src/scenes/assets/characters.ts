import type { AvatarVariant } from '@pixel-net-cafe/shared';
import { bitmap, pixel, type Painter } from './pixel';

export const appearances = ['commander_catgirl', 'commander_gpt', 'dragon_violet', 'dragon_emerald', 'dragon_sky', 'dragon_amber'] as const;
export const gestures = ['idle', 'type', 'tool', 'wait', 'error', 'wave', 'point', 'scan'] as const;
export type Gesture = typeof gestures[number];

export function appearance(value?: string): AvatarVariant {
  return appearances.find((art) => art === value) ?? 'dragon_violet';
}

const trims: Record<AvatarVariant, [string, string, string]> = {
  commander_gpt: ['#256a6b', '#56d8be', '#c2fff1'],
  commander_catgirl: ['#7252ad', '#c171f0', '#ffcbf6'],
  dragon_violet: ['#674dab', '#ad91f4', '#e8d1ff'],
  dragon_emerald: ['#186357', '#4bc6a8', '#b6fae5'],
  dragon_sky: ['#315eaa', '#6ebfed', '#ccefff'],
  dragon_amber: ['#9b6536', '#edb255', '#fff0a7'],
};

function star({ line, rect }: Painter, x: number, y: number, color: string) {
  line([[x - 2, y], [x + 2, y]], color);
  line([[x, y - 3], [x, y + 3]], color);
  rect(x, y, 1, 1, '#fff8de');
}

// Mint CRT visor, brass antenna and a cropped maintenance jacket.
function drawGpt({ ctx, rect: r, line: l, poly: p }: Painter, gesture: Gesture, step: number) {
  const ink = '#193342', shell = '#bed5c9', light = '#eff9d9', teal = '#55dcc3', gold = '#f6c76d';
  const beat = step % 2, lift = gesture === 'type' || gesture === 'tool' ? beat : Number(step === 2);
  p([[8,35],[22,35],[23,44],[20,47],[15,46],[14,42],[12,46],[5,45],[6,42]], ink);
  r(8,41,5,2,'#547479'); r(17,42,5,2,'#476468');
  r(6,44,7,1,teal); r(16,45,6,1,teal);
  ctx.save(); ctx.translate(0, lift);
  p([[8,24],[21,24],[25,28],[23,38],[19,40],[8,38],[5,31]], ink);
  p([[8,26],[15,29],[13,36],[8,35],[7,31]], '#387b7b');
  p([[16,28],[22,25],[23,30],[20,37],[15,38]], '#285961');
  l([[8,26],[14,30],[21,26]], shell, 2); r(15,30,1,7,ink);
  r(17,31,4,3,gold); r(18,32,2,1,ink); r(9,37,11,1,'#879e96');
  const hands: Record<Gesture, [number,number]> = {
    idle: [24,33], scan: [24 + beat,20], tool: [26,26 - beat * 3], type: [24 + beat,33 - beat],
    wait: [19,32], error: [25,16 + beat], wave: [26 + beat * 2,17 + beat], point: [29,25 - beat],
  };
  const [x,y] = hands[gesture];
  l([[21,28],[24,30],[x,y]],ink,4); l([[21,28],[24,29],[x,y]],'#638f8b',2);
  r(x-1,y-1,3,3,shell); r(x,y-1,1,1,light);
  l([[7,28],[5,32],[8,34-beat]],ink,4); r(6,32-beat,4,3,shell);
  if (gesture === 'tool') { r(x+1,y-5,2,6,gold); r(x,y-6,4,2,shell); }
  l([[17,8],[17,4],[20,3]],ink,2); r(19,1,3,3,step === 3 ? teal : gold);
  p([[6,8],[21,7],[26,11],[26,21],[21,25],[8,25],[3,21],[3,12]],ink);
  p([[7,9],[20,8],[24,11],[23,21],[20,23],[7,23],[5,20],[5,12]],shell);
  l([[6,12],[8,10],[19,9]],light); r(3,14,3,6,'#55747a'); r(24,14,3,6,'#48696d');
  p([[8,12],[21,11],[23,13],[22,19],[19,21],[8,21],[6,18],[6,14]],ink);
  r(8,14,13,5,'#234d56');
  const blink = step === 3 && gesture === 'idle', eye = gesture === 'error' ? '#ff9882' : teal;
  r(9,16,4,blink ? 1 : 2,eye); r(17,15,4,blink ? 1 : 2,eye);
  if (gesture === 'scan') r(8+step*3,13,1,7,'#93ecce');
  r(13,19,4,1,'#78c8b2'); r(9,22,4,1,'#64827e'); r(20,21,2,1,gold);
  ctx.restore();
}

export function drawCharacter(canvas: HTMLCanvasElement, variant: AvatarVariant, gesture: Gesture, step: number) {
  const { rect: r, poly: p, line: l, ctx } = pixel(canvas);
  const painter = { rect: r, poly: p, line: l, ctx };
  if (variant === 'commander_gpt') return drawGpt(painter, gesture, step);
  const cat = variant === 'commander_catgirl';
  const [trim, accent, glow] = trims[variant];
  const ink = '#30243e';
  const hairShadow = cat ? '#554486' : '#82779d';
  const hairMiddle = cat ? '#986dc7' : '#c8bfdc';
  const hairLight = cat ? '#eaa8e9' : '#f5f2fc';
  const hairWarm = cat ? '#dc82c7' : '#e0d8ef';
  const skin = '#ffe1cf';
  const shade = '#cc8e8b';
  const bob = gesture === 'tool' ? (step % 2) : gesture === 'wave' ? -Math.floor(step / 2) : [0, 0, 1, 0][step];
  const tail = step < 2 ? 0 : -1;

  // Tail is drawn under the chair-facing silhouette.
  l([[19, 38], [25, 40], [28, 39], [29, 36 + tail], [28, 33 + tail]], ink, 3);
  l([[20, 39], [25, 41], [28, 39], [29, 36 + tail], [28, 33 + tail]], hairMiddle, 2);
  if (!cat) {
    p([[26, 34 + tail], [29, 29 + tail], [31, 34 + tail], [29, 37 + tail]], hairShadow);
    l([[27, 34 + tail], [29, 31 + tail], [30, 34 + tail]], glow);
  }
  p([[8, 31], [22, 31], [24, 39], [21, 42], [11, 41], [7, 37]], ink);
  p([[9, 36], [16, 37], [15, 44], [7, 45], [5, 43], [8, 41]], cat ? '#435079' : '#8474aa');
  p([[16, 37], [23, 37], [23, 45], [17, 47], [14, 45], [17, 42]], cat ? '#323b65' : '#695c8c');
  l([[6, 44], [10, 45], [14, 44]], accent);
  l([[15, 45], [18, 46], [22, 45]], accent);
  ctx.save();
  ctx.translate(0, bob);

  p([[9, 20], [20, 20], [25, 26], [24, 37], [18, 40], [8, 37], [6, 30]], ink);
  p([[11, 22], [19, 22], [24, 29], [22, 36], [19, 38], [9, 35], [8, 29]], cat ? '#263c69' : '#e5dcf6');
  p([[12, 25], [19, 25], [20, 31], [18, 37], [13, 36], [11, 29]], cat ? '#5877aa' : '#76619b');
  p([[10, 25], [12, 26], [13, 33], [11, 35], [8, 32], [7, 29]], '#fbf6ff');
  p([[18, 25], [22, 25], [24, 29], [23, 34], [20, 33], [19, 30]], '#fff9ff');
  l([[9, 33], [12, 35], [12, 37]], trim);
  l([[20, 33], [20, 36], [18, 37]], accent);
  p([[12, 22], [18, 22], [18, 26], [15, 28], [12, 25]], skin);
  p([[10, 25], [15, 27], [12, 30], [10, 27]], '#fffaff');
  p([[19, 25], [15, 27], [18, 30]], '#f7effa');
  r(14, 29, 3, 2, accent);
  r(15, 31, 1, 2, glow);

  const arm = gesture === 'point' ? [30, 25] : gesture === 'wait' || gesture === 'wave'
    ? [28 + (step % 2), 16 + (step % 2)] : gesture === 'error' ? [24, 19] : [24 + step % 2, 33 - step % 2];
  l([[21, 29], [24, 31], [arm[0] - 1, arm[1] + 2]], ink, 4);
  l([[21, 29], [24, 31], [arm[0] - 1, arm[1] + 1]], '#ddd4ee', 3);
  r(arm[0] - 1, arm[1], 3, 3, skin);
  r(arm[0] + 1, arm[1] + 2, 1, 1, shade);
  const cup = cat && gesture === 'idle' && step < 3;
  const handY = cup ? 21 + step : 32 - (step % 2);
  l([[8, 27], [7, 30], [8, handY]], ink, 4);
  l([[8, 27], [8, 30], [9, handY]], '#fff7fc', 2);
  r(8, handY, 3, 2, skin);
  if (cup) {
    r(8, handY - 2, 6, 5, '#6b4c60'); r(9, handY - 1, 4, 3, '#faf0d6');
    r(10, handY - 2, 3, 1, '#a4644c'); r(14, handY, 1, 2, '#ffd7b3');
  }

  if (cat || variant === 'dragon_violet') {
    for (const x of [3, 20]) {
      p([[x + 4, 7], [x + 9, 11], [x + 8, 25], [x + 6, 30], [x + 2, 27], [x, 23], [x + 1, 13]], ink);
      p([[x + 4, 8], [x + 8, 12], [x + 7, 24], [x + 5, 28], [x + 2, 25], [x + 1, 20], [x + 2, 13]], hairShadow);
      l([[x + 4, 10], [x + 3, 16], [x + 3, 22], [x + 5, 26]], hairWarm, 2);
      l([[x + 5, 10], [x + 4, 15], [x + 4, 18]], hairLight);
      r(x + 2, 15, 4, 2, accent); r(x + 3, 15, 1, 1, glow);
    }
  } else {
    const tip = variant === 'dragon_sky' ? 25 : 29;
    p([[9, 7], [22, 8], [27, 16], [28, tip - 4], [25, tip], [20, 27], [18, 24], [8, 25], [5, 20]], ink);
    p([[9, 10], [23, 11], [26, 18], [27, tip - 4], [25, tip - 1], [20, 25], [7, 23], [6, 19]], hairShadow);
    l([[21, 14], [24, 19], [24, tip - 3], [25, tip - 1]], hairMiddle, 2);
    l([[9, 14], [8, 21], [9, 24]], hairLight);
    if (variant === 'dragon_amber') {
      for (let i = 0; i < 4; i++) {
        p([[23, 18 + i * 3], [27, 20 + i * 3], [25, 23 + i * 3], [22, 21 + i * 3]], i % 2 ? hairWarm : hairShadow);
        r(24, 20 + i * 3, 2, 1, hairLight);
      }
      r(23, 29, 4, 2, accent);
    }
  }

  p([[8, 9], [11, 6], [19, 5], [25, 9], [26, 15], [23, 22], [16, 26], [10, 24], [6, 19]], ink);
  p([[10, 12], [20, 10], [24, 15], [23, 20], [19, 24], [13, 24], [8, 20], [8, 16]], skin);
  p([[8, 19], [11, 22], [16, 23], [21, 22], [20, 24], [15, 25], [10, 23]], '#e4a999');
  r(8, 20, 3, 1, '#e999a6'); r(20, 20, 3, 1, '#e999a6');

  if (cat) {
    p([[6, 12], [4, 3], [5, 2], [13, 7], [20, 7], [26, 2], [28, 3], [26, 14]], ink);
    p([[6, 4], [12, 8], [8, 12]], hairMiddle);
    p([[26, 4], [25, 11], [20, 8]], hairMiddle);
    p([[7, 6], [10, 8], [8, 10]], '#f7b5d2');
    p([[25, 6], [25, 9], [22, 8]], '#f7b5d2');
    l([[15, 7], [16, 3], [14, 1], [12, 1]], ink, 2);
    l([[15, 6], [16, 3], [14, 2]], hairWarm);
    r(5, 9, 3, 5, hairLight); r(24, 9, 3, 5, hairWarm);
  } else {
    for (const [x, dir] of [[8, -1], [21, 1]]) {
      p([[x - 2, 11], [x + dir * 4, 7], [x + dir * 2, 1], [x + dir, 1], [x + 3, 7], [x + 2, 11]], ink);
      l([[x + dir * 2, 3], [x + dir * 2, 6], [x, 8], [x, 10]], '#a18bd1', 2);
      l([[x + dir * 2, 3], [x + dir, 6], [x, 8]], '#efdefc');
    }
  }

  p([[7, 13], [9, 9], [13, 6], [20, 6], [24, 9], [26, 13], [24, 17], [21, 16], [19, 13], [18, 17], [15, 16], [13, 14], [12, 17], [7, 17]], hairShadow);
  p([[8, 12], [11, 8], [15, 7], [20, 7], [23, 9], [24, 13], [23, 15], [20, 13], [19, 11], [17, 15], [14, 13], [12, 12], [10, 16], [8, 15]], hairMiddle);
  l([[10, 11], [13, 9], [17, 8], [20, 8]], hairLight);
  l([[15, 9], [13, 10], [12, 13]], hairWarm, 2);
  l([[21, 9], [22, 11], [23, 13]], hairLight);
  r(9, 13, 1, 1, hairLight); r(18, 9, 1, 2, hairLight);

  const blink = step === 3 && (gesture === 'idle' || gesture === 'scan');
  r(10, 17, 4, 1, ink); r(19, 17, 4, 1, ink);
  if (!blink) {
    r(11, 18, 3, 3, cat ? '#a8632e' : trim); r(19, 18, 3, 3, cat ? '#a93872' : trim);
    r(11, 19, 3, 1, cat ? '#f5b547' : accent); r(19, 19, 3, 1, cat ? '#f47caa' : accent);
    r(11, 18, 1, 1, '#fffaf1'); r(19, 18, 1, 1, '#fffaf1');
  }
  r(16, 21, 1, 1, '#d08f90');
  r(15, 23, 3, 1, '#a96475');
  if (gesture === 'wave' || gesture === 'wait') r(16, 22, 1, 1, '#a96475');
  if (cat) {
    star(painter, 8, 11, '#ffc761'); star(painter, 10, 7, '#fff1a5');
    r(24, 15, 3, 5, '#465c86'); l([[25, 19], [23, 22], [20, 22]], '#344671');
    r(19, 22, 2, 1, '#eeb8fc');
  } else {
    r(6, 15, 3, 5, ink); r(7, 16, 2, 3, accent);
    r(24, 13, 3, 7, ink); r(25, 14, 2, 5, trim); r(25, 15, 1, 3, glow);
    p([[21, 12], [21, 8], [25, 10], [29, 8], [29, 13], [25, 12]], trim);
    l([[22, 9], [24, 11], [28, 9]], accent); r(24, 10, 2, 2, glow);
    if (variant === 'dragon_sky') l([[26, 12], [27, 17], [26, 20]], accent, 2);
  }
  if (gesture === 'error') {
    star(painter, 4 + step * 7, 4, '#ffd27d');
  }
  ctx.restore();
}

export function characterSheet(variant: AvatarVariant) {
  const canvas = bitmap(32 * 4, 48 * gestures.length);
  const frame = bitmap(32, 48);
  const ctx = pixel(canvas).ctx;
  gestures.forEach((g, row) => {
    for (let i = 0; i < 4; i++) {
      frame.getContext('2d')!.clearRect(0, 0, 32, 48);
      drawCharacter(frame, variant, g, i);
      ctx.drawImage(frame, i * 32, row * 48);
    }
  });
  return canvas;
}

const portraits = new Map<AvatarVariant, string>();
export function portrait(variant: AvatarVariant) {
  let url = portraits.get(variant);
  if (!url) {
    const canvas = bitmap(48, 48);
    const frame = bitmap(32, 48);
    const art = pixel(canvas);
    const [, accent, glow] = trims[variant];
    art.rect(0, 0, 48, 48, '#272139');
    art.rect(2, 2, 44, 44, '#403752');
    art.rect(4, 4, 40, 40, '#514563');
    art.line([[4, 33], [15, 44], [34, 44], [43, 35]], accent);
    star(art, 6, 10, glow); star(art, 41, 26, glow);
    drawCharacter(frame, variant, 'scan', 0);
    art.ctx.drawImage(frame, 1, 0, 30, 29, 1, 2, 46, 46);
    url = canvas.toDataURL();
    portraits.set(variant, url);
  }
  return url;
}
