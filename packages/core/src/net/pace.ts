import { LOCK_DELAY_TICKS } from '../engine/timing';
import type { MatchReplayFrame } from '../game';

/** Elite human pace plus about 10%: most hard drops per player within any window of `ticks`. */
export const HUMAN_PACE_WINDOWS = [
  { ticks: 300, hardDrops: 50 },
  { ticks: 1_800, hardDrops: 180 },
  { ticks: 18_000, hardDrops: 1_350 },
] as const;

export interface HumanPaceViolation {
  windowTicks: number;
  limit: number;
  /** Hard-drop ticks inside the first window that exceeded the limit. */
  observed: number;
  /** Tick at which that window ended. */
  atTick: number;
  /** Position of the offending player among distinct frame identities, or 0 for pooled solo frames. */
  player: number;
}

/** Solo frames count as one player because the simulator ignores their identities. */
export function humanPaceViolation(frames: readonly MatchReplayFrame[], lastTick: number, perPlayer: boolean): HumanPaceViolation | null {
  const drops = new Map<string, Set<number>>();
  for (const frame of frames) {
    if (frame.tick > lastTick || !frame.actions.includes('hardDrop')) continue;
    const key = perPlayer ? frame.playerId : '';
    const ticks = drops.get(key) ?? new Set<number>();
    ticks.add(frame.tick);
    drops.set(key, ticks);
  }
  let player = 0;
  for (const ticks of drops.values()) {
    const sorted = [...ticks].sort((left, right) => left - right);
    for (const window of HUMAN_PACE_WINDOWS) {
      if (sorted.length <= window.hardDrops) continue;
      let start = 0;
      for (let end = 0; end < sorted.length; end++) {
        while ((sorted[end] as number) - (sorted[start] as number) >= window.ticks) start++;
        if (end - start + 1 > window.hardDrops) {
          return { windowTicks: window.ticks, limit: window.hardDrops, observed: end - start + 1, atTick: sorted[end] as number, player };
        }
      }
    }
    player++;
  }
  return null;
}

export function exceedsHumanPace(frames: readonly MatchReplayFrame[], lastTick: number, perPlayer: boolean): boolean {
  return humanPaceViolation(frames, lastTick, perPlayer) !== null;
}

/** Locks without a hard drop wait the full lock delay, so they add at most one per delay per pilot. */
export function exceedsHumanPieceRate(pieces: number, elapsedTicks: number, pilots: number): boolean {
  const ticks = Math.max(elapsedTicks, 1);
  const hardDrops = Math.min(...HUMAN_PACE_WINDOWS.map((window) => Math.ceil(ticks / window.ticks) * window.hardDrops));
  return pieces > Math.max(pilots, 1) * (hardDrops + Math.ceil(ticks / LOCK_DELAY_TICKS));
}
