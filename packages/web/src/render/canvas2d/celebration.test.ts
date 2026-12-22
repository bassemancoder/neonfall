import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardFrame } from '../Renderer';
import type { FxEvent } from '../fx';
import { Celebration } from './celebration';

const WIDTH = 1440;
const HEIGHT = 900;
const WELL = { x: 560, y: 100, width: 320, height: 700 };

function board(heat: number, fx: FxEvent[] = []): BoardFrame {
  return { snapshot: {} as BoardFrame['snapshot'], fx, rank: null, heat };
}

function recording() {
  const rects: number[][] = [];
  const ctx = {
    save() {}, restore() {}, globalCompositeOperation: '', globalAlpha: 1, fillStyle: '',
    fillRect: (...args: number[]) => rects.push(args),
  } as unknown as CanvasRenderingContext2D;
  return { ctx, rects };
}

describe('Celebration fireworks', () => {
  afterEach(() => vi.restoreAllMocks());

  it('launches more rockets for higher tiers, beside the well rather than over it', () => {
    const show = new Celebration();
    show.update(1 / 60, [board(0.4, [{ kind: 'streak', tier: 1 }])], [WELL], WIDTH, HEIGHT);
    expect(show.rocketCount).toBe(3);
    show.reset();
    show.update(1 / 60, [board(0.9, [{ kind: 'streak', tier: 3 }])], [WELL], WIDTH, HEIGHT);
    expect(show.rocketCount).toBe(7);
    const { ctx, rects } = recording();
    show.drawFireworks(ctx);
    for (const [x] of rects) expect(x! < WELL.x || x! > WELL.x + WELL.width).toBe(true);
  });

  it('bursts rockets into sparks that fade out and are removed', () => {
    const show = new Celebration();
    show.update(1 / 60, [board(0.9, [{ kind: 'streak', tier: 1 }])], [WELL], WIDTH, HEIGHT);
    for (let frame = 0; frame < 60; frame++) show.update(1 / 60, [board(0)], [WELL], WIDTH, HEIGHT);
    expect(show.rocketCount).toBe(0);
    expect(show.sparkCount).toBe(3 * 43);
    for (let frame = 0; frame < 4 * 20; frame++) show.update(0.05, [board(0)], [WELL], WIDTH, HEIGHT);
    expect(show.sparkCount).toBe(0);
  });

  it('launches on line clears and steadily once warm, faster as heat rises, and not while cold', () => {
    const clear: FxEvent = { kind: 'lineFlash', rows: [20], intensity: 1 };
    const show = new Celebration();
    show.update(1 / 60, [board(0.2, [clear])], [WELL], WIDTH, HEIGHT);
    expect(show.rocketCount).toBe(0);
    show.update(1 / 60, [board(0.4, [clear])], [WELL], WIDTH, HEIGHT);
    expect(show.rocketCount).toBe(1);

    const launches = (heat: number) => {
      const steady = new Celebration();
      let total = 0;
      let previous = 0;
      for (let frame = 0; frame < 600; frame++) {
        steady.update(1 / 60, [board(heat)], [WELL], WIDTH, HEIGHT);
        if (steady.rocketCount > previous) total += steady.rocketCount - previous;
        previous = steady.rocketCount;
      }
      return total;
    };
    expect(launches(0.25)).toBe(0);
    expect(launches(0.4)).toBeGreaterThan(0);
    expect(launches(1)).toBeGreaterThan(launches(0.4));
  });

  it('launches nothing for a rival board, even on fire', () => {
    const show = new Celebration();
    const rival = { ...board(1, [{ kind: 'streak', tier: 3 }, { kind: 'lineFlash', rows: [20], intensity: 1 }]), subtleHeat: true };
    for (let frame = 0; frame < 600; frame++) show.update(1 / 60, [rival], [WELL], WIDTH, HEIGHT);
    expect(show.rocketCount).toBe(0);
    expect(show.sparkCount).toBe(0);
  });

  it('caps rockets and sparks, halved by a reduced budget', () => {
    const fill = (budget: number) => {
      const show = new Celebration();
      show.budget = budget;
      let peakRockets = 0;
      let peakSparks = 0;
      for (let frame = 0; frame < 600; frame++) {
        show.update(1 / 60, [board(1, [{ kind: 'streak', tier: 3 }])], [WELL], WIDTH, HEIGHT);
        peakRockets = Math.max(peakRockets, show.rocketCount);
        peakSparks = Math.max(peakSparks, show.sparkCount);
      }
      return { peakRockets, peakSparks };
    };
    const full = fill(1);
    expect(full.peakRockets).toBe(16);
    expect(full.peakSparks).toBeLessThanOrEqual(1260);
    expect(full.peakSparks).toBeGreaterThan(1000);
    const half = fill(0.5);
    expect(half.peakRockets).toBe(8);
    expect(half.peakSparks).toBeLessThanOrEqual(630);
  });

  it('forgets everything on reset', () => {
    const show = new Celebration();
    show.update(1 / 60, [board(1, [{ kind: 'streak', tier: 3 }])], [WELL], WIDTH, HEIGHT);
    show.reset();
    expect(show.rocketCount).toBe(0);
    expect(show.sparkCount).toBe(0);
    const { ctx, rects } = recording();
    show.drawFireworks(ctx);
    expect(rects).toHaveLength(0);
  });
});
