import { describe, expect, it } from 'vitest';
import { createGameMode } from './modes';
import { playReplay, replayFingerprint, ReplayRecorder, REPLAY_PLAYER_ID } from './replay';
import { createBoardState } from './state';
import { DEFAULT_GAME_CONFIG, type GameConfig } from './types';
import { gravityTicks, softDropTicks } from './timing';
import { active, advance, soloState, soloTick } from './__tests__/support';
import { tickBoard } from './reducer';

const MARATHON = createGameMode('marathon');

function fallDistance(multiplier: number, ticks: number): number {
  let state = soloState(MARATHON, 123, { softDropMultiplier: multiplier });
  state = soloTick(state).state;
  const startY = active(state)!.y;

  state = soloTick(state, ['softDropStart']).state;
  state = advance(state, ticks);

  return (active(state)?.y ?? startY) - startY;
}

describe('soft drop speed', () => {
  /*
   * Gravity banks progress toward the next cell, and soft drop shortens what a cell costs.
   * Carried over raw, a second of hovering at level one cashed out as nineteen cells the
   * instant the key went down, which read as a hard drop rather than a soft one.
   */
  it('does not cash in banked gravity the moment the key goes down', () => {
    let state = advance(soloState(MARATHON, 9), 1);
    const hovered = advance(state, 50);
    const before = active(hovered)!.y;

    state = soloTick(hovered, ['softDropStart']).state;

    expect((active(state)?.y ?? 0) - before).toBeLessThanOrEqual(1);
  });

  it('costs the same from a fresh spawn as from a long hover', () => {
    const tapAfter = (hover: number): number => {
      let state = advance(soloState(MARATHON, 9), 1);
      state = advance(state, hover);
      const before = active(state)!.y;
      state = soloTick(state, ['softDropStart']).state;
      state = advance(state, 3);
      return (active(state)?.y ?? before) - before;
    };

    // The two differed by the whole well before the accumulator was rescaled.
    expect(Math.abs(tapAfter(50) - tapAfter(2))).toBeLessThanOrEqual(1);
  });

  it('falls faster than gravity by the configured multiple', () => {
    expect(softDropTicks(1, 20)).toBeCloseTo(gravityTicks(1) / 20, 6);
    expect(softDropTicks(1, 5)).toBeCloseTo(gravityTicks(1) / 5, 6);
  });

  it('clamps absurd multipliers instead of dividing by zero', () => {
    expect(Number.isFinite(softDropTicks(1, 0))).toBe(true);
    expect(Number.isFinite(softDropTicks(1, 10_000))).toBe(true);
  });

  it('moves the piece further within the same number of ticks', () => {
    expect(fallDistance(30, 30)).toBeGreaterThan(fallDistance(10, 30));
  });

  it('still falls much faster than plain gravity', () => {
    expect(fallDistance(DEFAULT_GAME_CONFIG.softDropMultiplier, 30)).toBeGreaterThan(1);
  });

  it('stops accelerating once the key is released', () => {
    let state = advance(soloState(MARATHON, 9), 1);
    state = soloTick(state, ['softDropStart']).state;
    state = advance(state, 10);

    const beforeRelease = active(state)!.y;
    state = soloTick(state, ['softDropStop']).state;
    state = advance(state, 10);

    expect(active(state)!.y).toBe(beforeRelease);
  });

  it('is configured per pilot, so players can differ', () => {
    const state = createBoardState({
      mode: MARATHON,
      seed: 5,
      seats: [
        { playerId: 'fast', config: { softDropMultiplier: 40 } },
        { playerId: 'slow', config: { softDropMultiplier: 6 } },
      ],
    });

    let current = tickBoard(state).state;
    const startY = current.pilots.map((pilot) => pilot.active!.y);
    current = tickBoard(current, [
      { playerId: 'fast', actions: ['softDropStart'] },
      { playerId: 'slow', actions: ['softDropStart'] },
    ]).state;
    for (let i = 0; i < 20; i++) current = tickBoard(current).state;

    const fastMoved = (current.pilots[0]!.active!.y) - (startY[0] as number);
    const slowMoved = (current.pilots[1]!.active!.y) - (startY[1] as number);
    expect(fastMoved).toBeGreaterThan(slowMoved);
  });
});

describe('soft drop does not carry into the next piece', () => {
  function dropUntilRespawn() {
    let state = advance(soloState(MARATHON, 4), 1);
    state = soloTick(state, ['softDropStart']).state;
    const startingPieces = state.stats.piecesPlaced;

    for (let i = 0; i < 2000; i++) {
      state = soloTick(state).state;
      if (state.stats.piecesPlaced > startingPieces && active(state)) return state;
    }
    throw new Error('piece never locked');
  }

  it('clears soft drop once a new piece spawns', () => {
    expect(dropUntilRespawn().pilots[0]?.softDropping).toBe(false);
  });

  it('lets the new piece fall at normal gravity', () => {
    const state = dropUntilRespawn();
    const spawnY = active(state)!.y;
    expect(active(advance(state, 20))!.y).toBe(spawnY);
  });

  it('resumes soft dropping when the input is sent again', () => {
    let state = dropUntilRespawn();
    const spawnY = active(state)!.y;
    state = soloTick(state, ['softDropStart']).state;
    state = advance(state, 20);
    expect(active(state)!.y).toBeGreaterThan(spawnY + 3);
  });

  it('clears soft drop across a hold swap too', () => {
    const state = soloTick(advance(soloState(MARATHON, 4), 1), ['softDropStart']).state;
    expect(state.pilots[0]?.softDropping).toBe(true);
    expect(soloTick(state, ['hold']).state.pilots[0]?.softDropping).toBe(false);
  });
});

describe('game config travels with the replay', () => {
  it('reproduces a soft-drop-heavy game at the recorded speed', () => {
    const config: GameConfig = { softDropMultiplier: 45 };
    const recorder = new ReplayRecorder('marathon', 2024, config);
    let state = createBoardState({
      mode: MARATHON,
      seed: 2024,
      seats: [{ playerId: REPLAY_PLAYER_ID, config }],
    });

    const script = Array.from({ length: 200 }, (_, i) =>
      i === 0 ? ['softDropStart'] : i % 40 === 0 ? ['hardDrop'] : [],
    ) as string[][];

    script.forEach((actions, index) => {
      recorder.record(index + 1, actions as never);
      state = tickBoard(state, [{ playerId: REPLAY_PLAYER_ID, actions: actions as never }]).state;
    });

    const replay = recorder.finish(script.length);
    expect(replay.config.softDropMultiplier).toBe(45);
    expect(replayFingerprint(playReplay(replay))).toBe(replayFingerprint(state));
  });

  it('would diverge if the config were dropped, proving it matters', () => {
    const recorder = new ReplayRecorder('marathon', 55, { softDropMultiplier: 45 });
    let state = createBoardState({
      mode: MARATHON,
      seed: 55,
      seats: [{ playerId: REPLAY_PLAYER_ID, config: { softDropMultiplier: 45 } }],
    });

    const script = Array.from({ length: 120 }, (_, i) => (i === 0 ? ['softDropStart'] : []));
    script.forEach((actions, index) => {
      recorder.record(index + 1, actions as never);
      state = tickBoard(state, [{ playerId: REPLAY_PLAYER_ID, actions: actions as never }]).state;
    });

    const replay = recorder.finish(script.length);
    const wrong = playReplay({ ...replay, config: { softDropMultiplier: 5 } });

    expect(replayFingerprint(wrong)).not.toBe(replayFingerprint(state));
  });
});
