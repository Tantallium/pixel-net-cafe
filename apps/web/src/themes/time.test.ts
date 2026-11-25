import { describe, expect, it } from 'vitest';
import { beijingTimeValue, easeInOutCubic, mix, mixColor, themeTokens } from './time';

const at = (time: string) => beijingTimeValue(new Date('2026-11-23T' + time + '+08:00'));

function relativeLuminance(hex: string) {
  const [red, green, blue] = [1, 3, 5].map((start) => {
    const channel = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
  });
  return .2126 * red + .7152 * green + .0722 * blue;
}

function contrast(foreground: string, background: string) {
  const a = relativeLuminance(foreground);
  const b = relativeLuminance(background);
  return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
}

describe('昼夜光照', () => {
  it('按北京时间越过晨光、白天、黄昏与夜晚', () => {
    expect(['05:59:59', '06:00:00', '06:30:00', '07:00:00', '16:30:00', '18:00:00', '19:30:00', '23:58:00'].map(at))
      .toEqual([1, 1, .5, 0, 0, .5, 1, 1]);
    expect(beijingTimeValue(new Date('2026-11-23T10:00:00Z'))).toBe(.5);
  });
  it('在三组锚点之间按通道插值并钳住越界', () => {
    expect(mix(10, 20, 60, .25)).toBe(15);
    expect(mix(10, 20, 60, .75)).toBe(40);
    expect(mix(10, 20, 60, 1.5)).toBe(60);
    expect(mixColor(0xff0000, 0x0000ff, 0x00ff00, .25)).toBe(0x800080);
    expect([0, .5, 1].map(easeInOutCubic)).toEqual([0, .5, 1]);
    expect(easeInOutCubic(.25)).toBeCloseTo(1 - easeInOutCubic(.75));
  });
});

describe('外框配色', () => {
  it('在 .35 同时切换底色与文字，并在 .5 后渐变至夜晚', () => {
    const day = themeTokens(0);
    const dusk = themeTokens(.5);
    expect(themeTokens(.25)).toEqual(day);
    expect(themeTokens(.349999)).toEqual(day);
    expect(themeTokens(.35)).toEqual(dusk);
    expect(themeTokens(.4)).toEqual(dusk);
    expect([0, .5, .75, 1].map((t) => themeTokens(t)['--bar']))
      .toEqual(['#f6f3ec', '#1e1b24', '#161722', '#0e131f']);
  });

  it.each([0, .1, .2, .25, .3, .34, .35, .4, .5, .75, 1])('在 t = %s 保持文字对比度', (t) => {
    const tokens = themeTokens(t);
    for (const surface of ['--bar', '--panel', '--card']) {
      expect(contrast(tokens['--ink'], tokens[surface]), `--ink / ${surface}`).toBeGreaterThanOrEqual(7);
    }
    expect(contrast(tokens['--muted'], tokens['--card'])).toBeGreaterThanOrEqual(4.5);
  });
});
