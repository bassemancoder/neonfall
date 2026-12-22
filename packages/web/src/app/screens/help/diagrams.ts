import type { BlueprintId } from '@neonfall/core/engine/architect';
import { LOW_PROFILE_MAX_HEIGHT } from '@neonfall/core/engine/architect';
import { pieceCells, PIECE_TYPES, type PieceType, type Rotation } from '@neonfall/core/engine/pieces';
import type { MessageKey } from '@/i18n';

export const DIAGRAM_WIDTH = 10;
export const DIAGRAM_ROWS = 8;

export interface DiagramCell {
  x: number;
  y: number;
  type: PieceType;
}

export interface DiagramPose {
  type: PieceType;
  rotation: Rotation;
  x: number;
  y: number;
}

/** A bottom slice of a standard well, one placement and what it leaves behind. */
export interface HelpDiagram {
  /** Top to bottom, one letter per locked cell naming the colour, '.' for empty. */
  rows: readonly string[];
  piece: PieceType;
  rotation: Rotation;
  /** Leftmost column the piece occupies once placed. */
  left: number;
  /** Dropped in this rotation, then turned once in place into `rotation` as the last move. */
  spin?: { from: Rotation; turn: 'cw' | 'ccw' };
  /** Marks the filled corners of the T's box that make the spin full. */
  corners?: boolean;
  /** A dashed line at this many rows above the floor. */
  heightLine?: number;
  caption: MessageKey;
}

export interface DiagramFrames {
  stack: DiagramCell[];
  /** Where the piece starts in the Before picture. */
  start: DiagramPose;
  /** Where it locks. */
  landing: DiagramPose;
  corners: { x: number; y: number }[];
  clearedRows: number[];
  /** The board after any completed rows collapse; `fresh` marks the placed piece's surviving cells. */
  after: (DiagramCell & { fresh: boolean })[];
}

export function poseCells(pose: DiagramPose): { x: number; y: number }[] {
  return pieceCells(pose.type, pose.rotation).map((cell) => ({ x: pose.x + cell.x, y: pose.y + cell.y }));
}

/** A diagram letter's piece colour; a typo fails loudly instead of drawing an empty cell. */
export function pieceLetter(letter: string): PieceType {
  if (!(PIECE_TYPES as readonly string[]).includes(letter)) throw new Error(`Bad diagram cell: ${letter}`);
  return letter as PieceType;
}

function parseRows(rows: readonly string[]): DiagramCell[] {
  if (rows.length !== DIAGRAM_ROWS || rows.some((row) => row.length !== DIAGRAM_WIDTH)) throw new Error('Bad diagram size');
  return rows.flatMap((row, y) => [...row].flatMap((letter, x) => letter === '.' ? [] : [{ x, y, type: pieceLetter(letter) }]));
}

/** Everything a picture needs, derived from the stack and the placement so the two can never disagree. */
export function diagramFrames(diagram: HelpDiagram): DiagramFrames {
  const stack = parseRows(diagram.rows);
  const filled = new Set(stack.map(({ x, y }) => `${x},${y}`));
  const blocked = (x: number, y: number) => x < 0 || x >= DIAGRAM_WIDTH || y >= DIAGRAM_ROWS || (y >= 0 && filled.has(`${x},${y}`));
  const fits = (pose: DiagramPose) => poseCells(pose).every(({ x, y }) => !blocked(x, y));
  const dropRotation = diagram.spin?.from ?? diagram.rotation;
  const cells = pieceCells(diagram.piece, dropRotation);
  const x = diagram.left - Math.min(...pieceCells(diagram.piece, diagram.rotation).map((cell) => cell.x));
  const start: DiagramPose = { type: diagram.piece, rotation: dropRotation, x, y: -Math.min(...cells.map((cell) => cell.y)) };
  if (!fits(start)) throw new Error('Diagram piece cannot enter');
  const dropped = { ...start };
  while (fits({ ...dropped, y: dropped.y + 1 })) dropped.y++;
  const landing = diagram.spin ? { ...dropped, rotation: diagram.rotation } : dropped;
  if (!fits(landing)) throw new Error('Diagram spin does not fit');

  const placed = new Map(stack.map((cell) => [`${cell.x},${cell.y}`, { ...cell, fresh: false }]));
  for (const cell of poseCells(landing)) placed.set(`${cell.x},${cell.y}`, { ...cell, type: diagram.piece, fresh: true });
  const clearedRows = Array.from({ length: DIAGRAM_ROWS }, (_, y) => y)
    .filter((y) => Array.from({ length: DIAGRAM_WIDTH }, (_, column) => column).every((column) => placed.has(`${column},${y}`)));
  const after = [...placed.values()]
    .filter((cell) => !clearedRows.includes(cell.y))
    .map((cell) => ({ ...cell, y: cell.y + clearedRows.filter((row) => row > cell.y).length }));

  const corners = diagram.corners
    ? [[0, 0], [2, 0], [0, 2], [2, 2]].map(([dx, dy]) => ({ x: landing.x + dx!, y: landing.y + dy! })).filter(({ x: cx, y: cy }) => blocked(cx, cy))
    : [];
  return { stack, start: diagram.spin ? dropped : start, landing, corners, clearedRows, after };
}

/** The full T-spin double: the T drops in pointing right and turns clockwise into the slot. */
export const T_SPIN_DIAGRAM: HelpDiagram = {
  rows: [
    '..........',
    '..........',
    '..........',
    '..........',
    'LL........',
    'LJJJ......',
    'JSS...ZZOO',
    'SSII.IIZOO',
  ],
  piece: 'T', rotation: 2, left: 3, spin: { from: 1, turn: 'cw' }, corners: true,
  caption: 'Drop the T in pointing right, then rotate it clockwise as its last move. Three corners around its centre are filled (gold dots), including both beside its point, so it is a full T-spin: these 2 lines score a T-spin double.',
};

export const BLUEPRINT_DIAGRAMS: Record<BlueprintId, HelpDiagram> = {
  foundation: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      'JJ...ZZ...',
      'JLLLSSZZO.',
      'JJLSSOOZZ.',
      'IIIIOOJZZ.',
    ],
    piece: 'I', rotation: 1, left: 9,
    caption: 'A standing I fills the open column and clears 3 lines: 3 of the {{total}} lines needed. Lines from any clear count.',
  },
  tower: {
    rows: [
      '..........',
      '..........',
      '..........',
      '.LL....ZZ.',
      '.LLLSSZZOO',
      '.JLSSZZOOI',
      '.JJJOOSSSI',
      '.SSZZOOLIZ',
    ],
    piece: 'I', rotation: 1, left: 0,
    caption: 'Keep one column open, then drop a standing I into it: one 4-line clear completes Tower.',
  },
  precision: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      'S.........',
      'SSZZ.LLL..',
      'IIII.ZZOOL',
    ],
    piece: 'J', rotation: 1, left: 4,
    caption: 'This J completes exactly one row: 1 of the {{total}} singles. Clearing 2 or more rows at once does not count, but keeps your progress.',
  },
  twist: { ...T_SPIN_DIAGRAM, caption: 'Drop the T in pointing right, then rotate it clockwise into the slot. Three corners around its centre are filled (gold dots), including both beside its point, so this clear is a full T-spin.' },
  reinforcement: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '.ZZ...OO..',
      'LSSZZOOJJ.',
      'LISZZOOJJ.',
    ],
    piece: 'L', rotation: 3, left: 8,
    caption: 'The L completes two rows at once: 1 of the {{total}} clears of 2 or more lines.',
  },
  roofline: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      'LL......ZZ',
      'LLSS..JJZZ',
      '.LSS..JJZZ',
    ],
    piece: 'O', rotation: 0, left: 4,
    caption: 'Filling the low gap evens the surface: once the row clears, every column is within {{spread}} rows of the others. Holes underneath do not matter.',
  },
  rhythm: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      'J.........',
      'JJJ....LL.',
      'SSZ....LLO',
    ],
    piece: 'I', rotation: 0, left: 3,
    caption: 'This piece clears a line: 1 of {{total}} in a row. A piece that clears nothing starts the count over.',
  },
  momentum: {
    rows: [
      '..........',
      '..........',
      '..........',
      'J.........',
      'JJJLL.SSZZ',
      'IOOLL.ZSSZ',
      'IOOSS.ZZJJ',
      'IJJJS.LLLZ',
    ],
    piece: 'I', rotation: 1, left: 5,
    caption: 'A 4-line clear is a hard clear, and so is any T-spin that clears lines. Make {{total}} in a row: pieces that clear nothing in between are fine, but an ordinary clear starts the count over.',
  },
  lowProfile: {
    rows: [
      '..........',
      '.........I',
      '.........I',
      '.........I',
      'Z........I',
      'ZZ......SJ',
      'LZJ....SSJ',
      'LLJJ.OOSZJ',
    ],
    piece: 'I', rotation: 1, left: 4, heightLine: LOW_PROFILE_MAX_HEIGHT,
    caption: 'After this clear no column is taller than the dashed line, {{height}} rows. Do it with {{total}} placements in a row.',
  },
  cleanSlate: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      'JJJL..ZZSS',
      'JLLL..ZZSS',
    ],
    piece: 'O', rotation: 0, left: 4,
    caption: 'The O clears the last two rows and leaves the well completely empty: a perfect clear.',
  },
};
