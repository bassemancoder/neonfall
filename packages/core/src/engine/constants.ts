/** Boards keep a hidden buffer above the visible rows for spawning and overflow. */
export interface BoardDimensions {
  width: number;
  height: number;
  visibleHeight: number;
  visibleTop: number;
}

export function boardDimensions(
  width: number,
  visibleHeight = 20,
  bufferRows = 20,
): BoardDimensions {
  const height = visibleHeight + bufferRows;
  return { width, height, visibleHeight, visibleTop: height - visibleHeight };
}

export const STANDARD_BOARD: BoardDimensions = boardDimensions(10);
/** Coop option: twice as wide, same height, so two pilots have room to work. */
export const EXTENDED_BOARD: BoardDimensions = boardDimensions(20);

export const TICKS_PER_SECOND = 60;

export const MAX_PLAYERS = 6;

export const NEXT_PREVIEW_COUNT = 5;
