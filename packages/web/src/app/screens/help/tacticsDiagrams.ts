import { cellIndex, collides, createGrid, packCell, type Grid } from '@neonfall/core/engine/board';
import { PIECE_CELL_VALUE, pieceCells, type Cell, type PieceType, type Rotation } from '@neonfall/core/engine/pieces';
import {
  createTacticsState, burnFalls, landTacticsPiece, scoreTacticsPlacement, stepTacticsPiece, tacticsBlowPreview, tacticsColumnHoles, TACTICS_BOARD,
  TACTICS_BLOW_BONUS, TACTICS_BURN_COST, TACTICS_DANGER_ROWS, TACTICS_HOLE_TAX, TACTICS_OPEN_BONUS, TACTICS_OVERFLOW_PENALTY,
  TACTICS_PERFECT_CLEAR_BONUS, tacticsHeatMultiplier,
  type TacticsPiece, type TacticsPlacementScore, type TacticsState,
} from '@neonfall/core/engine/tactics';
import type { MessageKey, MessageValues } from '@/i18n';
import { DIAGRAM_ROWS, DIAGRAM_WIDTH, pieceLetter } from './diagrams';

/** One Tactics turn pictured on a real shared well; you are seat 1 and take the turn, seat 2 is another player. */
export interface TacticsDiagram {
  /** Top to bottom; a letter names the colour, upper case is your block and lower case another player's. */
  rows: readonly string[];
  /** `top` shows the top of the visible well, with a full stack below it; otherwise the floor, under part of the danger zone. */
  window?: 'floor' | 'top';
  piece: PieceType;
  rotation: Rotation;
  /** Leftmost column the piece occupies once placed. */
  left: number;
  /** Dropped in `from`, then turned once in place into `rotation` as the last move. */
  spin?: { from: Rotation; turn: 'cw' | 'ccw' };
  burn?: boolean;
  blow?: boolean;
  heat?: number;
  pot?: number;
  caption: MessageKey;
}

export interface TacticsPicture {
  /** The grid row drawn first; every coordinate below is a full-grid row. */
  top: number;
  before: Grid;
  start: TacticsPiece;
  landing: TacticsPiece;
  spin?: 'cw' | 'ccw';
  burn: boolean;
  heat: number;
  pot: number;
  /** Rows at the top of the window that lie in the danger zone, drawn above the dashed line. */
  dangerRows: number;
  score: TacticsPlacementScore;
  /** Empty cells the turn newly covered, the ones the hole tax charges. */
  newHoles: Cell[];
  /** Columns left with fewer covered holes, the ones a burn opened. */
  openedColumns: number[];
  /** Blocks a burn or blow drops, where they stood before it. */
  falling: Cell[];
  blow: boolean;
  /** Blocks a blow shoves one column left or right, where they stood before it. */
  pushedLeft: Cell[];
  pushedRight: Cell[];
  caption: MessageKey;
  values: MessageValues;
}

const YOU = 1;
const THEM = 2;

/** Hidden filler under a top-of-well picture: never a full row, so it neither clears nor scores. */
function fillerRow(grid: Grid, y: number): void {
  for (let x = 0; x < DIAGRAM_WIDTH; x++) {
    if (x === (y * 3) % DIAGRAM_WIDTH) continue;
    grid.cells[cellIndex(grid.dimensions, x, y)] = packCell(PIECE_CELL_VALUE.I, x < 5 ? THEM : YOU);
  }
}

function buildGrid(diagram: TacticsDiagram): { grid: Grid; top: number } {
  if (diagram.rows.length !== DIAGRAM_ROWS || diagram.rows.some((row) => row.length !== DIAGRAM_WIDTH)) throw new Error('Bad diagram size');
  const grid = createGrid(TACTICS_BOARD);
  const { height, visibleTop } = grid.dimensions;
  const top = diagram.window === 'top' ? visibleTop : height - DIAGRAM_ROWS;
  diagram.rows.forEach((row, y) => [...row].forEach((letter, x) => {
    if (letter === '.') return;
    const owner = letter === letter.toUpperCase() ? YOU : THEM;
    grid.cells[cellIndex(grid.dimensions, x, top + y)] = packCell(PIECE_CELL_VALUE[pieceLetter(letter.toUpperCase())], owner);
  }));
  for (let y = top + DIAGRAM_ROWS; y < height; y++) fillerRow(grid, y);
  return { grid, top };
}

function coveredHoles(grid: Grid): Set<number> {
  const { width, height } = grid.dimensions;
  const holes = new Set<number>();
  for (let x = 0; x < width; x++) {
    let covered = false;
    for (let y = 0; y < height; y++) {
      if (grid.cells[cellIndex(grid.dimensions, x, y)] !== 0) covered = true;
      else if (covered) holes.add(y * width + x);
    }
  }
  return holes;
}

/** The state a pictured turn is played from: your turn, with the pictured heat and pot. */
export function tacticsDiagramState(diagram: TacticsDiagram, grid: Grid): TacticsState {
  return { ...createTacticsState({ seed: 1, players: 2, piecesPerPlayer: 10 }), grid, heat: diagram.heat ?? 0, pot: diagram.pot ?? 0 };
}

/** Everything a picture shows, scored by the same function the game uses so the two can never disagree. */
export function tacticsPicture(diagram: TacticsDiagram): TacticsPicture {
  const { grid, top } = buildGrid(diagram);
  const dropRotation = diagram.spin?.from ?? diagram.rotation;
  const cells = pieceCells(diagram.piece, dropRotation);
  const x = diagram.left - Math.min(...pieceCells(diagram.piece, diagram.rotation).map((cell) => cell.x));
  const start: TacticsPiece = {
    type: diagram.piece, rotation: dropRotation, x, y: top - Math.min(...cells.map((cell) => cell.y)), rotatedLast: false, kickIndex: 0,
  };
  if (collides(grid, start.type, start.rotation, start.x, start.y)) throw new Error('Diagram piece cannot enter');
  const dropped = landTacticsPiece(grid, start);
  let landing = dropped;
  if (diagram.spin) {
    const turned = stepTacticsPiece(grid, dropped, diagram.spin.turn);
    if (!turned || turned.rotation !== diagram.rotation) throw new Error('Diagram spin does not fit');
    landing = landTacticsPiece(grid, turned);
  }
  const burn = diagram.burn === true;
  const blowing = diagram.blow === true;
  const score = scoreTacticsPlacement(tacticsDiagramState(diagram, grid), landing, burn ? 'burn' : blowing ? 'blow' : 'build');

  const { width } = grid.dimensions;
  const before = coveredHoles(grid);
  const newHoles = score.newHoles > 0
    ? [...coveredHoles(score.grid)].filter((index) => !before.has(index)).map((index) => ({ x: index % width, y: Math.floor(index / width) }))
    : [];
  const holesBefore = tacticsColumnHoles(grid);
  const holesAfter = tacticsColumnHoles(score.grid);
  const openedColumns = score.opened > 0 ? holesAfter.flatMap((count, column) => count < holesBefore[column]! ? [column] : []) : [];
  const blow = blowing ? tacticsBlowPreview(grid, { piece: landing.type, cells: score.cells, player: score.player }) : null;
  const falling = burn ? burnFalls(grid, score.burned).map(({ x, from }) => ({ x, y: from })) : blow?.falling ?? [];
  const heat = diagram.heat ?? 0;
  return {
    top, before: grid, start: diagram.spin ? dropped : start, landing, burn, heat, pot: diagram.pot ?? 0,
    dangerRows: Math.max(0, grid.dimensions.visibleTop + TACTICS_DANGER_ROWS - top), score, newHoles, openedColumns, falling, caption: diagram.caption,
    blow: blowing,
    pushedLeft: blow?.left ?? [],
    pushedRight: blow?.right ?? [],
    ...(diagram.spin ? { spin: diagram.spin.turn } : {}),
    values: {
      perfect: TACTICS_PERFECT_CLEAR_BONUS, pot: diagram.pot ?? 0, holes: score.newHoles, tax: TACTICS_HOLE_TAX,
      penalty: TACTICS_OVERFLOW_PENALTY, cost: TACTICS_BURN_COST, open: TACTICS_OPEN_BONUS, heat: tacticsHeatMultiplier(heat),
      blowBonus: TACTICS_BLOW_BONUS,
      // The worked example: your cleared cells, theirs, and your multiplied finisher bonus.
      yours: score.awards[0]! - score.bonus - score.potWon, theirs: score.awards[1]!, bonus: score.bonus, total: score.awards[0]!,
    },
  };
}

export const TACTICS_DIAGRAM_IDS = [
  'finisher', 'tSpin', 'perfect', 'heat', 'pot', 'holeTax', 'danger', 'burn', 'fall', 'hang', 'open', 'blow',
] as const;
export type TacticsDiagramId = (typeof TACTICS_DIAGRAM_IDS)[number];

export const TACTICS_DIAGRAMS: Record<TacticsDiagramId, TacticsDiagram> = {
  finisher: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '.ss.....t.',
      'ssJJ...ttt',
    ],
    piece: 'L', rotation: 0, left: 4,
    caption: 'Both players built this row, and your L finishes it. Each cleared cell pays 1 point to whoever placed it, and you also earn the finisher bonus for a single.',
  },
  tSpin: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      'll........',
      'ljjj......',
      'JSS...zzoo',
      'SSII.IIzoo',
    ],
    piece: 'T', rotation: 2, left: 3, spin: { from: 1, turn: 'cw' },
    caption: 'Turning the T into the slot as its last move makes a full T-spin, so the finisher bonus for this double is doubled.',
  },
  perfect: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      'JJJL..zzss',
      'JLLL..zzss',
    ],
    piece: 'O', rotation: 0, left: 4,
    caption: 'This O clears the last two rows and empties the whole well, so the finisher bonus gains {{perfect}} for a perfect clear.',
  },
  heat: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      '........L.',
      'j.......L.',
      'jJJJ..ooLL',
      'jjss..TTTo',
    ],
    piece: 'O', rotation: 0, left: 4, heat: 2,
    caption: "Example: with heat at ×{{heat}}, you finish a double that holds {{yours}} of your cells and {{theirs}} of another player's. You score {{yours}} + {{bonus}} = {{total}}, and they score {{theirs}}.",
  },
  pot: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '.t..ss.L..',
      'tttssJJLL.',
    ],
    piece: 'I', rotation: 1, left: 9, pot: 6,
    caption: 'Turns that cleared nothing have filled the pot with {{pot}}. Your I clears a line and takes the whole pot as well.',
  },
  holeTax: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '......oo..',
      'J..jjjoo..',
    ],
    piece: 'I', rotation: 0, left: 0,
    caption: 'Your I covers {{holes}} empty cells. Each new covered hole costs you {{tax}}, so blocking with gaps is never free.',
  },
  danger: {
    window: 'top',
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      'l...OO..z.',
      'llJ.OOtzz.',
      'sJJJttt.zj',
      'ssiiiiOO.j',
    ],
    piece: 'O', rotation: 0, left: 4,
    caption: 'This O ends above the dashed danger line. Its player loses {{penalty}} points, and everything above the line is wiped.',
  },
  burn: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '..jj..ll..',
      'JJjjJJll.L',
    ],
    piece: 'O', rotation: 0, left: 2, burn: true,
    caption: 'Burning this O destroys it and the blocks touching its sides (crossed). No column opens, so you pay {{cost}}; the other player loses nothing for their burned blocks.',
  },
  fall: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      '...j......',
      '...jjj....',
      '...t.t....',
      '...TTTZZ..',
    ],
    piece: 'O', rotation: 0, left: 1, burn: true,
    caption: 'Burning this O destroys the blocks holding up the left of their J. Each J block with nothing under it falls straight down, and the one still resting on a block stays. The gap the J covered fills, so you earn +{{open}}.',
  },
  hang: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '.jiiii....',
      '.j........',
      '.j.T.T....',
    ],
    piece: 'I', rotation: 1, left: 0, burn: true,
    caption: 'Burning this I destroys the J holding up their I. With nothing under them, the I’s blocks fall one by one, each as far as it can, so they land at different heights. The gaps it covered fill, so you earn +{{open}}.',
  },
  open: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '.....oo...',
      'J....oo...',
      'JJJjjs.lll',
    ],
    piece: 'I', rotation: 1, left: 7, burn: true,
    caption: 'Their O covers an empty cell. Burning an I beside it destroys the cover and opens the column, so you earn +{{open}} instead of paying the burn cost.',
  },
  blow: {
    rows: [
      '..........',
      '..........',
      '..........',
      '..........',
      '..........',
      '.....t....',
      'lll..tt.oo',
      'jjj...z.oo',
    ],
    piece: 'O', rotation: 0, left: 3, blow: true,
    caption: 'Blowing this O shoves the rows beside it outward. Their blocks at the left wall are knocked out of the well; on the right, their T slides one column and its loose blocks fall, filling the hole it covered, while their O past the gap stays. Fewer holes are covered, so you earn +{{blowBonus}}.',
  },
};
