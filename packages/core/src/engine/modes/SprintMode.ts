import type { EndReason, Stats } from '../types';
import { BaseGameMode, type GameModeId, type ModeMilestone } from './GameMode';

/** A race: clear a fixed number of lines as fast as possible. */
export class SprintMode extends BaseGameMode {
  readonly id: GameModeId = 'sprint';
  readonly name = 'Sprint';
  override readonly lineGoal: number;

  constructor(lineGoal = 40) {
    super();
    this.lineGoal = lineGoal;
  }

  override checkCompletion(stats: Stats): EndReason | null {
    return stats.lines >= this.lineGoal ? 'goalReached' : null;
  }

  override progress(stats: Stats): number {
    return Math.min(1, stats.lines / this.lineGoal);
  }

  /** Rounded up, so a cue never lands before its share of the goal is genuinely done. */
  override milestoneCrossed(before: Stats, after: Stats): ModeMilestone | null {
    return this.crossedMilestone(before.lines, after.lines, this.lineGoal, Math.ceil);
  }
}
