import { GAME_MODE_IDS, type GameMode, type GameModeId } from './GameMode';
import { MarathonMode } from './MarathonMode';
import { SprintMode } from './SprintMode';
import { UltraMode } from './UltraMode';
import { BlitzMode } from './BlitzMode';
import { ChillMode } from './ChillMode';
import { CosmicMode } from './CosmicMode';
import { ArchitectMode } from './ArchitectMode';

export { BaseGameMode, GAME_MODE_IDS, MODE_MILESTONES } from './GameMode';
export type { GameMode, GameModeId, ModeMilestone } from './GameMode';
export { MarathonMode } from './MarathonMode';
export { SprintMode } from './SprintMode';
export { UltraMode } from './UltraMode';
export { BlitzMode } from './BlitzMode';
export { CosmicMode } from './CosmicMode';
export { ArchitectMode } from './ArchitectMode';
export { ChillMode, DEFAULT_CHILL_LEVEL, MIN_CHILL_LEVEL, MAX_CHILL_LEVEL, isChillLevel } from './ChillMode';

export interface GameModeOptions {
  maxDurationTicks?: number;
  chillLevel?: number;
}

const REGISTRY: Record<GameModeId, () => GameMode> = {
  marathon: () => new MarathonMode(),
  sprint: () => new SprintMode(),
  ultra: () => new UltraMode(),
  blitz: () => new BlitzMode(),
  cosmic: () => new CosmicMode(),
  chill: () => new ChillMode(),
  architect: () => new ArchitectMode(),
};

/** Modes are stateless, so one shared instance per id is enough. */
const instances = new Map<GameModeId, GameMode>();

export function createGameMode(id: GameModeId, options?: GameModeOptions): GameMode {
  if (options?.chillLevel !== undefined && id !== 'chill') {
    throw new Error('Only Chill supports a fixed level');
  }
  if (options?.maxDurationTicks !== undefined) {
    if (id !== 'marathon') throw new Error('Only Marathon supports a duration override');
    return new MarathonMode(options.maxDurationTicks);
  }
  if (options?.chillLevel !== undefined) return new ChillMode(options.chillLevel);
  const existing = instances.get(id);
  if (existing) return existing;

  const created = REGISTRY[id]();
  instances.set(id, created);
  return created;
}

export function allGameModes(): GameMode[] {
  return GAME_MODE_IDS.map((id) => createGameMode(id));
}

export function isGameModeId(value: string): value is GameModeId {
  return (GAME_MODE_IDS as readonly string[]).includes(value);
}
