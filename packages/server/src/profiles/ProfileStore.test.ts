import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { ACHIEVEMENT_IDS, DAILY_CLEAR_STREAK_TARGETS, DAILY_LINES_TARGETS, DAILY_RUNS_TARGETS, DAILY_SPEED_MIN_TICKS, DAILY_SPEED_TARGETS, DAILY_STREAK_TARGETS, DAILY_TSPIN_CHAIN_TARGETS, DAILY_TSPIN_ID, dailyClearStreakId, dailyLinesId, dailyRunsId, dailyTSpinChainId } from '@neonfall/core/net/profile';
import { DAILY_DAY_MS, DAILY_MODES, type DailyModeId } from '@neonfall/core/net/dailyChallenge';
import { activeStreak, applyAchievementFact, factMonths, MAX_DAILY_LINE_KEYS, MAX_DAILY_RUN_KEYS, MemoryProfileStore, offsetDate } from './ProfileStore';

const account = 'a'.repeat(22);
const now = Date.parse('2026-10-01T12:00:00Z');
const daily = (store: MemoryProfileStore, date: string, mode: DailyModeId = 'ultra') =>
  store.award(account, { kind: 'daily', date, mode }, now);

describe('profile achievements', () => {
  it.each(DAILY_LINES_TARGETS)('unlocks Daily Lines %i exactly at its total within one Daily day', async (target) => {
    const store = new MemoryProfileStore();
    await store.award(account, { kind: 'lines', lines: { key: 'first', count: target - 1 } }, now);
    expect((await store.read(account))!.unlocks[dailyLinesId(target)]).toBeUndefined();
    await store.award(account, { kind: 'lines', lines: { key: 'second', count: 1 } }, now);
    expect((await store.read(account))!.unlocks[dailyLinesId(target)]).toBeDefined();
    expect((await store.read(account))!.progress.dailyLines).toMatchObject({ date: '2026-10-01', lines: target, trusted: 0 });
  });

  it('counts each game once, splits trusted lines, resets at 05:00 UTC and keeps earned badges', async () => {
    const store = new MemoryProfileStore();
    const before = Date.parse('2026-10-02T04:59:59.999Z');
    await store.award(account, { kind: 'lines', lines: { key: 'local:a', count: 60 } }, before);
    await store.award(account, { kind: 'lines', lines: { key: 'local:a', count: 60 } }, before);
    await store.award(account, { kind: 'lines', lines: { key: 'local:b', count: 50, trusted: true } }, before);
    await store.award(account, { kind: 'lines', lines: { key: 'local:empty', count: 0 } }, before);
    const day = (await store.read(account))!;
    expect(day.progress.dailyLines).toMatchObject({ date: '2026-10-01', lines: 110, trusted: 50 });
    expect(day.progress.dailyLines!.keys).toHaveLength(2);
    expect(day.unlocks.daily_lines_100).toBeDefined();
    await store.award(account, { kind: 'lines', lines: { key: 'local:a', count: 60 } }, before + 1);
    expect((await store.read(account))!.progress.dailyLines).toEqual(day.progress.dailyLines);
    await store.award(account, { kind: 'lines', lines: { key: 'local:c', count: 60 } }, before + 1);
    const next = (await store.read(account))!;
    expect(next.progress.dailyLines).toMatchObject({ date: '2026-10-02', lines: 60, trusted: 0 });
    expect(next.progress.dailyLines!.previousKeys).toEqual(day.progress.dailyLines!.keys);
    expect(next.unlocks.daily_lines_100).toEqual(day.unlocks.daily_lines_100);
    await store.award(account, { kind: 'lines', lines: { key: 'late', count: 5 } }, before);
    expect((await store.read(account))!.progress.dailyLines).toMatchObject({ date: '2026-10-02', lines: 60 });
    // Only the previous day is remembered; a two-day gap starts with no earlier keys.
    await store.award(account, { kind: 'lines', lines: { key: 'local:d', count: 1 } }, before + 1 + 2 * DAILY_DAY_MS);
    expect((await store.read(account))!.progress.dailyLines!.previousKeys).toBeUndefined();
  });

  it('folds lines into Daily and tournament awards and bounds the remembered games', async () => {
    const store = new MemoryProfileStore();
    await store.award(account, { kind: 'daily', date: '2026-10-01', mode: 'blitz', lines: { key: 'daily:x', count: 40 } }, now);
    await store.award(account, { kind: 'tournamentMatch', won: false, lines: { key: 'tournament:t:r1m0:0', count: 70 } }, now);
    await store.award(account, { kind: 'tournamentTitle' }, now);
    const profile = (await store.read(account))!;
    expect(profile.progress.dailyLines!.lines).toBe(110);
    expect(profile.unlocks).toHaveProperty('daily_first');
    expect(profile.unlocks).toHaveProperty('tournament_first_match');
    for (let index = 0; index < MAX_DAILY_LINE_KEYS + 10; index++) {
      await store.award(account, { kind: 'lines', lines: { key: `game:${index}`, count: 1 } }, now);
    }
    const full = (await store.read(account))!.progress.dailyLines!;
    expect(full.keys).toHaveLength(MAX_DAILY_LINE_KEYS);
    expect(full.lines).toBe(110 + MAX_DAILY_LINE_KEYS - 2);
    // The earliest games stay remembered: their retries never count again once the day is full.
    for (const key of ['game:0', 'tournament:t:r1m0:0', `game:${MAX_DAILY_LINE_KEYS + 20}`]) {
      await store.award(account, { kind: 'lines', lines: { key, count: 5 } }, now);
    }
    expect((await store.read(account))!.progress.dailyLines).toEqual(full);
    await store.award(account, { kind: 'lines', lines: { key: 'game:0', count: 5 } }, now + DAILY_DAY_MS);
    await store.award(account, { kind: 'lines', lines: { key: 'next-day', count: 5 } }, now + DAILY_DAY_MS);
    expect((await store.read(account))!.progress.dailyLines).toMatchObject({ lines: 5, keys: [expect.any(String)] });
    expect(() => applyAchievementFact(null, [], { kind: 'lines', lines: { key: '', count: 1 } }, now)).toThrow();
    expect(() => applyAchievementFact(null, [], { kind: 'lines', lines: { key: 'k', count: -1 } }, now)).toThrow();
  });

  it('adds each counted game to lifetime totals once, including games that clear nothing, across days', async () => {
    const store = new MemoryProfileStore();
    const game = (key: string, count: number, pieces: number, ticks: number, at = now, games = 1) =>
      store.award(account, { kind: 'lines', lines: { key, count, played: { games, pieces, ticks } } }, at);
    await game('ticket:a', 12, 40, 3_600);
    await game('ticket:a', 12, 40, 3_600);
    await game('ticket:empty', 0, 7, 900);
    await store.award(account, { kind: 'tournamentMatch', won: true,
      lines: { key: 'tournament:t:r1m0:0', count: 30, played: { games: 3, pieces: 90, ticks: 18_000 } } }, now);
    expect((await store.read(account))!.progress.totals).toEqual({ games: 5, lines: 42, pieces: 137, ticks: 22_500 });
    expect((await store.read(account))!.progress.dailyLines).toMatchObject({ lines: 42 });
    expect((await store.read(account))!.progress.dailyLines!.keys).toHaveLength(3);
    // A retry just after the reset is remembered; a new game the next day keeps adding.
    await game('ticket:a', 12, 40, 3_600, now + DAILY_DAY_MS);
    await game('ticket:b', 3, 10, 600, now + DAILY_DAY_MS);
    expect((await store.read(account))!.progress.totals).toEqual({ games: 6, lines: 45, pieces: 147, ticks: 23_100 });
    // A game with neither lines nor games counted records nothing.
    const before = await store.read(account);
    await game('ticket:none', 0, 0, 0, now + DAILY_DAY_MS, 0);
    expect(await store.read(account)).toEqual(before);
    for (const played of [{ games: -1, pieces: 0, ticks: 0 }, { games: 1, pieces: 0.5, ticks: 0 }, { games: 1, pieces: 0, ticks: Number.NaN }]) {
      expect(() => applyAchievementFact(null, [], { kind: 'lines', lines: { key: 'k', count: 1, played } }, now)).toThrow();
    }
    // Older facts without game details still count one game.
    expect(applyAchievementFact(null, [], { kind: 'lines', lines: { key: 'k', count: 4 } }, now).profile.progress.totals)
      .toEqual({ games: 1, lines: 4, pieces: 0, ticks: 0 });
  });

  it.each(DAILY_RUNS_TARGETS)('unlocks Daily Runs %i exactly at its lifetime total', (target) => {
    const run = (profile: ReturnType<typeof applyAchievementFact>['profile'] | null, key: string) =>
      applyAchievementFact(profile, [], { kind: 'daily', date: '2026-10-01', mode: 'blitz', run: key }, now).profile;
    const start = run(null, 'daily:a');
    start.progress.dailyRuns!.total = target - 2;
    const before = run(start, 'daily:b');
    expect(before.progress.dailyRuns!.total).toBe(target - 1);
    expect(before.unlocks[dailyRunsId(target)]).toBeUndefined();
    const reached = run(before, 'daily:c');
    expect(reached.progress.dailyRuns!.total).toBe(target);
    expect(reached.unlocks[dailyRunsId(target)]).toEqual({ definitionVersion: 1, unlockedAt: now });
  });

  it('counts every finished Daily run once, on any days and modes, without counting retries', async () => {
    const store = new MemoryProfileStore();
    const run = (date: string, key: string, mode: DailyModeId = 'ultra') => store.award(account, { kind: 'daily', date, mode, run: key }, now);
    const runs = async () => (await store.read(account))!.progress.dailyRuns;
    await daily(store, '2026-10-01');
    expect(await runs()).toBeUndefined();
    await run('2026-10-01', 'daily:a');
    await run('2026-10-01', 'daily:a');
    await run('2026-10-01', 'daily:b', 'blitz');
    await run('2026-10-01', 'daily:c');
    expect(await runs()).toMatchObject({ total: 3, date: '2026-10-01', keys: [expect.any(String), expect.any(String), expect.any(String)] });
    // The next date keeps the previous date's runs, so a job finishing after the reset counts once.
    await run('2026-10-02', 'daily:d');
    expect(await runs()).toMatchObject({ total: 4, date: '2026-10-02', previousKeys: expect.any(Array) });
    await run('2026-10-01', 'daily:a');
    expect((await runs())!.total).toBe(4);
    await run('2026-10-01', 'daily:late');
    await run('2026-10-01', 'daily:late');
    expect((await runs())!.total).toBe(5);
    // Days need not be consecutive; a gap forgets the older keys without losing the total.
    await run('2026-11-15', 'daily:e', 'marathon');
    expect(await runs()).toMatchObject({ total: 6, date: '2026-11-15' });
    expect((await runs())!.previousKeys).toBeUndefined();
    await run('2026-10-02', 'daily:older');
    expect((await runs())!.total).toBe(6);
    expect((await store.read(account))!.unlocks).not.toHaveProperty(dailyRunsId(10));
    for (const [index, date] of ['2026-11-16', '2026-12-01', '2027-01-01', '2027-03-09'].entries()) await run(date, `daily:${index}`);
    expect((await runs())!.total).toBe(10);
    expect((await store.read(account))!.unlocks).toHaveProperty(dailyRunsId(10));
  });

  it('bounds the runs remembered per challenge date and rejects malformed run keys', () => {
    let profile: ReturnType<typeof applyAchievementFact>['profile'] | null = null;
    for (let index = 0; index < MAX_DAILY_RUN_KEYS + 10; index++) {
      profile = applyAchievementFact(profile, [], { kind: 'daily', date: '2026-10-01', mode: 'ultra', run: `daily:${index}` }, now).profile;
    }
    expect(profile!.progress.dailyRuns).toMatchObject({ total: MAX_DAILY_RUN_KEYS });
    expect(profile!.progress.dailyRuns!.keys).toHaveLength(MAX_DAILY_RUN_KEYS);
    const retry = applyAchievementFact(profile, [], { kind: 'daily', date: '2026-10-01', mode: 'ultra', run: 'daily:0' }, now);
    expect(retry.profile.progress.dailyRuns).toEqual(profile!.progress.dailyRuns);
    const next = applyAchievementFact(profile, [], { kind: 'daily', date: '2026-10-02', mode: 'ultra', run: 'daily:0' }, now).profile;
    expect(next.progress.dailyRuns).toMatchObject({ total: MAX_DAILY_RUN_KEYS + 1, keys: [expect.any(String)] });
    for (const run of ['', 'x'.repeat(257)]) {
      expect(() => applyAchievementFact(null, [], { kind: 'daily', date: '2026-10-01', mode: 'ultra', run }, now)).toThrow();
    }
  });

  it('keeps every grant permanent and credits several modes only once per date', async () => {
    const store = new MemoryProfileStore();
    expect(await store.read(account)).toBeNull();
    for (let index = 0; index < 90; index++) await daily(store, offsetDate('2026-07-01', index));
    await daily(store, '2026-07-01', 'marathon');
    await daily(store, '2026-07-01', 'blitz');
    expect((await store.read(account))!.progress.dailyStreak.length).toBe(90);
    await store.award(account, { kind: 'tournamentMatch', won: false }, now);
    expect((await store.read(account))!.unlocks.tournament_first_win).toBeUndefined();
    await store.award(account, { kind: 'tournamentMatch', won: true }, now);
    await store.award(account, { kind: 'tournamentTitle' }, now);
    await store.award(account, {
      kind: 'daily', date: '2026-07-01', mode: 'ultra',
      stats: { elapsedTicks: 7_200, piecesPlaced: 240, lines: 90, tSpinClears: 5, tSpinChain: 5, clearStreakLines: 20 },
    }, now);
    await store.award(account, { kind: 'lines', lines: { key: 'marathon-day', count: 20_000 } }, now);
    const earned = await store.read(account);
    // Daily Runs tiers need thousands of runs; their exact thresholds are covered above.
    expect(Object.keys(earned!.unlocks).sort()).toEqual(ACHIEVEMENT_IDS.filter((id) => !id.startsWith('daily_runs_')).sort());
    await store.award(account, { kind: 'tournamentTitle' }, now + 1);
    expect(await store.read(account)).toEqual(earned);
    await daily(store, '2026-10-01');
    const restarted = await store.read(account);
    expect(restarted!.progress.dailyStreak.length).toBe(1);
    expect(restarted!.unlocks).toEqual(earned!.unlocks);
  });

  it.each(DAILY_SPEED_TARGETS)('awards $id at the exact whole-run threshold in every Daily mode', async (target) => {
    for (const mode of DAILY_MODES) {
      const count = target.perSecond * 120;
      for (const [elapsedTicks, total, qualifies] of [
        [7_200, count - 1, false], [7_201, count, false], [7_200, count, true], [7_200, count + 1, true],
      ] as const) {
        const store = new MemoryProfileStore();
        await store.award(account, {
          kind: 'daily', date: '2026-10-01', mode,
          stats: { elapsedTicks, piecesPlaced: 0, lines: 0, [target.stat]: total },
        }, now);
        expect(Boolean((await store.read(account))!.unlocks[target.id])).toBe(qualifies);
      }
    }
  });

  it('grants Daily All-Rounder only once all three modes are done, keeping a two-mode grant', async () => {
    const store = new MemoryProfileStore();
    await daily(store, '2026-10-01', 'ultra');
    await daily(store, '2026-10-02', 'marathon');
    expect((await store.read(account))!.progress.dailyModes).toEqual(['marathon', 'ultra']);
    expect((await store.read(account))!.unlocks.daily_both_modes).toBeUndefined();
    await store.award(account, { kind: 'daily', date: '2026-10-03', mode: 'blitz' }, now + 5);
    const earned = (await store.read(account))!;
    expect(earned.progress.dailyModes).toEqual(['blitz', 'marathon', 'ultra']);
    expect(earned.unlocks.daily_both_modes).toEqual({ definitionVersion: 1, unlockedAt: now + 5 });

    const legacy = new MemoryProfileStore();
    await daily(legacy, '2026-10-01', 'ultra');
    const saved = (await legacy.read(account))!;
    saved.progress.dailyModes = ['marathon', 'ultra'];
    saved.unlocks.daily_both_modes = { definitionVersion: 1, unlockedAt: 7 };
    const grandfathered = applyAchievementFact(saved, [], { kind: 'daily', date: '2026-10-02', mode: 'ultra' }, now).profile;
    expect(grandfathered.unlocks.daily_both_modes).toEqual({ definitionVersion: 1, unlockedAt: 7 });
    const completed = applyAchievementFact(grandfathered, [], { kind: 'daily', date: '2026-10-03', mode: 'blitz' }, now + 9).profile;
    expect(completed.unlocks.daily_both_modes).toEqual({ definitionVersion: 1, unlockedAt: 7 });
  });

  it('requires 60 active seconds and can award a faster repeat on an already completed date', async () => {
    const store = new MemoryProfileStore();
    await daily(store, '2026-10-01', 'marathon');
    const fact = {
      kind: 'daily' as const, date: '2026-10-01', mode: 'marathon' as const,
      stats: { elapsedTicks: DAILY_SPEED_MIN_TICKS - 1, piecesPlaced: 120, lines: 45 },
    };
    await store.award(account, fact, now);
    expect(Object.keys((await store.read(account))!.unlocks)).toEqual(['daily_first']);
    fact.stats.elapsedTicks++;
    await store.award(account, fact, now + 1);
    const earned = (await store.read(account))!;
    for (const { id } of DAILY_SPEED_TARGETS) expect(earned.unlocks[id]).toEqual({ definitionVersion: 1, unlockedAt: now + 1 });
    expect(earned.progress.dailyStreak.length).toBe(1);
    await store.award(account, fact, now + 2);
    await daily(store, '2026-10-01', 'marathon');
    expect(await store.read(account)).toEqual(earned);
  });

  it('awards T-Spin Clear and each clear streak at their exact thresholds, in a run of any length', async () => {
    for (const [tSpinClears, clearStreakLines, expected] of [
      [0, 9, []], [1, 10, [DAILY_TSPIN_ID, dailyClearStreakId(10)]], [0, 19, [dailyClearStreakId(10)]],
      [2, 20, [DAILY_TSPIN_ID, ...DAILY_CLEAR_STREAK_TARGETS.map(dailyClearStreakId)]],
    ] as const) {
      for (const mode of DAILY_MODES) {
        const store = new MemoryProfileStore();
        await store.award(account, {
          kind: 'daily', date: '2026-10-01', mode,
          stats: { elapsedTicks: 600, piecesPlaced: 0, lines: 0, tSpinClears, clearStreakLines },
        }, now);
        const unlocks = Object.keys((await store.read(account))!.unlocks);
        expect(unlocks.filter((id) => id !== 'daily_first').sort()).toEqual([...expected].sort());
      }
    }
  });

  it('awards each T-spin chain at its exact length, in a run of any length', async () => {
    for (const [tSpinChain, expected] of [
      [1, []], [2, [dailyTSpinChainId(2)]], [4, [dailyTSpinChainId(2)]], [5, DAILY_TSPIN_CHAIN_TARGETS.map(dailyTSpinChainId)],
    ] as const) {
      for (const mode of DAILY_MODES) {
        const store = new MemoryProfileStore();
        await store.award(account, {
          kind: 'daily', date: '2026-10-01', mode, stats: { elapsedTicks: 600, piecesPlaced: 0, lines: 0, tSpinChain },
        }, now);
        const unlocks = Object.keys((await store.read(account))!.unlocks);
        expect(unlocks.filter((id) => id !== 'daily_first').sort()).toEqual([...expected].sort());
      }
    }
  });

  it.each([-1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid speed statistics (%s) without awarding anything', async (invalid) => {
    for (const field of ['elapsedTicks', 'piecesPlaced', 'lines', 'tSpinClears', 'tSpinChain', 'clearStreakLines']) {
      const store = new MemoryProfileStore();
      await expect(store.award(account, {
        kind: 'daily', date: '2026-10-01', mode: 'ultra',
        stats: { elapsedTicks: 7_200, piecesPlaced: 240, lines: 90, [field]: invalid },
      }, now)).rejects.toThrow('Invalid Daily profile stats');
      expect(await store.read(account)).toBeNull();
    }
  });

  it.each(DAILY_STREAK_TARGETS)('unlocks exactly at %i days', async (target) => {
    const store = new MemoryProfileStore();
    for (let index = 0; index < target - 1; index++) await daily(store, offsetDate('2024-02-01', index));
    expect((await store.read(account))!.unlocks[`daily_streak_${target}`]).toBeUndefined();
    await daily(store, offsetDate('2024-02-01', target - 2), 'marathon');
    expect((await store.read(account))!.progress.dailyStreak.length).toBe(target - 1);
    await daily(store, offsetDate('2024-02-01', target - 1));
    expect((await store.read(account))!.unlocks[`daily_streak_${target}`]).toBeDefined();
  });

  it('joins a delayed middle date without corrupting a newer streak', async () => {
    const store = new MemoryProfileStore();
    for (const day of [1, 2, 4, 5, 3]) await daily(store, `2026-01-0${day}`);
    expect((await store.read(account))!.progress.dailyStreak).toEqual({ lastCompletedDate: '2026-01-05', length: 5 });
    await daily(store, '2026-10-01');
    await daily(store, '2025-12-31');
    expect((await store.read(account))!.progress.dailyStreak).toEqual({ lastCompletedDate: '2026-10-01', length: 1 });
  });

  it('keeps Yesterday active until the next fixed-EST reset and never revives a deleted account', async () => {
    const store = new MemoryProfileStore();
    await daily(store, '2026-09-30');
    const profile = await store.read(account);
    expect(activeStreak(profile, Date.parse('2026-10-02T04:59:59.999Z'))).toBe(1);
    expect(activeStreak(profile, Date.parse('2026-10-02T05:00:00Z'))).toBe(0);
    await store.delete(account);
    await daily(store, '2026-10-01');
    expect(await store.read(account)).toBeNull();
    await store.award('b'.repeat(22), { kind: 'tournamentTitle' }, now);
    expect(Object.keys((await store.read('b'.repeat(22)))!.unlocks)).toEqual(['tournament_champion']);
  });

  it('matches full-calendar streaks for reordered and duplicate completions', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 220 }), { minLength: 1, maxLength: 300 }), async (days) => {
      const store = new MemoryProfileStore();
      const dates = new Set<number>();
      let longest = 0;
      for (const day of days) {
        dates.add(day);
        await daily(store, offsetDate('2024-01-01', day));
        let run = 0;
        for (let index = 0; index <= 220; index++) {
          run = dates.has(index) ? run + 1 : 0;
          longest = Math.max(longest, run);
        }
      }
      let suffix = 0;
      const latest = Math.max(...dates);
      while (dates.has(latest - suffix)) suffix++;
      const profile = (await store.read(account))!;
      expect(profile.progress.dailyStreak.length).toBe(Math.min(90, suffix));
      for (const target of DAILY_STREAK_TARGETS) expect(Boolean(profile.unlocks[`daily_streak_${target}`])).toBe(longest >= target);
      expect(factMonths({ kind: 'daily', date: offsetDate('2024-01-01', latest), mode: 'ultra' }).length).toBeLessThanOrEqual(7);
    }), { numRuns: 30 });
  });

  it('rebuilds a 100-day streak in shuffled order and reconciles an old milestone', async () => {
    const dates = Array.from({ length: 100 }, (_, index) => index);
    await fc.assert(fc.asyncProperty(fc.shuffledSubarray(dates, { minLength: 100, maxLength: 100 }), async (order) => {
      const store = new MemoryProfileStore();
      for (const day of order) await daily(store, offsetDate('2024-12-01', day));
      expect((await store.read(account))!.progress.dailyStreak).toEqual({ lastCompletedDate: offsetDate('2024-12-01', 99), length: 90 });
      for (const target of DAILY_STREAK_TARGETS) expect((await store.read(account))!.unlocks[`daily_streak_${target}`]).toBeDefined();
    }), { numRuns: 10 });
    const store = new MemoryProfileStore();
    await daily(store, '2026-10-01');
    for (let index = 0; index < 30; index++) await daily(store, offsetDate('2024-02-01', index));
    expect((await store.read(account))!.unlocks.daily_streak_30).toBeDefined();
    expect((await store.read(account))!.progress.dailyStreak).toEqual({ lastCompletedDate: '2026-10-01', length: 1 });
  });
});