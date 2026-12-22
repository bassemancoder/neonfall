import { cellIndex, clearRows, collides, createGrid, lockCells, rotateColumnsLeft, type Grid } from '@neonfall/core/engine/board';
import { boardDimensions } from '@neonfall/core/engine/constants';
import { dropOnTop, GARBAGE_CELL, shakeTopRows } from '@neonfall/core/engine/garbage';
import { PIECE_CELL_VALUE, pieceCells, type PieceType, type Rotation } from '@neonfall/core/engine/pieces';
import {
  BLACKOUT_PLACEMENTS, CARGO_PIECES, DRIFT_PLACEMENTS, PURGE_ROWS, QUAKE_ATTACK_LINES, QUAKE_PLACEMENTS, QUAKE_ROWS,
  REVERSE_PLACEMENTS, type PowerId,
} from '@neonfall/core/engine/powers';
import { createRng } from '@neonfall/core/engine/rng';
import type { MessageKey, MessageValues } from '@/i18n';
import { DIAGRAM_ROWS, DIAGRAM_WIDTH, pieceLetter, type DiagramPose } from './diagrams';

export const DIAGRAM_DIMENSIONS = boardDimensions(DIAGRAM_WIDTH, DIAGRAM_ROWS, 0);
/** Seeds for the pictures' random draws, chosen so both directions of a shake show. */
export const DUMP_SEED = 7;
export const QUAKE_SEED = 3;
/** The charge slot the pictured charged piece carries. */
export const PICTURE_SLOT = 1;

/** Letters name a piece colour, `G` is garbage and `.` is empty, top row first. */
export function diagramGrid(rows: readonly string[]): Grid {
  if (rows.length !== DIAGRAM_ROWS || rows.some((row) => row.length !== DIAGRAM_WIDTH)) throw new Error('Bad diagram size');
  const grid = createGrid(DIAGRAM_DIMENSIONS);
  rows.forEach((row, y) => [...row].forEach((letter, x) => {
    if (letter !== '.') grid.cells[cellIndex(DIAGRAM_DIMENSIONS, x, y)] = letter === 'G' ? GARBAGE_CELL : PIECE_CELL_VALUE[pieceLetter(letter)];
  }));
  return grid;
}

/** Enters the piece at the top in the given column and drops it straight down. */
export function dropPiece(grid: Grid, type: PieceType, rotation: Rotation, left: number): { start: DiagramPose; landing: DiagramPose } {
  const cells = pieceCells(type, rotation);
  const start: DiagramPose = {
    type, rotation, x: left - Math.min(...cells.map((cell) => cell.x)), y: -Math.min(...cells.map((cell) => cell.y)),
  };
  const landing = { ...start };
  while (!collides(grid, type, rotation, landing.x, landing.y + 1)) landing.y++;
  return { start, landing };
}

function lock(grid: Grid, pose: DiagramPose, slot = 0): Grid {
  return lockCells(grid, pose.type, pose.rotation, pose.x, pose.y, slot);
}

export interface BoardPicture {
  kind: 'board';
  before: Grid;
  /** The falling piece: drawn at `start`, its landing outlined. */
  piece?: { start: DiagramPose; landing: DiagramPose; charged: boolean };
  /** Rows tinted in the Before picture: cleared normally, or taken by the power. */
  clearedRows?: number[];
  powerRows?: number[];
  /** Reverse: the key pressed beside the piece, and where it actually goes. */
  pressed?: 'left';
  after: Grid;
  afterPiece?: { pose: DiagramPose; expected: DiagramPose };
  /** Rows tinted in the After picture. */
  shakenRows?: number[];
  /** Outlines cells the power added. */
  markNew?: boolean;
  caption: MessageKey;
  values: MessageValues;
}

export interface QueuePicture {
  kind: 'queue';
  before: (PieceType | null)[];
  after: (PieceType | null)[];
  caption: MessageKey;
  values: MessageValues;
}

export type PowerPicture = BoardPicture | QueuePicture;

const QUEUE: PieceType[] = ['T', 'S', 'L', 'I', 'Z'];

function purge(): BoardPicture {
  const before = diagramGrid([
    '..........',
    '..........',
    'Z.........',
    'ZZJJJ....L',
    'SS.JLLL.OO',
    'ISS.LZZOO.',
    'I.SSS.ZZOO',
    'IJJJ.SSOO.',
  ]);
  const piece = dropPiece(before, 'I', 0, 5);
  const row = piece.landing.y + 1;
  const powerRows = Array.from({ length: PURGE_ROWS }, (_, step) => row + 1 + step).filter((y) => y < DIAGRAM_ROWS);
  return {
    kind: 'board', before, piece: { ...piece, charged: true }, clearedRows: [row], powerRows,
    after: clearRows(lock(before, piece.landing, PICTURE_SLOT), [row, ...powerRows]),
    caption: 'Your charged I completes one row, and Purge takes the {{rows}} rows beneath it as well. Only the completed row scores; your attack still goes out.',
    values: { rows: PURGE_ROWS },
  };
}

function dump(): BoardPicture {
  const before = diagramGrid([
    '..........',
    '..........',
    '..........',
    '..........',
    'L......Z..',
    'LL..O.ZZ..',
    'JLL.OOZSS.',
    'JJJ.IIIISO',
  ]);
  return {
    kind: 'board', before, after: dropOnTop(before, 2, createRng(DUMP_SEED)).grid, markNew: true,
    caption: 'Their well: a Dump worth 2 lines rains loose blocks onto the stack. Each column takes up to 2, settling on its own height, and about one column per line is spared, so no single gap clears them.',
    values: {},
  };
}

function drift(): BoardPicture {
  const before = diagramGrid([
    '..........',
    '..........',
    '..........',
    '..........',
    '..........',
    'S........Z',
    'SS..LL..ZZ',
    'JSS.LLI.ZI',
  ]);
  const piece = dropPiece(before, 'O', 0, 5);
  return {
    kind: 'board', before, piece: { ...piece, charged: false }, after: rotateColumnsLeft(lock(before, piece.landing)),
    caption: 'Their well: each piece they place slides the whole stack one column left, and the left column wraps round to the right. It lasts {{count}} of their pieces, and your clear still sends its lines.',
    values: { count: DRIFT_PLACEMENTS },
  };
}

function quake(): BoardPicture {
  const before = diagramGrid([
    '..........',
    '..........',
    '..........',
    'Z.........',
    'ZZ...LL...',
    'IZ.JJLOO.S',
    'IJ.JSSOOSS',
    'IJJJ.SSZZS',
  ]);
  const piece = dropPiece(before, 'O', 0, 7);
  const placed = lock(before, piece.landing);
  const top = Math.floor(placed.cells.findIndex((cell) => cell !== 0) / DIAGRAM_WIDTH);
  return {
    kind: 'board', before, piece: { ...piece, charged: false },
    after: shakeTopRows(placed, QUAKE_ROWS, createRng(QUAKE_SEED)),
    shakenRows: Array.from({ length: QUAKE_ROWS }, (_, step) => top + step).filter((y) => y < DIAGRAM_ROWS),
    caption: 'Their well: after each of their next {{count}} pieces, each of the top {{rows}} rows slides one column left or right, wrapping. Rows never fill or empty, but blocks slide off what held them up and leave holes. It also sends {{lines}} lines.',
    values: { count: QUAKE_PLACEMENTS, rows: QUAKE_ROWS, lines: QUAKE_ATTACK_LINES },
  };
}

function reverse(): BoardPicture {
  const before = diagramGrid([
    '..........',
    '..........',
    '..........',
    '..........',
    '..........',
    '..........',
    'S......ZZ.',
    'SS.LLL.JZZ',
  ]);
  const start: DiagramPose = { type: 'O', rotation: 0, x: 3, y: 1 };
  return {
    kind: 'board', before, piece: { start, landing: start, charged: false }, pressed: 'left',
    after: before, afterPiece: { pose: { ...start, x: start.x + 1 }, expected: { ...start, x: start.x - 1 } },
    caption: 'Their controls: pressing left moves the piece right (dashed: where they meant it to go), and right moves it left, for their next {{count}} pieces. Rotation and Hold are unchanged, and nothing warns them.',
    values: { count: REVERSE_PLACEMENTS },
  };
}

const PICTURES: Partial<Record<PowerId, () => PowerPicture>> = {
  purge, dump, reverse, drift, quake,
  blackout: () => ({
    kind: 'queue', before: QUEUE, after: QUEUE.map(() => null),
    caption: 'Their Next queue goes blank for their next {{count}} pieces. Their Hold piece stays visible.',
    values: { count: BLACKOUT_PLACEMENTS },
  }),
  cargo: () => ({
    kind: 'queue', before: QUEUE, after: QUEUE.map((type, index) => (index < CARGO_PIECES ? 'O' : type)),
    caption: 'Their Next queue: the next {{count}} pieces become squares. The pieces they replace are gone, not delayed.',
    values: { count: CARGO_PIECES },
  }),
};

/** Haste has no picture: faster gravity does not show in a still frame. */
export function powerPicture(id: PowerId): PowerPicture | null {
  return PICTURES[id]?.() ?? null;
}
