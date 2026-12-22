import { bagFrom, createBag, cloneBag, drawPiece, type Bag } from './bag';
import {
  absoluteCells, adaptiveSpawnPosition, cellIndex, chargeSlot, clearRows, cloneGrid, collides, createGrid,
  dropDistance, findFullRows, isGridEmpty, lockCells, packCell, type Grid,
} from './board';
import { boardDimensions, MAX_PLAYERS, STANDARD_BOARD, type BoardDimensions } from './constants';
import { PIECE_TYPES, PIECES, type Cell, type PieceType } from './pieces';
import { createRng, shuffleInPlace } from './rng';
import { detectTSpin, type TSpin } from './scoring';
import { applyKick, kicksFor, rotationOrigin, targetRotation, type RotationDirection } from './srs';
import { DEFAULT_BLOCK_GEOMETRY, type ActivePiece, type BlockGeometry, type RotationMode } from './types';
import {
  PROJECTED_SPAWN_ORIENTATION, projectedPlanarRotation,
} from './projected3d';
import { turnProjectedPiece, type ProjectedTurn } from './projectedTurn';

/*
 * Tactics: a turn-based shared well. Each turn one player plays the front market piece (or
 * swaps it with their personal hold), steers it without gravity, and hard-drops it. The rest of
 * the market is only a preview, so a player cannot shop for a harmless piece to block with. Cells
 * remember their owner in the high nibble, which the real-time game uses for power charges.
 */

export const TACTICS_MARKET_SIZE = 3;
export const TACTICS_MIN_PLAYERS = 2;
export const TACTICS_MAX_PLAYERS = MAX_PLAYERS;
export const TACTICS_MAX_PIECES_PER_PLAYER = 50;
/** The start area: rows below the visible top that must stay empty after a placement settles. */
export const TACTICS_DANGER_ROWS = 4;
/** Rows below the start area, so the stack can never grow taller than this without crossing the danger line. */
export const TACTICS_PIT_ROWS = 6;
/** The Tactics well: the start area over a shallow pit, with the usual hidden rows above for spawning. */
export const TACTICS_BOARD: BoardDimensions = boardDimensions(STANDARD_BOARD.width, TACTICS_DANGER_ROWS + TACTICS_PIT_ROWS);

function sameDimensions(a: BoardDimensions, b: BoardDimensions): boolean {
  return a.width === b.width && a.height === b.height && a.visibleHeight === b.visibleHeight && a.visibleTop === b.visibleTop;
}

/**
 * Boards a Tactics round may hold. Rounds started before the shallow pit used the standard 20-row well;
 * one restored from such a checkpoint keeps it until it finishes, since every rule reads the grid's own size.
 */
export function isTacticsBoard(dimensions: BoardDimensions): boolean {
  return sameDimensions(dimensions, TACTICS_BOARD) || sameDimensions(dimensions, STANDARD_BOARD);
}

/** The board whose cell count is `cells`, for decoding a view that carries only its cells. */
export function tacticsBoardForCells(cells: number): BoardDimensions | null {
  for (const board of [TACTICS_BOARD, STANDARD_BOARD]) if (board.width * board.height === cells) return { ...board };
  return null;
}
export const TACTICS_OVERFLOW_PENALTY = 10;
export const TACTICS_MAX_PATH = 128;
/** Paid to whoever completes the clear, indexed by lines; a full T-spin doubles it. */
export const TACTICS_FINISHER_BONUS: readonly number[] = [0, 2, 5, 8, 12];
/** Added to the finisher bonus when a clear empties the whole well; heat multiplies it too. */
export const TACTICS_PERFECT_CLEAR_BONUS = 20;
/** Clearing turns in a row, shared by everyone; each level adds half the finisher bonus again. */
export const TACTICS_MAX_HEAT = 6;

export function tacticsHeatMultiplier(heat: number): number {
  return 1 + Math.min(heat, TACTICS_MAX_HEAT) / 2;
}

/** Every turn that clears nothing adds this to the shared pot, which the next clear pays to its finisher. */
export const TACTICS_POT_PER_TURN = 2;
export const TACTICS_POT_MAX = 30;
/** Every burn costs the burner this; the owners of burned blocks lose nothing. */
export const TACTICS_BURN_COST = 2;
/** Paid instead of the burn cost when a burn leaves some column with fewer covered holes. */
export const TACTICS_OPEN_BONUS = 5;
/** Paid per empty cell a built piece newly covers, so blocking with holes is never free. */
export const TACTICS_HOLE_TAX = 1;
/** Paid when a blow leaves the well with fewer covered holes than before the turn. */
export const TACTICS_BLOW_BONUS = 5;

export const TACTICS_FREE_SECONDS = 20;
export const TACTICS_PENALTY_EVERY_SECONDS = 5;
/** When a turn's time runs out the piece drops where it is. */
export const TACTICS_TURN_SECONDS = 60;

export function tacticsTimePenalty(seconds: number): number {
  return Math.max(0, Math.floor((seconds - TACTICS_FREE_SECONDS) / TACTICS_PENALTY_EVERY_SECONDS));
}

/** Paid for a timed turn dropped inside the free period; untimed turns never earn it. */
export const TACTICS_SPEED_BONUS = 1;

export function tacticsSpeedBonus(seconds: number | undefined): number {
  return seconds !== undefined && seconds < TACTICS_FREE_SECONDS ? TACTICS_SPEED_BONUS : 0;
}

export const TACTICS_STEPS = ['left', 'right', 'down', 'cw', 'ccw', 'flip', 'tilt'] as const;
export type TacticsStep = (typeof TACTICS_STEPS)[number];

export const TACTICS_LENGTHS = ['quick', 'standard', 'long'] as const;
export type TacticsLength = (typeof TACTICS_LENGTHS)[number];

const STANDARD_PIECES: Record<number, number> = { 2: 20, 3: 15, 4: 12, 5: 10, 6: 8 };
const LENGTH_SCALE: Record<TacticsLength, number> = { quick: 0.5, standard: 1, long: 2 };

export function tacticsPiecesFor(players: number, length: TacticsLength): number {
  return Math.round((STANDARD_PIECES[players] ?? 12) * LENGTH_SCALE[length]);
}

export interface TacticsConfig {
  seed: number;
  players: number;
  piecesPerPlayer: number;
  /** Seat that takes the first turn, so rematches can rotate the last-move advantage. */
  firstPlayer?: number;
  rotationMode?: RotationMode;
  blockGeometry?: BlockGeometry;
}

export interface TacticsPiece extends ActivePiece {
  /** The last successful step was a rotation; with `kickIndex` this decides T-spins. */
  rotatedLast: boolean;
  kickIndex: number;
}

export interface TacticsState {
  readonly config: Readonly<Required<TacticsConfig>>;
  readonly grid: Grid;
  readonly bag: Bag;
  readonly market: readonly PieceType[];
  readonly holds: readonly PieceType[];
  readonly scores: readonly number[];
  /** Lines each player completed as the finisher, the score tie-breaker. */
  readonly lines: readonly number[];
  readonly turn: number;
  /** Pieces dealt from the bag so far, which locates the current 7-bag boundary. */
  readonly drawn: number;
  /** Clearing turns in a row; the next clear's bonus is multiplied by `tacticsHeatMultiplier`. */
  readonly heat: number;
  /** Points waiting for the next clear's finisher. */
  readonly pot: number;
}

/** Everything a player may see: the whole state except the seed and the bag's order. */
export interface TacticsView {
  readonly config: Readonly<Omit<Required<TacticsConfig>, 'seed'>>;
  readonly grid: Grid;
  readonly market: readonly PieceType[];
  readonly holds: readonly PieceType[];
  readonly scores: readonly number[];
  readonly lines: readonly number[];
  readonly turn: number;
  readonly heat: number;
  readonly pot: number;
  /** Sorted, so a viewer learns what is left in the bag but not its order. */
  readonly bagRemaining: readonly PieceType[];
}

type TacticsTurnOrder = Pick<TacticsView, 'config' | 'turn'>;

export interface TacticsTurn {
  /** Must equal `state.turn`, so a stale or duplicated submission cannot apply twice. */
  turn: number;
  /** Index of the played market piece, below `TACTICS_MARKET_CHOICES`. */
  pick: number;
  /** Place the held piece and keep the front piece in hold instead. */
  fromHold: boolean;
  path: readonly TacticsStep[];
  /** Burn instead of build: the piece destroys the blocks beside it and vanishes. Absent means build. */
  burn?: boolean;
  /** Blow instead of build: the piece locks and shoves the rows beside it outward. Never with `burn`. */
  blow?: boolean;
  /** Whole seconds the player took, measured outside the rules; absent means untimed. */
  seconds?: number;
}

export type TacticsAction = 'build' | 'burn' | 'blow';
export const TACTICS_ACTIONS: readonly TacticsAction[] = ['build', 'burn', 'blow'];

export function tacticsTurnAction(turn: Pick<TacticsTurn, 'burn' | 'blow'>): TacticsAction {
  return turn.burn === true ? 'burn' : turn.blow === true ? 'blow' : 'build';
}

export type TacticsRejection =
  | 'finished' | 'staleTurn' | 'badPick' | 'pathTooLong' | 'illegalStep' | 'blocked' | 'badTime' | 'badBurn' | 'badBlow';

export interface TacticsOutcome {
  player: number;
  piece: PieceType;
  cells: Cell[];
  clearedRows: number[];
  tSpin: TSpin;
  bonus: number;
  /** Heat the bonus was multiplied with; zero when the turn cleared nothing. */
  heat: number;
  /** Points lost to the turn clock. */
  timePenalty: number;
  /** Fixed points for a quick timed turn. */
  speedBonus: number;
  /** The pot the finisher collected; zero when the turn cleared nothing. */
  potWon: number;
  /** Empty cells this build newly covered, each taxed `TACTICS_HOLE_TAX`. */
  newHoles: number;
  holeTax: number;
  perfectClear: boolean;
  /** Points each player gained or lost this turn. */
  awards: number[];
  overflow: boolean;
  /** The piece burned instead of locking. */
  burn: boolean;
  /** Blocks the burn destroyed, before anything fell. */
  burned: Cell[];
  /** Columns the burn left with fewer covered holes; any at all pays `TACTICS_OPEN_BONUS` instead of the cost. */
  opened: number;
  /** The piece locked and shoved the rows beside it. */
  blow: boolean;
  /** Blocks the blow moved, including the ones it knocked out. */
  pushed: number;
  /** Blocks the blow pushed past a wall, where they stood before. */
  knocked: Cell[];
  /** `TACTICS_BLOW_BONUS` when the blow left fewer covered holes, else zero. */
  blowBonus: number;
}

export type TacticsTurnResult =
  | { ok: true; state: TacticsState; outcome: TacticsOutcome }
  | { ok: false; reason: TacticsRejection };

export interface TacticsPlacement {
  /** The landed piece, after the final hard drop. */
  piece: TacticsPiece;
  path: TacticsStep[];
  tSpin: TSpin;
}

function isIntegerIn(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

/** `board` is only ever the legacy standard well, for a round restored from before the shallow pit. */
export function createTacticsState(config: TacticsConfig, board: BoardDimensions = TACTICS_BOARD): TacticsState {
  const {
    seed, players, piecesPerPlayer, firstPlayer = 0, rotationMode = 'srs',
    blockGeometry = DEFAULT_BLOCK_GEOMETRY,
  } = config;
  if (!isIntegerIn(seed, 0, 0xffffffff)) throw new RangeError('Tactics seed must be a uint32');
  if (!isIntegerIn(players, TACTICS_MIN_PLAYERS, TACTICS_MAX_PLAYERS)) {
    throw new RangeError(`Tactics needs ${TACTICS_MIN_PLAYERS}-${TACTICS_MAX_PLAYERS} players`);
  }
  if (!isIntegerIn(piecesPerPlayer, 1, TACTICS_MAX_PIECES_PER_PLAYER)) {
    throw new RangeError('Tactics pieces per player out of range');
  }
  if (!isIntegerIn(firstPlayer, 0, players - 1)) throw new RangeError('Tactics first player out of range');

  const bag = createBag(createRng(seed));
  // Holds are dealt in turn order before the market, so every hold swap is a clean trade.
  const holds = Array.from({ length: players }, () => drawPiece(bag));
  const market = Array.from({ length: TACTICS_MARKET_SIZE }, () => drawPiece(bag));
  return {
    config: { seed, players, piecesPerPlayer, firstPlayer, rotationMode, blockGeometry },
    grid: createGrid(board),
    bag,
    market,
    holds,
    scores: new Array<number>(players).fill(0),
    lines: new Array<number>(players).fill(0),
    turn: 0,
    drawn: players + TACTICS_MARKET_SIZE,
    heat: 0,
    pot: 0,
  };
}

export function tacticsTotalTurns(state: TacticsTurnOrder): number {
  return state.config.players * state.config.piecesPerPlayer;
}

export function isTacticsFinished(state: TacticsTurnOrder): boolean {
  return state.turn >= tacticsTotalTurns(state);
}

export function tacticsCurrentPlayer(state: TacticsTurnOrder): number {
  return (state.config.firstPlayer + state.turn) % state.config.players;
}

/** The owning seat of a locked cell, or -1 for an empty cell. */
export function tacticsOwnerAt(grid: Grid, x: number, y: number): number {
  const { width, height } = grid.dimensions;
  if (x < 0 || x >= width || y < 0 || y >= height) return -1;
  const packed = grid.cells[cellIndex(grid.dimensions, x, y)] as number;
  return packed === 0 ? -1 : chargeSlot(packed) - 1;
}

/** Piece types still to come out of the current 7-bag, sorted so their order stays hidden. */
export function tacticsBagRemaining(state: TacticsState): PieceType[] {
  const left = (PIECE_TYPES.length - (state.drawn % PIECE_TYPES.length)) % PIECE_TYPES.length;
  const upcoming = left === 0 ? [...PIECE_TYPES] : state.bag.queue.slice(0, left);
  return upcoming.sort((a, b) => PIECE_TYPES.indexOf(a) - PIECE_TYPES.indexOf(b));
}

export function tacticsPublicView(state: TacticsState): TacticsView {
  const { seed: _seed, ...config } = state.config;
  return {
    config,
    grid: state.grid,
    market: state.market,
    holds: state.holds,
    scores: state.scores,
    lines: state.lines,
    turn: state.turn,
    heat: state.heat,
    pot: state.pot,
    bagRemaining: tacticsBagRemaining(state),
  };
}

/**
 * A state a CPU can search from, rebuilt from what every player sees. The rest of the current bag
 * is dealt in an order drawn from `seed`, because the real order is hidden; the first two market
 * pieces, every hold and the bag's remaining types are exact, which is all a CPU's choice reads.
 */
export function tacticsStateFromView(view: TacticsView, seed: number): TacticsState {
  const rng = createRng(seed >>> 0);
  const remaining = [...view.bagRemaining];
  shuffleInPlace(rng, remaining);
  return {
    config: { ...view.config, seed: seed >>> 0 },
    grid: { dimensions: { ...view.grid.dimensions }, cells: Uint8Array.from(view.grid.cells) },
    bag: bagFrom(rng, remaining),
    market: [...view.market],
    holds: [...view.holds],
    scores: [...view.scores],
    lines: [...view.lines],
    turn: view.turn,
    // Only its position within the 7-bag matters, and that is what the remaining types encode.
    drawn: (PIECE_TYPES.length - (remaining.length % PIECE_TYPES.length)) % PIECE_TYPES.length,
    heat: view.heat,
    pot: view.pot,
  };
}

export function spawnTacticsPiece(
  grid: Grid,
  type: PieceType,
  blockGeometry: BlockGeometry = DEFAULT_BLOCK_GEOMETRY,
): TacticsPiece | null {
  const { x, y } = adaptiveSpawnPosition(grid, type);
  const projectedOrientation = blockGeometry === 'projected3d' ? PROJECTED_SPAWN_ORIENTATION : undefined;
  if (collides(grid, type, 0, x, y, projectedOrientation)) return null;
  return {
    type, rotation: 0, x, y, rotatedLast: false, kickIndex: 0,
    ...(projectedOrientation === undefined ? {} : { projectedOrientation }),
  };
}

const STEP_OFFSETS: Partial<Record<TacticsStep, Cell>> = {
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
  down: { x: 0, y: 1 },
};

/** One movement with the reducer's kick rules, or null when it is refused. */
export function stepTacticsPiece(
  grid: Grid,
  piece: TacticsPiece,
  step: TacticsStep,
  rotationMode: RotationMode = 'srs',
): TacticsPiece | null {
  const offset = STEP_OFFSETS[step];
  if (offset) {
    const x = piece.x + offset.x;
    const y = piece.y + offset.y;
    if (collides(grid, piece.type, piece.rotation, x, y, piece.projectedOrientation)) return null;
    return { ...piece, x, y, rotatedLast: false, kickIndex: 0 };
  }

  if (piece.projectedOrientation !== undefined) {
    const turned = turnProjectedPiece(
      grid, { ...piece, projectedOrientation: piece.projectedOrientation }, step as ProjectedTurn, rotationMode,
    );
    if (!turned) return null;
    return {
      ...piece, projectedOrientation: turned.projectedOrientation, rotation: turned.rotation, x: turned.x, y: turned.y,
      rotatedLast: true, kickIndex: turned.kickIndex,
    };
  }

  if (step === 'tilt') return null;

  const to = targetRotation(piece.rotation, step as RotationDirection);
  const kicks = kicksFor(piece.type, piece.rotation, to);
  const origin = rotationOrigin(piece, to, rotationMode);
  for (let i = 0; i < kicks.length; i++) {
    const kicked = applyKick(origin.x, origin.y, kicks[i] as Cell);
    if (collides(grid, piece.type, to, kicked.x, kicked.y)) continue;
    return { ...piece, rotation: to, x: kicked.x, y: kicked.y, rotatedLast: true, kickIndex: i };
  }
  return null;
}

/** Hard drop; falling any distance cancels a pending T-spin, as in the real-time reducer. */
export function landTacticsPiece(grid: Grid, piece: TacticsPiece): TacticsPiece {
  const distance = dropDistance(
    grid, piece.type, piece.rotation, piece.x, piece.y, piece.projectedOrientation,
  );
  if (distance === 0) return piece;
  return { ...piece, y: piece.y + distance, rotatedLast: false, kickIndex: 0 };
}

function tSpinOf(grid: Grid, piece: TacticsPiece): TSpin {
  if (piece.type !== 'T') return 'none';
  const rotation = piece.projectedOrientation === undefined
    ? piece.rotation
    : projectedPlanarRotation(piece.type, piece.projectedOrientation);
  return rotation === null ? 'none' : detectTSpin(
    grid, rotation, piece.x, piece.y, piece.rotatedLast, piece.kickIndex,
  );
}

/** Only the first market pieces may be played; the rest is a preview of what comes next. */
export const TACTICS_MARKET_CHOICES = 2;

export function tacticsPieceFor(
  state: Pick<TacticsView, 'config' | 'turn' | 'market' | 'holds'>,
  pick: number,
  fromHold: boolean,
): PieceType | null {
  if (!Number.isInteger(pick) || pick < 0 || pick >= Math.min(TACTICS_MARKET_CHOICES, state.market.length)) return null;
  const player = tacticsCurrentPlayer(state);
  return fromHold ? (state.holds[player] as PieceType) : (state.market[pick] as PieceType);
}

/** What a landed piece earns before the turn clock, from public state alone. */
export interface TacticsPlacementScore {
  player: number;
  cells: Cell[];
  clearedRows: number[];
  tSpin: TSpin;
  bonus: number;
  heat: number;
  potWon: number;
  newHoles: number;
  holeTax: number;
  perfectClear: boolean;
  overflow: boolean;
  burn: boolean;
  burned: Cell[];
  opened: number;
  blow: boolean;
  pushed: number;
  knocked: Cell[];
  blowBonus: number;
  awards: number[];
  /** The well after clearing and any danger-row wipe. */
  grid: Grid;
}

/** Per column, empty cells with a block somewhere above them, hidden rows included. */
export function tacticsColumnHoles(grid: Grid): number[] {
  const { width, height } = grid.dimensions;
  const holes = new Array<number>(width).fill(0);
  for (let x = 0; x < width; x++) {
    let covered = false;
    for (let y = 0; y < height; y++) {
      if (grid.cells[cellIndex(grid.dimensions, x, y)] !== 0) covered = true;
      else if (covered) holes[x] = (holes[x] as number) + 1;
    }
  }
  return holes;
}

export function tacticsCoveredHoles(grid: Grid): number {
  return tacticsColumnHoles(grid).reduce((sum, holes) => sum + holes, 0);
}

/** Columns with fewer covered holes after a turn than before it. */
export function tacticsOpenedColumns(before: Grid, after: Grid): number {
  const was = tacticsColumnHoles(before);
  return tacticsColumnHoles(after).filter((holes, x) => holes < (was[x] as number)).length;
}

/** Blocks sharing a side with the landed piece, which a burn destroys; walls and the floor are not blocks. */
export function tacticsBurnTargets(grid: Grid, piece: TacticsPiece): Cell[] {
  const { width, height } = grid.dimensions;
  const own = absoluteCells(piece.type, piece.rotation, piece.x, piece.y, piece.projectedOrientation);
  const inPiece = (x: number, y: number) => own.some((cell) => cell.x === x && cell.y === y);
  const found = new Map<number, Cell>();
  for (const cell of own) {
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const x = cell.x + dx;
      const y = cell.y + dy;
      if (x < 0 || x >= width || y < 0 || y >= height || inPiece(x, y)) continue;
      if (grid.cells[cellIndex(grid.dimensions, x, y)] !== 0) found.set(y * width + x, { x, y });
    }
  }
  return [...found.values()].sort((a, b) => a.y - b.y || a.x - b.x);
}

export interface TacticsFall {
  x: number;
  from: number;
  to: number;
}

/**
 * Where each block comes to rest after a burn, so screens can animate the same fall the rules apply. Burned cells
 * become gaps; any block touching a gap with an empty cell below falls straight down as far as it can, and the
 * cell it leaves is a new gap, until nothing moves. Blocks resting on something stay, even over a gap.
 */
export function burnFalls(grid: Grid, targets: readonly Cell[]): TacticsFall[] {
  const cleared = cloneGrid(grid);
  const gaps = targets.map(({ x, y }) => cellIndex(grid.dimensions, x, y));
  for (const gap of gaps) cleared.cells[gap] = 0;
  return cascadeFalls(cleared, gaps, []);
}

/**
 * The burn cascade from already empty `gaps`, also dropping any `seeds` block left with nothing under it.
 * Falls are reported against `grid`.
 */
function cascadeFalls(grid: Grid, initialGaps: readonly number[], seeds: readonly number[]): TacticsFall[] {
  const { width, height } = grid.dimensions;
  const size = width * height;
  // The original index of the block now in each cell, or -1.
  const at = new Int32Array(size).fill(-1);
  for (let index = 0; index < size; index++) if (grid.cells[index] !== 0) at[index] = index;

  const neighbours = (index: number) => {
    const x = index % width;
    const list: number[] = [];
    if (x > 0) list.push(index - 1);
    if (x < width - 1) list.push(index + 1);
    if (index >= width) list.push(index - width);
    if (index + width < size) list.push(index + width);
    return list;
  };
  const unsupported = (index: number) => index + width < size && at[index + width] === -1;
  let gaps = [...initialGaps];
  let pending = [...seeds];
  while (gaps.length > 0 || pending.length > 0) {
    const loose = new Set<number>();
    for (const index of pending) if (at[index] !== -1 && unsupported(index)) loose.add(index);
    for (const gap of gaps) {
      for (const next of neighbours(gap)) if (at[next] !== -1 && unsupported(next)) loose.add(next);
    }
    gaps = [];
    pending = [];
    // Lowest row first, so a block lands on whatever below it has already fallen.
    const order = [...loose].sort((a, b) => Math.floor(b / width) - Math.floor(a / width) || a - b);
    for (const index of order) {
      let to = index;
      while (unsupported(to)) to += width;
      if (to === index) continue;
      at[to] = at[index] as number;
      at[index] = -1;
      gaps.push(index);
    }
  }

  const falls: TacticsFall[] = [];
  for (let index = 0; index < size; index++) {
    const block = at[index] as number;
    if (block !== -1 && block !== index) falls.push({ x: block % width, from: Math.floor(block / width), to: Math.floor(index / width) });
  }
  return falls;
}

function applyFalls(grid: Grid, falls: readonly TacticsFall[]): Grid {
  const next = cloneGrid(grid);
  const at = (x: number, y: number) => cellIndex(grid.dimensions, x, y);
  for (const { x, from } of falls) next.cells[at(x, from)] = 0;
  for (const { x, from, to } of falls) next.cells[at(x, to)] = grid.cells[at(x, from)] as number;
  return next;
}

/** Removes burned blocks and lets the rest settle as `burnFalls` describes. */
export function settleBurn(grid: Grid, targets: readonly Cell[]): Grid {
  const cleared = cloneGrid(grid);
  for (const { x, y } of targets) cleared.cells[cellIndex(grid.dimensions, x, y)] = 0;
  return applyFalls(cleared, burnFalls(grid, targets));
}

/** One block a blow moves one column sideways. */
export interface TacticsShift {
  y: number;
  from: number;
  to: number;
}

export interface TacticsBlow {
  /** Blocks moved one column away from the piece, where they stood and where they go. */
  shifts: TacticsShift[];
  /** Blocks pushed past a wall, which leave the well. */
  knocked: Cell[];
  /** The well after the push with the piece locked, before anything falls. */
  pushed: Grid;
  /** What then falls in `pushed`, by the burn cascade. */
  falls: TacticsFall[];
}

/**
 * A blow: in every row the piece covers, the unbroken line of blocks touching it on a side moves one column outward
 * into the gap that ends it; a line reaching the wall knocks its wall block out of the well. Blocks beyond a gap and
 * a side whose neighbour is empty stay. The piece then locks and anything left unsupported falls as after a burn.
 */
export function tacticsBlow(grid: Grid, landed: Pick<TacticsOutcome, 'piece' | 'cells' | 'player'>): TacticsBlow {
  const { width, height } = grid.dimensions;
  const at = (x: number, y: number) => cellIndex(grid.dimensions, x, y);
  const filled = (x: number, y: number) => grid.cells[at(x, y)] !== 0;
  const pieceCells = landed.cells.filter(({ x, y }) => x >= 0 && x < width && y >= 0 && y < height);
  const pushed = cloneGrid(grid);
  const shifts: TacticsShift[] = [];
  const knocked: Cell[] = [];
  const rows = new Map<number, { min: number; max: number }>();
  for (const { x, y } of pieceCells) {
    const row = rows.get(y);
    rows.set(y, row ? { min: Math.min(row.min, x), max: Math.max(row.max, x) } : { min: x, max: x });
  }
  for (const [y, { min, max }] of [...rows].sort((a, b) => a[0] - b[0])) {
    if (min > 0 && filled(min - 1, y)) {
      let start = min - 1;
      while (start > 0 && filled(start - 1, y)) start--;
      for (let x = start; x < min; x++) {
        if (x === 0) knocked.push({ x, y });
        else {
          shifts.push({ y, from: x, to: x - 1 });
          pushed.cells[at(x - 1, y)] = grid.cells[at(x, y)] as number;
        }
      }
      pushed.cells[at(min - 1, y)] = 0;
    }
    if (max < width - 1 && filled(max + 1, y)) {
      let end = max + 1;
      while (end < width - 1 && filled(end + 1, y)) end++;
      for (let x = end; x > max; x--) {
        if (x === width - 1) knocked.push({ x, y });
        else {
          shifts.push({ y, from: x, to: x + 1 });
          pushed.cells[at(x + 1, y)] = grid.cells[at(x, y)] as number;
        }
      }
      pushed.cells[at(max + 1, y)] = 0;
    }
  }
  const gaps: number[] = [];
  for (const y of rows.keys()) {
    for (let x = 0; x < width; x++) if (filled(x, y) && pushed.cells[at(x, y)] === 0) gaps.push(at(x, y));
  }
  const value = packCell(PIECES[landed.piece].value, landed.player + 1);
  for (const { x, y } of pieceCells) pushed.cells[at(x, y)] = value;
  const falls = cascadeFalls(pushed, gaps, shifts.map(({ y, to }) => at(to, y)));
  knocked.sort((a, b) => a.y - b.y || a.x - b.x);
  return { shifts, knocked, pushed, falls };
}

/** The well after a blow has pushed, locked its piece and let everything settle. */
export function settleBlow(grid: Grid, landed: Pick<TacticsOutcome, 'piece' | 'cells' | 'player'>): Grid {
  const blow = tacticsBlow(grid, landed);
  return applyFalls(blow.pushed, blow.falls);
}

/** What a blow will move, each block where it stands before the blow; falling piece cells are on the piece. */
export interface TacticsBlowPreview {
  left: Cell[];
  right: Cell[];
  knocked: Cell[];
  falling: Cell[];
}

export function tacticsBlowPreview(grid: Grid, landed: Pick<TacticsOutcome, 'piece' | 'cells' | 'player'>): TacticsBlowPreview {
  const blow = tacticsBlow(grid, landed);
  const origin = new Map(blow.shifts.map(({ y, from, to }) => [y * grid.dimensions.width + to, from]));
  return {
    left: blow.shifts.filter(({ from, to }) => to < from).map(({ y, from }) => ({ x: from, y })),
    right: blow.shifts.filter(({ from, to }) => to > from).map(({ y, from }) => ({ x: from, y })),
    knocked: blow.knocked,
    falling: blow.falls.map(({ x, from }) => ({ x: origin.get(from * grid.dimensions.width + x) ?? x, y: from })),
  };
}

export function tacticsAnimates(outcome: Pick<TacticsOutcome, 'burn' | 'blow' | 'pushed' | 'clearedRows'>): boolean {
  return outcome.burn || (outcome.blow && outcome.pushed > 0) || outcome.clearedRows.length > 0;
}

export interface TacticsAnimationPhase {
  start: number;
  end: number;
}

/** When each stage of a turn's animation plays, in milliseconds; stages where nothing moves are left out. */
export interface TacticsAnimationTimeline {
  duration: number;
  flame: TacticsAnimationPhase | null;
  push: TacticsAnimationPhase | null;
  fall: TacticsAnimationPhase | null;
  flash: TacticsAnimationPhase | null;
  dissolve: TacticsAnimationPhase | null;
  collapse: TacticsAnimationPhase | null;
}

type AnimationStage = Exclude<keyof TacticsAnimationTimeline, 'duration'>;

// Relative stage weights: falling and collapsing blocks move quickly; the flame and flash give time to see what goes.
const BURN_CLEAR_STAGES: [AnimationStage, number][] =
  [['flame', 1250], ['fall', 625], ['flash', 1000], ['dissolve', 600], ['collapse', 450]];
const BURN_STAGES: [AnimationStage, number][] = [['flame', 1750], ['fall', 1625]];
const BLOW_CLEAR_STAGES: [AnimationStage, number][] =
  [['push', 1250], ['fall', 625], ['flash', 1000], ['dissolve', 600], ['collapse', 450]];
const BLOW_STAGES: [AnimationStage, number][] = [['push', 1750], ['fall', 1625]];
const CLEAR_STAGES: [AnimationStage, number][] = [['flash', 2500], ['dissolve', 1250], ['collapse', 625]];

/** Every burn or line clear plays out this long; the next turn waits for it. */
export const TACTICS_ANIMATION_MS = 2000;

/** Whether any visible block sits above a cleared row and so has to collapse into it. */
function collapses(grid: Grid, extra: readonly Cell[], rows: readonly number[]): boolean {
  const cleared = new Set(rows);
  const lowest = Math.max(...rows);
  const { width, visibleTop } = grid.dimensions;
  if (extra.some(({ y }) => y >= visibleTop && y < lowest && !cleared.has(y))) return true;
  for (let y = visibleTop; y < lowest; y++) {
    if (cleared.has(y)) continue;
    for (let x = 0; x < width; x++) if (grid.cells[cellIndex(grid.dimensions, x, y)] !== 0) return true;
  }
  return false;
}

/**
 * The stages a turn's burn, blow or clear plays through from the board it dropped on, shared by the screens that
 * draw it and the server that delays the next turn. Null for a turn that only locks its piece.
 */
export function tacticsAnimationTimeline(
  before: Grid,
  outcome: Pick<TacticsOutcome, 'burn' | 'burned' | 'blow' | 'pushed' | 'piece' | 'player' | 'cells' | 'clearedRows'>,
): TacticsAnimationTimeline | null {
  if (!tacticsAnimates(outcome)) return null;
  const rows = outcome.clearedRows;
  const skip = new Set<AnimationStage>();
  const blow = outcome.blow ? tacticsBlow(before, outcome) : null;
  if (outcome.burn && burnFalls(before, outcome.burned).length === 0) skip.add('fall');
  if (blow && blow.falls.length === 0) skip.add('fall');
  if (blow && blow.shifts.length + blow.knocked.length === 0) skip.add('push');
  if (rows.length > 0) {
    const collapsing = outcome.burn
      ? collapses(settleBurn(before, outcome.burned), [], rows)
      : blow ? collapses(applyFalls(blow.pushed, blow.falls), [], rows) : collapses(before, outcome.cells, rows);
    if (!collapsing) skip.add('collapse');
  }
  const timeline: TacticsAnimationTimeline = {
    duration: TACTICS_ANIMATION_MS, flame: null, push: null, fall: null, flash: null, dissolve: null, collapse: null,
  };
  const stages = (outcome.burn ? rows.length > 0 ? BURN_CLEAR_STAGES : BURN_STAGES
    : blow ? rows.length > 0 ? BLOW_CLEAR_STAGES : BLOW_STAGES : CLEAR_STAGES)
    .filter(([stage]) => !skip.has(stage));
  const total = stages.reduce((sum, [, weight]) => sum + weight, 0);
  let elapsed = 0;
  for (const [stage, weight] of stages) {
    const start = Math.round((elapsed * TACTICS_ANIMATION_MS) / total);
    elapsed += weight;
    timeline[stage] = { start, end: Math.round((elapsed * TACTICS_ANIMATION_MS) / total) };
  }
  return timeline;
}

/** Pure scoring for an already landed piece; `applyTacticsTurn` adds only the clock terms. */
export function scoreTacticsPlacement(
  state: Pick<TacticsView, 'config' | 'grid' | 'heat' | 'pot' | 'turn'>,
  piece: TacticsPiece,
  action: TacticsAction = 'build',
): TacticsPlacementScore {
  const player = tacticsCurrentPlayer(state);
  const burn = action === 'burn';
  const blowing = action === 'blow';
  // Burning and blowing pieces are never T-spins; rows filled by what moves still clear.
  const tSpin = action === 'build' ? tSpinOf(state.grid, piece) : 'none';
  const cells = absoluteCells(piece.type, piece.rotation, piece.x, piece.y, piece.projectedOrientation);
  const burned = burn ? tacticsBurnTargets(state.grid, piece) : [];
  const blow = blowing ? tacticsBlow(state.grid, { piece: piece.type, cells, player }) : null;
  const locked = burn
    ? settleBurn(state.grid, burned)
    : blow ? applyFalls(blow.pushed, blow.falls)
    : lockCells(
      state.grid, piece.type, piece.rotation, piece.x, piece.y, player + 1, piece.projectedOrientation,
    );

  const awards = new Array<number>(state.config.players).fill(0);
  const clearedRows = findFullRows(locked);
  const { width } = locked.dimensions;
  for (const y of clearedRows) {
    for (let x = 0; x < width; x++) {
      const owner = tacticsOwnerAt(locked, x, y);
      if (owner >= 0) awards[owner] = (awards[owner] as number) + 1;
    }
  }
  const lineCount = Math.min(clearedRows.length, TACTICS_FINISHER_BONUS.length - 1);
  const cleared = clearedRows.length > 0;
  let grid = clearRows(locked, clearedRows);
  const perfectClear = cleared && isGridEmpty(grid);
  const heat = cleared ? state.heat : 0;
  const base = (TACTICS_FINISHER_BONUS[lineCount] as number) * (tSpin === 'full' ? 2 : 1) +
    (perfectClear ? TACTICS_PERFECT_CLEAR_BONUS : 0);
  const bonus = Math.floor(base * tacticsHeatMultiplier(heat));
  const potWon = cleared ? state.pot : 0;
  awards[player] = (awards[player] as number) + bonus + potWon;

  const dangerCells = (grid.dimensions.visibleTop + TACTICS_DANGER_ROWS) * width;
  const overflow = grid.cells.subarray(0, dangerCells).some((cell) => cell !== 0);
  if (overflow) {
    grid = { dimensions: grid.dimensions, cells: new Uint8Array(grid.cells) };
    grid.cells.fill(0, 0, dangerCells);
    awards[player] = (awards[player] as number) - TACTICS_OVERFLOW_PENALTY;
  }
  // Net of holes the turn's clears removed, so a placement that also cleans up pays less or nothing.
  const holeChange = burn ? 0 : tacticsCoveredHoles(grid) - tacticsCoveredHoles(state.grid);
  const newHoles = Math.max(0, holeChange);
  const holeTax = newHoles * TACTICS_HOLE_TAX;
  awards[player] = (awards[player] as number) - holeTax;
  const opened = burn ? tacticsOpenedColumns(state.grid, grid) : 0;
  if (burn) awards[player] = (awards[player] as number) + (opened > 0 ? TACTICS_OPEN_BONUS : -TACTICS_BURN_COST);
  const blowBonus = blowing && holeChange < 0 ? TACTICS_BLOW_BONUS : 0;
  awards[player] = (awards[player] as number) + blowBonus;
  const knocked = blow?.knocked ?? [];
  const pushed = blow ? blow.shifts.length + knocked.length : 0;
  return {
    player, cells, clearedRows, tSpin, bonus, heat, potWon, newHoles, holeTax, perfectClear, overflow, burn, burned, opened,
    blow: blowing, pushed, knocked, blowBonus, awards, grid,
  };
}

/** Pure: the supplied state is never modified, so it can be replayed or rejected safely. */
export function applyTacticsTurn(state: TacticsState, turn: TacticsTurn): TacticsTurnResult {
  if (isTacticsFinished(state)) return { ok: false, reason: 'finished' };
  if (turn.turn !== state.turn) return { ok: false, reason: 'staleTurn' };
  if (turn.path.length > TACTICS_MAX_PATH) return { ok: false, reason: 'pathTooLong' };
  const seconds = turn.seconds ?? 0;
  if (!isIntegerIn(seconds, 0, TACTICS_TURN_SECONDS)) return { ok: false, reason: 'badTime' };
  if (turn.burn !== undefined && typeof turn.burn !== 'boolean') return { ok: false, reason: 'badBurn' };
  if (turn.blow !== undefined && (typeof turn.blow !== 'boolean' || (turn.blow && turn.burn === true))) {
    return { ok: false, reason: 'badBlow' };
  }
  const type = tacticsPieceFor(state, turn.pick, turn.fromHold);
  if (!type) return { ok: false, reason: 'badPick' };

  let piece = spawnTacticsPiece(state.grid, type, state.config.blockGeometry);
  if (!piece) return { ok: false, reason: 'blocked' };
  for (const step of turn.path) {
    if (!TACTICS_STEPS.includes(step)) return { ok: false, reason: 'illegalStep' };
    const next = stepTacticsPiece(state.grid, piece, step, state.config.rotationMode);
    if (!next) return { ok: false, reason: 'illegalStep' };
    piece = next;
  }
  piece = landTacticsPiece(state.grid, piece);

  const scored = scoreTacticsPlacement(state, piece, tacticsTurnAction(turn));
  const {
    player, cells, clearedRows, tSpin, bonus, heat, potWon, newHoles, holeTax, perfectClear, overflow, burn, burned, opened,
    blow, pushed, knocked, blowBonus, grid,
  } = scored;
  const awards = [...scored.awards];
  const timePenalty = tacticsTimePenalty(seconds);
  const speedBonus = tacticsSpeedBonus(turn.seconds);
  awards[player] = (awards[player] as number) - timePenalty + speedBonus;
  const cleared = clearedRows.length > 0;

  const bag = cloneBag(state.bag);
  const market = [...state.market];
  const holds = [...state.holds];
  if (turn.fromHold) holds[player] = market[turn.pick] as PieceType;
  // A queue, like the normal next preview: the rest shift up and the new piece joins at the end.
  market.splice(turn.pick, 1);
  market.push(drawPiece(bag));
  const lines = [...state.lines];
  if (clearedRows.length > 0) lines[player] = (lines[player] as number) + clearedRows.length;

  return {
    ok: true,
    state: {
      config: state.config,
      grid,
      bag,
      market,
      holds,
      scores: state.scores.map((score, seat) => score + (awards[seat] as number)),
      lines,
      turn: state.turn + 1,
      drawn: state.drawn + 1,
      heat: cleared ? Math.min(state.heat + 1, TACTICS_MAX_HEAT) : 0,
      pot: cleared ? 0 : Math.min(state.pot + TACTICS_POT_PER_TURN, TACTICS_POT_MAX),
    },
    outcome: {
      player, piece: type, cells, clearedRows, tSpin, bonus, heat, timePenalty, speedBonus, potWon, newHoles, holeTax,
      perfectClear, awards, overflow, burn, burned, opened, blow, pushed, knocked, blowBonus,
    },
  };
}

/** Rebuilds a game from its config and turn log; a replay is only ever these two things. */
export function replayTactics(config: TacticsConfig, turns: readonly TacticsTurn[]): TacticsState {
  let state = createTacticsState(config);
  for (const turn of turns) {
    const result = applyTacticsTurn(state, turn);
    if (!result.ok) throw new Error(`Tactics turn ${turn.turn} rejected: ${result.reason}`);
    state = result.state;
  }
  return state;
}

export interface TacticsHistory {
  /** `states[i]` is the game before turn `i`; the last entry is the final board. */
  states: TacticsState[];
  outcomes: TacticsOutcome[];
}

/** Every intermediate state of a game, for playback; null when any turn is rejected. */
export function tacticsHistory(config: TacticsConfig, turns: readonly TacticsTurn[]): TacticsHistory | null {
  let state: TacticsState;
  try {
    state = createTacticsState(config);
  } catch {
    return null;
  }
  const states = [state];
  const outcomes: TacticsOutcome[] = [];
  for (const turn of turns) {
    const result = applyTacticsTurn(state, turn);
    if (!result.ok) return null;
    state = result.state;
    states.push(state);
    outcomes.push(result.outcome);
  }
  return { states, outcomes };
}

export interface TacticsStanding {
  player: number;
  score: number;
  lines: number;
  /** Competition ranking: tied players share a rank and the next rank is skipped. */
  rank: number;
}

export function tacticsStandings(state: Pick<TacticsView, 'scores' | 'lines'>): TacticsStanding[] {
  const rows = state.scores.map((score, player) => ({ player, score, lines: state.lines[player] as number, rank: 0 }));
  rows.sort((a, b) => b.score - a.score || b.lines - a.lines || a.player - b.player);
  rows.forEach((row, index) => {
    const previous = rows[index - 1];
    row.rank = previous && previous.score === row.score && previous.lines === row.lines ? previous.rank : index + 1;
  });
  return rows;
}

/**
 * Every distinct landing reachable from spawn with no gravity or lock delay, each with a
 * shortest path. T pieces also track how they arrived, since that decides the T-spin.
 */
export function tacticsPlacements(
  grid: Grid,
  type: PieceType,
  rotationMode: RotationMode = 'srs',
  blockGeometry: BlockGeometry = DEFAULT_BLOCK_GEOMETRY,
  allowTilt = true,
): TacticsPlacement[] {
  const start = spawnTacticsPiece(grid, type, blockGeometry);
  if (!start) return [];

  const { width, height } = grid.dimensions;
  const arrival = (piece: TacticsPiece): number =>
    type !== 'T' || !piece.rotatedLast ? 0 : piece.kickIndex === 4 ? 2 : 1;
  // Piece origins can sit up to three columns outside the well.
  const keyOf = (piece: TacticsPiece): number =>
    ((((piece.projectedOrientation ?? piece.rotation) * (width + 8) + piece.x + 4) * height + piece.y) * 3) + arrival(piece);

  const pieces: TacticsPiece[] = [start];
  const parents: number[] = [-1];
  const steps: (TacticsStep | null)[] = [null];
  const depths: number[] = [0];
  const seen = new Set<number>([keyOf(start)]);
  const found = new Map<string, number>();

  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i] as TacticsPiece;
    const landed = landTacticsPiece(grid, piece);
    const cells = absoluteCells(
      landed.type, landed.rotation, landed.x, landed.y, landed.projectedOrientation,
    )
      .map((cell) => cell.y * width + cell.x)
      .sort((a, b) => a - b);
    const landingKey = `${cells.join(',')}:${tSpinOf(grid, landed)}`;
    if (!found.has(landingKey)) found.set(landingKey, i);

    if ((depths[i] as number) >= TACTICS_MAX_PATH) continue;
    for (const step of TACTICS_STEPS) {
      if (step === 'tilt' && !allowTilt) continue;
      const next = stepTacticsPiece(grid, piece, step, rotationMode);
      if (!next) continue;
      const key = keyOf(next);
      if (seen.has(key)) continue;
      seen.add(key);
      pieces.push(next);
      parents.push(i);
      steps.push(step);
      depths.push((depths[i] as number) + 1);
    }
  }

  return [...found.values()].map((index) => {
    const path: TacticsStep[] = [];
    for (let at = index; (parents[at] as number) >= 0; at = parents[at] as number) {
      path.push(steps[at] as TacticsStep);
    }
    path.reverse();
    const landed = landTacticsPiece(grid, pieces[index] as TacticsPiece);
    return { piece: landed, path, tSpin: tSpinOf(grid, landed) };
  });
}
