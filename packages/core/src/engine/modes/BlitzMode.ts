import type { GameModeId } from './GameMode';
import { TimedScoreMode } from './TimedScoreMode';

export class BlitzMode extends TimedScoreMode {
  readonly id: GameModeId = 'blitz';
  readonly name = 'Blitz';

  constructor() {
    super(60);
  }
}
