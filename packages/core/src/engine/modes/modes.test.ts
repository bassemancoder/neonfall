import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from '../constants';
import { gravityTicks, levelForLines, softDropTicks } from '../timing';
import type { Stats } from '../types';
import { createClearCounts } from '../types';
import { createGameMode, GAME_MODE_IDS, isGameModeId } from './index';
import { MarathonMode } from './MarathonMode';
import { SprintMode } from './SprintMode';
import { UltraMode } from './UltraMode';
import { BlitzMode } from './BlitzMode';

function stats(overrides: Partial<Stats> = {}): Stats {
  return {
    score: 0,
    lines: 0,
    level: 1,
    piecesPlaced: 0,
    combo: -1,
    backToBack: false,
    attackSent: 0,
    garbageSent: 0,
    garbageReceived: 0,
    elapsedTicks: 0,
    ...createClearCounts(),
    ...overrides,
  };
}

describe('mode registry', () => {
  it('creates every declared mode', () => {
    for (const id of GAME_MODE_IDS) {
      expect(createGameMode(id).id).toBe(id);
    }
  });

  it('shares one instance per mode, since modes are stateless', () => {
    expect(createGameMode('marathon')).toBe(createGameMode('marathon'));
  });

  it('recognises valid mode ids', () => {
    expect(isGameModeId('sprint')).toBe(true);
    expect(isGameModeId('nonsense')).toBe(false);
  });
});

describe('marathon', () => {
  const mode = new MarathonMode();

  it('caps a configured Marathon at exactly one hour without changing the ordinary instance', () => {
    const capped = createGameMode('marathon', { maxDurationTicks: 216000 });
    expect(capped.checkCompletion(stats({ elapsedTicks: 215999 }))).toBeNull();
    expect(capped.checkCompletion(stats({ elapsedTicks: 216000 }))).toBe('timeUp');
    expect(capped.progress(stats({ elapsedTicks: 108000 }))).toBe(0.5);
    expect(capped.milestoneCrossed(stats({ elapsedTicks: 107999 }), stats({ elapsedTicks: 108000 }))).toBe('half');
    expect(capped.levelFor(200)).toBe(21);
    expect(createGameMode('marathon').timeLimitTicks).toBeNull();
    expect(createGameMode('marathon').checkCompletion(stats({ elapsedTicks: 216000 }))).toBeNull();
    for (const maxDurationTicks of [0, -1, 1.5, Infinity]) {
      expect(() => createGameMode('marathon', { maxDurationTicks })).toThrow();
    }
    expect(() => createGameMode('ultra', { maxDurationTicks: 10 })).toThrow();
  });

  it('never completes on its own', () => {
    expect(mode.checkCompletion(stats({ lines: 500, elapsedTicks: 1e6 }))).toBeNull();
  });

  it('raises the level every ten lines', () => {
    expect(mode.levelFor(0)).toBe(1);
    expect(mode.levelFor(9)).toBe(1);
    expect(mode.levelFor(10)).toBe(2);
    expect(mode.levelFor(25)).toBe(3);
  });

  it('keeps raising levels beyond the gravity table maximum', () => {
    expect(mode.levelFor(190)).toBe(20);
    expect(mode.levelFor(199)).toBe(20);
    expect(mode.levelFor(200)).toBe(21);
    expect(mode.levelFor(409)).toBe(41);
    expect(mode.levelFor(10_000)).toBe(1001);
    expect(levelForLines(200, 5)).toBe(25);
  });

  it('keeps increasing gravity and soft drop beyond level 20', () => {
    for (const level of [21, 30, 41, 120, 1001]) {
      expect(gravityTicks(level)).toBeGreaterThan(0);
      expect(gravityTicks(level)).toBeLessThan(gravityTicks(level - 1));
      expect(softDropTicks(level)).toBeGreaterThan(0);
      expect(softDropTicks(level)).toBeLessThan(softDropTicks(level - 1));
    }
  });

  it('preserves the gravity curve through level 20', () => {
    for (let level = 1; level <= 20; level++) {
      expect(gravityTicks(level)).toBe(
        Math.pow(0.8 - (level - 1) * 0.007, level - 1) * TICKS_PER_SECOND,
      );
    }
  });

  it('keeps extreme-level gravity finite and positive', () => {
    for (const level of [10000, Number.MAX_SAFE_INTEGER]) {
      expect(Number.isFinite(gravityTicks(level))).toBe(true);
      expect(gravityTicks(level)).toBeGreaterThan(0);
      expect(Number.isFinite(softDropTicks(level))).toBe(true);
      expect(softDropTicks(level)).toBeGreaterThan(0);
    }
  });
});

describe('cosmic', () => {
  it('has its own shared identity with endless Marathon progression', () => {
    const mode = createGameMode('cosmic');
    expect(isGameModeId('cosmic')).toBe(true);
    expect(mode).toBe(createGameMode('cosmic'));
    expect(mode).not.toBe(createGameMode('marathon'));
    expect(mode.name).toBe('Cosmic');
    expect(mode.startLevel).toBe(1);
    expect(mode.lineGoal).toBeNull();
    expect(mode.timeLimitTicks).toBeNull();
    for (const lines of [0, 9, 10, 25, 190, 200, 10000]) {
      expect(mode.levelFor(lines)).toBe(createGameMode('marathon').levelFor(lines));
    }
    expect(mode.checkCompletion(stats({ lines: 10000, elapsedTicks: 1e7 }))).toBeNull();
    expect(mode.progress(stats())).toBe(0);
    expect(mode.milestoneCrossed(stats(), stats({ lines: 10000 }))).toBeNull();
    expect(() => createGameMode('cosmic', { chillLevel: 1 })).toThrow();
    expect(() => createGameMode('cosmic', { maxDurationTicks: 60 })).toThrow();
  });
});

describe('chill', () => {
  it.each([1, 5, 20])('keeps level %s with no goal or deadline', (chillLevel) => {
    const mode = createGameMode('chill', { chillLevel });
    expect(mode.startLevel).toBe(chillLevel);
    for (const lines of [0, 9, 10, 20, 10000]) expect(mode.levelFor(lines)).toBe(chillLevel);
    expect(mode.lineGoal).toBeNull();
    expect(mode.timeLimitTicks).toBeNull();
    expect(mode.checkCompletion(stats({ lines: 10000, elapsedTicks: 1e7 }))).toBeNull();
    expect(mode.progress(stats())).toBe(0);
    expect(mode.milestoneCrossed(stats(), stats({ lines: 10000 }))).toBeNull();
  });

  describe('architect', () => {
    it('keeps stateless endless Marathon progression, with no global blueprint deadline', () => {
      const mode = createGameMode('architect');
      expect(mode).toBe(createGameMode('architect'));
      expect(mode.name).toBe('Architect');
      expect(mode.lineGoal).toBeNull();
      expect(mode.timeLimitTicks).toBeNull();
      for (const lines of [0, 9, 10, 200, 1000]) {
        expect(mode.levelFor(lines)).toBe(createGameMode('marathon').levelFor(lines));
      }
      expect(mode.checkCompletion(stats({ elapsedTicks: 1e7, lines: 10000 }))).toBeNull();
      expect(mode.progress(stats())).toBe(0);
      expect(mode.milestoneCrossed(stats(), stats({ lines: 10000 }))).toBeNull();
      expect(() => createGameMode('architect', { maxDurationTicks: 60 })).toThrow();
      expect(() => createGameMode('architect', { chillLevel: 1 })).toThrow();
    });
  });

  it('keeps parameterized modes separate from the cached default and Marathon', () => {
    const slow = createGameMode('chill', { chillLevel: 2 });
    const fast = createGameMode('chill', { chillLevel: 20 });
    expect(slow.levelFor(200)).toBe(2);
    expect(fast.levelFor(200)).toBe(20);
    expect(createGameMode('chill').startLevel).toBe(1);
    expect(createGameMode('marathon').levelFor(10)).toBe(2);
  });

  it('rejects invalid levels and options on other modes', () => {
    for (const chillLevel of [0, -1, 21, 1.5, Infinity, NaN]) {
      expect(() => createGameMode('chill', { chillLevel })).toThrow();
    }
    expect(() => createGameMode('marathon', { chillLevel: 1 })).toThrow();
    expect(() => createGameMode('chill', { chillLevel: 1, maxDurationTicks: 60 })).toThrow();
  });
});

describe('sprint', () => {
  const mode = new SprintMode();

  it('ends once the line goal is reached', () => {
    expect(mode.checkCompletion(stats({ lines: 39 }))).toBeNull();
    expect(mode.checkCompletion(stats({ lines: 40 }))).toBe('goalReached');
  });

  it('holds the level steady, since it is a race', () => {
    expect(mode.levelFor(35)).toBe(mode.startLevel);
  });

  it('reports progress toward the goal', () => {
    expect(mode.progress(stats({ lines: 10 }))).toBeCloseTo(0.25);
    expect(mode.progress(stats({ lines: 80 }))).toBe(1);
  });

  it('accepts a custom goal', () => {
    expect(new SprintMode(20).checkCompletion(stats({ lines: 20 }))).toBe('goalReached');
  });

  it('calls the halfway and final marks of a forty line race', () => {
    expect(mode.milestoneCrossed(stats({ lines: 19 }), stats({ lines: 20 }))).toBe('half');
    expect(mode.milestoneCrossed(stats({ lines: 29 }), stats({ lines: 30 }))).toBe('final');
  });

  it('stays quiet everywhere else', () => {
    expect(mode.milestoneCrossed(stats({ lines: 18 }), stats({ lines: 19 }))).toBeNull();
    expect(mode.milestoneCrossed(stats({ lines: 30 }), stats({ lines: 31 }))).toBeNull();
    expect(mode.milestoneCrossed(stats({ lines: 39 }), stats({ lines: 40 }))).toBeNull();
  });

  it('calls a mark only as it is passed, however long the board sits there', () => {
    expect(mode.milestoneCrossed(stats({ lines: 20 }), stats({ lines: 20 }))).toBeNull();
  });

  it('calls one mark, not two, when a clear steps over both', () => {
    expect(new SprintMode(8).milestoneCrossed(stats({ lines: 2 }), stats({ lines: 6 }))).toBe(
      'final',
    );
  });

  it('scales its marks with a custom goal', () => {
    const short = new SprintMode(20);
    expect(short.milestoneCrossed(stats({ lines: 9 }), stats({ lines: 10 }))).toBe('half');
    expect(short.milestoneCrossed(stats({ lines: 14 }), stats({ lines: 15 }))).toBe('final');
  });

  it('rounds a mark up, so it never lands before its share is genuinely done', () => {
    // Three quarters of thirty is 22.5: the cue belongs at 23, not at 22.
    const thirty = new SprintMode(30);
    expect(thirty.milestoneCrossed(stats({ lines: 21 }), stats({ lines: 22 }))).toBeNull();
    expect(thirty.milestoneCrossed(stats({ lines: 22 }), stats({ lines: 23 }))).toBe('final');
  });

  it('drops a mark that would only talk over the finish', () => {
    expect(new SprintMode(2).milestoneCrossed(stats({ lines: 1 }), stats({ lines: 2 }))).toBeNull();
  });
});

describe('ultra', () => {
  const mode = new UltraMode();

  it('ends when the time limit elapses', () => {
    expect(mode.checkCompletion(stats({ elapsedTicks: 100 }))).toBeNull();
    expect(mode.checkCompletion(stats({ elapsedTicks: 120 * TICKS_PER_SECOND }))).toBe('timeUp');
  });

  it('exposes its limit in ticks', () => {
    expect(new UltraMode(30).timeLimitTicks).toBe(30 * TICKS_PER_SECOND);
  });

  it('reports progress through the clock', () => {
    expect(mode.progress(stats({ elapsedTicks: 60 * TICKS_PER_SECOND }))).toBeCloseTo(0.5);
  });

  it('calls the one minute and ninety second marks of a two minute run', () => {
    const at = (seconds: number) => stats({ elapsedTicks: seconds * TICKS_PER_SECOND });

    expect(mode.milestoneCrossed(stats({ elapsedTicks: 60 * TICKS_PER_SECOND - 1 }), at(60))).toBe(
      'half',
    );
    expect(mode.milestoneCrossed(stats({ elapsedTicks: 90 * TICKS_PER_SECOND - 1 }), at(90))).toBe(
      'final',
    );
    // The tick after the mark has already been called, and must not call it again.
    expect(mode.milestoneCrossed(at(60), stats({ elapsedTicks: 60 * TICKS_PER_SECOND + 1 }))).toBeNull();
  });

  it('stays quiet on an ordinary tick', () => {
    expect(
      mode.milestoneCrossed(
        stats({ elapsedTicks: 30 * TICKS_PER_SECOND }),
        stats({ elapsedTicks: 30 * TICKS_PER_SECOND + 1 }),
      ),
    ).toBeNull();
  });

  it('scales its marks with a shorter clock', () => {
    const minute = new UltraMode(60);
    expect(
      minute.milestoneCrossed(
        stats({ elapsedTicks: 30 * TICKS_PER_SECOND - 1 }),
        stats({ elapsedTicks: 30 * TICKS_PER_SECOND }),
      ),
    ).toBe('half');
  });
});

describe('milestones outside a race', () => {
  it('never calls one in an open-ended mode', () => {
    const mode = new MarathonMode();
    expect(mode.milestoneCrossed(stats({ lines: 19 }), stats({ lines: 20 }))).toBeNull();
    expect(
      mode.milestoneCrossed(stats({ elapsedTicks: 0 }), stats({ elapsedTicks: 1e6 })),
    ).toBeNull();
  });

  describe('blitz', () => {
    const mode = new BlitzMode();

    it('registers a distinct shared mode without changing Ultra', () => {
      expect(isGameModeId('blitz')).toBe(true);
      expect(createGameMode('blitz')).toBeInstanceOf(BlitzMode);
      expect(createGameMode('blitz')).toBe(createGameMode('blitz'));
      expect(createGameMode('blitz')).not.toBe(createGameMode('ultra'));
      expect(mode.name).toBe('Blitz');
      expect(mode.timeLimitTicks).toBe(3_600);
      expect(createGameMode('ultra').timeLimitTicks).toBe(7_200);
    });

    it('ends at exactly sixty seconds with no line goal or gravity increase', () => {
      expect(mode.lineGoal).toBeNull();
      expect(mode.levelFor(500)).toBe(1);
      expect(mode.checkCompletion(stats({ elapsedTicks: 3_599, lines: 100 }))).toBeNull();
      expect(mode.checkCompletion(stats({ elapsedTicks: 3_600 }))).toBe('timeUp');
      expect(mode.checkCompletion(stats({ elapsedTicks: 3_601 }))).toBe('timeUp');
    });

    it('reports progress against its own clock', () => {
      expect(mode.progress(stats())).toBe(0);
      expect(mode.progress(stats({ elapsedTicks: 1_800 }))).toBe(0.5);
      expect(mode.progress(stats({ elapsedTicks: 3_600 }))).toBe(1);
      expect(mode.progress(stats({ elapsedTicks: 3_601 }))).toBe(1);
    });

    it.each([
      [30, 'half'],
      [45, 'final'],
    ] as const)('calls the %s-second mark once', (seconds, milestone) => {
      const tick = seconds * TICKS_PER_SECOND;
      expect(mode.milestoneCrossed(
        stats({ elapsedTicks: tick - 1 }), stats({ elapsedTicks: tick }),
      )).toBe(milestone);
      expect(mode.milestoneCrossed(
        stats({ elapsedTicks: tick }), stats({ elapsedTicks: tick + 1 }),
      )).toBeNull();
      expect(mode.milestoneCrossed(
        stats({ elapsedTicks: 3_599 }), stats({ elapsedTicks: 3_600 }),
      )).toBeNull();
    });
  });
});
