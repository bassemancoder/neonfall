import type { InputAction } from '../actions';
import { cellIndex } from '../board';
import type { BoardDimensions } from '../constants';
import type { GameMode } from '../modes';
import { tickBoard, type BoardTickResult } from '../reducer';
import { createBoardState, type BoardState } from '../state';
import type { ActivePiece, GameConfig, PilotState } from '../types';

/** Shared fixtures for engine tests: a single-pilot board, driven one tick at a time. */
export const SOLO = 'p1';

export function soloState(
  mode: GameMode,
  seed: number,
  config?: GameConfig,
  dimensions?: BoardDimensions,
  clearDelayTicks?: number,
): BoardState {
  return createBoardState({
    mode,
    seed,
    seats: [config ? { playerId: SOLO, config } : { playerId: SOLO }],
    ...(dimensions ? { dimensions } : {}),
    ...(clearDelayTicks !== undefined ? { clearDelayTicks } : {}),
  });
}

export function soloTick(state: BoardState, actions: InputAction[] = []): BoardTickResult {
  return tickBoard(state, [{ playerId: SOLO, actions }]);
}

export function advance(state: BoardState, ticks: number): BoardState {
  let current = state;
  for (let i = 0; i < ticks; i++) current = soloTick(current).state;
  return current;
}

export function pilotOfIndex(state: BoardState, index = 0): PilotState {
  return state.pilots[index] as PilotState;
}

export function active(state: BoardState, index = 0): ActivePiece | null {
  return pilotOfIndex(state, index).active;
}

export function cellValue(state: BoardState, x: number, y: number): number {
  return state.grid.cells[cellIndex(state.grid.dimensions, x, y)] as number;
}

export function fillRow(state: BoardState, y: number, skip: number[] = []): void {
  for (let x = 0; x < state.grid.dimensions.width; x++) {
    if (!skip.includes(x)) state.grid.cells[cellIndex(state.grid.dimensions, x, y)] = 1;
  }
}
