import type { TacticsTurn } from '@neonfall/core/engine/tactics';
import { cpuStepMs } from './draft';

/** Before `turn` has landed, with `step` moves of its path shown; `turn === turns.length` is the final board. */
export interface PlaybackPosition {
  turn: number;
  step: number;
}

/** Pause on each fresh spawn, so a viewer can see which piece was taken before it moves. */
export const PLAYBACK_SPAWN_MS = 500;
/** After the last step, matching the live CPU's beat before its piece lands. */
export const PLAYBACK_LAND_MS = 250;

/** The next automatic position and how long to wait for it, or null at the end of the game. */
export function nextPlayback(
  turns: readonly TacticsTurn[],
  at: PlaybackPosition,
  reducedMotion: boolean,
): { position: PlaybackPosition; delay: number } | null {
  const turn = turns[at.turn];
  if (!turn) return null;
  const landed = { turn: at.turn + 1, step: 0 };
  if (reducedMotion) return { position: landed, delay: PLAYBACK_SPAWN_MS + PLAYBACK_LAND_MS };
  const steps = turn.path.length;
  if (at.step >= steps) return { position: landed, delay: at.step === 0 ? PLAYBACK_SPAWN_MS : PLAYBACK_LAND_MS };
  return { position: { turn: at.turn, step: at.step + 1 }, delay: at.step === 0 ? PLAYBACK_SPAWN_MS : cpuStepMs(steps) };
}

/** Previous goes to the start of the shown turn first, then to the turn before. */
export function previousTurn(at: PlaybackPosition): PlaybackPosition {
  return { turn: at.step > 0 ? at.turn : Math.max(0, at.turn - 1), step: 0 };
}

export function seekTurn(turns: readonly TacticsTurn[], turn: number): PlaybackPosition {
  return { turn: Math.min(turns.length, Math.max(0, Math.round(turn))), step: 0 };
}
