import { describe, expect, it } from 'vitest';
import type { SoundKind } from './AudioEngine';
import { SOUND_GROUPS, isSoundGroup, mutedKinds, sanitizeMutedSounds } from './soundGroups';

/** The compiler insists on every sound kind here, so a new kind cannot miss a switch. */
const EVERY_KIND: Record<SoundKind, true> = {
  lock: true, hold: true, clear: true, fourLineClear: true, levelUp: true, milestoneHalf: true, milestoneFinal: true,
  cosmicWarning: true, cosmicImpact: true, countdownTick: true, countdownGo: true, gameOver: true, badPlacement: true,
  heartbeat: true, buildUp: true, overtake: true, personalBest: true,
};

describe('sound groups', () => {
  it('gives every sound kind exactly one switch', () => {
    const grouped = SOUND_GROUPS.flatMap((group) => group.kinds);
    expect([...grouped].sort()).toEqual(Object.keys(EVERY_KIND).sort());
  });

  it('mutes exactly the kinds of the chosen groups', () => {
    expect([...mutedKinds(['countdown', 'danger'])].sort()).toEqual(['countdownGo', 'countdownTick', 'heartbeat']);
    expect(mutedKinds([]).size).toBe(0);
  });

  it('keeps only known groups from storage, once each', () => {
    expect(sanitizeMutedSounds(['drop', 'nope', 'drop', 3, 'buildUp'])).toEqual(['drop', 'buildUp']);
    expect(sanitizeMutedSounds('drop')).toEqual([]);
    expect(sanitizeMutedSounds(undefined)).toEqual([]);
    expect(isSoundGroup('cosmic')).toBe(true);
    expect(isSoundGroup('lock')).toBe(false);
  });
});
