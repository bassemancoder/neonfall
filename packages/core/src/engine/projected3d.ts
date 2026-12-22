import { pieceCells, type Cell, type PieceType, type Rotation } from './pieces';

export interface ProjectedCube {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

type Matrix = readonly [
  number, number, number,
  number, number, number,
  number, number, number,
];

const IDENTITY: Matrix = [
  1, 0, 0,
  0, 1, 0,
  0, 0, 1,
];

const ROTATE_Z_CW: Matrix = [
  0, -1, 0,
  1, 0, 0,
  0, 0, 1,
];

const ROTATE_Z_CCW: Matrix = [
  0, 1, 0,
  -1, 0, 0,
  0, 0, 1,
];

const TILT_X: Matrix = [
  1, 0, 0,
  0, 0, -1,
  0, 1, 0,
];

function multiply(left: Matrix, right: Matrix): Matrix {
  const value = (row: number, column: number): number =>
    (left[row * 3] as number) * (right[column] as number) +
    (left[row * 3 + 1] as number) * (right[column + 3] as number) +
    (left[row * 3 + 2] as number) * (right[column + 6] as number);

  return [
    value(0, 0), value(0, 1), value(0, 2),
    value(1, 0), value(1, 1), value(1, 2),
    value(2, 0), value(2, 1), value(2, 2),
  ];
}

function matrixKey(matrix: Matrix): string {
  return matrix.join(',');
}

function buildOrientations(): readonly Matrix[] {
  const found: Matrix[] = [IDENTITY];
  const keys = new Set([matrixKey(IDENTITY)]);

  for (let index = 0; index < found.length; index++) {
    const current = found[index] as Matrix;
    for (const rotation of [ROTATE_Z_CW, ROTATE_Z_CCW, TILT_X]) {
      const next = multiply(rotation, current);
      const key = matrixKey(next);
      if (keys.has(key)) continue;
      keys.add(key);
      found.push(next);
    }
  }

  if (found.length !== 24) throw new Error('Projected 3D orientation catalog must contain 24 states');
  return Object.freeze(found);
}

const ORIENTATIONS = buildOrientations();
const ORIENTATION_IDS = new Map(ORIENTATIONS.map((matrix, index) => [matrixKey(matrix), index]));

export const PROJECTED_ORIENTATION_COUNT = ORIENTATIONS.length;
export const PROJECTED_SPAWN_ORIENTATION = 0;

export function isProjectedOrientation(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) < PROJECTED_ORIENTATION_COUNT;
}

export function rotateProjectedOrientation(
  orientation: number,
  direction: 'cw' | 'ccw' | 'flip' | 'tilt',
): number {
  const turned = TURNS[orientation * 4 + TURN_INDEX[direction]];
  return isProjectedOrientation(orientation) && turned !== undefined ? turned : PROJECTED_SPAWN_ORIENTATION;
}

const TURN_INDEX = { cw: 0, ccw: 1, flip: 2, tilt: 3 } as const;

const TURNS: readonly number[] = ORIENTATIONS.flatMap((current) => [
  multiply(ROTATE_Z_CW, current),
  multiply(ROTATE_Z_CCW, current),
  multiply(ROTATE_Z_CW, multiply(ROTATE_Z_CW, current)),
  multiply(TILT_X, current),
].map((matrix) => ORIENTATION_IDS.get(matrixKey(matrix)) ?? PROJECTED_SPAWN_ORIENTATION));

function transform(matrix: Matrix, cube: ProjectedCube): ProjectedCube {
  return {
    x: (matrix[0] as number) * cube.x + (matrix[1] as number) * cube.y + (matrix[2] as number) * cube.z,
    y: (matrix[3] as number) * cube.x + (matrix[4] as number) * cube.y + (matrix[5] as number) * cube.z,
    z: (matrix[6] as number) * cube.x + (matrix[7] as number) * cube.y + (matrix[8] as number) * cube.z,
  };
}

export function projectedCubes(type: PieceType, orientation: number): readonly ProjectedCube[] {
  const matrix = ORIENTATIONS[orientation] ?? ORIENTATIONS[PROJECTED_SPAWN_ORIENTATION] as Matrix;
  const transformed = pieceCells(type, 0).map(({ x, y }) => transform(matrix, { x, y, z: 0 }));
  const minX = Math.min(...transformed.map((cube) => cube.x));
  const minY = Math.min(...transformed.map((cube) => cube.y));
  const minZ = Math.min(...transformed.map((cube) => cube.z));

  return transformed.map((cube) => ({ x: cube.x - minX, y: cube.y - minY, z: cube.z - minZ }));
}

const rawFootprints = new Map<PieceType, (readonly Cell[])[]>();
const planarRotations = new Map<PieceType, (Rotation | null)[]>();

function cacheOf<T>(caches: Map<PieceType, T[]>, type: PieceType): T[] {
  let cache = caches.get(type);
  if (!cache) caches.set(type, cache = []);
  return cache;
}

function rawProjectedFootprint(type: PieceType, orientation: number): readonly Cell[] {
  const cache = cacheOf(rawFootprints, type);
  const cached = cache[orientation];
  if (cached) return cached;
  const unique = new Map<string, Cell>();
  for (const cube of projectedCubes(type, orientation)) {
    unique.set(`${cube.x},${cube.y}`, { x: cube.x, y: cube.y });
  }
  const cells = Object.freeze([...unique.values()].sort((left, right) => left.y - right.y || left.x - right.x));
  if (isProjectedOrientation(orientation)) cache[orientation] = cells;
  return cells;
}

function normalizedKey(cells: readonly Cell[]): string {
  const minX = Math.min(...cells.map((cell) => cell.x));
  const minY = Math.min(...cells.map((cell) => cell.y));
  return cells.map((cell) => `${cell.x - minX},${cell.y - minY}`).sort().join('|');
}

/** Canonical screen-plane rotation, or null while any cube extends through depth. */
export function projectedPlanarRotation(type: PieceType, orientation: number): Rotation | null {
  const cache = cacheOf(planarRotations, type);
  const cached = cache[orientation];
  if (cached !== undefined) return cached;
  const rotation = planarRotationOf(type, orientation);
  if (isProjectedOrientation(orientation)) cache[orientation] = rotation;
  return rotation;
}

function planarRotationOf(type: PieceType, orientation: number): Rotation | null {
  const cubes = projectedCubes(type, orientation);
  if (cubes.some((cube) => cube.z !== cubes[0]?.z)) return null;
  const key = normalizedKey(rawProjectedFootprint(type, orientation));
  for (const rotation of [0, 1, 2, 3] as const) {
    if (normalizedKey(pieceCells(type, rotation)) === key) return rotation;
  }
  return null;
}

/**
 * Origin for a transition through depth that keeps the new footprint centered on the cells the old one
 * occupied. Bounds use each footprint's actual cells, since coplanar states keep SRS box offsets, and
 * truncation rounds both directions alike so repeated transitions never drift.
 */
export function projectedTransitionOrigin(
  x: number,
  y: number,
  before: readonly Cell[],
  after: readonly Cell[],
): Cell {
  const shift = (axis: 'x' | 'y'): number => {
    let fromMin = Infinity;
    let fromMax = -Infinity;
    let toMin = Infinity;
    let toMax = -Infinity;
    for (const cell of before) {
      fromMin = Math.min(fromMin, cell[axis]);
      fromMax = Math.max(fromMax, cell[axis]);
    }
    for (const cell of after) {
      toMin = Math.min(toMin, cell[axis]);
      toMax = Math.max(toMax, cell[axis]);
    }
    return fromMin - toMin + Math.trunc(((fromMax - fromMin) - (toMax - toMin)) / 2) || 0;
  };
  return { x: x + shift('x'), y: y + shift('y') };
}

/** Authoritative 2D footprint. Coplanar states retain exact SRS box offsets. */
export function projectedFootprint(
  type: PieceType,
  orientation: number,
  rotation?: Rotation,
): readonly Cell[] {
  const planar = projectedPlanarRotation(type, orientation);
  return planar === null ? rawProjectedFootprint(type, orientation) : pieceCells(type, rotation ?? planar);
}