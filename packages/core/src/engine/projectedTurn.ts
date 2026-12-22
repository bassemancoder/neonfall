import { collides, type Grid } from './board';
import type { PieceType, Rotation } from './pieces';
import {
  projectedFootprint,
  projectedPlanarRotation,
  projectedTransitionOrigin,
  rotateProjectedOrientation,
} from './projected3d';
import { applyKick, kicksFor, rotationOrigin, targetRotation, type RotationDirection } from './srs';
import type { RotationMode } from './types';

export type ProjectedTurn = RotationDirection | 'tilt';

export const PROJECTED_TURNS: readonly ProjectedTurn[] = ['cw', 'ccw', 'flip', 'tilt'];

export interface ProjectedPiece {
  type: PieceType;
  rotation: Rotation;
  x: number;
  y: number;
  projectedOrientation: number;
}

export interface ProjectedTurnResult {
  rotation: Rotation;
  x: number;
  y: number;
  projectedOrientation: number;
  kickIndex: number;
  /** An SRS kick moved the piece down, which forfeits spawn-drop credit. */
  kickedDown: boolean;
}

/** Transitions through depth never kick down. */
const DEPTH_KICKS = [
  { x: 0, y: 0 }, { x: -1, y: 0 }, { x: 1, y: 0 }, { x: 0, y: -1 },
  { x: -2, y: 0 }, { x: 2, y: 0 }, { x: 0, y: -2 },
] as const;

/** Orientation and rotation a turn leads to; kicks only ever change the position. */
export function projectedTurnState(
  type: PieceType,
  orientation: number,
  rotation: Rotation,
  turn: ProjectedTurn,
): { projectedOrientation: number; rotation: Rotation } {
  const next = rotateProjectedOrientation(orientation, turn);
  const requested = turn === 'tilt' ? rotation : targetRotation(rotation, turn);
  const nextPlanar = projectedPlanarRotation(type, next);
  if (turn !== 'tilt' && nextPlanar !== null && projectedPlanarRotation(type, orientation) !== null) {
    return { projectedOrientation: next, rotation: requested };
  }
  return { projectedOrientation: next, rotation: nextPlanar ?? requested };
}

/** One projected rotation or Tilt with the game's kicks, or null when every kick is blocked. */
export function turnProjectedPiece(
  grid: Grid,
  piece: ProjectedPiece,
  turn: ProjectedTurn,
  rotationMode: RotationMode = 'srs',
): ProjectedTurnResult | null {
  const { type } = piece;
  const next = projectedTurnState(type, piece.projectedOrientation, piece.rotation, turn);
  const orientation = next.projectedOrientation;
  const rotation = next.rotation;

  if (turn !== 'tilt' && projectedPlanarRotation(type, piece.projectedOrientation) !== null &&
    projectedPlanarRotation(type, orientation) !== null) {
    const origin = rotationOrigin(piece, rotation, rotationMode);
    const kicks = kicksFor(type, piece.rotation, rotation);
    for (let index = 0; index < kicks.length; index++) {
      const kicked = applyKick(origin.x, origin.y, kicks[index] as { x: number; y: number });
      if (collides(grid, type, rotation, kicked.x, kicked.y, orientation)) continue;
      return {
        rotation, x: kicked.x, y: kicked.y, projectedOrientation: orientation, kickIndex: index,
        kickedDown: kicked.y > origin.y,
      };
    }
    return null;
  }

  const before = projectedFootprint(type, piece.projectedOrientation, piece.rotation);
  const after = projectedFootprint(type, orientation, rotation);
  const origin = projectedTransitionOrigin(piece.x, piece.y, before, after);
  for (let index = 0; index < DEPTH_KICKS.length; index++) {
    const kick = DEPTH_KICKS[index] as { x: number; y: number };
    const x = origin.x + kick.x;
    const y = origin.y + kick.y;
    if (collides(grid, type, rotation, x, y, orientation)) continue;
    return { rotation, x, y, projectedOrientation: orientation, kickIndex: index, kickedDown: false };
  }
  return null;
}
