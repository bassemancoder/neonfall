import { MAX_PLAYERS } from '../engine/constants';
import { isRecordableGameMode } from '../engine/modes/capabilities';
import type { MatchConfig } from '../game';

export const LOCAL_REPLAY_MAX_TICKS = 216_000;
export const LOCAL_REPLAY_MAX_FRAMES = 120_000;

/**
 * Any real-time game this device played can be watched again: solo, Daily and local multiplayer,
 * CPU seats included (their inputs are recorded like a human's, and playback never runs a bot).
 */
export function supportsLocalReplay(config: MatchConfig): boolean {
  const players = config.boards.flatMap((board) => board.players);
  return isRecordableGameMode(config.gameMode) && config.boards.length >= 1 &&
    players.length >= 1 && players.length <= MAX_PLAYERS &&
    config.boards.every((board) => board.players.length >= 1) &&
    new Set(players.map((player) => player.id)).size === players.length &&
    players.every((player) => !player.substituteBot);
}
