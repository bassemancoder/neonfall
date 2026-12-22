import type { GameModeId } from './GameMode';

const SUPPORTED_MODES = [
  'marathon', 'sprint', 'ultra', 'blitz', 'chill', 'cosmic', 'architect',
] as const satisfies readonly GameModeId[];

export type RoomGameModeId = (typeof SUPPORTED_MODES)[number];
export type RecordableGameModeId = (typeof SUPPORTED_MODES)[number];

export function isRoomGameMode(value: unknown): value is RoomGameModeId {
  return SUPPORTED_MODES.some((mode) => mode === value);
}

export function isRecordableGameMode(value: unknown): value is RecordableGameModeId {
  return SUPPORTED_MODES.some((mode) => mode === value);
}
