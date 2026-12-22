import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { INPUT_ACTIONS, type InputAction } from './actions';
import { createBag, drawPiece } from './bag';
import { createGameMode } from './modes';
import { createRng, nextU32 } from './rng';
import type { BoardState } from './state';
import { soloState, soloTick } from './__tests__/support';

const MARATHON = createGameMode('marathon');
type Script = InputAction[][];

function simulate(seed: number, script: Script): BoardState {
  let state = soloState(MARATHON, seed);
  for (const actions of script) state = soloTick(state, actions).state;
  return state;
}

/** Everything an observer could notice, flattened so two runs can be compared exactly. */
function fingerprint(state: BoardState): string {
  const pilot = state.pilots[0];
  return [
    state.tick,
    state.status,
    state.endReason ?? '-',
    state.stats.score,
    state.stats.lines,
    state.stats.level,
    state.stats.piecesPlaced,
    state.stats.combo,
    state.stats.backToBack ? 'b2b' : '-',
    state.stats.attackSent,
    pilot?.hold ?? '-',
    pilot?.spawnDropRows,
    pilot?.ghostY,
    pilot?.active
      ? `${pilot.active.type}${pilot.active.rotation}@${pilot.active.x},${pilot.active.y}`
      : '-',
    pilot?.queue.join(''),
    state.bag.rng.seed,
    state.bag.queue.join(''),
    Array.from(state.grid.cells).join(''),
  ].join('|');
}

const arbAction = fc.constantFrom<InputAction>(...INPUT_ACTIONS);
const arbScript = fc.array(fc.array(arbAction, { maxLength: 2 }), {
  minLength: 120,
  maxLength: 400,
});

describe('seeded RNG', () => {
  it('reproduces the same stream from the same seed', () => {
    fc.assert(
      fc.property(fc.integer(), (seed) => {
        const a = createRng(seed);
        const b = createRng(seed);
        for (let i = 0; i < 50; i++) expect(nextU32(a)).toBe(nextU32(b));
      }),
      { numRuns: 20 },
    );
  });

  it('produces different streams for different seeds', () => {
    const a = createRng(1);
    const b = createRng(2);
    const streamA = Array.from({ length: 20 }, () => nextU32(a));
    const streamB = Array.from({ length: 20 }, () => nextU32(b));
    expect(streamA).not.toEqual(streamB);
  });
});

describe('determinism', () => {
  it('reproduces pending spawn credit, hold resets, descent and physical drop events tick by tick', () => {
    const script: Script = [
      [],
      ['moveLeft', 'rotateCw'],
      ['hold'],
      ['moveDown'],
      ['hardDrop'],
      ['hold', 'hardDrop'],
      ...Array.from({ length: 60 }, (): InputAction[] => []),
      ['hardDrop'],
    ];
    let first = soloState(MARATHON, 1);
    let second = soloState(MARATHON, 1);
    const credits: number[] = [];
    for (const actions of script) {
      const a = soloTick(first, actions);
      const b = soloTick(second, actions);
      expect(a).toEqual(b);
      first = a.state;
      second = b.state;
      credits.push(first.pilots[0]!.spawnDropRows);
    }
    expect(credits.slice(0, 4)).toEqual([1, 1, 1, 0]);
    expect(first.stats.piecesPlaced).toBe(3);
    expect(fingerprint(first)).toBe(fingerprint(second));
  });

  it.each([1, 12345, 2147483647])('reproduces ten complete bags for shared seed %i', (seed) => {
    const sequence = () => {
      const bag = createBag(createRng(seed));
      return Array.from({ length: 70 }, () => drawPiece(bag));
    };
    expect(sequence()).toEqual(sequence());
  });

  it('produces an identical game from the same seed and input log', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2 ** 31 - 1 }), arbScript, (seed, script) => {
        expect(fingerprint(simulate(seed, script))).toBe(fingerprint(simulate(seed, script)));
      }),
      { numRuns: 25 },
    );
  });

  it('deals the same piece sequence for the same seed', () => {
    expect(soloState(MARATHON, 999).pilots[0]?.queue).toEqual(
      soloState(MARATHON, 999).pilots[0]?.queue,
    );
  });

  it('deals different piece sequences for different seeds', () => {
    const types = (seed: number) =>
      soloState(MARATHON, seed)
        .pilots[0]?.queue.map((entry) => entry.type)
        .join('');
    expect(types(1)).not.toBe(types(77));
  });

  it('never repeats a piece within a bag of seven', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2 ** 31 - 1 }), (seed) => {
        // Measured on the draw sequence: the queue itself is mid-bag once pilots have dealt.
        const bag = createBag(createRng(seed));
        const draws = Array.from({ length: 70 }, () => drawPiece(bag));
        for (let start = 0; start + 7 <= draws.length; start += 7) {
          expect(new Set(draws.slice(start, start + 7)).size).toBe(7);
        }
      }),
      { numRuns: 50 },
    );
  });

  it('advances the tick counter exactly once per call while playing', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2 ** 31 - 1 }), arbScript, (seed, script) => {
        const final = simulate(seed, script);
        if (final.status === 'playing') expect(final.tick).toBe(script.length);
        else expect(final.tick).toBeLessThanOrEqual(script.length);
      }),
      { numRuns: 25 },
    );
  });
});
