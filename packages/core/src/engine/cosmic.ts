import { absoluteCells, cellValue, chargeSlot, cloneGrid, collides } from './board';
import { EXTENDED_BOARD } from './constants';
import type { GameEvent } from './events';
import type { Cell } from './pieces';
import { createRng, nextInt, type Rng } from './rng';
import type { BoardState } from './state';

export const COSMIC_GRACE_TICKS = 900;
export const COSMIC_WARNING_TICKS = 45;
/** Splash debris lands between one and this many rows above the tallest locked cell. */
export const COSMIC_SPLASH_RISE = 5;
/**
 * Engine-only value for splash debris, so earlier debris never raises the skyline the next splash
 * measures from. Snapshots publish it as ordinary garbage; it never reaches renderers or the wire.
 */
export const COSMIC_DEBRIS_CELL = 9;

export interface CosmicWarning {
  id: number;
  kind: 'laser' | 'splash';
  cells: readonly Cell[];
  fromLeft: boolean;
  warningTick: number;
  impactTick: number;
}

export interface CosmicState {
  rng: Rng;
  nextWarningTick: number;
  sequence: number;
  warning: CosmicWarning | null;
}

const FOOTPRINTS: readonly (readonly Cell[])[] = [
  [{ x: 0, y: 0 }, { x: 1, y: 0 }],
  [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }],
  [{ x: 0, y: 0 }, { x: -1, y: 0 }, { x: 1, y: 0 }],
  [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }],
  [{ x: 0, y: 0 }, { x: -1, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }],
];

export function cosmicIntervalBounds(level: number): readonly [number, number] {
  const reduction = Math.max(0, level - 1) * 60;
  return [Math.max(300, 720 - reduction), Math.max(300, 1080 - reduction)];
}

export function createCosmicState(seed: number, boardIndex = 0): CosmicState {
  return {
    rng: createRng((seed ^ 0xc2b2ae35 ^ Math.imul(boardIndex + 1, 0x27d4eb2d)) >>> 0),
    nextWarningTick: COSMIC_GRACE_TICKS,
    sequence: 0,
    warning: null,
  };
}

function scheduleNext(state: BoardState, cosmic: CosmicState): void {
  const [minimum, maximum] = cosmicIntervalBounds(state.stats.level);
  const interval = minimum + nextInt(cosmic.rng, maximum - minimum + 1);
  cosmic.nextWarningTick = state.tick + interval - COSMIC_WARNING_TICKS;
  cosmic.warning = null;
}

function activeCells(state: BoardState): Set<number> {
  const occupied = new Set<number>();
  for (const pilot of state.pilots) {
    const active = pilot.active;
    if (!active) continue;
    for (const cell of absoluteCells(
      active.type, active.rotation, active.x, active.y, active.projectedOrientation,
    )) {
      occupied.add(cell.y * state.grid.dimensions.width + cell.x);
    }
  }
  return occupied;
}

function rowOccupancy(state: BoardState): number[] {
  const { width, height } = state.grid.dimensions;
  return Array.from({ length: height }, (_, row) => {
    let count = 0;
    for (let column = 0; column < width; column++) {
      if (state.grid.cells[row * width + column] !== 0) count++;
    }
    return count;
  });
}

/** Rows a shot may touch at impact; splashes never reach the top quarter of the visible well. */
function shotBand(state: BoardState, kind: CosmicWarning['kind']): readonly [number, number] {
  const { visibleTop, visibleHeight } = state.grid.dimensions;
  return [visibleTop + (kind === 'splash' ? Math.floor(visibleHeight / 4) : 0), visibleTop + visibleHeight];
}

/** The highest row holding a stack cell (pieces or garbage), ignoring earlier splash debris. */
function peakRow(state: BoardState): number {
  const { width, height } = state.grid.dimensions;
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const value = cellValue(state.grid.cells[row * width + column] as number);
      if (value !== 0 && value !== COSMIC_DEBRIS_CELL) return row;
    }
  }
  return height;
}

function planShot(state: BoardState, cosmic: CosmicState): CosmicWarning | null {
  const kind = nextInt(cosmic.rng, 2) === 0 ? 'laser' : 'splash';
  const footprint = FOOTPRINTS[nextInt(cosmic.rng, FOOTPRINTS.length)];
  const rotation = nextInt(cosmic.rng, 4);
  const fromLeft = nextInt(cosmic.rng, 2) === 0;
  const { width } = state.grid.dimensions;
  const active = activeCells(state);
  const counts = rowOccupancy(state);
  let [top, bottom] = shotBand(state, kind);
  if (kind === 'splash') {
    bottom = Math.min(bottom, peakRow(state));
    top = Math.max(top, bottom - COSMIC_SPLASH_RISE);
  }
  const candidates: Cell[] = [];
  for (let row = top; row < bottom; row++) {
    for (let column = 0; column < width; column++) {
      const index = row * width + column;
      if (active.has(index)) continue;
      if (kind === 'laser' ? state.grid.cells[index] !== 0 : state.grid.cells[index] === 0 && counts[row] < width - 1) {
        candidates.push({ x: column, y: row });
      }
    }
  }
  if (candidates.length === 0) return null;
  const anchor = candidates[nextInt(cosmic.rng, candidates.length)];
  const horizontalScale = width === EXTENDED_BOARD.width ? 2 : 1;
  const cells = footprint.flatMap((offset) => {
    let column = offset.x;
    let row = offset.y;
    for (let turn = 0; turn < rotation; turn++) [column, row] = [-row, column];
    return Array.from({ length: horizontalScale }, (_, index) => ({
      x: anchor.x + column * horizontalScale + index,
      y: anchor.y + row,
    }));
  }).filter((cell) => cell.x >= 0 && cell.x < width && cell.y >= top && cell.y < bottom);
  return {
    id: cosmic.sequence,
    kind,
    cells,
    fromLeft,
    warningTick: state.tick,
    impactTick: state.tick + COSMIC_WARNING_TICKS,
  };
}

function applyShot(state: BoardState, shot: CosmicWarning): Cell[] {
  const { width } = state.grid.dimensions;
  const active = activeCells(state);
  const counts = rowOccupancy(state);
  const next = cloneGrid(state.grid);
  const changed: Cell[] = [];
  const [top, bottom] = shotBand(state, shot.kind);
  for (const cell of shot.cells) {
    if (cell.x < 0 || cell.x >= width || cell.y < top || cell.y >= bottom) continue;
    const index = cell.y * width + cell.x;
    if (active.has(index)) continue;
    if (shot.kind === 'laser') {
      if (next.cells[index] === 0) continue;
      next.cells[index] = 0;
      counts[cell.y]--;
    } else {
      if (next.cells[index] !== 0 || counts[cell.y] >= width - 1) continue;
      next.cells[index] = COSMIC_DEBRIS_CELL;
      counts[cell.y]++;
    }
    changed.push({ ...cell });
  }
  if (changed.length === 0) return changed;
  state.grid = next;
  if (shot.kind === 'laser' && state.charges.length > 0) {
    const retained = new Set(state.grid.cells.map(chargeSlot));
    for (const pilot of state.pilots) {
      retained.add(pilot.activeCharge);
      retained.add(pilot.holdCharge);
    }
    state.charges = state.charges.filter((charge) => retained.has(charge.slot));
  }
  for (const pilot of state.pilots) {
    const active = pilot.active;
    pilot.grounded = active !== null && collides(
      state.grid, active.type, active.rotation, active.x, active.y + 1, active.projectedOrientation,
    );
  }
  return changed;
}

export function advanceCosmic(state: BoardState, events: GameEvent[]): void {
  const cosmic = state.cosmic;
  if (!cosmic) return;
  if (state.status !== 'playing') {
    cosmic.warning = null;
    return;
  }
  const shot = cosmic.warning;
  if (shot) {
    if (state.tick < shot.impactTick || state.clearDelay > 0 || state.pendingClearRows.length > 0) return;
    events.push({ kind: 'cosmicImpact', playerId: null, shot, cells: applyShot(state, shot) });
    scheduleNext(state, cosmic);
  } else if (state.tick >= cosmic.nextWarningTick) {
    cosmic.sequence++;
    cosmic.warning = planShot(state, cosmic);
    if (cosmic.warning) events.push({ kind: 'cosmicWarning', playerId: null, shot: cosmic.warning });
    else scheduleNext(state, cosmic);
  }
}