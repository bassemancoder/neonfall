import type { BoardDimensions } from './constants';
import { chargeSlot } from './board';
import { GARBAGE_CELL } from './garbage';
import type { PieceType } from './pieces';
import type { PowerId } from './powers';
import type { BoardState } from './state';
import { COSMIC_DEBRIS_CELL, type CosmicWarning } from './cosmic';
import { architectSnapshot, type ArchitectSnapshot } from './architect';
import type {
  ActivePiece,
  EndReason,
  GameStatus,
  PilotStats,
  PlayerId,
  QueuedPiece,
  Stats,
} from './types';

export interface PilotSnapshot {
  playerId: PlayerId;
  lane: number;
  active: ActivePiece | null;
  ghostY: number;
  hold: PieceType | null;
  holdLocked: boolean;
  next: QueuedPiece[];
  /** Power riding the falling piece, and the held one, so both can be drawn as charged. */
  activePower: PowerId | null;
  holdPower: PowerId | null;
  stats: PilotStats;
}

/** One charged cell in the stack. Sparse on purpose: a full parallel grid on the wire
 *  would cost as much as the board itself, for data that is empty nearly everywhere. */
export interface ChargedCell {
  x: number;
  y: number;
  power: PowerId;
  placementsLeft: number;
}

/**
 * A structured-cloneable view of a board, and the only thing renderers ever see.
 * Keeping this separate from BoardState is what lets the engine live in a worker.
 */
export interface BoardSnapshot {
  tick: number;
  status: GameStatus;
  endReason: EndReason | null;
  dimensions: BoardDimensions;
  cells: Uint8Array;
  pilots: PilotSnapshot[];
  pendingClearRows: readonly number[];
  clearDelay: number;
  /** Lines queued against this board, waiting for the well to be clear of pieces. */
  garbageQueue: number;
  onTopQueue: number;
  charged: ChargedCell[];
  cosmicWarning?: CosmicWarning | null;
  architect?: ArchitectSnapshot;
  stats: Stats;
}

function chargedCells(state: BoardState): ChargedCell[] {
  if (state.charges.length === 0) return [];

  const bySlot = new Map(state.charges.map((charge) => [charge.slot, charge]));
  const { width, height } = state.grid.dimensions;
  const found: ChargedCell[] = [];

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const slot = chargeSlot(state.grid.cells[y * width + x] as number);
      if (slot === 0) continue;
      const charge = bySlot.get(slot);
      if (!charge) continue;
      found.push({ x, y, power: charge.power, placementsLeft: charge.placementsLeft });
    }
  }
  return found;
}

function publicCells(state: BoardState): Uint8Array {
  const cells = new Uint8Array(state.grid.cells);
  // Splash debris is uncharged, so the whole byte is the value; it publishes as plain garbage.
  if (state.cosmic) {
    for (let index = 0; index < cells.length; index++) {
      if (cells[index] === COSMIC_DEBRIS_CELL) cells[index] = GARBAGE_CELL;
    }
  }
  return cells;
}

export function toBoardSnapshot(state: BoardState): BoardSnapshot {
  const powerOf = (slot: number) =>
    state.charges.find((charge) => charge.slot === slot)?.power ?? null;

  return {
    tick: state.tick,
    status: state.status,
    endReason: state.endReason,
    dimensions: state.grid.dimensions,
    cells: publicCells(state),
    pilots: state.pilots.map((pilot) => ({
      playerId: pilot.playerId,
      lane: pilot.lane,
      active: pilot.active ? { ...pilot.active } : null,
      ghostY: pilot.ghostY,
      hold: pilot.hold,
      holdLocked: pilot.holdLocked,
      // Blackout withholds the preview here, so no renderer can leak what was never sent.
      next: state.blindFor > 0 ? [] : pilot.queue.map((entry) => ({ ...entry })),
      activePower: powerOf(pilot.activeCharge),
      holdPower: powerOf(pilot.holdCharge),
      stats: { ...pilot.stats },
    })),
    pendingClearRows: [...state.pendingClearRows],
    clearDelay: state.clearDelay,
    garbageQueue: state.garbageQueue,
    onTopQueue: state.onTopQueue,
    charged: chargedCells(state),
    ...(state.cosmic ? { cosmicWarning: state.cosmic.warning ? {
      ...state.cosmic.warning,
      cells: state.cosmic.warning.cells.map((cell) => ({ ...cell })),
    } : null } : {}),
    stats: { ...state.stats },
    ...(state.architect ? { architect: architectSnapshot(state.architect, state.stats.elapsedTicks) } : {}),
  };
}
