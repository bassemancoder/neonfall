import { BaseGameMode, type GameModeId } from './GameMode';

export class CosmicMode extends BaseGameMode {
  readonly id: GameModeId = 'cosmic';
  readonly name = 'Cosmic';

  override levelFor(lines: number): number {
    return this.levelFromLines(lines);
  }
}