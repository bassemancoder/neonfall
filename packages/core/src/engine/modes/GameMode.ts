import { levelForLines } from '../timing';
import type { EndReason, Stats } from '../types';

export const GAME_MODE_IDS = ['marathon', 'sprint', 'ultra', 'blitz', 'chill', 'cosmic', 'architect'] as const;
export type GameModeId = (typeof GAME_MODE_IDS)[number];

/** How far through a goal a cue sits. Ordered from earliest to latest. */
export const MODE_MILESTONES = [
  { id: 'half', fraction: 0.5 },
  { id: 'final', fraction: 0.75 },
] as const;

export type ModeMilestone = (typeof MODE_MILESTONES)[number]['id'];

/**
 * Strategy for the rules that differ between modes. Behaviour lives here instead of
 * as flags the reducer branches on. Board-owned mechanics are separate from this strategy.
 * Implementations must be pure and stateless: the engine treats them as shared values.
 */
export interface GameMode {
  readonly id: GameModeId;
  readonly name: string;
  readonly startLevel: number;
  /** Goal line count, or null when the mode is open-ended. Presentation only. */
  readonly lineGoal: number | null;
  /** Time limit in ticks, or null when the mode is untimed. Presentation only. */
  readonly timeLimitTicks: number | null;

  levelFor(lines: number): number;
  /** Returns why the game ended, or null to keep playing. */
  checkCompletion(stats: Stats): EndReason | null;
  /** Fraction of the mode's goal completed, 0 to 1. Zero for open-ended modes. */
  progress(stats: Stats): number;
  /**
   * The milestone passed between two readings, or null when none was. Presentation only:
   * a racer hears how far through the goal they are without looking away from the well.
   */
  milestoneCrossed(before: Stats, after: Stats): ModeMilestone | null;
}

export abstract class BaseGameMode implements GameMode {
  abstract readonly id: GameModeId;
  abstract readonly name: string;

  readonly startLevel: number = 1;
  readonly lineGoal: number | null = null;
  readonly timeLimitTicks: number | null = null;

  levelFor(_lines: number): number {
    return this.startLevel;
  }

  checkCompletion(_stats: Stats): EndReason | null {
    return null;
  }

  progress(_stats: Stats): number {
    return 0;
  }

  milestoneCrossed(_before: Stats, _after: Stats): ModeMilestone | null {
    return null;
  }

  protected clampLevel(level: number): number {
    return Math.max(level, 1);
  }

  protected levelFromLines(lines: number): number {
    return this.clampLevel(levelForLines(lines, this.startLevel));
  }

  /**
   * The latest milestone whose threshold falls between the two readings. One clear or one
   * lagging tick can step over both, and that deserves a single cue, not a pile of them.
   */
  protected crossedMilestone(
    before: number,
    after: number,
    goal: number,
    round: (value: number) => number,
  ): ModeMilestone | null {
    let crossed: ModeMilestone | null = null;

    for (const { id, fraction } of MODE_MILESTONES) {
      const threshold = round(goal * fraction);
      // A cue sitting on the goal itself would only talk over the finish.
      if (threshold <= 0 || threshold >= goal) continue;
      if (before < threshold && after >= threshold) crossed = id;
    }

    return crossed;
  }
}
