import { TICKS_PER_SECOND } from '../constants';
import type { EndReason, Stats } from '../types';
import { BaseGameMode, type ModeMilestone } from './GameMode';

/** A fixed time budget; score as high as possible before it runs out. */
export abstract class TimedScoreMode extends BaseGameMode {
  override readonly timeLimitTicks: number;

  constructor(seconds: number) {
    super();
    this.timeLimitTicks = seconds * TICKS_PER_SECOND;
  }

  override checkCompletion(stats: Stats): EndReason | null {
    return stats.elapsedTicks >= this.timeLimitTicks ? 'timeUp' : null;
  }

  override progress(stats: Stats): number {
    return Math.min(1, stats.elapsedTicks / this.timeLimitTicks);
  }

  override milestoneCrossed(before: Stats, after: Stats): ModeMilestone | null {
    return this.crossedMilestone(
      before.elapsedTicks,
      after.elapsedTicks,
      this.timeLimitTicks,
      Math.round,
    );
  }
}
