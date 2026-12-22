import type { GameModeId } from './GameMode';
import { TimedScoreMode } from './TimedScoreMode';

export class UltraMode extends TimedScoreMode {
  readonly id: GameModeId = 'ultra';
  readonly name = 'Ultra';

  constructor(seconds = 120) {
    super(seconds);
  }
}
