import { useEffect } from 'react';
import { useUiStore, type ThemeMode } from '../stores/ui';

export const themeLabels = { day: '白天', dusk: '黄昏', night: '夜晚', auto: '自动' };
const targets = { day: 0, dusk: .5, night: 1 };
const bj = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function beijingTimeValue(date = new Date()) {
  const [h, m, s] = bj.format(date).split(':').map(Number);
  const hour = h + m / 60 + s / 3600;
  if (hour < 6 || hour >= 19.5) return 1;
  if (hour < 7) return 7 - hour;
  return Math.max(0, (hour - 16.5) / 3);
}

export const easeInOutCubic = (t: number) => t < .5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
export function mix(a: number, b: number, c: number, t: number) {
  const n = Math.min(1, Math.max(0, t)) * 2;
  return n < 1 ? a + (b - a) * n : b + (c - b) * (n - 1);
}

export function mixColor(a: number, b: number, c: number, t: number) {
  return [16, 8, 0].reduce((rgb, shift) =>
    rgb | (Math.round(mix(a >> shift & 255, b >> shift & 255, c >> shift & 255, t)) << shift), 0);
}
export const hexColor = (value: number) => '#' + value.toString(16).padStart(6, '0');

const colors = {
  bar: [0xf6f3ec, 0x1e1b24, 0x0e131f],
  panel: [0xfaf8f3, 0x251f29, 0x111925],
  card: [0xffffff, 0x2e2631, 0x172232],
  line: [0xe4ded3, 0x674a42, 0x303f50],
  stage: [0xeae3d6, 0x1b1822, 0x0b101b],
  'stage-hi': [0xf3ebdc, 0x312333, 0x172034],
  'stage-edge': [0xe4dbcb, 0x17131d, 0x090e18],
  'stage-dot': [0xb59c7e, 0xb597a6, 0x8390a3],
  'scene-shade': [0x76513f, 0x150f1b, 0x070811],
  subtle: [0xf0ebe0, 0x392d34, 0x1b2b3c],
} satisfies Record<string, [number, number, number]>;

const ink = {
  ink: [0x1e2430, 0xf9eee6, 0xeaf3fa],
  muted: [0x595a63, 0xd5bfb7, 0xafc6d7],
  teal: [0x126453, 0x8be6ca, 0x7deddd],
  warn: [0x834407, 0xffc176, 0xffca85],
  danger: [0x9e342e, 0xffafa1, 0xffa9a5],
  'on-accent': [0xffffff, 0x172322, 0x101c26],
} satisfies Record<string, [number, number, number]>;

export function themeTokens(t: number) {
  // Switch the shell's foreground and surfaces together at the light/dark boundary.
  const uiTime = t < .35 ? 0 : Math.max(.5, t);
  return Object.fromEntries(
    Object.entries({ ...colors, ...ink }).map(([key, c]) => ['--' + key, hexColor(mixColor(...c, uiTime))]),
  );
}

function target(mode: ThemeMode) {
  return mode === 'auto' ? beijingTimeValue() : targets[mode];
}

export function useThemeEngine() {
  useEffect(() => {
    let frame = 0;
    const paint = (value: number) => {
      for (const [key, color] of Object.entries(themeTokens(value))) {
        document.documentElement.style.setProperty(key, color);
      }
      useUiStore.setState({ timeValue: value });
    };
    const animate = (mode: ThemeMode, duration: number) => {
      cancelAnimationFrame(frame);
      const from = useUiStore.getState().timeValue;
      const to = target(mode);
      const start = performance.now();
      if (Math.abs(to - from) < .0001) return;
      const tick = (now: number) => {
        const t = Math.min(1, (now - start) / duration);
        paint(from + (to - from) * easeInOutCubic(t));
        if (t < 1) frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    };
    paint(target(useUiStore.getState().themeMode));
    const unsubscribe = useUiStore.subscribe((s, prev) => {
      if (s.themeMode !== prev.themeMode) animate(s.themeMode, 1200);
    });
    const timer = window.setInterval(() => {
      if (useUiStore.getState().themeMode === 'auto') animate('auto', 1000);
    }, 60_000);
    return () => { unsubscribe(); clearInterval(timer); cancelAnimationFrame(frame); };
  }, []);
}
