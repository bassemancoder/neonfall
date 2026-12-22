import { describe, expect, it } from 'vitest';
import { FULL_EFFECTS, LEARN_MIN_FRAMES, learnFromMatch, sanitizeLearnedEffects } from './effectLearning';

const report = (start: number, quality: number, judgedFrames = LEARN_MIN_FRAMES, smooth = quality === start) =>
  ({ start, quality, judgedFrames, smooth });

describe('learning the effect quality a device holds', () => {
  it('starts the next match where this one settled after stepping down', () => {
    expect(learnFromMatch(FULL_EFFECTS, report(1, 0.5, 200))).toEqual({ quality: 0.5, clean: 0 });
    expect(learnFromMatch({ quality: 0.5, clean: 1 }, report(0.5, 0.25))).toEqual({ quality: 0.25, clean: 0 });
  });

  it('tries one level up after two clean matches with real streak time', () => {
    const once = learnFromMatch({ quality: 0.5, clean: 0 }, report(0.5, 0.5));
    expect(once).toEqual({ quality: 0.5, clean: 1 });
    expect(learnFromMatch(once, report(0.5, 0.5))).toEqual({ quality: 0.75, clean: 0 });
  });

  it('learns nothing from calm or short matches, or at full quality', () => {
    const learned = { quality: 0.5, clean: 1 };
    expect(learnFromMatch(learned, report(0.5, 0.5, LEARN_MIN_FRAMES - 1))).toBe(learned);
    expect(learnFromMatch(FULL_EFFECTS, report(1, 1))).toBe(FULL_EFFECTS);
  });

  it('counts clean matches only at the level they were played', () => {
    expect(learnFromMatch({ quality: 0.75, clean: 1 }, report(0.5, 0.5))).toEqual({ quality: 0.5, clean: 1 });
  });

  it('never promotes a match that stayed slow at the floor, and restarts the count', () => {
    const slow = report(0.25, 0.25, 5000, false);
    expect(learnFromMatch({ quality: 0.25, clean: 1 }, slow)).toEqual({ quality: 0.25, clean: 0 });
    let learned = { quality: 0.25, clean: 0 };
    for (let match = 0; match < 5; match++) learned = learnFromMatch(learned, slow);
    expect(learned).toEqual({ quality: 0.25, clean: 0 });
  });

  it('falls back to full quality for anything odd in storage', () => {
    expect(sanitizeLearnedEffects({ quality: 0.5, clean: 1 })).toEqual({ quality: 0.5, clean: 1 });
    expect(sanitizeLearnedEffects({ quality: 0.5, clean: -2 })).toEqual({ quality: 0.5, clean: 0 });
    for (const value of [null, 'low', { quality: 0.3 }, { quality: 0 }, { quality: 2 }, { quality: Number.NaN }]) {
      expect(sanitizeLearnedEffects(value)).toEqual(FULL_EFFECTS);
    }
  });
});
