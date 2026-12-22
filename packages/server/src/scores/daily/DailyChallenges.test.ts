import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { HeuristicBot } from '@neonfall/core/bot/HeuristicBot';
import { createRng } from '@neonfall/core/engine/rng';
import type { InputAction } from '@neonfall/core/engine/actions';
import { Match, localMatchConfig, playMatchReplay, type MatchSnapshot } from '@neonfall/core/game';
import { CONTROL_TYPES, DAILY_MODES, DAILY_RULES_VERSION, DAILY_REPLAY_VERSION, DAILY_DAY_MS, dailyChallengeId, dailyWindow, dailyMatchRequest, isDailyReplay, type DailyChallenge, type DailyScoreSubmission } from '@neonfall/core/net';
import { googleOwnerId } from '../../auth/session';
import { DailyChallenges } from './DailyChallenges';
import { LimitedDailyScoreStore, MemoryDailyScoreStore, type DailyScoreEntry } from './DailyScoreStore';
import { LimitedScoreStore, ScoreStoreBudget } from '../store/LimitedScoreStore';
import { VerificationQueue } from '../verify';
import { ReplayReads } from '../replay/ReplayReads';
import { Leaderboard } from '../Leaderboard';
import { MemoryScoreStore } from '../store/ScoreStore';
import { MemoryProfileStore } from '../../profiles/ProfileStore';
import { DAILY_CLEAR_STREAK_TARGETS, DAILY_SPEED_TARGETS, DAILY_TSPIN_CHAIN_TARGETS, DAILY_TSPIN_ID, dailyClearStreakId, dailyTSpinChainId } from '@neonfall/core/net/profile';

const principal = { ownerId: googleOwnerId('daily-player'), leaderboardName: 'AdaLove' };

function setup(cacheMs = 0, replayReads = new ReplayReads()) {
  let now = Date.parse('2026-09-15T12:00:00Z');
  const store = new MemoryDailyScoreStore(() => now);
  const queue = new VerificationQueue(4);
  const options = { store, queue, replayReads, now: () => now, randomInt: () => 41, budgetMs: 2000, cacheMs };
  return { store, queue, service: new DailyChallenges(options), second: new DailyChallenges(options), setNow: (value: number) => { now = value; } };
}

function genuineRun(challenge: DailyChallenge, rotationMode: 'srs' | 'stable' = 'srs', delayTicks = 0): DailyScoreSubmission {
  const match = new Match(localMatchConfig({ ...dailyMatchRequest(challenge), gameConfig: { softDropMultiplier: 20, rotationMode } }));
  const frames: DailyScoreSubmission['frames'] = [];
  for (let tick = 1; tick <= 900 && !match.finished; tick++) {
    const actions = ['rotateCw', 'hardDrop'] as const;
    if (tick > delayTicks) {
      frames.push({ tick, playerId: 'p1', actions: [...actions] });
      match.enqueue('p1', [...actions]);
    }
    match.advance();
  }
  expect(match.finished).toBe(true);
  const snapshot = match.snapshot();
  return {
    rulesVersion: DAILY_RULES_VERSION,
    challengeId: challenge.id, softDropMultiplier: 20, rotationMode, frames,
    totalTicks: snapshot.tick, claim: { score: 999999, lines: 9999, elapsedTicks: 1 },
  };
}

describe('daily challenge service', () => {
  it('credits verified non-best Daily attempts, not claimed scores or replay reads', async () => {
    const profiles = new MemoryProfileStore();
    const store = new MemoryDailyScoreStore(() => Date.parse('2026-09-15T12:00:00Z'));
    const service = new DailyChallenges({ store, profiles, queue: new VerificationQueue(4), now: () => Date.parse('2026-09-15T12:00:00Z'),
      randomInt: () => 41, budgetMs: 2000, cacheMs: 0 });
    const identity = { ...principal, account: 'a'.repeat(22) };
    const challenges = (await service.catalog()).challenges;
    const save = vi.spyOn(store, 'saveBest');
    const award = vi.spyOn(profiles, 'award');
    for (const challenge of challenges) {
      save.mockImplementationOnce(async (_challenge, entry, beforeSave) => {
        await beforeSave?.();
        expect(award).toHaveBeenLastCalledWith(identity.account, {
          kind: 'daily', date: challenge.date, mode: challenge.mode,
          stats: { elapsedTicks: entry.elapsedTicks, piecesPlaced: entry.piecesPlaced, lines: entry.lines,
            tSpinClears: expect.any(Number), tSpinChain: expect.any(Number), clearStreakLines: expect.any(Number) },
          lines: { key: `daily:${entry.replayHash}`, count: entry.lines,
            played: { games: 1, pieces: entry.piecesPlaced, ticks: entry.elapsedTicks } },
          run: `daily:${entry.replayHash}`,
        }, expect.any(Number));
        expect((await profiles.read(identity.account))!.progress.dailyModes).toContain(challenge.mode);
        return { ...entry, replayHash: 'a-different-better-run' };
      });
      expect(await service.submit(genuineRun(challenge), identity, 'CA')).toMatchObject({ reason: 'notBetter' });
    }
    expect((await profiles.read(identity.account))!.progress.dailyStreak.length).toBe(1);
    expect(Object.keys((await profiles.read(identity.account))!.unlocks).sort()).toEqual(['daily_both_modes', 'daily_first']);
    expect((await profiles.read(identity.account))!.progress.dailyRuns!.total).toBe(challenges.length);
    // A retried non-best upload is verified and awarded again, but the same run never counts twice.
    const totals = (await profiles.read(identity.account))!.progress.totals;
    expect(totals).toMatchObject({ games: challenges.length });
    for (const challenge of challenges) expect(await service.submit(genuineRun(challenge), identity, 'CA')).toMatchObject({ accepted: true });
    expect((await profiles.read(identity.account))!.progress.dailyRuns!.total).toBe(challenges.length);
    expect((await profiles.read(identity.account))!.progress.totals).toEqual(totals);
    award.mockClear();
    const invalid = { ...genuineRun(challenges[0]), totalTicks: 1 };
    expect(await service.submit(invalid, identity, 'CA')).toMatchObject({ accepted: false });
    await service.page(challenges[0].date, challenges[0].mode, identity.ownerId);
    expect(award).not.toHaveBeenCalled();
  });

  it.each(['blitz', 'ultra', 'marathon'] as const)('awards speed from a complete verified %s run, independently of its claimed totals', async (mode) => {
    const now = Date.parse('2026-09-15T12:00:00Z');
    const profiles = new MemoryProfileStore();
    const store = new MemoryDailyScoreStore(() => now);
    const service = new DailyChallenges({ store, profiles, queue: new VerificationQueue(4), now: () => now,
      randomInt: () => 41, budgetMs: 2000, cacheMs: 0 });
    const identity = { ...principal, account: 'a'.repeat(22) };
    const challenge = (await service.catalog()).challenges.find((entry) => entry.mode === mode)!;
    const match = new Match(localMatchConfig(dailyMatchRequest(challenge)));
    const planner = new HeuristicBot({ playerId: 'p1', seat: 0, difficulty: 'hard', rng: createRng(42) });
    const frames: DailyScoreSubmission['frames'] = [];
    // An independent reference for the clear streak: per locked piece, from the public totals.
    let streak = 0;
    let longest = 0;
    let tSpinClears = 0;
    let chain = 0;
    let tSpinChain = 0;
    for (let tick = 1; tick <= 7_800 && !match.finished; tick++) {
      const before = match.snapshot();
      const board = before.boards[0];
      const actions: InputAction[] = tick > 7_200 ? ['hardDrop'] : [...planner.observe({
        tick: before.tick, matchMode: 'solo', gameMode: mode, board, pilot: board.pilots[0], opponents: [],
      })];
      if (actions.length) {
        frames.push({ tick, playerId: 'p1', actions });
        match.enqueue('p1', actions);
      }
      const { snapshot: after, events } = match.advance();
      const placed = after.boards[0].stats.piecesPlaced - board.stats.piecesPlaced;
      const cleared = after.boards[0].stats.lines - board.stats.lines;
      if (placed > 0) streak = cleared > 0 ? streak + cleared : 0;
      longest = Math.max(longest, streak);
      for (const { events: list } of events) {
        for (const event of list) {
          if (event.kind !== 'lineClear' || event.rows.length === 0) continue;
          if (event.tSpin === 'full') tSpinClears++;
          chain = event.tSpin === 'full' ? chain + 1 : 0;
          tSpinChain = Math.max(tSpinChain, chain);
        }
      }
    }
    const terminal = match.snapshot();
    expect(terminal.finished).toBe(true);
    const stats = terminal.boards[0].stats;
    expect(stats.elapsedTicks).toBeGreaterThanOrEqual(3_600);
    expect(stats.piecesPlaced * 60 / stats.elapsedTicks).toBeGreaterThanOrEqual(1);
    expect(stats.lines * 60 / stats.elapsedTicks).toBeGreaterThanOrEqual(0.25);
    const submission: DailyScoreSubmission = {
      rulesVersion: DAILY_RULES_VERSION, challengeId: challenge.id, softDropMultiplier: 20,
      totalTicks: terminal.tick, frames, claim: { score: 1, lines: 0, elapsedTicks: 1 },
    };
    const award = vi.spyOn(profiles, 'award');
    expect(await service.submit(submission, identity, 'CA')).toMatchObject({ accepted: true });
    expect(longest).toBeGreaterThan(0);
    expect(award).toHaveBeenCalledWith(identity.account, expect.objectContaining({
      stats: expect.objectContaining({ tSpinClears, tSpinChain, clearStreakLines: longest }),
    }), expect.any(Number));
    const earned = (await profiles.read(identity.account))!;
    for (const target of DAILY_SPEED_TARGETS) {
      expect(Boolean(earned.unlocks[target.id])).toBe(stats[target.stat] * 60 >= stats.elapsedTicks * target.perSecond);
    }
    for (const target of DAILY_CLEAR_STREAK_TARGETS) {
      expect(Boolean(earned.unlocks[dailyClearStreakId(target)])).toBe(longest >= target);
    }
    expect(Boolean(earned.unlocks[DAILY_TSPIN_ID])).toBe(tSpinClears > 0);
    for (const target of DAILY_TSPIN_CHAIN_TARGETS) {
      expect(Boolean(earned.unlocks[dailyTSpinChainId(target)])).toBe(tSpinChain >= target);
    }
    expect(await service.submit(submission, identity, 'CA')).toMatchObject({ accepted: true });
    expect(await profiles.read(identity.account)).toEqual(earned);
  });

  it('does not acknowledge or save a new Daily result when its profile award is unavailable', async () => {
    const profiles = new MemoryProfileStore();
    vi.spyOn(profiles, 'award').mockRejectedValue(new Error('unavailable'));
    const store = new MemoryDailyScoreStore(() => Date.parse('2026-09-15T12:00:00Z'));
    const service = new DailyChallenges({ store, profiles, queue: new VerificationQueue(4), now: () => Date.parse('2026-09-15T12:00:00Z'),
      randomInt: () => 41, budgetMs: 2000, cacheMs: 0 });
    const challenge = (await service.catalog()).challenges[0];
    await expect(service.submit(genuineRun(challenge), { ...principal, account: 'a'.repeat(22) }, 'CA')).rejects.toThrow();
    expect(await store.own(challenge, principal.ownerId)).toEqual([]);
  });

  it('admits a profile and score together with one write token, and does neither when exhausted', async () => {
    const now = Date.parse('2026-09-15T12:00:00Z');
    const raw = new MemoryDailyScoreStore(() => now);
    const profiles = new MemoryProfileStore();
    const window = dailyWindow(now);
    const challenge: DailyChallenge = { ...window, id: dailyChallengeId(window.date, 'ultra'), mode: 'ultra', seed: 42, rulesVersion: DAILY_RULES_VERSION };
    await raw.createChallenge(challenge);
    const budget = new ScoreStoreBudget({ maxConcurrent: 1, reads: { capacity: 20, refillMs: 1000 }, writes: { capacity: 1, refillMs: 5000 }, now: () => now });
    const service = new DailyChallenges({ store: new LimitedDailyScoreStore(raw, budget), profiles, queue: new VerificationQueue(4),
      now: () => now, randomInt: () => 41, budgetMs: 2000, cacheMs: 0 });
    const identity = { ...principal, account: 'a'.repeat(22) };
    expect(await service.submit(genuineRun(challenge), identity, 'CA')).toMatchObject({ accepted: true });
    expect((await profiles.read(identity.account))!.unlocks.daily_first).toBeDefined();
    const award = vi.spyOn(profiles, 'award');
    await expect(service.submit(genuineRun(challenge, 'stable', 10), identity, 'CA')).rejects.toThrow();
    expect(award).not.toHaveBeenCalled();
    expect(await raw.own(challenge, principal.ownerId)).toHaveLength(1);
  });

  it.each(['ultra', 'marathon'] as const)('verifies and exactly replays %s after a real immediate clear', async (mode) => {
    const { service, store, second } = setup();
    const challenge = (await service.catalog()).challenges.find((candidate) => candidate.mode === mode)!;
    const preferences = { softDropMultiplier: 20, rotationMode: 'stable' as const };
    const config = localMatchConfig({ ...dailyMatchRequest(challenge), gameConfig: preferences });
    const match = new Match(config);
    const planner = new HeuristicBot({ playerId: 'p1', seat: 0, difficulty: 'hard',
      rng: createRng(42), rotationMode: preferences.rotationMode });
    const frames: DailyScoreSubmission['frames'] = [];
    let firstClear: MatchSnapshot | null = null;
    expect(config.boards[0].clearDelayTicks).toBeUndefined();
    for (let tick = 1; tick <= 3600 && !match.finished; tick++) {
      const before = match.snapshot();
      const board = before.boards[0];
      const actions: InputAction[] = firstClear ? ['hardDrop'] : [...planner.observe({
        tick: before.tick, matchMode: 'solo', gameMode: mode, board, pilot: board.pilots[0], opponents: [],
      })];
      if (actions.length > 0) {
        frames.push({ tick, playerId: 'p1', actions });
        match.enqueue('p1', actions);
      }
      const result = match.advance();
      const kinds = result.events.flatMap((batch) => batch.events.map((event) => event.kind));
      if (firstClear?.tick === tick - 1) {
        expect(kinds).toContain('hardDrop');
        expect(result.snapshot.boards[0].stats.piecesPlaced).toBe(firstClear.boards[0].stats.piecesPlaced + 1);
      }
      if (!firstClear && kinds.includes('lineClear')) {
        firstClear = result.snapshot;
        expect(firstClear.finished).toBe(false);
        expect(firstClear.boards[0]).toMatchObject({ status: 'playing', clearDelay: 0, pendingClearRows: [] });
        expect(firstClear.boards[0].stats.lines).toBeGreaterThan(0);
        expect(firstClear.boards[0].pilots[0].active).not.toBeNull();
        expect(kinds.indexOf('spawn')).toBeGreaterThan(kinds.indexOf('lineClear'));
      }
    }
    expect(firstClear).not.toBeNull();
    if (!firstClear) throw new Error('Expected a legally played Daily clear');
    const terminal = match.snapshot();
    expect(terminal.finished).toBe(true);
    const stats = terminal.boards[0].stats;
    const submission: DailyScoreSubmission = {
      rulesVersion: DAILY_RULES_VERSION, challengeId: challenge.id, ...preferences,
      claim: stats, frames, totalTicks: terminal.tick,
    };
    expect(await service.submit(submission, principal, 'CA')).toEqual({ accepted: true, rank: 1 });
    const stored = (await store.top(challenge))[0];
    expect(stored).toMatchObject({
      score: stats.score, lines: stats.lines, level: stats.level, elapsedTicks: stats.elapsedTicks,
      piecesPlaced: stats.piecesPlaced, replayTicks: terminal.tick, replayVersion: DAILY_REPLAY_VERSION,
    });
    const replay = await second.replay(challenge.date, mode, stored.replayId!);
    expect(isDailyReplay(replay)).toBe(true);
    if (!replay || replay === 'changed') throw new Error('Expected the new-rule Daily recording');
    const downloaded = { version: 1 as const, config: localMatchConfig({
      ...dailyMatchRequest(replay.challenge),
      gameConfig: { softDropMultiplier: replay.softDropMultiplier, rotationMode: replay.rotationMode },
    }), frames: replay.frames, totalTicks: replay.totalTicks };
    expect(playMatchReplay({ ...downloaded, totalTicks: firstClear.tick }).snapshot()).toEqual(firstClear);
    expect(playMatchReplay(downloaded).snapshot()).toEqual(terminal);
  });

  it.each(['new', 'pending', 'saved'] as const)('rejects incompatible daily rules before %s receipts, verification or storage', async (phase) => {
    const { service, store, queue, setNow } = setup();
    const challenge = (await service.catalog()).challenges[0];
    const submission = genuineRun(challenge);
    const reads = vi.spyOn(store, 'own');
    const writes = vi.spyOn(store, 'saveBest');
    const verify = vi.spyOn(queue, 'run');
    let release = () => {};
    let pending: Promise<unknown> | undefined;
    if (phase === 'saved') {
      expect(await service.submit(submission, principal, 'CA')).toEqual({ accepted: true, rank: 1 });
      setNow(challenge.endsAt);
    }
    if (phase === 'pending') {
      reads.mockReturnValueOnce(new Promise((resolve) => { release = () => resolve([]); }));
      pending = service.submit(submission, principal, 'CA');
      await vi.waitFor(() => expect(reads).toHaveBeenCalledOnce());
    }
    reads.mockClear();
    writes.mockClear();
    verify.mockClear();
    const descriptor = vi.spyOn(store, 'challenge');
    try {
      const { rulesVersion: _rulesVersion, ...unversioned } = submission;
      for (const invalid of [unversioned, ...[0, DAILY_RULES_VERSION + 1, '2', null, {}, [], true, 2.5]
        .map((rulesVersion) => ({ ...submission, rulesVersion }))]) {
        expect(await service.submit(invalid as never, principal, 'CA')).toEqual({
          accepted: false, rank: null, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID',
        });
      }
      expect(descriptor).not.toHaveBeenCalled();
      expect(reads).not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
      expect(verify).not.toHaveBeenCalled();
    } finally {
      release();
      if (pending) expect(await pending).toEqual({ accepted: true, rank: 1 });
    }
  });

  it('namespaces daily fingerprints without changing current-rule SRS or input-independent retries', async () => {
    const { service, store, queue, second } = setup();
    const challenge = (await service.catalog()).challenges[0];
    const submission = genuineRun(challenge);
    const fingerprint = {
      challengeId: submission.challengeId, softDropMultiplier: submission.softDropMultiplier,
      rotationMode: 'srs', totalTicks: submission.totalTicks,
      frames: submission.frames.map((frame) => [frame.tick, frame.actions]),
    };
    const legacyHash = createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex');
    const currentHash = createHash('sha256').update(JSON.stringify({ rulesVersion: DAILY_RULES_VERSION, ...fingerprint })).digest('hex');
    expect(await service.submit(submission, principal, 'CA')).toEqual({ accepted: true, rank: 1 });
    const original = await store.own(challenge, principal.ownerId);
    expect(original[0].replayHash).toBe(currentHash);
    expect(currentHash).not.toBe(legacyHash);
    const { rotationMode: _rotationMode, ...missingSrs } = submission;
    const verify = vi.spyOn(queue, 'run');
    const writes = vi.spyOn(store, 'saveBest');
    expect(await second.submit({ ...missingSrs, controlType: 'touch' }, principal, 'CA')).toEqual({ accepted: true, rank: 1 });
    expect(await store.own(challenge, principal.ownerId)).toEqual(original);
    expect(verify).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
  });

  it.each([0, 1])('never overwrites or reinterprets an old descriptor %i days before activation', async (daysAgo) => {
    const { service, store, queue, setNow } = setup();
    const now = Date.parse('2026-09-15T12:00:00Z');
    const window = dailyWindow(now - daysAgo * DAILY_DAY_MS);
    const old = DAILY_MODES.map((mode) => ({
      ...window, id: dailyChallengeId(window.date, mode), mode, seed: 9182, rulesVersion: 0,
    }));
    for (const challenge of old) await store.createChallenge(challenge as never);
    const create = vi.spyOn(store, 'createChallenge');
    const top = vi.spyOn(store, 'top');
    const own = vi.spyOn(store, 'own');
    const verify = vi.spyOn(queue, 'run');
    if (daysAgo === 0) await expect(service.catalog()).rejects.toThrow('Unsupported daily challenge');
    for (const challenge of old) {
      await expect(service.page(challenge.date, challenge.mode)).rejects.toThrow('Unsupported daily challenge');
      await expect(service.replay(challenge.date, challenge.mode, '00000000-0000-4000-8000-000000000001'))
        .rejects.toThrow('Unsupported daily challenge');
      await expect(service.submit({ rulesVersion: DAILY_RULES_VERSION, challengeId: challenge.id, softDropMultiplier: 20,
        frames: [], totalTicks: 1, claim: { score: 1, lines: 0, elapsedTicks: 1 } }, principal, 'CA'))
        .rejects.toThrow('Unsupported daily challenge');
      expect(await store.challenge(challenge.id)).toEqual(challenge);
    }
    expect(create).not.toHaveBeenCalled();
    expect(top).not.toHaveBeenCalled();
    expect(own).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
    if (daysAgo === 0) {
      setNow(window.endsAt);
      const next = await service.catalog();
      expect(next.challenges.every((challenge) => challenge.rulesVersion === DAILY_RULES_VERSION)).toBe(true);
      expect(next.today).not.toBe(window.date);
      for (const challenge of old) expect(await store.challenge(challenge.id)).toEqual(challenge);
    }
  });

  it('does not advertise or decode old Daily recordings or change their saved scores', async () => {
    const { service, store } = setup();
    const challenge = (await service.catalog()).challenges[0];
    await service.submit(genuineRun(challenge), principal, 'CA');
    const leader = (await store.top(challenge))[0];
    const old = { ...leader, score: leader.score + 1, replayVersion: 0, replayData: 'must-not-decode' };
    await store.saveBest(challenge, old);
    const before = await store.own(challenge, principal.ownerId);
    expect((await service.page(challenge.date, challenge.mode))!.entries[0]).not.toHaveProperty('replayId');
    expect(await service.replay(challenge.date, challenge.mode, leader.replayId!)).toBeNull();
    expect(await store.own(challenge, principal.ownerId)).toEqual(before);
  });

  it('deletes an owner with a cold descriptor cache inside the shared store concurrency limit', async () => {
    const { service, store } = setup();
    const challenge = (await service.catalog()).challenges[0]!;
    await store.saveBest(challenge, {
      playerId: principal.ownerId, name: principal.leaderboardName, playerCount: 1, country: 'CA', controlType: 'keyboard',
      score: 100, lines: 1, level: 1, elapsedTicks: 1, piecesPlaced: 1, createdAt: challenge.startsAt,
    });
    const now = () => challenge.startsAt + 1;
    const budget = new ScoreStoreBudget({
      now, maxConcurrent: 4, reads: { capacity: 12, refillMs: 1000 }, writes: { capacity: 4, refillMs: 5000 },
    });
    const cold = new DailyChallenges({
      store: new LimitedDailyScoreStore(store, budget), queue: new VerificationQueue(4), now,
      randomInt: () => 41, budgetMs: 2000, cacheMs: 10000,
    });
    expect(DAILY_MODES.length * 2).toBeGreaterThan(4);
    await expect(cold.deleteOwner(principal.ownerId)).resolves.toBe(1);
    expect(await store.own(challenge, principal.ownerId)).toEqual([]);
  });

  it('serves four personal ranks while another board holds a shared concurrency slot', async () => {
    const { service, store } = setup();
    const challenge = (await service.catalog()).challenges[0];
    for (const controlType of CONTROL_TYPES) {
      await store.saveBest(challenge, {
        playerId: principal.ownerId, name: principal.leaderboardName, playerCount: 1, country: 'CA', controlType,
        score: 100, lines: 1, level: 1, elapsedTicks: 1, piecesPlaced: 1, createdAt: challenge.startsAt,
      });
    }
    const now = () => challenge.startsAt + 1;
    const budget = new ScoreStoreBudget({
      now, maxConcurrent: 4, reads: { capacity: 12, refillMs: 1000 }, writes: { capacity: 4, refillMs: 5000 },
    });
    const daily = new LimitedDailyScoreStore(store, budget);
    const bounded = new DailyChallenges({
      store: daily, queue: new VerificationQueue(4), now, randomInt: () => 41, budgetMs: 2000, cacheMs: 10000,
    });
    const ordinary = new MemoryScoreStore();
    let release!: () => void;
    vi.spyOn(ordinary, 'top').mockReturnValue(new Promise((resolve) => { release = () => resolve([]); }));
    const inFlight = new LimitedScoreStore(ordinary, budget).top({ gameMode: 'marathon', scope: 'solo' });
    const rank = store.rank.bind(store);
    let activeRanks = 0;
    let peakRanks = 0;
    vi.spyOn(store, 'rank').mockImplementation(async (...args) => {
      activeRanks++;
      peakRanks = Math.max(peakRanks, activeRanks);
      try { return await rank(...args); } finally { activeRanks--; }
    });
    try {
      const page = await bounded.page(challenge.date, challenge.mode, principal.ownerId);
      expect(page?.own.map((row) => row.rank)).toEqual([1, 2, 3, 4]);
      expect(peakRanks).toBe(1);
      // A four-way rank fan-out cannot coexist with that same pending read.
      const parallel = await Promise.allSettled((await store.own(challenge, principal.ownerId)).map((row) => daily.rank(challenge, row)));
      expect(parallel.filter((result) => result.status === 'fulfilled')).toHaveLength(3);
      expect(parallel.filter((result) => result.status === 'rejected')).toEqual([
        { status: 'rejected', reason: expect.objectContaining({ message: 'Leaderboard store busy' }) },
      ]);
    } finally {
      release();
      await inFlight;
    }
  });

  it('shares the four-request replay cap and coalescing with ordinary leaderboards', async () => {
    const replayReads = new ReplayReads();
    const { service, store } = setup(0, replayReads);
    const challenge = (await service.catalog()).challenges[0];
    let release!: (value: null) => void;
    const held = new Promise<null>((resolve) => { release = resolve; });
    vi.spyOn(store, 'leader').mockReturnValue(held);
    const ordinaryStore = new MemoryScoreStore();
    vi.spyOn(ordinaryStore, 'leader').mockReturnValue(held);
    const ordinary = new Leaderboard({ store: ordinaryStore, replayReads, queue: new VerificationQueue(4),
      now: () => 1000, cacheMs: 0, budgetMs: 2000 });
    const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
    const firstId = '00000000-0000-4000-8000-000000000001';
    const secondId = '00000000-0000-4000-8000-000000000002';
    const thirdId = '00000000-0000-4000-8000-000000000003';
    const pending = [service.replay(challenge.date, challenge.mode, firstId), ordinary.replay(key, firstId),
      service.replay(challenge.date, challenge.mode, secondId), ordinary.replay(key, secondId)];
    expect(service.replay(challenge.date, challenge.mode, firstId)).toBe(pending[0]);
    expect(ordinary.replay(key, firstId)).toBe(pending[1]);
    await expect(ordinary.replay(key, thirdId)).rejects.toThrow('busy');
    await expect(service.replay(challenge.date, challenge.mode, thirdId)).rejects.toThrow('busy');
    release(null);
    expect(await Promise.all(pending)).toEqual([null, null, null, null]);
    expect(store.leader).toHaveBeenCalledTimes(2);
    expect(ordinaryStore.leader).toHaveBeenCalledTimes(2);
    expect(await ordinary.replay(key, thirdId)).toBeNull();
  });

  it('keeps the original public replay ID after a saved write loses its acknowledgement', async () => {
    const { service, store, setNow } = setup();
    const challenge = (await service.catalog()).challenges[0];
    const run = genuineRun(challenge);
    const save = store.saveBest.bind(store);
    const writes = vi.spyOn(store, 'saveBest').mockImplementationOnce(async (...args) => {
      await save(...args);
      throw new Error('Lost acknowledgement');
    });
    await expect(service.submit(run, principal, 'CA')).rejects.toThrow();
    const original = (await store.get(challenge, { playerId: principal.ownerId, controlType: 'unknown' }))!;
    expect(original.replayId).toBeDefined();
    setNow(challenge.endsAt);
    expect(await service.submit({ ...run, controlType: 'touch' }, principal, 'CA')).toEqual({ accepted: true, rank: 1 });
    expect(await store.own(challenge, principal.ownerId)).toEqual([original]);
    const replay = await service.replay(challenge.date, challenge.mode, original.replayId!);
    expect(replay).toMatchObject({ replayId: original.replayId, entry: { replayId: original.replayId } });
    expect(writes).toHaveBeenCalledOnce();
  });

  it('coalesces selected replay reads and rejects a response that crosses the end of Yesterday', async () => {
    const { service, store, setNow } = setup();
    const challenge = (await service.catalog()).challenges[0];
    await service.submit(genuineRun(challenge), principal, 'CA');
    const replayId = (await store.top(challenge))[0].replayId!;
    const stored = (await store.leader(challenge, replayId))!;
    let finishRead: () => void = () => {};
    const reading = new Promise<typeof stored>((resolve) => { finishRead = () => resolve(stored); });
    const reads = vi.spyOn(store, 'leader').mockReturnValue(reading);
    const pending = service.replay(challenge.date, challenge.mode, stored.replayId!);
    expect(service.replay(challenge.date, challenge.mode, stored.replayId!)).toBe(pending);
    await vi.waitFor(() => expect(reads).toHaveBeenCalledOnce());
    setNow(challenge.endsAt + 86400000);
    finishRead();
    expect(await pending).toBeNull();
    expect(await service.replay(challenge.date, challenge.mode, stored.replayId!)).toBeNull();
    expect(reads).toHaveBeenCalledOnce();
  });

  it.each(['ultra', 'marathon'] as const)('retains the exact verified %s game and only exposes the current leader', async (mode) => {
    const { service, store, second, setNow } = setup(10000);
    const challenge = (await service.catalog()).challenges.find((candidate) => candidate.mode === mode)!;
    for (const rotationMode of ['srs', 'stable'] as const) {
      const run = genuineRun(challenge, rotationMode);
      const player = { ...principal, ownerId: googleOwnerId(`replay-${mode}-${rotationMode}`) };
      const frames = run.frames.map((frame) => ({ ...frame, playerId: 'ignored', ownerId: 'private-frame' }));
      expect((await service.submit({ ...run, frames, totalTicks: run.totalTicks + 10 }, player, 'CA')).accepted).toBe(true);
    }
    const page = (await service.page(challenge.date, mode))!;
    expect(page.entries[0].replayId).toBeDefined();
    expect(page.entries[1].replayId).toBeUndefined();
    const replay = await second.replay(challenge.date, mode, page.entries[0].replayId!);
    expect(isDailyReplay(replay)).toBe(true);
    if (!replay || replay === 'changed') throw new Error('Missing replay');
    const config = localMatchConfig({ ...dailyMatchRequest(replay.challenge), gameConfig: {
      softDropMultiplier: replay.softDropMultiplier, rotationMode: replay.rotationMode,
    } });
    const reconstructed = playMatchReplay({ version: 1, config, frames: replay.frames, totalTicks: replay.totalTicks });
    expect(reconstructed.finished).toBe(true);
    expect(reconstructed.snapshot().boards[0].stats).toMatchObject({
      score: replay.entry.score, lines: replay.entry.lines, level: replay.entry.level,
      elapsedTicks: replay.entry.elapsedTicks, piecesPlaced: replay.entry.piecesPlaced,
    });
    expect(JSON.stringify(replay)).not.toMatch(/acct:|replayHash|replayTicks|private-frame|ownerId|replayData/);
    expect(JSON.stringify(page)).not.toMatch(/replayData|frames|softDropMultiplier/);
    const leader = (await store.leader(challenge, replay.replayId))!;
    await store.saveBest(challenge, { ...leader, score: leader.score + 1, replayId: '00000000-0000-4000-8000-000000000002' });
    expect(await store.leader(challenge, replay.replayId)).not.toHaveProperty('replayData');
    expect(await service.replay(challenge.date, mode, replay.replayId)).toBe('changed');
    setNow(challenge.endsAt + 86400000);
    expect(await service.replay(challenge.date, mode, replay.replayId)).toBeNull();
  });

  it('does not let a pre-save leaderboard read repopulate the cache after an accepted score', async () => {
    const { service, store } = setup(10000);
    const challenge = (await service.catalog()).challenges[0];
    const readTop = store.top.bind(store);
    let completeRead: (rows: DailyScoreEntry[]) => void = () => {};
    let completeCurrentRead: (rows: DailyScoreEntry[]) => void = () => {};
    const pendingRead = new Promise<DailyScoreEntry[]>((resolve) => { completeRead = resolve; });
    const currentRead = new Promise<DailyScoreEntry[]>((resolve) => { completeCurrentRead = resolve; });
    const top = vi.spyOn(store, 'top').mockReturnValueOnce(pendingRead).mockReturnValueOnce(currentRead);
    const oldPage = service.page(challenge.date, challenge.mode);
    await vi.waitFor(() => expect(top).toHaveBeenCalledTimes(1));

    expect(await service.submit(genuineRun(challenge), principal, 'CA')).toEqual({ accepted: true, rank: 1 });
    const newPage = service.page(challenge.date, challenge.mode, principal.ownerId);
    await vi.waitFor(() => expect(top).toHaveBeenCalledTimes(2));
    completeRead([]);
    await oldPage;

    const joinedPage = service.page(challenge.date, challenge.mode, principal.ownerId);
    const freshRows = await readTop(challenge);
    expect(top).toHaveBeenCalledTimes(2);
    completeCurrentRead(freshRows);
    const current = await newPage;
    expect(await joinedPage).toEqual(current);
    expect(current?.own).toMatchObject([{ rank: 1, isMine: true }]);
    expect(current?.entries).toEqual(current?.own);
    expect(await service.page(challenge.date, challenge.mode, principal.ownerId)).toEqual(current);
    expect(top).toHaveBeenCalledTimes(2);
  });

  it('shares each daily seed across shards and creates fresh day-scoped competitions', async () => {
    const { service, second, setNow } = setup();
    const [first, other] = await Promise.all([service.catalog(), second.catalog()]);
    expect(first.challenges).toEqual(other.challenges);
    expect(first.challenges.map((challenge) => challenge.mode)).toEqual(['blitz', 'ultra', 'marathon']);
    setNow(first.challenges[0].endsAt);
    const next = await service.catalog();
    expect(next.today).toBe('2026-09-16');
    expect(next.yesterday).toBe('2026-09-15');
    expect(next.challenges[0].id).not.toBe(first.challenges[0].id);
  });

  it.each(['blitz', 'ultra', 'marathon'] as const)('verifies %s totals, keeps preferences, and accepts common inputs from distinct accounts', async (mode) => {
    const { service } = setup();
    const challenge = (await service.catalog()).challenges.find((candidate) => candidate.mode === mode)!;
    const submission = genuineRun(challenge, 'stable');
    const snapshots = vi.spyOn(Match.prototype, 'snapshot');
    try {
      expect(await service.submit(submission, principal, 'CA')).toEqual({ accepted: true, rank: 1 });
      expect(snapshots).toHaveBeenCalledTimes(1);
    } finally {
      snapshots.mockRestore();
    }
    const other = { ownerId: googleOwnerId('daily-other'), leaderboardName: 'Grace' };
    expect(await service.submit(submission, other, 'CA')).toMatchObject({ accepted: true });
    const page = (await service.page(challenge.date, mode, principal.ownerId))!;
    expect(page.entries).toHaveLength(2);
    expect(page.own).toHaveLength(1);
    expect(page.own[0].score).toBeGreaterThan(0);
    expect(page.own[0].score).toBeLessThan(submission.claim.score);
    expect(page.own[0].lines).not.toBe(submission.claim.lines);
    expect(JSON.stringify(page)).not.toContain(principal.ownerId);
    expect(JSON.stringify(page)).not.toContain('replayHash');
  });

  it('requires complete solo replays and rejects caller-chosen identity or challenge rules', async () => {
    const { service, store } = setup();
    const challenge = (await service.catalog()).challenges[0];
    const valid = genuineRun(challenge);
    const writes = vi.spyOn(store, 'saveBest');
    expect(await service.submit({ ...valid, frames: [], totalTicks: 1 }, principal, 'XX'))
      .toMatchObject({ accepted: false, code: 'SCORE_REPLAY_UNFINISHED' });
    for (const field of ['seed', 'maxDurationTicks', 'ownerId', 'name', 'startedAt']) {
      expect(await service.submit({ ...valid, [field]: 1 }, principal, 'XX'))
        .toMatchObject({ accepted: false, code: 'SCORE_PAYLOAD_INVALID' });
    }
    expect(await service.submit(valid, { ...principal, ownerId: 'guest' }, 'XX'))
      .toMatchObject({ accepted: false, code: 'SCORE_AUTH_REQUIRED' });
    expect(writes).not.toHaveBeenCalled();
  });

  it.each(['ultra', 'marathon'] as const)('retains four independently verified input bests on one %s board', async (mode) => {
    const { service, store } = setup();
    const challenge = (await service.catalog()).challenges.find((candidate) => candidate.mode === mode)!;
    const runs = CONTROL_TYPES.map((controlType, index) => ({
      ...genuineRun(challenge, 'srs', index), controlType,
    }));
    const results = await Promise.all(runs.map((run) => service.submit(run, principal, 'CA')));
    expect(results.every((result) => result.accepted)).toBe(true);
    const own = await store.own(challenge, principal.ownerId);
    expect(own).toHaveLength(4);
    expect(new Set(own.map((row) => row.controlType))).toEqual(new Set(CONTROL_TYPES));
    const page = (await service.page(challenge.date, mode, principal.ownerId))!;
    expect(page.entries).toEqual(page.own);
    expect(page.own.map((row) => row.rank)).toEqual([1, 2, 3, 4]);
    expect(page.own.every((row) => row.isMine)).toBe(true);
    expect(page.own.filter((row) => row.replayId)).toHaveLength(1);
    expect(new Set(own.map((row) => row.replayId)).size).toBe(4);
    expect(JSON.stringify(page)).not.toMatch(/acct:|replayHash|replayTicks|replayData|playerId/);
  });

  it('reconciles a second-category run at its own rank without creating or relabelling slots, including after cutoff', async () => {
    const { service, second, store, queue, setNow } = setup();
    const challenge = (await service.catalog()).challenges[0];
    await store.saveBest(challenge, {
      playerId: principal.ownerId, name: principal.leaderboardName, playerCount: 1, country: 'CA', controlType: 'keyboard',
      score: 1_000_000, lines: 1, level: 1, elapsedTicks: 1, piecesPlaced: 1, createdAt: challenge.startsAt,
      replayHash: 'different-run',
    });
    const run = { ...genuineRun(challenge), controlType: 'touch' as const };
    expect(await service.submit(run, principal, 'CA')).toEqual({ accepted: true, rank: 2 });
    const original = (await store.get(challenge, { playerId: principal.ownerId, controlType: 'touch' }))!;
    const writes = vi.spyOn(store, 'saveBest');
    const verifies = vi.spyOn(queue, 'run');
    for (const controlType of CONTROL_TYPES) {
      expect(await second.submit({ ...run, controlType }, principal, 'CA')).toEqual({ accepted: true, rank: 2 });
    }
    setNow(challenge.endsAt);
    for (const controlType of CONTROL_TYPES) {
      expect(await second.submit({ ...run, controlType }, principal, 'CA')).toEqual({ accepted: true, rank: 2 });
    }
    expect(await second.submit({ ...genuineRun(challenge, 'srs', 1), controlType: 'gamepad' }, principal, 'CA'))
      .toMatchObject({ accepted: false, code: 'SCORE_DAILY_CLOSED' });
    expect(writes).not.toHaveBeenCalled();
    expect(verifies).not.toHaveBeenCalled();
    const own = await store.own(challenge, principal.ownerId);
    expect(own).toHaveLength(2);
    expect(own[1]).toEqual(original);
    expect((await service.page(challenge.date, challenge.mode, principal.ownerId))?.own)
      .toMatchObject([{ rank: 1, controlType: 'keyboard' }, { rank: 2, controlType: 'touch' }]);
  });

  it('returns all four overall personal ranks beyond 200 while guests cannot request private results', async () => {
    const { service, store } = setup();
    const challenge = (await service.catalog()).challenges[0];
    const entry: DailyScoreEntry = {
      playerId: principal.ownerId, name: principal.leaderboardName, playerCount: 1, country: 'CA', controlType: 'keyboard',
      score: 100, lines: 1, level: 1, elapsedTicks: 1, piecesPlaced: 1, createdAt: challenge.startsAt,
      replayHash: 'private-hash', replayTicks: 1, replayId: 'private-lower-replay', replayVersion: DAILY_REPLAY_VERSION,
    };
    for (let index = 0; index < 205; index++) await store.saveBest(challenge, {
      ...entry, playerId: googleOwnerId(`other-${index}`), score: 1000 + index,
    });
    for (const controlType of CONTROL_TYPES) await store.saveBest(challenge, { ...entry, controlType });
    const page = (await service.page(challenge.date, challenge.mode, principal.ownerId))!;
    expect(page.entries).toHaveLength(200);
    expect(page.entries.every((row) => !row.isMine)).toBe(true);
    expect(page.own.map((row) => [row.controlType, row.rank, row.isMine]))
      .toEqual([['gamepad', 206, true], ['keyboard', 207, true], ['touch', 208, true], ['unknown', 209, true]]);
    expect(page.own.every((row) => !('replayId' in row))).toBe(true);
    expect(JSON.stringify(page)).not.toMatch(/acct:|replayHash|replayTicks|playerId/);
    const ownReads = vi.spyOn(store, 'own');
    const rankReads = vi.spyOn(store, 'rank');
    expect((await service.page(challenge.date, challenge.mode))?.own).toEqual([]);
    expect(ownReads).not.toHaveBeenCalled();
    expect(rankReads).not.toHaveBeenCalled();
  });

  it('does not publish partial personal results when metadata or a later rank read fails', async () => {
    const { service, store } = setup();
    const challenge = (await service.catalog()).challenges[0];
    for (const [index, controlType] of CONTROL_TYPES.entries()) {
      await service.submit({ ...genuineRun(challenge, 'srs', index), controlType }, principal, 'CA');
    }
    vi.spyOn(store, 'own').mockRejectedValueOnce(new Error('Metadata failure'));
    await expect(service.page(challenge.date, challenge.mode, principal.ownerId)).rejects.toThrow('Metadata failure');
    vi.spyOn(store, 'rank').mockResolvedValueOnce(1).mockRejectedValueOnce(new Error('Rank failure'));
    await expect(service.page(challenge.date, challenge.mode, principal.ownerId)).rejects.toThrow('Rank failure');
  });

  it('freezes admission across midnight and only reconciles previously saved requests afterward', async () => {
    const { service, store, setNow } = setup();
    const challenge = (await service.catalog()).challenges.find((candidate) => candidate.mode === 'marathon')!;
    const submission = genuineRun(challenge);
    setNow(challenge.endsAt - 1);
    const save = store.saveBest.bind(store);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached: () => void = () => {};
    const saving = new Promise<void>((resolve) => { reached = resolve; });
    vi.spyOn(store, 'saveBest').mockImplementation(async (...args) => {
      reached();
      await gate;
      return save(...args);
    });
    const admitted = service.submit(submission, principal, 'CA');
    await saving;
    setNow(challenge.endsAt);
    const retry = service.submit({ ...submission, controlType: 'keyboard' }, principal, 'CA');
    expect(retry).toBe(admitted);
    release();
    expect(await admitted).toEqual({ accepted: true, rank: 1 });
    expect(await service.submit({ ...submission, controlType: 'touch' }, principal, 'CA')).toEqual({ accepted: true, rank: 1 });
    expect(await service.submit({ ...submission, totalTicks: submission.totalTicks + 1 }, principal, 'CA'))
      .toMatchObject({ accepted: false, code: 'SCORE_DAILY_CLOSED' });
    const own = (await service.page(challenge.date, 'marathon', principal.ownerId))?.own;
    expect(own).toHaveLength(1);
    expect(own?.[0]).toMatchObject({ createdAt: challenge.endsAt - 1, controlType: 'unknown' });
    const today = await service.catalog();
    expect((await service.page(today.today, 'marathon', principal.ownerId))?.entries).toEqual([]);
    setNow(challenge.endsAt + 86400000);
    expect(await service.page(challenge.date, 'marathon', principal.ownerId)).toBeNull();
  });

  it('never reopens a failed new submission after the cutoff or fabricates yesterday', async () => {
    const { service, setNow } = setup();
    const catalog = await service.catalog();
    expect((await service.page(catalog.yesterday, 'ultra'))?.entries).toEqual([]);
    const challenge = catalog.challenges[0];
    setNow(challenge.endsAt);
    expect(await service.submit(genuineRun(challenge), principal, 'CA'))
      .toMatchObject({ accepted: false, code: 'SCORE_DAILY_CLOSED' });
  });
});