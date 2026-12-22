import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMatch, soloMatchConfig } from '@neonfall/core/game';
import { computeMatchLayout } from '../layout';
import { NEON_THEME } from '../theme';
import { BoardView } from './BoardView';

function recordingContext() {
  const operations: { name: string; args: unknown[] }[] = [];
  const methods = new Map<string, (...args: unknown[]) => unknown>();
  const context = new Proxy({}, {
    get: (_target, name: string) => {
      if (!methods.has(name)) {
        methods.set(name, (...args: unknown[]) => {
          operations.push({ name, args });
          if (name === 'measureText') return { width: 0 };
          if (name.includes('Gradient')) return { addColorStop: () => {} };
        });
      }
      return methods.get(name);
    },
    set: (_target, name: string, value: unknown) => {
      operations.push({ name, args: [value] });
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { context, operations };
}

describe('well separation', () => {
  let contexts: ReturnType<typeof recordingContext>[];

  beforeEach(() => {
    contexts = [];
    vi.stubGlobal('document', {
      createElement: () => {
        const recording = recordingContext();
        contexts.push(recording);
        return { width: 0, height: 0, getContext: () => recording.context };
      },
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each([false, true])('draws a stable nearly opaque backing with pulse=%s', (pulse) => {
    const snapshot = createMatch(soloMatchConfig({ gameMode: 'marathon', seed: 1 })).snapshot().boards[0]!;
    const layout = computeMatchLayout(390, 844, [{ dimensions: snapshot.dimensions, pilotCount: 1 }]).boards[0]!;
    const view = new BoardView(layout, NEON_THEME, 2);
    const allocated = contexts.length;
    const target = recordingContext();
    view.render(target.context, {
      snapshot, fx: pulse ? [{ kind: 'pulse', strength: 1 }] : [], rank: null,
    }, 0, 0, false);

    const backing = target.operations.findIndex(op => op.name === 'fillStyle' && op.args[0] === NEON_THEME.wellFill);
    expect(NEON_THEME.wellFill).toBe('rgba(6, 2, 20, 0.96)');
    expect(backing).toBeGreaterThanOrEqual(0);
    expect(target.operations[backing + 1]).toEqual({
      name: 'fillRect', args: [layout.well.x, layout.well.y, layout.well.width, layout.well.height],
    });
    expect(contexts[0]!.operations.some(op => op.name === 'fillStyle' && op.args[0] === NEON_THEME.wellFill)).toBe(false);
    expect(target.operations.some(op => op.name === 'shadowBlur')).toBe(false);
    expect(contexts).toHaveLength(allocated);

    const additive = target.operations.findIndex(op => op.name === 'globalCompositeOperation' && op.args[0] === 'lighter');
    if (pulse) {
      expect(additive).toBeGreaterThan(backing);
      const masking = contexts[1]!.operations.filter(op => op.name === 'globalCompositeOperation' && op.args[0] === 'destination-in');
      expect(masking).toHaveLength(3);
      expect(contexts[1]!.operations.filter(op => op.name === 'drawImage')).toHaveLength(6);
    } else {
      expect(additive).toBe(-1);
    }
    view.dispose();
  });

  it('draws a rival board\'s heat as the outline only, without the wash or embers', () => {
    const snapshot = createMatch(soloMatchConfig({ gameMode: 'marathon', seed: 1 })).snapshot().boards[0]!;
    const layout = computeMatchLayout(390, 844, [{ dimensions: snapshot.dimensions, pilotCount: 1 }]).boards[0]!;
    const draw = (subtleHeat: boolean) => {
      const view = new BoardView(layout, NEON_THEME, 2);
      const target = recordingContext();
      for (let frame = 0; frame < 30; frame++) {
        view.render(target.context, { snapshot, fx: [], rank: null, heat: 0.9, ...(subtleHeat ? { subtleHeat } : {}) }, 0, 1 / 30, false);
      }
      view.dispose();
      return {
        lighter: target.operations.filter(op => op.name === 'globalCompositeOperation' && op.args[0] === 'lighter').length,
        gradients: target.operations.filter(op => op.name === 'createLinearGradient').length,
        strokes: target.operations.filter(op => op.name === 'stroke' || op.name === 'strokeRect').length,
      };
    };
    const full = draw(false);
    const subtle = draw(true);
    expect(full.lighter).toBeGreaterThan(0);
    expect(subtle.lighter).toBe(0);
    expect(subtle.gradients).toBeLessThan(full.gradients);
    expect(subtle.strokes).toBe(full.strokes);
  });
});
