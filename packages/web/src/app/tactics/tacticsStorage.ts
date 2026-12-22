import { BOT_DIFFICULTIES, type BotDifficulty } from '@neonfall/core/engine/bots';
import { isBlockGeometry, isRotationMode } from '@neonfall/core/engine/types';
import {
  isTacticsFinished, replayTactics, type TacticsConfig, type TacticsTurn,
} from '@neonfall/core/engine/tactics';

export interface TacticsLocalGame {
  config: TacticsConfig;
  /** Indexed by seat: null is a human passing the phone, otherwise a CPU tier. */
  bots: (BotDifficulty | null)[];
  turns: TacticsTurn[];
  /** Hides the points and dynamics previews while steering; absent in games saved before it existed. */
  advanced?: boolean;
}

// Kept apart from neonfall.v1 so an unfinished game never touches settings or records.
const KEY = 'neonfall.tactics.local';

export function newTacticsSeed(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0] as number;
}

export function randomFirstPlayer(players: number): number {
  return (crypto.getRandomValues(new Uint32Array(1))[0] as number) % players;
}

/** A saved game is only trusted if its whole turn log still replays under the current rules. */
export function loadTacticsGame(): TacticsLocalGame | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const game = JSON.parse(raw) as TacticsLocalGame;
    if (!Array.isArray(game.bots) || game.bots.length !== game.config.players) return null;
    if (!game.bots.every((bot) => bot === null || BOT_DIFFICULTIES.includes(bot))) return null;
    if (!Array.isArray(game.turns)) return null;
    if (game.advanced !== undefined && typeof game.advanced !== 'boolean') return null;
    if (game.config.rotationMode !== undefined && !isRotationMode(game.config.rotationMode)) return null;
    const blockGeometry = game.config.blockGeometry ?? 'planar';
    if (!isBlockGeometry(blockGeometry)) return null;
    // createTacticsState range-checks the rest of the config and replay rejects any illegal turn.
    if (isTacticsFinished(replayTactics(game.config, game.turns))) return null;
    return { config: game.config, bots: game.bots, turns: game.turns, ...(game.advanced ? { advanced: true } : {}) };
  } catch {
    return null;
  }
}

export function saveTacticsGame(game: TacticsLocalGame): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(game));
  } catch {
    // Storage is a convenience for resuming; the game in memory carries on without it.
  }
}

export function clearTacticsGame(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}
