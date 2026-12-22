import type { BoardDimensions } from './constants';
import { pieceCells, PIECES, spawnPosition, type Cell, type PieceType, type Rotation } from './pieces';
import { projectedFootprint } from './projected3d';

/** Cells plus the dimensions they were sized for. Width varies by board type. */
export interface Grid {
  readonly dimensions: BoardDimensions;
  readonly cells: Uint8Array;
}

/*
 * A cell byte carries its piece value in the low nibble and a charge slot in the high
 * one. Values only ever reach 8, so the top four bits were going spare. Sharing one byte
 * means every transform that copies cells carries a charge along with it for nothing:
 * rows collapsing on a clear, the stack rising under garbage, cloning, all of it.
 */
export const CELL_VALUE_MASK = 0x0f;
export const CHARGE_SHIFT = 4;
export const MAX_CHARGE_SLOT = 15;

export function cellValue(packed: number): number {
  return packed & CELL_VALUE_MASK;
}

/** The charge slot riding this cell, or 0 for none. */
export function chargeSlot(packed: number): number {
  return packed >>> CHARGE_SHIFT;
}

export function packCell(value: number, slot: number): number {
  return (value & CELL_VALUE_MASK) | (slot << CHARGE_SHIFT);
}

export function createGrid(dimensions: BoardDimensions): Grid {
  return { dimensions, cells: new Uint8Array(dimensions.width * dimensions.height) };
}

export function cloneGrid(grid: Grid): Grid {
  return { dimensions: grid.dimensions, cells: new Uint8Array(grid.cells) };
}

export function cellIndex(dimensions: BoardDimensions, x: number, y: number): number {
  return y * dimensions.width + x;
}

export function cellAt(grid: Grid, x: number, y: number): number {
  const { width, height } = grid.dimensions;
  if (x < 0 || x >= width || y < 0 || y >= height) return 0;
  return cellValue(grid.cells[cellIndex(grid.dimensions, x, y)] as number);
}

/** The charge slot sitting on a cell, or 0 where there is none. */
export function chargeAt(grid: Grid, x: number, y: number): number {
  const { width, height } = grid.dimensions;
  if (x < 0 || x >= width || y < 0 || y >= height) return 0;
  return chargeSlot(grid.cells[cellIndex(grid.dimensions, x, y)] as number);
}

/** Out-of-bounds counts as solid, which is also what T-spin corner checks expect. */
export function isBlocked(grid: Grid, x: number, y: number): boolean {
  const { width, height } = grid.dimensions;
  if (x < 0 || x >= width || y >= height) return true;
  if (y < 0) return false;
  return grid.cells[cellIndex(grid.dimensions, x, y)] !== 0;
}

export function absoluteCells(
  type: PieceType,
  rotation: Rotation,
  x: number,
  y: number,
  projectedOrientation?: number,
): Cell[] {
  const cells = projectedOrientation === undefined
    ? pieceCells(type, rotation)
    : projectedFootprint(type, projectedOrientation, rotation);
  return cells.map((cell) => ({ x: x + cell.x, y: y + cell.y }));
}

/**
 * Only the settled stack blocks a piece. Other pilots' falling pieces pass through,
 * which is what keeps coop free of deadlocks and hovering rules.
 */
export function collides(
  grid: Grid,
  type: PieceType,
  rotation: Rotation,
  x: number,
  y: number,
  projectedOrientation?: number,
): boolean {
  const cells = projectedOrientation === undefined
    ? pieceCells(type, rotation)
    : projectedFootprint(type, projectedOrientation, rotation);
  for (const cell of cells) {
    if (isBlocked(grid, x + cell.x, y + cell.y)) return true;
  }
  return false;
}

/** Prefer a fully visible entry without losing the original crowded-board fallback. */
export function adaptiveSpawnPosition(
  grid: Grid,
  type: PieceType,
  laneIndex = 0,
  laneCount = 1,
): Cell {
  const original = spawnPosition(type, grid.dimensions, laneIndex, laneCount);
  // An empty lower position must not let a piece skip past a blocked entry.
  if (collides(grid, type, 0, original.x, original.y)) return original;

  const definition = PIECES[type];
  const y = grid.dimensions.visibleTop - definition.minY;
  if (
    y + definition.maxY > grid.dimensions.visibleTop + 1 ||
    collides(grid, type, 0, original.x, y)
  ) {
    return original;
  }
  return { x: original.x, y };
}

export function dropDistance(
  grid: Grid,
  type: PieceType,
  rotation: Rotation,
  x: number,
  y: number,
  projectedOrientation?: number,
): number {
  let distance = 0;
  while (!collides(grid, type, rotation, x, y + distance + 1, projectedOrientation)) distance++;
  return distance;
}

export function lockCells(
  grid: Grid,
  type: PieceType,
  rotation: Rotation,
  x: number,
  y: number,
  slot = 0,
  projectedOrientation?: number,
): Grid {
  const next = cloneGrid(grid);
  const { width, height } = grid.dimensions;
  const value = packCell(PIECES[type].value, slot);

  const cells = projectedOrientation === undefined
    ? pieceCells(type, rotation)
    : projectedFootprint(type, projectedOrientation, rotation);
  for (const cell of cells) {
    const cx = x + cell.x;
    const cy = y + cell.y;
    if (cx >= 0 && cx < width && cy >= 0 && cy < height) {
      next.cells[cellIndex(grid.dimensions, cx, cy)] = value;
    }
  }
  return next;
}

/** Strips a slot from every cell holding it, leaving the blocks themselves in place. */
export function stripCharge(grid: Grid, slot: number): Grid {
  if (slot === 0) return grid;

  let next: Grid | null = null;
  for (let i = 0; i < grid.cells.length; i++) {
    if (chargeSlot(grid.cells[i] as number) !== slot) continue;
    next ??= cloneGrid(grid);
    next.cells[i] = cellValue(grid.cells[i] as number);
  }
  return next ?? grid;
}

/** Distinct charge slots sitting anywhere in the given rows. */
export function chargesInRows(grid: Grid, rows: readonly number[]): number[] {
  const { width } = grid.dimensions;
  const found = new Set<number>();

  for (const y of rows) {
    for (let x = 0; x < width; x++) {
      const slot = chargeSlot(grid.cells[cellIndex(grid.dimensions, x, y)] as number);
      if (slot !== 0) found.add(slot);
    }
  }
  return [...found];
}

export function findFullRows(grid: Grid): number[] {
  const { width, height } = grid.dimensions;
  const rows: number[] = [];

  for (let y = 0; y < height; y++) {
    let full = true;
    for (let x = 0; x < width; x++) {
      if (grid.cells[cellIndex(grid.dimensions, x, y)] === 0) {
        full = false;
        break;
      }
    }
    if (full) rows.push(y);
  }
  return rows;
}

export function clearRows(grid: Grid, rows: readonly number[]): Grid {
  if (rows.length === 0) return grid;

  const { width, height } = grid.dimensions;
  const doomed = new Set(rows);
  const next = createGrid(grid.dimensions);
  let writeY = height - 1;

  for (let readY = height - 1; readY >= 0; readY--) {
    if (doomed.has(readY)) continue;
    for (let x = 0; x < width; x++) {
      next.cells[cellIndex(grid.dimensions, x, writeY)] = grid.cells[
        cellIndex(grid.dimensions, x, readY)
      ] as number;
    }
    writeY--;
  }
  return next;
}

/**
 * Slides every row one column left, the leftmost column reappearing on the right. Nothing
 * is created or destroyed, so a full row stays full and this can never clear or top out.
 */
export function rotateColumnsLeft(grid: Grid): Grid {
  const { width, height } = grid.dimensions;
  const next = createGrid(grid.dimensions);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      next.cells[cellIndex(grid.dimensions, x, y)] = grid.cells[
        cellIndex(grid.dimensions, (x + 1) % width, y)
      ] as number;
    }
  }
  return next;
}

export function isGridEmpty(grid: Grid): boolean {  return grid.cells.every((cell) => cell === 0);
}
