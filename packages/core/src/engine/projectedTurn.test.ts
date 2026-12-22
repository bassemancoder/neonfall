import { describe, expect, it } from 'vitest';
import { createGrid } from './board';
import { STANDARD_BOARD } from './constants';
import { createGameMode } from './modes';
import { PIECE_TYPES } from './pieces';
import { PROJECTED_ORIENTATION_COUNT } from './projected3d';
import { PROJECTED_TURNS, projectedTurnState, turnProjectedPiece } from './projectedTurn';
import { tickBoard } from './reducer';
import { createBoardState } from './state';

const ACTIONS = { cw: 'rotateCw', ccw: 'rotateCcw', flip: 'rotateFlip', tilt: 'tilt' } as const;

describe('turnProjectedPiece', () => {
  it.each(PIECE_TYPES)('matches the reducer and the positionless state for every %s facing', (type) => {
    const grid = createGrid(STANDARD_BOARD);
    for (let orientation = 0; orientation < PROJECTED_ORIENTATION_COUNT; orientation++) {
      for (const rotation of [0, 1, 2, 3] as const) {
        for (const turn of PROJECTED_TURNS) {
          const piece = { type, rotation, x: 4, y: 28, projectedOrientation: orientation };
          const turned = turnProjectedPiece(grid, piece, turn);
          expect(turned).not.toBeNull();
          expect(projectedTurnState(type, orientation, rotation, turn)).toEqual({
            projectedOrientation: turned!.projectedOrientation, rotation: turned!.rotation,
          });

          const state = createBoardState({
            mode: createGameMode('marathon'), seed: 1, seats: [{ playerId: 'p1' }], blockGeometry: 'projected3d',
          });
          state.pilots[0]!.active = { ...piece };
          const after = tickBoard(state, [{ playerId: 'p1', actions: [ACTIONS[turn]] }]).state.pilots[0]!;
          expect(after.active).toEqual({
            type, rotation: turned!.rotation, x: turned!.x, y: turned!.y, projectedOrientation: turned!.projectedOrientation,
          });
          expect(after.lastKickIndex).toBe(turned!.kickIndex);
        }
      }
    }
  });

  it('never kicks a turn through depth downward', () => {
    const grid = createGrid(STANDARD_BOARD);
    for (const type of PIECE_TYPES) {
      for (let orientation = 0; orientation < PROJECTED_ORIENTATION_COUNT; orientation++) {
        const piece = { type, rotation: 0 as const, x: 4, y: 37, projectedOrientation: orientation };
        const turned = turnProjectedPiece(grid, piece, 'tilt');
        if (turned) expect(turned.kickedDown).toBe(false);
      }
    }
  });
});
