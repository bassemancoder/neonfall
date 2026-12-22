import { describe, expect, it } from 'vitest';
import { withAlpha } from './glowSprites';
import { heatBreathe, heatColor, heatGlow } from './heatColor';

describe('heatColor', () => {
  it('runs from cyan through magenta to gold as #rrggbb', () => {
    expect(heatColor(0)).toBe('#00f0ff');
    expect(heatColor(0.5)).toBe('#ff2bd6');
    expect(heatColor(1)).toBe('#ffc428');
    for (let step = 0; step <= 20; step++) expect(heatColor(step / 20)).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('clamps out-of-range heat and returns the same cached string', () => {
    expect(heatColor(-1)).toBe(heatColor(0));
    expect(heatColor(4)).toBe(heatColor(1));
    expect(heatColor(0.42)).toBe(heatColor(0.42));
  });

  it('stays parseable by withAlpha, whose invalid output once froze the frame loop', () => {
    for (let step = 0; step <= 16; step++) {
      expect(withAlpha(heatColor(step / 16), 0.5)).toMatch(/^rgba\(\d+, \d+, \d+, 0\.5\)$/);
    }
  });
});

describe('heatGlow', () => {
  it('stays off up to heat 0.1, then eases in without a jump', () => {
    expect(heatGlow(0)).toBe(0);
    expect(heatGlow(0.1)).toBe(0);
    expect(heatGlow(0.1001)).toBeLessThan(0.001);
    let previous = 0;
    for (let step = 1; step <= 100; step++) {
      const glow = heatGlow(0.1 + step * 0.009);
      expect(glow).toBeGreaterThanOrEqual(previous);
      expect(glow - previous).toBeLessThan(0.07);
      previous = glow;
    }
  });

  it('reaches full strength only when hot', () => {
    expect(heatGlow(0.35)).toBeCloseTo(0.6125, 4);
    expect(heatGlow(0.6)).toBeCloseTo(0.8, 4);
    expect(heatGlow(0.87)).toBe(1);
    expect(heatGlow(1)).toBe(1);
  });
});

describe('heatBreathe', () => {
  it('holds steady below hot and under reduced motion', () => {
    for (const phase of [0, 0.3, 1.7, 5]) {
      expect(heatBreathe(0.59, phase, false)).toBe(1);
      expect(heatBreathe(1, phase, true)).toBe(1);
    }
  });

  it('pulses between 0.5 and 1, faster when on fire', () => {
    const samples = (heat: number) => Array.from({ length: 200 }, (_, index) => heatBreathe(heat, index / 50, false));
    for (const heat of [0.6, 0.9]) {
      const values = samples(heat);
      expect(Math.min(...values)).toBeGreaterThanOrEqual(0.5);
      expect(Math.max(...values)).toBeLessThanOrEqual(1);
      expect(Math.max(...values) - Math.min(...values)).toBeGreaterThan(0.45);
    }
    expect(heatBreathe(0.9, 0.2, false)).toBeCloseTo(0.75 + 0.25 * Math.sin(1.4), 6);
    expect(heatBreathe(0.7, 0.2, false)).toBeCloseTo(0.75 + 0.25 * Math.sin(0.8), 6);
  });
});
