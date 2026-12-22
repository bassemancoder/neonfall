import { BaseGameMode, type GameModeId } from './GameMode';

export class ArchitectMode extends BaseGameMode {
  readonly id: GameModeId = 'architect';
  readonly name = 'Architect';

  override levelFor(lines: number): number {
    return this.levelFromLines(lines);
  }
}
