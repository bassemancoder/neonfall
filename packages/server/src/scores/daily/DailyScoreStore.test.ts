import { describe, expect, it, vi } from 'vitest';
import { CONTROL_TYPES, DAILY_REPLAY_VERSION, DAILY_RULES_VERSION, dailyChallengeId, dailyWindow, type DailyChallenge } from '@neonfall/core/net';
import { LimitedDailyScoreStore, MemoryDailyScoreStore, dailyScoreMetadata, type DailyScoreEntry } from './DailyScoreStore';
import { LimitedScoreStore, ScoreStoreBudget } from '../store/LimitedScoreStore';
import { MemoryScoreStore } from '../store/ScoreStore';

const window = dailyWindow(Date.parse('2026-09-15T12:00:00Z'));
const challenge: DailyChallenge = { ...window, id: dailyChallengeId(window.date, 'marathon'), mode: 'marathon', seed: 42, rulesVersion: DAILY_RULES_VERSION };
const entry: DailyScoreEntry = {
  playerId: 'private-owner', name: 'Ada', country: 'XX', playerCount: 1, controlType: 'keyboard',
  score: 100, lines: 1, level: 1, elapsedTicks: 50, piecesPlaced: 1, createdAt: window.startsAt + 100,
};

describe('daily score storage', () => {
  it('does not award an unavailable challenge and rechecks expiry after the award await', async () => {
    let now = window.startsAt;
    const store = new MemoryDailyScoreStore(() => now);
    const beforeSave = vi.fn(async () => {});
    await expect(store.saveBest(challenge, entry, beforeSave)).rejects.toThrow('unavailable');
    expect(beforeSave).not.toHaveBeenCalled();
    await store.createChallenge(challenge);
    await expect(store.saveBest(challenge, entry, async () => { now = challenge.endsAt + 86_400_000; })).rejects.toThrow('unavailable');
    expect(await store.top(challenge)).toEqual([]);
  });

  it('keeps one immutable challenge across simultaneous creators', async () => {
    const store = new MemoryDailyScoreStore(() => window.startsAt);
    const results = await Promise.all([store.createChallenge(challenge), store.createChallenge({ ...challenge, seed: 99 })]);
    expect(results.map((result) => result.seed)).toEqual([42, 42]);
    results[0].seed = 7;
    expect(await store.challenge(challenge.id)).toEqual(challenge);
  });

  it('never regresses a best score or the first equal submission', async () => {
    const store = new MemoryDailyScoreStore(() => window.startsAt);
    await store.createChallenge(challenge);
    await Promise.all([
      store.saveBest(challenge, { ...entry, score: 200, createdAt: window.startsAt + 50 }),
      store.saveBest(challenge, entry),
      store.saveBest(challenge, { ...entry, score: 200, createdAt: window.startsAt + 10 }),
      store.saveBest(challenge, { ...entry, score: 200, createdAt: window.startsAt + 70 }),
    ]);
    expect(await store.get(challenge, entry)).toMatchObject({ score: 200, createdAt: window.startsAt + 10 });
  });

  it('keeps four independent input bests with stable equal-score admission ties', async () => {
    const store = new MemoryDailyScoreStore(() => window.startsAt);
    await store.createChallenge(challenge);
    await Promise.all(CONTROL_TYPES.map((controlType) => store.saveBest(challenge, {
      ...entry, controlType, replayHash: controlType, replayId: controlType, replayVersion: DAILY_REPLAY_VERSION, replayData: `${controlType}-recording`,
    })));
    const own = await store.own(challenge, entry.playerId);
    expect(own.map((row) => row.controlType)).toEqual(['gamepad', 'keyboard', 'touch', 'unknown']);
    expect(await Promise.all(own.map((row) => store.rank(challenge, row)))).toEqual([1, 2, 3, 4]);
    expect(own.every((row) => !('replayData' in row))).toBe(true);
    expect(await store.own(challenge, 'other')).toEqual([]);
    expect(await store.saveBest(challenge, { ...entry, controlType: 'touch', score: 50 })).toEqual(own[2]);
    expect(await store.saveBest(challenge, { ...entry, controlType: 'touch', createdAt: entry.createdAt + 1 })).toEqual(own[2]);
    await Promise.all([
      store.saveBest(challenge, { ...entry, score: 200 }),
      store.saveBest(challenge, { ...entry, controlType: 'touch', score: 150 }),
      store.saveBest(challenge, { ...entry, score: 300 }),
    ]);
    expect((await store.own(challenge, entry.playerId)).map((row) => [row.controlType, row.score]))
      .toEqual([['keyboard', 300], ['touch', 150], ['gamepad', 100], ['unknown', 100]]);
    expect(await store.get(challenge, { ...entry, controlType: 'gamepad' })).toEqual(own[0]);
    expect(await store.get(challenge, entry)).not.toHaveProperty('replayId');
    const otherChallenge = { ...challenge, id: dailyChallengeId(challenge.date, 'ultra'), mode: 'ultra' as const };
    await store.createChallenge(otherChallenge);
    await store.saveBest(otherChallenge, { ...entry, score: 1 });
    await store.saveBest(challenge, { ...entry, playerId: 'other', score: 1 });
    expect(await store.own(otherChallenge, entry.playerId)).toEqual([{ ...entry, score: 1 }]);
    expect(await store.own(challenge, 'other')).toEqual([{ ...entry, playerId: 'other', score: 1 }]);
    expect(await store.own(challenge, entry.playerId)).toHaveLength(4);
  });

  it.each([undefined, null, '', 'controller', 'keyboard:touch'])('rejects invalid stored or incoming input %s', async (controlType) => {
    const store = new MemoryDailyScoreStore(() => window.startsAt);
    await store.createChallenge(challenge);
    const invalid = { ...entry, controlType } as unknown as DailyScoreEntry;
    await expect(store.saveBest(challenge, invalid)).rejects.toThrow('control type');
    await expect(store.get(challenge, invalid)).rejects.toThrow('control type');
    await expect(store.rank(challenge, invalid)).rejects.toThrow('control type');
    expect(() => dailyScoreMetadata(invalid)).toThrow('control type');
    expect(await store.top(challenge)).toEqual([]);
  });

  it('retains all personal ranks outside the displayed top 200 and expires after yesterday', async () => {
    let now = window.startsAt;
    const store = new MemoryDailyScoreStore(() => now);
    await store.createChallenge(challenge);
    for (let index = 0; index < 250; index++) {
      await store.saveBest(challenge, { ...entry, playerId: `owner-${index}`, score: index + 1 });
    }
    for (const controlType of CONTROL_TYPES) await store.saveBest(challenge, { ...entry, controlType, score: 1 });
    const own = await store.own(challenge, entry.playerId);
    expect(own).toHaveLength(4);
    expect(await Promise.all(own.map((row) => store.rank(challenge, row)))).toEqual([251, 252, 253, 254]);
    expect(await store.top(challenge)).toHaveLength(200);
    now = window.endsAt;
    expect(await store.own(challenge, entry.playerId)).toEqual(own);
    now += 86_400_000;
    expect(await store.challenge(challenge.id)).toBeNull();
    expect(await store.own(challenge, entry.playerId)).toEqual([]);
    expect(await store.get(challenge, entry)).toBeNull();
    expect(await store.top(challenge)).toEqual([]);
  });

  it('charges the shared read budget separately for personal metadata and each overall rank', async () => {
    const store = new MemoryDailyScoreStore(() => window.startsAt);
    await store.createChallenge(challenge);
    await Promise.all(CONTROL_TYPES.map((controlType) => store.saveBest(challenge, { ...entry, controlType })));
    const observe = vi.fn();
    const budget = new ScoreStoreBudget({
      now: () => window.startsAt, maxConcurrent: 4, observe,
      reads: { capacity: 5, refillMs: 1000 }, writes: { capacity: 1, refillMs: 5000 },
    });
    const daily = new LimitedDailyScoreStore(store, budget);
    const own = await daily.own(challenge, entry.playerId);
    for (const row of own) await daily.rank(challenge, row);
    const ordinary = new LimitedScoreStore(new MemoryScoreStore(), budget);
    await expect(ordinary.top({ gameMode: 'marathon', scope: 'solo' })).rejects.toThrow('busy');
    await expect(daily.get(challenge, entry)).rejects.toThrow('busy');
    expect(observe.mock.calls.map(([operation, status]) => [operation, status]))
      .toEqual([...Array.from({ length: 5 }, () => ['read', 'ok']), ['read', 'busy'], ['read', 'busy']]);
  });

  it.each([false, true])('shares the existing operation budget without extra allowances (metrics: %s)', async (enabled) => {
    const observe = vi.fn();
    const budget = new ScoreStoreBudget({
      now: () => window.startsAt, maxConcurrent: 4,
      reads: { capacity: 2, refillMs: 1000 }, writes: { capacity: 1, refillMs: 5000 },
      ...(enabled ? { observe } : {}),
    });
    const daily = new LimitedDailyScoreStore(new MemoryDailyScoreStore(() => window.startsAt), budget);
    const ordinary = new LimitedScoreStore(new MemoryScoreStore(), budget);
    await daily.createChallenge(challenge);
    await expect(ordinary.put({ gameMode: 'marathon', scope: 'solo' }, { ...entry, source: 'local', controlType: 'unknown' })).rejects.toThrow('busy');
    await ordinary.top({ gameMode: 'marathon', scope: 'solo' });
    await daily.challenge(challenge.id);
    await expect(daily.top(challenge)).rejects.toThrow('busy');
    if (enabled) expect(observe.mock.calls.map(([operation, status]) => [operation, status])).toEqual([
      ['write', 'ok'], ['write', 'busy'], ['read', 'ok'], ['read', 'ok'], ['read', 'busy'],
    ]);
    else expect(observe).not.toHaveBeenCalled();
  });
});