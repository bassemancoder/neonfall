import { describe, expect, it, vi } from 'vitest';
import type { RaceFrame } from '../race';
import { NEON_THEME } from '../theme';
import { MAX_FALLING_NAMES, RaceView } from './raceView';

function contextStub(overrides: Record<string, unknown> = {}): CanvasRenderingContext2D {
  const stub: unknown = new Proxy(function noop() {}, {
    get: (_target, property) => property in overrides ? overrides[property as string]
      : property === Symbol.toPrimitive ? () => 0 : stub,
    set: () => true,
    apply: () => stub,
  });
  return stub as CanvasRenderingContext2D;
}

const SIDE = { x: 8, y: 100, width: 500, height: 600 };
const OPTIONS = { falling: true, reducedMotion: false };
const IDLE: RaceFrame = { passed: [] };

function passed(...names: string[]): RaceFrame {
  return { passed: names.map((name) => ({ key: name, name, best: false })) };
}

function positions(view: RaceView): number[] {
  const points: number[] = [];
  view.draw(contextStub({ translate: (x: number, y: number) => points.push(x, y) }), NEON_THEME);
  return points;
}

describe('RaceView', () => {
  it('drops a passed name at the top of the margin, close beside the well, and lets it fall', () => {
    const view = new RaceView();
    view.update(passed('Nova'), SIDE, 0, OPTIONS);
    const [x, y] = positions(view);
    expect(x).toBeGreaterThan(SIDE.x + SIDE.width / 2);
    expect(x).toBeLessThan(SIDE.x + SIDE.width);
    expect(y).toBe(SIDE.y + 12);
    view.update(IDLE, SIDE, 0.5, OPTIONS);
    expect(positions(view)[1]).toBeGreaterThan(y!);
  });

  it('draws the names it holds, capped, staggered and expiring', () => {
    const view = new RaceView();
    const names = Array.from({ length: MAX_FALLING_NAMES + 3 }, (_, index) => `P${index}`);
    view.update(passed(...names), SIDE, 1 / 60, OPTIONS);
    expect(view.fallingCount).toBe(MAX_FALLING_NAMES);
    const drawn = () => {
      const text = vi.fn();
      view.draw(contextStub({ fillText: text }), NEON_THEME);
      return text.mock.calls.map(([value]) => value);
    };
    expect(drawn()).toEqual([]);
    view.update(IDLE, SIDE, 0.9, OPTIONS);
    expect(drawn()).toEqual(['P3']);
    view.update(IDLE, SIDE, 0.3, OPTIONS);
    expect(drawn()).toEqual(['P3', 'P4']);
    for (let i = 0; i < 400; i++) view.update(IDLE, SIDE, 1 / 60, OPTIONS);
    expect(view.fallingCount).toBe(0);
  });

  it('never overprints names passed together, even when they do not fall', () => {
    for (const options of [OPTIONS, { ...OPTIONS, reducedMotion: true }]) {
      const view = new RaceView();
      view.update(passed('Alpha', 'Bravo', 'Charlie'), SIDE, 0, options);
      view.update(IDLE, SIDE, 0.7, options);
      const points = positions(view);
      const pairs = [0, 2, 4].map((index) => `${points[index]},${points[index + 1]}`);
      expect(pairs).toHaveLength(3);
      expect(new Set(pairs).size).toBe(3);
    }
  });

  it('fades names in place without falling under reduced motion or without background animation', () => {
    for (const options of [{ ...OPTIONS, reducedMotion: true }, { ...OPTIONS, falling: false }]) {
      const view = new RaceView();
      view.update(passed('Charlie'), SIDE, 1 / 60, options);
      const start = positions(view);
      view.update(IDLE, SIDE, 0.5, options);
      expect(positions(view)).toEqual(start);
      view.update(IDLE, SIDE, 0.6, options);
      expect(view.fallingCount).toBe(0);
    }
  });

  it('draws nothing and sets no font while no name is falling', () => {
    const font = vi.fn();
    const ctx = new Proxy(contextStub(), {
      set(_target, property) {
        if (property === 'font') font();
        return true;
      },
    });
    new RaceView().draw(ctx, NEON_THEME);
    expect(font).not.toHaveBeenCalled();
  });

  it('forgets everything on reset', () => {
    const view = new RaceView();
    view.update(passed('Charlie'), SIDE, 1 / 60, OPTIONS);
    view.reset();
    expect(view.fallingCount).toBe(0);
  });
});
