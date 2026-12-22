import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NEON_THEME } from '../theme';
import { BackgroundView, pieceOutline } from './background';
import { FLOATING_PIECES, floatingBaseSize, spriteCells } from './backgroundMotion';
import { heatColor } from './heatColor';

type Operation = [string, ...unknown[]];

function recordingContext() {
  const operations: Operation[] = [];
  const state: Record<string, unknown> = { globalAlpha: 1, imageSmoothingEnabled: false };
  const stack: Record<string, unknown>[] = [];
  const methods = new Map<string, (...args: unknown[]) => unknown>();
  const context = new Proxy(state, {
    get: (target, property: string) => {
      if (property in target) return target[property];
      if (!methods.has(property)) {
        methods.set(property, (...args: unknown[]) => {
          operations.push([property, ...args]);
          if (property === 'save') stack.push({ ...state });
          if (property === 'restore') Object.assign(state, stack.pop());
          if (property.startsWith('create')) {
            return { addColorStop: (...stops: unknown[]) => operations.push(['addColorStop', ...stops]) };
          }
        });
      }
      return methods.get(property);
    },
    set: (target, property: string, value: unknown) => {
      operations.push([property, property === 'fillStyle' && typeof value !== 'string' ? 'gradient' : value]);
      target[property] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { context, operations };
}

describe('cached background', () => {
  let canvases: HTMLCanvasElement[];
  let contexts: ReturnType<typeof recordingContext>[];

  beforeEach(() => {
    canvases = [];
    contexts = [];
    vi.stubGlobal('document', {
      createElement: () => {
        const recording = recordingContext();
        contexts.push(recording);
        const canvas = { width: 0, height: 0, getContext: () => recording.context } as unknown as HTMLCanvasElement;
        canvases.push(canvas);
        return canvas;
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('bakes deterministically without consuming gameplay randomness', () => {
    const random = vi.spyOn(Math, 'random');
    const first = new BackgroundView();
    const second = new BackgroundView();
    first.configure(390, 844, NEON_THEME);
    second.configure(390, 844, NEON_THEME);
    for (let index = 0; index < 8; index++) {
      expect(contexts[index]!.operations).toEqual(contexts[index + 8]!.operations);
    }
    expect(random).not.toHaveBeenCalled();
    first.dispose();
    second.dispose();
  });

  it('reuses the scene for equivalent sizes and palette values', () => {
    const background = new BackgroundView();
    background.configure(390, 844, NEON_THEME);
    const baked = contexts[0]!.operations.length;
    background.configure(390.8, 844.4, { ...NEON_THEME });
    const target = recordingContext();
    background.render(target.context, 1, false);
    background.render(target.context, 30, false);
    expect(contexts[0]!.operations).toHaveLength(baked);
    expect(canvases).toHaveLength(8);
    background.dispose();
  });

  it('rebakes for size or palette changes, reusing the same bounded buffers', () => {
    const background = new BackgroundView();
    background.configure(390, 844, NEON_THEME);
    const baked = contexts[0]!.operations.length;
    const spriteBaked = contexts[1]!.operations.length;
    background.configure(844, 390, NEON_THEME);
    expect(contexts[0]!.operations.length).toBeGreaterThan(baked);
    expect(contexts[1]!.operations).toHaveLength(spriteBaked);
    const resized = contexts[0]!.operations.length;
    background.configure(844, 390, { ...NEON_THEME, background: '#000000' });
    expect(contexts[0]!.operations.length).toBeGreaterThan(resized);
    expect(canvases).toHaveLength(8);
    background.dispose();
  });

  it.each([[390, 844], [1440, 900], [7680, 4320], [0, 0]])(
    'caps raster memory and never supersamples a %s x %s CSS background',
    (width, height) => {
      const background = new BackgroundView();
      background.configure(width, height, NEON_THEME);
      const canvas = canvases[0]!;
      expect(canvases.reduce((pixels, item) => pixels + item.width * item.height, 0)).toBeLessThanOrEqual(2_000_000);
      expect(canvas.width).toBeLessThanOrEqual(Math.max(1, width));
      expect(canvas.height).toBeLessThanOrEqual(Math.max(1, height));
      expect(canvas.width * canvas.height).toBeGreaterThan(0);
      background.dispose();
    },
  );

  it('only blits the backdrop and six small cached pieces without rebuilding glow or grain', () => {
    const background = new BackgroundView();
    background.configure(1440, 900, NEON_THEME);
    const { context, operations } = recordingContext();
    background.render(context, 2, false);
    expect(operations.filter(([name]) => name === 'drawImage')).toHaveLength(7);
    expect(operations.filter(([name]) => name === 'drawImage').every(op => op.length === 6)).toBe(true);
    expect(canvases.slice(1, 8).every(canvas => canvas.width === 200 && canvas.height === 200)).toBe(true);
    expect(operations.filter(([name]) => /lineTo|stroke|fill|beginPath/.test(name))).toHaveLength(0);
    expect(operations.some(([name]) => /Gradient|shadowBlur|filter|fillRect|getImageData/.test(name))).toBe(false);
    expect(operations[0]).toEqual(['save']);
    expect(operations.at(-1)).toEqual(['restore']);
    expect(context.globalAlpha).toBe(1);
    expect(context.imageSmoothingEnabled).toBe(false);
    expect(canvases).toHaveLength(8);
    background.dispose();
  });

  it('animates normally but stays identical across time with reduced motion', () => {
    const background = new BackgroundView();
    background.configure(390, 844, NEON_THEME);
    const first = recordingContext();
    const second = recordingContext();
    background.render(first.context, 1, false);
    background.render(second.context, 3, false);
    expect(first.operations).not.toEqual(second.operations);
    first.operations.length = 0;
    second.operations.length = 0;
    background.render(first.context, 1, true);
    background.render(second.context, 100, true);
    expect(first.operations).toEqual(second.operations);
    background.dispose();
  });

  it('clips floating sprites out of wells after drawing the dark backdrop', () => {
    const background = new BackgroundView();
    background.configure(390, 844, NEON_THEME);
    const { context, operations } = recordingContext();
    background.render(context, 2, false, [{ x: 30, y: 120, width: 330, height: 660 }]);
    expect(operations.filter(([name]) => name === 'rect')).toEqual([
      ['rect', 0, 0, 390, 844], ['rect', 30, 120, 330, 660],
    ]);
    const clip = operations.findIndex(([name]) => name === 'clip');
    expect(operations[clip]).toEqual(['clip', 'evenodd']);
    expect(operations.findIndex(([name]) => name === 'drawImage')).toBeLessThan(clip);
    expect(operations.slice(clip + 1).filter(([name]) => name === 'drawImage')).toHaveLength(6);
    expect(operations.at(-1)).toEqual(['restore']);
    background.dispose();
  });

  it('moves visibly within two seconds on a phone-sized viewport', () => {
    const background = new BackgroundView();
    background.configure(390, 844, NEON_THEME);
    const start = recordingContext();
    const later = recordingContext();
    background.render(start.context, 0, false);
    for (let frame = 1; frame < 120; frame++) background.render(recordingContext().context, frame / 60, false);
    background.render(later.context, 2, false);
    const initialPosition = start.operations.find(([name]) => name === 'translate')!;
    const laterPosition = later.operations.find(([name]) => name === 'translate')!;
    expect(Number(initialPosition[2]) - Number(laterPosition[2])).toBeGreaterThan(20);
    background.dispose();
  });

  it('caps catch-up after a long gap instead of jumping ahead', () => {
    const background = new BackgroundView();
    background.configure(390, 844, NEON_THEME);
    const start = recordingContext();
    const later = recordingContext();
    background.render(start.context, 0, false);
    background.render(later.context, 600, false);
    const initialPosition = start.operations.find(([name]) => name === 'translate')!;
    const laterPosition = later.operations.find(([name]) => name === 'translate')!;
    const moved = Number(initialPosition[2]) - Number(laterPosition[2]);
    expect(moved).toBeGreaterThan(0);
    expect(moved).toBeLessThan(10);
    background.dispose();
  });

  it('resumes from where it stopped after reduced motion or hidden pieces, without catching up', () => {
    const background = new BackgroundView();
    background.configure(390, 844, NEON_THEME);
    for (let frame = 0; frame <= 60; frame++) background.render(recordingContext().context, frame / 60, false);
    const paused = recordingContext();
    background.render(paused.context, 1, false);
    background.render(recordingContext().context, 30, true);
    background.render(recordingContext().context, 90, false, [], false);
    const resumed = recordingContext();
    background.render(resumed.context, 90, false);
    expect(resumed.operations.filter(([name]) => name === 'translate' || name === 'rotate'))
      .toEqual(paused.operations.filter(([name]) => name === 'translate' || name === 'rotate'));
    background.dispose();
  });

  it('follows the original drifting path with collisions off', () => {
    const background = new BackgroundView();
    background.configure(390, 844, NEON_THEME);
    const target = recordingContext();
    for (let frame = 0; frame <= 600; frame++) {
      target.operations.length = 0;
      const time = frame / 60;
      background.render(target.context, time, false, [], true, false);
      if (frame % 120 !== 0) continue;
      const drawn = target.operations.filter(([name]) => name === 'translate').map(([, x, y]) => [x, y]);
      const angles = target.operations.filter(([name]) => name === 'rotate').map(([, angle]) => angle);
      const expected = FLOATING_PIECES.map((piece) => {
        const size = floatingBaseSize(390) * piece.scale;
        const span = 844 + size * 2;
        return {
          x: 390 * piece.x + Math.sin(time * 0.22 + piece.tile) * 390 * 0.045,
          y: ((piece.y * 844 + size - time * 844 * piece.speed) % span + span) % span - size,
          angle: piece.angle + Math.sin(time * 0.18 + piece.tile) * 0.12,
          reach: size * 0.72,
        };
      }).filter(({ x, y, reach }) => x + reach >= 0 && x - reach <= 390 && y + reach >= 0 && y - reach <= 844);
      expect(drawn).toHaveLength(expected.length);
      expected.forEach((piece, index) => {
        expect(Number(drawn[index]![0])).toBeCloseTo(piece.x, 6);
        expect(Number(drawn[index]![1])).toBeCloseTo(piece.y, 6);
        expect(Number(angles[index])).toBeCloseTo(piece.angle, 6);
      });
    }
    background.dispose();
  });

  it('keeps the current motion when only the palette changes', () => {
    const background = new BackgroundView();
    background.configure(390, 844, NEON_THEME);
    for (let frame = 0; frame <= 120; frame++) background.render(recordingContext().context, frame / 60, false);
    const before = recordingContext();
    background.render(before.context, 2, false);
    background.configure(390, 844, { ...NEON_THEME, background: '#000000' });
    const after = recordingContext();
    background.render(after.context, 2, false);
    expect(after.operations.filter(([name]) => name === 'translate' || name === 'rotate'))
      .toEqual(before.operations.filter(([name]) => name === 'translate' || name === 'rotate'));
    background.dispose();
  });

  it('keeps the dark backdrop static while the large pieces animate', () => {
    const background = new BackgroundView();
    background.configure(390, 844, NEON_THEME);
    const start = recordingContext();
    const later = recordingContext();
    background.render(start.context, 0, false);
    background.render(later.context, 2, false);
    const initialImage = start.operations.find(([name]) => name === 'drawImage')!;
    const laterImage = later.operations.find(([name]) => name === 'drawImage')!;
    expect(initialImage).toEqual(['drawImage', canvases[0], 0, 0, 390, 844]);
    expect(laterImage).toEqual(initialImage);
    expect(later.operations.filter(([name]) => name === 'translate' || name === 'rotate'))
      .not.toEqual(start.operations.filter(([name]) => name === 'translate' || name === 'rotate'));
    expect(later.operations.filter(([name]) => name === 'drawImage')).toHaveLength(7);
    background.dispose();
  });

  it('draws only the static backdrop, identically over time, when pieces are hidden', () => {
    const background = new BackgroundView();
    background.configure(390, 844, NEON_THEME);
    const first = recordingContext();
    const later = recordingContext();
    background.render(first.context, 0, false, [{ x: 30, y: 120, width: 330, height: 660 }], false);
    background.render(later.context, 20, false, [{ x: 30, y: 120, width: 330, height: 660 }], false);
    expect(first.operations.filter(([name]) => name === 'drawImage')).toEqual([
      ['drawImage', canvases[0], 0, 0, 390, 844],
    ]);
    expect(first.operations.some(([name]) => /translate|rotate|clip/.test(name))).toBe(false);
    expect(later.operations).toEqual(first.operations);
    expect(first.operations.at(-1)).toEqual(['restore']);
    expect(first.context.imageSmoothingEnabled).toBe(false);
    background.dispose();
  });

  it('releases pixel storage on disposal and can be configured again', () => {
    const background = new BackgroundView();
    background.configure(390, 844, NEON_THEME);
    background.dispose();
    background.dispose();
    expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true);
    expect(() => background.render(recordingContext().context, 0, false)).toThrow('configured');
    background.configure(390, 844, NEON_THEME);
    expect(canvases).toHaveLength(16);
    expect(() => background.render(recordingContext().context, 0, false)).not.toThrow();
    background.dispose();
  });

  it('keeps the static opaque backdrop covering the viewport as pieces drift', () => {
    const background = new BackgroundView();
    background.configure(390, 844, NEON_THEME);
    const target = recordingContext();
    for (let time = 0; time <= 150; time++) {
      target.operations.length = 0;
      background.render(target.context, time, false);
      const image = target.operations.find(([name]) => name === 'drawImage')!;
      const [, , x, y, width, height] = image as [string, HTMLCanvasElement, number, number, number, number];
      expect(x).toBeLessThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(0);
      expect(x + width).toBeGreaterThanOrEqual(390);
      expect(y + height).toBeGreaterThanOrEqual(844);
    }
    background.dispose();
  });

  it('surfaces context creation failures', () => {
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }) });
    expect(() => new BackgroundView().configure(390, 844, NEON_THEME)).toThrow('background drawing context');
  });

  describe('streak heat', () => {
    const positions = (operations: Operation[]) => operations.filter(([name]) => name === 'translate' || name === 'rotate');

    function drift(heat: number, reducedMotion = false) {
      const background = new BackgroundView();
      background.configure(390, 844, NEON_THEME);
      for (let frame = 0; frame < 120; frame++) background.render(recordingContext().context, frame / 60, reducedMotion, [], true, true, heat);
      const last = recordingContext();
      background.render(last.context, 2, reducedMotion, [], true, true, heat);
      background.dispose();
      return last.operations;
    }

    it('leaves the ordinary path and draw calls untouched while cold', () => {
      const cold = drift(0);
      const background = new BackgroundView();
      background.configure(390, 844, NEON_THEME);
      for (let frame = 0; frame < 120; frame++) background.render(recordingContext().context, frame / 60, false);
      const ordinary = recordingContext();
      background.render(ordinary.context, 2, false);
      background.dispose();
      // Each view bakes its own sprite canvases, so compare everything but their identity.
      const plain = (operations: Operation[]) => operations.map((operation) =>
        operation.map((value) => typeof value === 'object' && value !== null ? 'canvas' : value));
      expect(plain(cold)).toEqual(plain(ordinary.operations));
    });

    it('quickens, brightens and tints the pieces as heat rises', () => {
      const cold = drift(0);
      const hot = drift(1);
      const travel = (operations: Operation[]) => -Number(operations.find(([name]) => name === 'translate')![2]);
      expect(travel(hot)).toBeGreaterThan(travel(cold));
      expect(hot).toContainEqual(['globalAlpha', 1]);
      const tint = hot.findIndex(([name]) => name === 'fillRect');
      expect(tint).toBeGreaterThan(hot.findLastIndex(([name]) => name === 'drawImage'));
      expect(hot).toContainEqual(['fillRect', 0, 0, 390, 844]);
    });

    it('keeps reduced motion still, tinting without speeding up', () => {
      const cold = drift(0, true);
      const hot = drift(1, true);
      expect(positions(hot)).toEqual(positions(cold));
      expect(hot.some(([name]) => name === 'fillRect')).toBe(true);
    });

    it('rims each hot piece in the heat colour, clipped out of its own blocks, without shadowBlur', () => {
      const hot = drift(1);
      const pieces = hot.filter(([name]) => name === 'drawImage').length - 1;
      expect(pieces).toBeGreaterThan(0);
      expect(hot.filter((operation) => operation[0] === 'clip' && operation[1] === 'evenodd')).toHaveLength(pieces);
      expect(hot.filter(([name]) => name === 'fill')).toHaveLength(pieces * 3);
      expect(hot.filter(([name]) => name === 'roundRect')).toHaveLength(0);
      expect(hot).toContainEqual(['fillStyle', heatColor(1)]);
      expect(hot.some(([name]) => /shadowBlur|filter|Gradient/.test(name))).toBe(false);
      const firstClip = hot.findIndex(([name]) => name === 'clip');
      expect(hot.slice(0, firstClip).some(([name]) => name === 'rotate')).toBe(true);
      expect(hot.findIndex(([name], index) => index > firstClip && name === 'drawImage'))
        .toBeGreaterThan(hot.findIndex(([name], index) => index > firstClip && name === 'fill'));
    });

    it('traces each piece outline with small, squarish corners', () => {
      const shape = (type: 'I' | 'O' | 'T' | 'L' | 'S') => pieceOutline(spriteCells(type));
      const count = (type: 'I' | 'O' | 'T' | 'L' | 'S') => [shape(type).filter((c) => c.convex).length, shape(type).filter((c) => !c.convex).length];
      expect(count('I')).toEqual([4, 0]);
      expect(count('O')).toEqual([4, 0]);
      expect(count('T')).toEqual([6, 2]);
      expect(count('L')).toEqual([5, 1]);
      expect(count('S')).toEqual([6, 2]);
      const hot = drift(1);
      const radii = new Set(hot.filter(([name]) => name === 'arcTo').map((operation) => operation[5]));
      expect([...radii].sort((a, b) => Number(a) - Number(b))).toEqual([2, 4]);
    });

    it('fades the rim in from nothing, so barely warm pieces stay plain', () => {
      expect(drift(0.1).some(([name]) => name === 'clip' || name === 'arcTo')).toBe(false);
      const rim = (operations: Operation[]) => {
        const clip = operations.findIndex(([name]) => name === 'clip');
        return Number(operations.slice(clip).find(([name]) => name === 'globalAlpha')![1]);
      };
      expect(rim(drift(0.15))).toBeGreaterThan(0);
      expect(rim(drift(0.5))).toBeGreaterThan(rim(drift(0.15)) * 4);
    });

    it('keeps a steady rim under reduced motion and pulses it otherwise', () => {
      const rims = (reducedMotion: boolean) => [1, 1.3, 1.6, 1.9].map((time) => {
        const background = new BackgroundView();
        background.configure(390, 844, NEON_THEME);
        const { context, operations } = recordingContext();
        background.render(context, time, reducedMotion, [], true, true, 1);
        background.dispose();
        const clip = operations.findIndex(([name]) => name === 'clip');
        return Number(operations.slice(clip).find(([name]) => name === 'globalAlpha')![1]);
      });
      expect(new Set(rims(true)).size).toBe(1);
      expect(new Set(rims(false)).size).toBeGreaterThan(1);
    });

    it('draws the rims inside the playfield clip, so they never cover a well', () => {
      const background = new BackgroundView();
      background.configure(390, 844, NEON_THEME);
      const { context, operations } = recordingContext();
      background.render(context, 2, false, [{ x: 30, y: 120, width: 330, height: 660 }], true, true, 1);
      background.dispose();
      const clips = operations.flatMap(([name], index) => name === 'clip' ? [index] : []);
      expect(operations[clips[0]! - 1]).toEqual(['rect', 30, 120, 330, 660]);
      expect(operations.slice(0, clips[0]).some(([name]) => name === 'roundRect')).toBe(false);
      expect(clips.length).toBeGreaterThan(1);
    });

    it('changes nothing when the floating pieces are hidden', () => {
      const background = new BackgroundView();
      background.configure(390, 844, NEON_THEME);
      const { context, operations } = recordingContext();
      background.render(context, 1, false, [], false, true, 1);
      expect(operations.filter(([name]) => name === 'drawImage')).toHaveLength(1);
      expect(operations.some(([name]) => name === 'fillRect')).toBe(false);
      background.dispose();
    });
  });
});
