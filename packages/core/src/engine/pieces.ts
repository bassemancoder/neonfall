import type { BoardDimensions } from './constants';

export const PIECE_TYPES = ['I', 'J', 'L', 'O', 'S', 'T', 'Z'] as const;
export type PieceType = (typeof PIECE_TYPES)[number];

/** Board cell values: 0 is empty, 1-7 identify the tetromino that filled it. */
export const PIECE_CELL_VALUE: Record<PieceType, number> = {
  I: 1,
  J: 2,
  L: 3,
  O: 4,
  S: 5,
  T: 6,
  Z: 7,
};

/** Rotation states, SRS naming: 0 = spawn, R = clockwise, 2 = flipped, L = counter-clockwise. */
export type Rotation = 0 | 1 | 2 | 3;

export interface Cell {
  x: number;
  y: number;
}

interface Shape {
  size: number;
  rows: string[];
}

const SHAPES: Record<PieceType, Shape> = {
  I: { size: 4, rows: ['....', 'XXXX', '....', '....'] },
  J: { size: 3, rows: ['X..', 'XXX', '...'] },
  L: { size: 3, rows: ['..X', 'XXX', '...'] },
  O: { size: 4, rows: ['.XX.', '.XX.', '....', '....'] },
  S: { size: 3, rows: ['.XX', 'XX.', '...'] },
  T: { size: 3, rows: ['.X.', 'XXX', '...'] },
  Z: { size: 3, rows: ['XX.', '.XX', '...'] },
};

function parse(shape: Shape): Cell[] {
  const cells: Cell[] = [];
  for (let y = 0; y < shape.size; y++) {
    const row = shape.rows[y] as string;
    for (let x = 0; x < shape.size; x++) {
      if (row[x] === 'X') cells.push({ x, y });
    }
  }
  return cells;
}

function rotateCw(cells: Cell[], size: number): Cell[] {
  return cells.map(({ x, y }) => ({ x: size - 1 - y, y: x }));
}

function buildRotations(type: PieceType): Cell[][] {
  const shape = SHAPES[type];
  const spawn = parse(shape);
  // O is rotationally symmetric; SRS keeps it fixed so it never shifts within its box.
  if (type === 'O') return [spawn, spawn, spawn, spawn];

  const states: Cell[][] = [spawn];
  for (let i = 1; i < 4; i++) {
    states.push(rotateCw(states[i - 1] as Cell[], shape.size));
  }
  return states;
}

export interface PieceDefinition {
  type: PieceType;
  size: number;
  value: number;
  /** Cell offsets within the bounding box, indexed by rotation state. */
  rotations: readonly (readonly Cell[])[];
  /** Leftmost filled column within the box at spawn rotation. */
  minX: number;
  /** Topmost filled row within the box at spawn rotation. */
  minY: number;
  /** Bottommost filled row within the box at spawn rotation. */
  maxY: number;
  /** Width of the filled cells at spawn rotation. */
  spawnWidth: number;
}

function buildDefinition(type: PieceType): PieceDefinition {
  const shape = SHAPES[type];
  const rotations = buildRotations(type);
  const spawnCells = rotations[0] as Cell[];
  const xs = spawnCells.map((c) => c.x);
  const ys = spawnCells.map((c) => c.y);
  const minX = Math.min(...xs);

  return {
    type,
    size: shape.size,
    value: PIECE_CELL_VALUE[type],
    rotations,
    minX,
    minY: Math.min(...ys),
    maxY: Math.max(...ys),
    spawnWidth: Math.max(...xs) - minX + 1,
  };
}

export const PIECES: Record<PieceType, PieceDefinition> = {
  I: buildDefinition('I'),
  J: buildDefinition('J'),
  L: buildDefinition('L'),
  O: buildDefinition('O'),
  S: buildDefinition('S'),
  T: buildDefinition('T'),
  Z: buildDefinition('Z'),
};

export function pieceCells(type: PieceType, rotation: Rotation): readonly Cell[] {
  return PIECES[type].rotations[rotation] as readonly Cell[];
}

/**
 * Where a piece enters the board. Each pilot owns a horizontal lane so two pieces
 * never spawn on top of each other; with one pilot this reproduces guideline columns.
 *
 * The high fallback rests its lowest row on the top visible row, preserving room to
 * manoeuvre near the ceiling. The grid-aware selector prefers a fully visible entry
 * when the settled stack leaves room for it.
 */
export function spawnPosition(
  type: PieceType,
  dimensions: BoardDimensions,
  laneIndex = 0,
  laneCount = 1,
): { x: number; y: number } {
  const definition = PIECES[type];
  const laneWidth = dimensions.width / Math.max(1, laneCount);
  const laneLeft = laneWidth * laneIndex;
  const left = Math.floor(laneLeft + (laneWidth - definition.spawnWidth) / 2);

  return {
    // Narrow co-op lanes may overlap, but filled spawn cells must stay inside the well.
    x: Math.max(0, Math.min(left, dimensions.width - definition.spawnWidth)) - definition.minX,
    y: dimensions.visibleTop - definition.maxY,
  };
}
