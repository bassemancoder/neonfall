import { describe, expect, it } from 'vitest';
import { scoreScopeFor } from './leaderboard';
import { CONTROL_TYPES } from './controls';
import { Match, localMatchConfig } from '../game';
import {
  DAILY_MODES, DAILY_RULES_VERSION, DAILY_REPLAY_VERSION,
  compareDailyEntries, dailyChallengeId, dailyDurationTicks, dailyMatchRequest, dailyWindow,
  isDailyCatalog, isDailyChallenge, isDailyDate, isDailyMode, isDailyScoreSubmission,
  isDailySubmitResult, isVisibleDailyDate, parseDailyChallengeId, isDailyReplay, isDailyReplayRecording, isDailyLeaderboardPage,
} from './dailyChallenge';

describe('daily challenge contracts', () => {
  it('rejects Architect descriptors, submissions, standings and recordings without changing Daily modes', () => {
    const window = dailyWindow(Date.parse('2026-09-20T12:00:00Z'));
    const challengeId = `daily:${window.date}:architect`;
    const challenge = { ...window, mode: 'architect', seed: 7, rulesVersion: DAILY_RULES_VERSION, id: challengeId };
    expect(isDailyMode('architect')).toBe(false);
    expect(isDailyMode('marathon')).toBe(true);
    expect(isDailyMode('ultra')).toBe(true);
    expect(isDailyMode('blitz')).toBe(true);
    expect(isDailyMode('sprint')).toBe(false);
    expect(parseDailyChallengeId(challengeId)).toBeNull();
    expect(isDailyChallenge(challenge)).toBe(false);
    const submission = {
      rulesVersion: DAILY_RULES_VERSION,
      challengeId, softDropMultiplier: 20, totalTicks: 1, frames: [],
      claim: { score: 100, lines: 1, elapsedTicks: 1 },
    };
    expect(isDailyScoreSubmission(submission)).toBe(false);
    expect(isDailyScoreSubmission({ ...submission, challengeId: dailyChallengeId(window.date, 'marathon'), gameMode: 'architect' })).toBe(false);
    expect(isDailyLeaderboardPage({
      date: window.date, mode: 'architect', serverNow: window.startsAt, endsAt: window.endsAt, entries: [], own: [],
    })).toBe(false);
    expect(isDailyReplayRecording({
      version: DAILY_REPLAY_VERSION, challenge, softDropMultiplier: 20, rotationMode: 'srs', totalTicks: 1, frames: [],
    })).toBe(false);
  });

  it.each(['2026-01-01', '2026-07-01', '2026-03-08', '2026-11-01', '2028-02-29'])('resets at fixed EST midnight on %s', (date) => {
    const reset = Date.parse(`${date}T05:00:00Z`);
    expect(dailyWindow(reset)).toEqual({ date, startsAt: reset, endsAt: reset + 86_400_000 });
    expect(dailyWindow(reset - 1).endsAt).toBe(reset);
    expect(dailyWindow(reset - 1).date).not.toBe(date);
  });

  it('validates calendar dates and only retains today and yesterday', () => {
    for (const date of ['2026-02-29', '2026-13-01', '2026-1-01', 'today', null]) expect(isDailyDate(date)).toBe(false);
    const now = Date.parse('2026-01-01T05:00:00Z');
    expect(isVisibleDailyDate('2025-12-31', now)).toBe(true);
    expect(isVisibleDailyDate('2026-01-01', now)).toBe(true);
    expect(isVisibleDailyDate('2025-12-30', now)).toBe(false);
    expect(isVisibleDailyDate('2026-01-02', now)).toBe(false);
  });

  it('keeps all three objectives separate and checks immutable descriptors', () => {
    const window = dailyWindow(Date.parse('2026-09-15T12:00:00Z'));
    expect(DAILY_MODES).toEqual(['blitz', 'ultra', 'marathon']);
    const challenges = DAILY_MODES.map((mode) => ({
      ...window, mode, seed: 42, rulesVersion: DAILY_RULES_VERSION, id: dailyChallengeId(window.date, mode),
    }));
    expect(challenges.every(isDailyChallenge)).toBe(true);
    for (const challenge of challenges) {
      if (!isDailyChallenge(challenge)) throw new Error('Invalid test descriptor');
      const config = localMatchConfig(dailyMatchRequest(challenge));
      expect(config.seed).toBe(42);
      expect(config.gameMode).toBe(challenge.mode);
      expect(config.maxDurationTicks).toBe(challenge.mode === 'marathon' ? 216000 : undefined);
      expect(scoreScopeFor(config)).toBeNull();
    }
    expect(new Set(challenges.map((challenge) => challenge.id)).size).toBe(3);
    for (const rulesVersion of [undefined, 0, DAILY_RULES_VERSION + 1, '2', null]) {
      expect(isDailyChallenge({ ...challenges[0], rulesVersion })).toBe(false);
      expect(() => dailyMatchRequest({ ...challenges[0], rulesVersion } as never)).toThrow('Unsupported');
    }
    expect(isDailyChallenge({ ...challenges[0], seed: 0 })).toBe(false);
    expect(isDailyChallenge({ ...challenges[0], endsAt: window.endsAt + 1 })).toBe(false);
    const catalog = { serverNow: window.startsAt, today: window.date, yesterday: '2026-09-14', challenges };
    expect(isDailyCatalog(catalog)).toBe(true);
    expect(isDailyCatalog({ ...catalog, challenges: [challenges[0], challenges[0], challenges[1]] })).toBe(false);
    expect(isDailyCatalog({ ...catalog, challenges: challenges.slice(1) })).toBe(false);
    expect(parseDailyChallengeId(challenges[0].id)).toEqual({ date: window.date, mode: 'blitz' });
    for (const id of ['daily:2026-09-15:sprint', 'daily:2026-09-15:ultra:extra', 'ultra:solo']) {
      expect(parseDailyChallengeId(id)).toBeNull();
    }
    expect(dailyDurationTicks('blitz')).toBe(3600);
    expect(dailyDurationTicks('ultra')).toBe(7200);
    expect(dailyDurationTicks('marathon')).toBe(216000);
  });

  it('allows preferences and bounded inputs but not caller-chosen rules or identity', () => {
    const submission = {
      rulesVersion: DAILY_RULES_VERSION,
      challengeId: 'daily:2026-09-15:marathon', softDropMultiplier: 20, rotationMode: 'stable',
      claim: { score: 10, lines: 0, elapsedTicks: 60 }, totalTicks: 60,
      frames: [{ tick: 1, playerId: 'p1', actions: ['hardDrop'] }],
    };
    expect(isDailyScoreSubmission(submission)).toBe(true);
    for (const field of ['seed', 'gameMode', 'maxDurationTicks', 'startedAt', 'playerId', 'name', 'ownerId']) {
      expect(isDailyScoreSubmission({ ...submission, [field]: 1 })).toBe(false);
    }
    for (const field of ['clearDelayTicks', 'rules', 'boards']) {
      const withExtra = { ...submission, [field]: 1 };
      expect(isDailyScoreSubmission(withExtra)).toBe(true);
      expect(withExtra).not.toHaveProperty(field);
    }
    for (const rulesVersion of [undefined, 0, DAILY_RULES_VERSION + 1, '2', null, {}, [], 2.5]) {
      expect(isDailyScoreSubmission({ ...submission, rulesVersion })).toBe(false);
    }
    expect(isDailyScoreSubmission({ ...submission, totalTicks: 216001 })).toBe(false);
    expect(isDailyScoreSubmission({ ...submission, frames: [{ tick: 1, playerId: 'p1', actions: ['hardDrop', 'hardDrop'] }] })).toBe(false);
  });

  it('ranks highest score first and rewards earlier equal scores with a stable private tie break', () => {
    const rows = [
      { playerId: 'owner-c', score: 20, createdAt: 10 },
      { playerId: 'owner-b', score: 20, createdAt: 5 },
      { playerId: 'owner-a', score: 20, createdAt: 5 },
      { playerId: 'owner-d', score: 30, createdAt: 50 },
    ].map((row) => ({ ...row, controlType: 'keyboard' as const }));
    expect(rows.sort(compareDailyEntries).map((row) => row.playerId)).toEqual(['owner-d', 'owner-a', 'owner-b', 'owner-c']);
    const tied = CONTROL_TYPES.map((controlType) => ({ ...rows[0], controlType }));
    expect(tied.sort(compareDailyEntries).map((row) => row.controlType)).toEqual([...CONTROL_TYPES].sort());
  });

  it('requires at most four distinct attributed personal results and no legacy own shape', () => {
    const window = dailyWindow(Date.parse('2026-09-16T12:00:00Z'));
    const own = CONTROL_TYPES.map((controlType, index) => ({
      rank: 201 + index, isMine: true, controlType, name: 'Ada', country: 'CA', playerCount: 1,
      score: 40 - index, lines: 0, level: 1, elapsedTicks: 7200, piecesPlaced: 1, createdAt: window.startsAt,
    }));
    const page = { date: window.date, mode: 'ultra', serverNow: window.startsAt, endsAt: window.endsAt, entries: [], own };
    expect(isDailyLeaderboardPage(page)).toBe(true);
    expect(isDailyLeaderboardPage({ ...page, own: [] })).toBe(true);
    for (const invalid of [null, own[0], [...own, own[0]], [own[0], own[0]],
      [{ ...own[0], isMine: false }], [{ ...own[0], controlType: undefined }],
      [{ ...own[0], controlType: 'mouse' }]]) {
      expect(isDailyLeaderboardPage({ ...page, own: invalid })).toBe(false);
    }
    const withPrivateRowField = { ...page, own: [{ ...own[0], playerId: 'private' }] };
    expect(isDailyLeaderboardPage(withPrivateRowField)).toBe(true);
    expect(withPrivateRowField.own[0]).not.toHaveProperty('playerId');
    expect(isDailyLeaderboardPage({ ...page, entries: [{ ...own[0], controlType: undefined }] })).toBe(false);
  });

  it('accepts own ranks beyond the ordinary top-200 cutoff', () => {
    expect(isDailySubmitResult({ accepted: true, rank: 301 })).toBe(true);
    expect(isDailySubmitResult({ accepted: true, rank: 0 })).toBe(false);
    expect(isDailySubmitResult({ accepted: true, rank: -1 })).toBe(false);
    expect(isDailySubmitResult({ accepted: false, rank: null, reason: 'notBetter' })).toBe(true);
    const withExtra = { accepted: true, rank: 301, harmlessExtension: true };
    expect(isDailySubmitResult(withExtra)).toBe(true);
    expect(withExtra).not.toHaveProperty('harmlessExtension');
  });

  it('accepts bounded canonical winning replays without private or caller-chosen fields', () => {
    const window = dailyWindow(Date.parse('2026-09-16T12:00:00Z'));
    const replayId = '00000000-0000-4000-8000-000000000001';
    const recording = {
      version: DAILY_REPLAY_VERSION, challenge: { ...window, id: dailyChallengeId(window.date, 'ultra'), mode: 'ultra', seed: 42, rulesVersion: DAILY_RULES_VERSION },
      softDropMultiplier: 20, rotationMode: 'stable', totalTicks: 7200,
      frames: [{ tick: 1, playerId: 'p1', actions: ['rotateCw', 'hardDrop'] }],
    };
    const replay = {
      ...recording, replayId,
      entry: { replayId, rank: 1, isMine: false, name: 'Ada', country: 'CA', playerCount: 1, controlType: 'keyboard',
        score: 40, lines: 0, level: 1, elapsedTicks: 7200, piecesPlaced: 1, createdAt: window.startsAt + 120000 },
    };
    expect(isDailyReplayRecording(recording)).toBe(true);
    expect(isDailyReplay(replay)).toBe(true);
    for (const field of ['ownerId', 'replayHash', 'config']) {
      const rootExtra = { ...replay, [field]: 'private' };
      expect(isDailyReplay(rootExtra)).toBe(true);
      expect(rootExtra).not.toHaveProperty(field);
      const entryExtra = { ...replay, entry: { ...replay.entry, [field]: 'private' } };
      expect(isDailyReplay(entryExtra)).toBe(true);
      expect(entryExtra.entry).not.toHaveProperty(field);
      const challengeExtra = { ...replay, challenge: { ...replay.challenge, [field]: 'private' } };
      expect(isDailyReplay(challengeExtra)).toBe(true);
      expect(challengeExtra.challenge).not.toHaveProperty(field);
      const frameExtra = { ...replay, frames: [{ ...recording.frames[0], [field]: 'private' }] };
      expect(isDailyReplay(frameExtra)).toBe(true);
      expect(frameExtra.frames[0]).not.toHaveProperty(field);
    }
    expect(isDailyReplay({ ...replay, version: 0 })).toBe(false);
    expect(isDailyReplay({ ...replay, version: DAILY_REPLAY_VERSION + 1 })).toBe(false);
    expect(isDailyReplay({ ...replay, totalTicks: 7201 })).toBe(false);
    expect(isDailyReplay({ ...replay, entry: { ...replay.entry, rank: 2 } })).toBe(false);
    expect(isDailyReplay({ ...replay, replayId: 'account-id' })).toBe(false);
    expect(isDailyReplay({ ...replay, frames: [{ ...recording.frames[0], playerId: 'other' }] })).toBe(false);
    expect(isDailyReplay({ ...replay, frames: [{ tick: 1, playerId: 'p1', actions: ['hardDrop', 'hardDrop'] }] })).toBe(false);
    expect(isDailyReplay({ ...replay, frames: [
      { tick: 2, playerId: 'p1', actions: ['moveLeft'] }, { tick: 1, playerId: 'p1', actions: ['moveRight'] },
    ] })).toBe(false);
    expect(isDailyReplay({ ...replay, challenge: { ...recording.challenge, rulesVersion: 0 } })).toBe(false);
  });

  it('bounds Daily Blitz recordings to its 60-second length', () => {
    const window = dailyWindow(Date.parse('2026-09-16T12:00:00Z'));
    const recording = {
      version: DAILY_REPLAY_VERSION, challenge: { ...window, id: dailyChallengeId(window.date, 'blitz'), mode: 'blitz', seed: 42, rulesVersion: DAILY_RULES_VERSION },
      softDropMultiplier: 20, rotationMode: 'srs', totalTicks: 3600,
      frames: [{ tick: 1, playerId: 'p1', actions: ['hardDrop'] }],
    };
    expect(isDailyReplayRecording(recording)).toBe(true);
    expect(isDailyReplayRecording({ ...recording, totalTicks: 3601 })).toBe(false);
  });

  it('ends a real Daily Blitz exactly at its 3,600-tick limit', () => {
    const window = dailyWindow(Date.parse('2026-09-16T12:00:00Z'));
    const match = new Match(localMatchConfig(dailyMatchRequest({
      ...window, id: dailyChallengeId(window.date, 'blitz'), mode: 'blitz', seed: 42, rulesVersion: DAILY_RULES_VERSION,
    })));
    let ticks = 0;
    while (!match.finished && ticks < 4000) { match.step(); ticks++; }
    const board = match.boards[0]!.snapshot();
    expect(ticks).toBe(dailyDurationTicks('blitz'));
    expect(board.stats.elapsedTicks).toBe(3600);
    expect(board.endReason).toBe('timeUp');
  });
});