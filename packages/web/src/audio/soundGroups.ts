import type { SoundKind } from './AudioEngine';

export type SoundGroup =
  | 'drop' | 'hold' | 'clear' | 'fourLineClear' | 'badPlacement' | 'levelUp'
  | 'milestones' | 'cosmic' | 'countdown' | 'gameOver' | 'buildUp' | 'danger' | 'overtakes';

/** Every sound the game makes, in groups a player can switch off one by one. */
export const SOUND_GROUPS = [
  { id: 'drop', label: 'Piece drop', kinds: ['lock'] },
  { id: 'hold', label: 'Hold', kinds: ['hold'] },
  { id: 'clear', label: 'Line clear', kinds: ['clear'] },
  { id: 'fourLineClear', label: '4-line clear', kinds: ['fourLineClear'] },
  { id: 'badPlacement', label: 'Bad placement', kinds: ['badPlacement'] },
  { id: 'levelUp', label: 'Level up', kinds: ['levelUp'] },
  { id: 'milestones', label: 'Race milestones', kinds: ['milestoneHalf', 'milestoneFinal'] },
  { id: 'cosmic', label: 'Cosmic attacks', kinds: ['cosmicWarning', 'cosmicImpact'] },
  { id: 'countdown', label: 'Countdown', kinds: ['countdownTick', 'countdownGo'] },
  { id: 'gameOver', label: 'Game over', kinds: ['gameOver'] },
  { id: 'buildUp', label: 'Streak build-up', kinds: ['buildUp'] },
  { id: 'danger', label: 'Danger heartbeat', kinds: ['heartbeat'] },
  { id: 'overtakes', label: 'Leaderboard overtakes', kinds: ['overtake', 'personalBest'] },
] as const satisfies ReadonlyArray<{ id: SoundGroup; label: string; kinds: readonly SoundKind[] }>;

const IDS = new Set<string>(SOUND_GROUPS.map((group) => group.id));

export function isSoundGroup(value: unknown): value is SoundGroup {
  return typeof value === 'string' && IDS.has(value);
}

/** Stored muted groups, keeping only known ones once each; anything else means nothing muted. */
export function sanitizeMutedSounds(value: unknown): SoundGroup[] {
  return Array.isArray(value) ? [...new Set(value.filter(isSoundGroup))] : [];
}

export function mutedKinds(groups: readonly SoundGroup[]): ReadonlySet<SoundKind> {
  return new Set(SOUND_GROUPS.filter((group) => groups.includes(group.id)).flatMap((group) => group.kinds));
}
