import { describe, expect, it } from 'vitest';
import type { InputAction } from '@neonfall/core/engine/actions';
import { createGameMode } from '@neonfall/core/engine/modes';
import { tickBoard } from '@neonfall/core/engine/reducer';
import { replayFingerprint } from '@neonfall/core/engine/replay';
import { toBoardSnapshot } from '@neonfall/core/engine/snapshot';
import { createBoardState, type BoardState } from '@neonfall/core/engine/state';
import type { BoardSnapshotView } from '@neonfall/core/game';
import { fxFromEvents } from '../fx';
import { NullRenderer } from '../NullRenderer';
import { NEON_THEME } from '../theme';

const SEED = 8888;
const PLAYER = 'p1';

function script(): InputAction[][] {
  return Array.from({ length: 400 }, (_, i) =>
    i % 7 === 0 ? ['hardDrop'] : i % 3 === 0 ? ['moveLeft'] : [],
  );
}

function asBoardView(state: BoardState): BoardSnapshotView {
  return {
    ...toBoardSnapshot(state),
    boardId: 'b1',
    players: [{ id: PLAYER, name: 'You', seat: 0 }],
  };
}

function run(withRenderer: boolean): BoardState {
  const renderer = withRenderer ? new NullRenderer() : null;
  renderer?.init({} as HTMLCanvasElement, { theme: NEON_THEME });
  renderer?.resize(400, 800, 1);

  let state = createBoardState({
    mode: createGameMode('marathon'),
    seed: SEED,
    seats: [{ playerId: PLAYER }],
  });

  for (const actions of script()) {
    const result = tickBoard(state, [{ playerId: PLAYER, actions }]);
    state = result.state;
    renderer?.render({
      boards: [{ snapshot: asBoardView(state), fx: fxFromEvents(result.events), rank: null }],
      alpha: 0.5,
      delta: 1 / 60,
      reducedMotion: false,
      backgroundPieces: true, backgroundCollisions: true,
      wellEffects: true,
      focusLocal: false,
      localPlayerId: null,
      identifying: [],
      attackMode: false,
      review: false,
    });
    if (state.status !== 'playing') break;
  }

  renderer?.dispose();
  return state;
}

/**
 * Rendering must be purely observational. If a renderer could influence the game,
 * swapping backends could change outcomes — and lockstep multiplayer would be unsound.
 */
describe('rendering is read-only', () => {
  it('yields the same game whether or not a renderer consumed every frame', () => {
    expect(replayFingerprint(run(true))).toBe(replayFingerprint(run(false)));
  });

  it('leaves snapshots untouched', () => {
    const state = tickBoard(
      createBoardState({
        mode: createGameMode('marathon'),
        seed: 3,
        seats: [{ playerId: PLAYER }],
      }),
    ).state;

    const snapshot = asBoardView(state);
    const before = Array.from(snapshot.cells);

    const renderer = new NullRenderer();
    renderer.init({} as HTMLCanvasElement, { theme: NEON_THEME });
    renderer.resize(400, 800, 1);
    renderer.render({
      boards: [{ snapshot, fx: [], rank: null }],
      alpha: 0,
      delta: 1 / 60,
      reducedMotion: false,
      backgroundPieces: true, backgroundCollisions: true,
      wellEffects: true,
      focusLocal: false,
      localPlayerId: null,
      identifying: [],
      attackMode: false,
      review: false,
    });
    renderer.dispose();

    expect(Array.from(snapshot.cells)).toEqual(before);
  });
});
