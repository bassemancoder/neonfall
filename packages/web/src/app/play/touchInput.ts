import type { InputAction } from '@neonfall/core/engine/actions';
import type { BotSeats } from '@neonfall/core/game';
import type { BoardHud } from '../store';

export interface TouchContext {
  /** Seats this device controls. Gestures are ambiguous once it is more than one. */
  localSeats: number;
  finished: boolean;
  paused: boolean;
}

/**
 * Seats a person actually holds. A CPU seat is local but nobody is sitting at it, so it
 * cannot make a gesture ambiguous — one human against three bots still owns every swipe.
 */
export function humanSeatCount(playerCount: number, bots?: BotSeats): number {
  if (playerCount <= 1) return 1;
  let humans = 0;
  for (let seat = 0; seat < playerCount; seat++) {
    if (!bots?.[seat]) humans++;
  }
  return humans;
}

/**
 * Local multiplayer shares one screen between players, so a gesture has no owner and
 * touch stays off. Online play gives each device exactly one seat, so it stays on.
 */
export function touchInputEnabled({ localSeats, finished, paused }: TouchContext): boolean {
  return localSeats === 1 && !finished && !paused;
}

/** Which board this device is sitting at, so the hold panel hit area targets the right one. */
export function localBoardIndex(boards: readonly BoardHud[], boardId: string | undefined): number {
  if (!boardId) return 0;
  const index = boards.findIndex((board) => board.boardId === boardId);
  return index < 0 ? 0 : index;
}

export type Emit = (action: InputAction) => void;
