import type { Cell, PieceType, Rotation } from './pieces';
import type { ActivePiece, RotationMode } from './types';

export type RotationDirection = 'cw' | 'ccw' | 'flip';

/**
 * Kick offsets are written in standard SRS notation where +y points UP.
 * The board's +y points DOWN, so applyKick negates y.
 */
type Transition = `${Rotation}>${Rotation}`;
type KickTable = Partial<Record<Transition, readonly Cell[]>>;

const c = (x: number, y: number): Cell => ({ x, y });

const JLSTZ_KICKS: KickTable = {
  '0>1': [c(0, 0), c(-1, 0), c(-1, 1), c(0, -2), c(-1, -2)],
  '1>0': [c(0, 0), c(1, 0), c(1, -1), c(0, 2), c(1, 2)],
  '1>2': [c(0, 0), c(1, 0), c(1, -1), c(0, 2), c(1, 2)],
  '2>1': [c(0, 0), c(-1, 0), c(-1, 1), c(0, -2), c(-1, -2)],
  '2>3': [c(0, 0), c(1, 0), c(1, 1), c(0, -2), c(1, -2)],
  '3>2': [c(0, 0), c(-1, 0), c(-1, -1), c(0, 2), c(-1, 2)],
  '3>0': [c(0, 0), c(-1, 0), c(-1, -1), c(0, 2), c(-1, 2)],
  '0>3': [c(0, 0), c(1, 0), c(1, 1), c(0, -2), c(1, -2)],
  '0>2': [c(0, 0), c(0, 1), c(1, 1), c(-1, 1), c(1, 0), c(-1, 0)],
  '2>0': [c(0, 0), c(0, -1), c(-1, -1), c(1, -1), c(-1, 0), c(1, 0)],
  '1>3': [c(0, 0), c(1, 0), c(1, 2), c(1, 1), c(0, 2), c(0, 1)],
  '3>1': [c(0, 0), c(-1, 0), c(-1, 2), c(-1, 1), c(0, 2), c(0, 1)],
};

const I_KICKS: KickTable = {
  '0>1': [c(0, 0), c(-2, 0), c(1, 0), c(-2, -1), c(1, 2)],
  '1>0': [c(0, 0), c(2, 0), c(-1, 0), c(2, 1), c(-1, -2)],
  '1>2': [c(0, 0), c(-1, 0), c(2, 0), c(-1, 2), c(2, -1)],
  '2>1': [c(0, 0), c(1, 0), c(-2, 0), c(1, -2), c(-2, 1)],
  '2>3': [c(0, 0), c(2, 0), c(-1, 0), c(2, 1), c(-1, -2)],
  '3>2': [c(0, 0), c(-2, 0), c(1, 0), c(-2, -1), c(1, 2)],
  '3>0': [c(0, 0), c(1, 0), c(-2, 0), c(1, -2), c(-2, 1)],
  '0>3': [c(0, 0), c(-1, 0), c(2, 0), c(-1, 2), c(2, -1)],
  '0>2': [c(0, 0), c(0, 1)],
  '2>0': [c(0, 0), c(0, -1)],
  '1>3': [c(0, 0), c(1, 0)],
  '3>1': [c(0, 0), c(-1, 0)],
};

const NO_KICKS: readonly Cell[] = [c(0, 0)];
const STABLE_OFFSETS: readonly Cell[] = [c(0, 0), c(0, 0), c(0, -1), c(1, 0)];

export function rotationOrigin(
  active: ActivePiece,
  to: Rotation,
  mode: RotationMode = 'srs',
): Cell {
  if (mode !== 'stable' || !['S', 'Z', 'I'].includes(active.type)) {
    return { x: active.x, y: active.y };
  }
  const fromOffset = STABLE_OFFSETS[active.rotation];
  const toOffset = STABLE_OFFSETS[to];
  return {
    x: active.x + toOffset.x - fromOffset.x,
    y: active.y + toOffset.y - fromOffset.y,
  };
}

export function targetRotation(from: Rotation, direction: RotationDirection): Rotation {
  const delta = direction === 'cw' ? 1 : direction === 'ccw' ? 3 : 2;
  return ((from + delta) % 4) as Rotation;
}

export function kicksFor(type: PieceType, from: Rotation, to: Rotation): readonly Cell[] {
  if (type === 'O') return NO_KICKS;
  const table = type === 'I' ? I_KICKS : JLSTZ_KICKS;
  return table[`${from}>${to}`] ?? NO_KICKS;
}

/** Converts an SRS kick offset into board coordinates. */
export function applyKick(x: number, y: number, kick: Cell): { x: number; y: number } {
  return { x: x + kick.x, y: y - kick.y };
}
