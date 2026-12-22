import { describe, expect, it } from 'vitest';
import { EXTENDED_BOARD, STANDARD_BOARD } from './constants';
import { PIECE_TYPES, pieceCells, spawnPosition, type PieceType, type Rotation } from './pieces';

const ROTATIONS: Rotation[] = [0, 1, 2, 3];

function spawnColumns(type: PieceType, laneIndex = 0, laneCount = 1, dims = STANDARD_BOARD) {
  const { x } = spawnPosition(type, dims, laneIndex, laneCount);
  const xs = pieceCells(type, 0).map((cell) => x + cell.x);
  return [Math.min(...xs), Math.max(...xs)];
}

describe('tetromino definitions', () => {
  it('every piece has four cells in every rotation state', () => {
    for (const type of PIECE_TYPES) {
      for (const rotation of ROTATIONS) {
        expect(pieceCells(type, rotation), `${type} @ ${rotation}`).toHaveLength(4);
      }
    }
  });

  it('keeps O fixed across rotations so it never drifts within its box', () => {
    const spawn = JSON.stringify(pieceCells('O', 0));
    for (const rotation of ROTATIONS) {
      expect(JSON.stringify(pieceCells('O', rotation))).toBe(spawn);
    }
  });

  it('orients T to point up at spawn and down when flipped', () => {
    expect(pieceCells('T', 0)).toContainEqual({ x: 1, y: 0 });
    expect(pieceCells('T', 2)).toContainEqual({ x: 1, y: 2 });
  });
});

describe('high spawn fallback', () => {
  it('rests every piece on the top visible row', () => {
    for (const type of PIECE_TYPES) {
      const { y } = spawnPosition(type, STANDARD_BOARD);
      const rows = pieceCells(type, 0).map((cell) => y + cell.y);

      // One row inside the well, never two, and never none.
      expect(Math.max(...rows), type).toBe(STANDARD_BOARD.visibleTop);
    }
  });

  it('uses guideline columns on a standard board with one pilot', () => {
    expect(spawnColumns('I')).toEqual([3, 6]);
    expect(spawnColumns('O')).toEqual([4, 5]);
    for (const type of ['J', 'L', 'S', 'T', 'Z'] as const) {
      expect(spawnColumns(type), type).toEqual([3, 5]);
    }
  });

  it('centres pieces on a wider board', () => {
    expect(spawnColumns('I', 0, 1, EXTENDED_BOARD)).toEqual([8, 11]);
    expect(spawnColumns('T', 0, 1, EXTENDED_BOARD)).toEqual([8, 10]);
  });

  it('gives each pilot their own lane', () => {
    const first = spawnColumns('T', 0, 2, EXTENDED_BOARD);
    const second = spawnColumns('T', 1, 2, EXTENDED_BOARD);
    expect(first[1] as number).toBeLessThan(second[0] as number);
  });

  it.each([STANDARD_BOARD, EXTENDED_BOARD])('keeps every lane inside a $width-column board', (dimensions) => {
    for (const laneCount of [1, 2, 3, 4, 5, 6]) {
      for (let lane = 0; lane < laneCount; lane++) {
        for (const type of PIECE_TYPES) {
          const [min, max] = spawnColumns(type, lane, laneCount, dimensions);
          expect(min as number, `${type} lane ${lane}/${laneCount}`).toBeGreaterThanOrEqual(0);
          expect(max as number).toBeLessThan(dimensions.width);
        }
      }
    }
  });

  it('never overlaps two lanes on a standard board with two pilots', () => {
    for (const type of PIECE_TYPES) {
      const first = spawnColumns(type, 0, 2);
      const second = spawnColumns(type, 1, 2);
      expect(first[1] as number, type).toBeLessThan(second[0] as number);
    }
  });
});
