import type { GameModeId } from '../engine/modes';

export const MAX_REPLAY_FRAMES = 120_000;

/** Zero where a mode has no public recordings. */
const MAX_TICKS: Record<GameModeId, number> = {
  marathon: 216_000,
  sprint: 72_000,
  ultra: 7_800,
  blitz: 4_200,
  cosmic: 216_000,
  architect: 216_000,
  chill: 0,
};

/**
 * A replay is simulated tick by tick, so an unbounded `totalTicks` would be a denial of
 * service in a 200 byte request. Set far above any real run.
 */
export function maxTicksFor(gameMode: GameModeId): number {
  return Object.hasOwn(MAX_TICKS, gameMode) ? MAX_TICKS[gameMode] : 0;
}
