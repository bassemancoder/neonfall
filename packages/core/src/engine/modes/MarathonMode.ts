import type { EndReason, Stats } from '../types';
import { BaseGameMode, type GameModeId, type ModeMilestone } from './GameMode';

/** Endless play; gravity tightens every ten lines. */
export class MarathonMode extends BaseGameMode {
  readonly id: GameModeId = 'marathon';
  readonly name = 'Marathon';
  override readonly timeLimitTicks: number | null;

  constructor(maxDurationTicks?: number) {
    super();
    if (maxDurationTicks !== undefined && (!Number.isSafeInteger(maxDurationTicks) || maxDurationTicks <= 0)) {
      throw new Error('Invalid Marathon time limit');
    }
    this.timeLimitTicks = maxDurationTicks ?? null;
  }

  override levelFor(lines: number): number {
    return this.levelFromLines(lines);
  }

  override checkCompletion(stats: Stats): EndReason | null {
    return this.timeLimitTicks !== null && stats.elapsedTicks >= this.timeLimitTicks ? 'timeUp' : null;
  }

  override progress(stats: Stats): number {
    return this.timeLimitTicks === null ? 0 : Math.min(1, stats.elapsedTicks / this.timeLimitTicks);
  }

  override milestoneCrossed(before: Stats, after: Stats): ModeMilestone | null {
    return this.timeLimitTicks === null ? null :
      this.crossedMilestone(before.elapsedTicks, after.elapsedTicks, this.timeLimitTicks, Math.round);
  }
}
