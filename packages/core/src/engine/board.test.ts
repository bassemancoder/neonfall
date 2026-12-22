import { describe, expect, it } from 'vitest';
import {
  absoluteCells,
  adaptiveSpawnPosition,
  cellIndex,
  clearRows,
  collides,
  createGrid,
  dropDistance,
  findFullRows,
  isBlocked,
  isGridEmpty,
  lockCells,
  type Grid,
} from './board';
import { boardDimensions, EXTENDED_BOARD, STANDARD_BOARD } from './constants';
import { PIECES, PIECE_TYPES, spawnPosition } from './pieces';

function fillRow(grid: Grid, y: number, exceptX?: number): void {
  for (let x = 0; x < grid.dimensions.width; x++) {
    if (x !== exceptX) grid.cells[cellIndex(grid.dimensions, x, y)] = 1;
  }
}

const { width, height } = STANDARD_BOARD;

describe('adaptive spawn position', () => {
  it.each([STANDARD_BOARD, EXTENDED_BOARD, boardDimensions(6, 10, 4)])(
    'fits every piece within the first two visible rows on a $width-column board',
    (dimensions) => {
      const grid = createGrid(dimensions);
      for (const laneCount of [1, 2, 3, 4, 5, 6]) {
        for (let lane = 0; lane < laneCount; lane++) {
          for (const type of PIECE_TYPES) {
            const original = spawnPosition(type, dimensions, lane, laneCount);
            const spawn = adaptiveSpawnPosition(grid, type, lane, laneCount);
            const cells = absoluteCells(type, 0, spawn.x, spawn.y);
            expect(spawn.x).toBe(original.x);
            expect(spawn.y - original.y).toBe(type === 'I' ? 0 : 1);
            expect(Math.min(...cells.map((cell) => cell.y))).toBe(dimensions.visibleTop);
            expect(Math.max(...cells.map((cell) => cell.y))).toBeLessThanOrEqual(dimensions.visibleTop + 1);
            expect(cells.every((cell) => cell.x >= 0 && cell.x < dimensions.width)).toBe(true);
          }
        }
      }
      expect(isGridEmpty(grid)).toBe(true);
    },
  );

  it.each(PIECE_TYPES.filter((type) => type !== 'I'))(
    'falls back without shifting lanes or searching deeper when %s cannot fit lower',
    (type) => {
      const grid = createGrid(STANDARD_BOARD);
      const original = spawnPosition(type, STANDARD_BOARD);
      const spawn = adaptiveSpawnPosition(grid, type);
      const obstruction = absoluteCells(type, 0, spawn.x, spawn.y)
        .find((cell) => cell.y === STANDARD_BOARD.visibleTop + 1)!;
      grid.cells[cellIndex(STANDARD_BOARD, obstruction.x, obstruction.y)] = 1;

      expect(collides(grid, type, 0, original.x, original.y)).toBe(false);
      expect(adaptiveSpawnPosition(grid, type)).toEqual(original);
    },
  );

  it.each(PIECE_TYPES)('preserves an obstructed original %s entry for block-out', (type) => {
    const grid = createGrid(STANDARD_BOARD);
    const original = spawnPosition(type, STANDARD_BOARD);
    const obstruction = absoluteCells(type, 0, original.x, original.y)[0]!;
    grid.cells[cellIndex(STANDARD_BOARD, obstruction.x, obstruction.y)] = 1;
    expect(adaptiveSpawnPosition(grid, type)).toEqual(original);
    expect(collides(grid, type, 0, original.x, original.y)).toBe(true);
  });

  it('does not skip past an obstructed hidden row even if the lower entry is empty', () => {
    const grid = createGrid(STANDARD_BOARD);
    const lower = adaptiveSpawnPosition(grid, 'T');
    const original = spawnPosition('T', STANDARD_BOARD);
    grid.cells[cellIndex(STANDARD_BOARD, original.x + 1, original.y)] = 1;
    expect(collides(grid, 'T', 0, lower.x, lower.y)).toBe(false);
    expect(adaptiveSpawnPosition(grid, 'T')).toEqual(original);
  });

  it.each(PIECE_TYPES)('checks occupied %s cells rather than its bounding box', (type) => {
    const grid = createGrid(STANDARD_BOARD);
    const original = spawnPosition(type, STANDARD_BOARD);
    const lower = adaptiveSpawnPosition(grid, type);
    const occupied = new Set([
      ...absoluteCells(type, 0, original.x, original.y),
      ...absoluteCells(type, 0, lower.x, lower.y),
    ].map((cell) => cellIndex(STANDARD_BOARD, cell.x, cell.y)));
    for (let y = original.y; y < lower.y + PIECES[type].size; y++) {
      for (let x = lower.x; x < lower.x + PIECES[type].size; x++) {
        const index = cellIndex(STANDARD_BOARD, x, y);
        if (!occupied.has(index)) grid.cells[index] = 1;
      }
    }
    expect(adaptiveSpawnPosition(grid, type)).toEqual(lower);
  });
});

describe('grid', () => {
  it('sizes itself from its dimensions', () => {
    expect(createGrid(STANDARD_BOARD).cells).toHaveLength(10 * 40);
    expect(createGrid(EXTENDED_BOARD).cells).toHaveLength(20 * 40);
  });

  it('treats walls and the floor as solid but open space above the board as free', () => {
    const grid = createGrid(STANDARD_BOARD);
    expect(isBlocked(grid, -1, 20)).toBe(true);
    expect(isBlocked(grid, width, 20)).toBe(true);
    expect(isBlocked(grid, 0, height)).toBe(true);
    expect(isBlocked(grid, 0, -1)).toBe(false);
    expect(isBlocked(grid, 0, 20)).toBe(false);
  });

  it('moves the right wall with the board width', () => {
    const wide = createGrid(EXTENDED_BOARD);
    expect(isBlocked(wide, 10, 20)).toBe(false);
    expect(isBlocked(wide, 20, 20)).toBe(true);
  });

  it('detects collisions with walls and the floor', () => {
    const grid = createGrid(STANDARD_BOARD);
    expect(collides(grid, 'O', 0, 3, 20)).toBe(false);
    expect(collides(grid, 'I', 0, -1, 20)).toBe(true);
    expect(collides(grid, 'I', 0, width - 3, 20)).toBe(true);
    expect(collides(grid, 'O', 0, 3, height - 1)).toBe(true);
  });

  it('measures drop distance to the floor', () => {
    const grid = createGrid(STANDARD_BOARD);
    expect(dropDistance(grid, 'O', 0, 3, 20)).toBe(height - 2 - 20);
  });

  it('stops the drop on top of existing blocks', () => {
    const grid = createGrid(STANDARD_BOARD);
    fillRow(grid, height - 1);
    expect(dropDistance(grid, 'O', 0, 3, 20)).toBe(height - 3 - 20);
  });

  it('locks piece cells into a copy, leaving the original untouched', () => {
    const grid = createGrid(STANDARD_BOARD);
    const locked = lockCells(grid, 'O', 0, 3, 20);

    expect(isGridEmpty(grid)).toBe(true);
    expect(locked.cells[cellIndex(locked.dimensions, 4, 20)]).not.toBe(0);
    expect(locked.cells[cellIndex(locked.dimensions, 5, 21)]).not.toBe(0);
  });

  it('finds only complete rows', () => {
    const grid = createGrid(STANDARD_BOARD);
    fillRow(grid, 39);
    fillRow(grid, 38, 4);
    expect(findFullRows(grid)).toEqual([39]);
  });

  it('needs the full width filled on a wide board', () => {
    const grid = createGrid(EXTENDED_BOARD);
    for (let x = 0; x < 10; x++) grid.cells[cellIndex(grid.dimensions, x, 39)] = 1;
    expect(findFullRows(grid)).toEqual([]);

    fillRow(grid, 39);
    expect(findFullRows(grid)).toEqual([39]);
  });

  it('shifts surviving rows down when clearing', () => {
    const grid = createGrid(STANDARD_BOARD);
    fillRow(grid, 39);
    grid.cells[cellIndex(grid.dimensions, 2, 38)] = 5;

    const cleared = clearRows(grid, [39]);

    expect(findFullRows(cleared)).toEqual([]);
    expect(cleared.cells[cellIndex(cleared.dimensions, 2, 39)]).toBe(5);
    expect(cleared.cells[cellIndex(cleared.dimensions, 2, 38)]).toBe(0);
  });

  it('clears multiple rows at once', () => {
    const grid = createGrid(STANDARD_BOARD);
    for (let y = 36; y <= 39; y++) fillRow(grid, y);
    grid.cells[cellIndex(grid.dimensions, 0, 35)] = 3;

    const cleared = clearRows(grid, [36, 37, 38, 39]);

    expect(cleared.cells[cellIndex(cleared.dimensions, 0, 39)]).toBe(3);
    expect(findFullRows(cleared)).toEqual([]);
  });

  it('supports custom dimensions', () => {
    const tiny = boardDimensions(6, 10, 4);
    expect(tiny.height).toBe(14);
    expect(tiny.visibleTop).toBe(4);
    expect(createGrid(tiny).cells).toHaveLength(84);
  });
});
