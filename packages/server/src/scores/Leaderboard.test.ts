import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { HeuristicBot } from '@neonfall/core/bot/HeuristicBot';
import type { InputAction } from '@neonfall/core/engine/actions';
import type { RankedGameModeId as GameModeId } from '@neonfall/core/net';
import { createRng } from '@neonfall/core/engine/rng';
import type { RotationMode } from '@neonfall/core/engine/types';
import { coopMatchConfig, localMatchConfig, Match, MatchReplayRecorder, playMatchReplay, soloMatchConfig, versusMatchConfig, type MatchReplayFrame } from '@neonfall/core/game';
import { BOARD_CAPACITY, SCORE_RULES_VERSION, PUBLIC_REPLAY_VERSION, isLeaderboardReplay, isScoreSubmission, LEADERBOARD_SCOPES, MAX_SCORES_PER_PLAYER, leaderboardMatchMode, leaderboardMatchReplay, publicReplayVersionFor, scoreRulesVersionFor, scoreScopeFor, type CoopScoreSubmission, type ScoreSubmission, type SoloScoreSubmission, type VersusScoreSubmission } from '@neonfall/core/net';
import { Leaderboard } from './Leaderboard';
import { LimitedScoreStore } from './store/LimitedScoreStore';
import { MemoryScoreStore, type BoardKey, type ScoreMetadata } from './store/ScoreStore';
import { VerificationQueue, verifyRun } from './verify';
import { RunTickets } from './RunTickets';
import { MemoryProfileStore } from '../profiles/ProfileStore';
import { captureLogs } from '../log';
import { googleOwnerId } from '../auth/session';
import * as recordingCodec from './replay/ReplayRecording';

/** Plays a real solo run and keeps both the inputs and what they honestly scored. */
function genuineRun(gameMode: GameModeId, seed: number, ticks: number, rotationMode: RotationMode = 'srs', inputs: InputAction[] = ['hardDrop']) {
  const config = soloMatchConfig({ gameMode, seed, gameConfig: { softDropMultiplier: 20, rotationMode } });
  const match = new Match(config);
  const frames: MatchReplayFrame[] = [];

  for (let tick = 1; tick <= ticks; tick++) {
    if (tick % 15 === 0) {
      const actions = [...inputs];
      frames.push({ tick, playerId: 'p1', actions });
      match.enqueue('p1', actions);
    }
    match.advance();
  }

  const result = match.snapshot().outcome.results[0];
  if (!result) throw new Error('a solo match always has one result');

  return { frames, totalTicks: ticks, result };
}

function submissionFor(
  gameMode: GameModeId,
  overrides: Partial<SoloScoreSubmission> = {},
): SoloScoreSubmission {
  const run = genuineRun(gameMode, 2024, 900);
  return {
    rulesVersion: scoreRulesVersionFor(gameMode, 'solo'),
    blockGeometry: 'planar',
    playerId: googleOwnerId('player-1'),
    name: 'AdaLove',
    gameMode,
    seed: 2024,
    softDropMultiplier: 20,
    claim: {
      score: run.result.score,
      lines: run.result.lines,
      elapsedTicks: run.result.elapsedTicks,
    },
    frames: run.frames,
    totalTicks: run.totalTicks,
    ...overrides,
  };
}

function leaderboardWith(store = new MemoryScoreStore()) {
  let clock = 1_000;
  return {
    store,
    board: new Leaderboard({
      store,
      queue: new VerificationQueue(4),
      now: () => clock++,
      cacheMs: 0,
      budgetMs: 10_000,
    }),
  };
}

function entry(overrides: Partial<ScoreMetadata> = {}): ScoreMetadata {
  return {
    playerId: googleOwnerId('filler'),
    playerCount: 1,
    source: 'local',
    controlType: 'unknown',
    blockGeometry: 'planar',
    name: 'Filler',
    country: 'XX',
    score: 1_000,
    lines: 40,
    level: 1,
    elapsedTicks: 6_000,
    piecesPlaced: 10,
    createdAt: 1,
    ...overrides,
  };
}

describe('ordinary account/input bests', () => {
  const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
  const controls = ['keyboard', 'touch', 'gamepad', 'unknown'] as const;

  it.each(['new', 'pending', 'saved'] as const)('rejects unsupported rules before %s receipt lookup, verification or storage', async (phase) => {
    const store = new MemoryScoreStore();
    const queue = new VerificationQueue(4);
    const board = new Leaderboard({ store, queue, now: () => 1000, cacheMs: 0, budgetMs: 10000 });
    const submission = submissionFor('marathon');
    const top = vi.spyOn(store, 'top');
    const put = vi.spyOn(store, 'put');
    const verify = vi.spyOn(queue, 'run');
    let release = () => {};
    let pending: Promise<unknown> | undefined;
    if (phase === 'saved') expect(await board.submit(submission, 'CA')).toEqual({ accepted: true, rank: 1 });
    if (phase === 'pending') {
      top.mockReturnValueOnce(new Promise((resolve) => { release = () => resolve([]); }));
      pending = board.submit(submission, 'CA');
    }
    top.mockClear();
    put.mockClear();
    verify.mockClear();
    try {
      const { rulesVersion: _rulesVersion, ...unversioned } = submission;
      for (const invalid of [unversioned, ...[0, SCORE_RULES_VERSION + 1, '2', null, {}, [], true, 2.5]
        .map((rulesVersion) => ({ ...submission, rulesVersion }))]) {
        expect(await board.submit(invalid as never, 'CA')).toEqual({
          accepted: false, rank: null, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID',
        });
        expect(await verifyRun(invalid as never, { now: () => 0, budgetMs: 10000 }))
          .toEqual({ ok: false, code: 'SCORE_PAYLOAD_INVALID' });
      }
      expect(top).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect(verify).not.toHaveBeenCalled();
    } finally {
      release();
      if (pending) expect(await pending).toEqual({ accepted: true, rank: 1 });
    }
  });

  it.each([
    { prefixTicks: [60, 60, 60, 60], expectedTicks: [900, 60], reason: 'notBetter' },
    { prefixTicks: [60, 60, 120, 120], expectedTicks: [900, 60, 120], reason: 'notBetter' },
    { prefixTicks: [900, 900, 900, 900], expectedTicks: [900], reason: 'notBetter' },
    { prefixTicks: [60, 60, 60], expectedTicks: [900, 60], reason: 'belowCutoff' },
    { prefixTicks: [60, 120, 120], expectedTicks: [900, 60, 120], reason: 'belowCutoff' },
    { prefixTicks: [900, 900, 900], expectedTicks: [900], reason: 'belowCutoff' },
  ] as const)('hashes each distinct retry prefix only once for $reason: $prefixTicks', async ({ prefixTicks, expectedTicks, reason }) => {
    const { board, store } = leaderboardWith();
    const submission = submissionFor('marathon', { controlType: reason === 'notBetter' ? 'keyboard' : 'unknown' });
    for (const [index, elapsedTicks] of prefixTicks.entries()) {
      await store.put(key, entry({
        playerId: submission.playerId, controlType: controls[index], elapsedTicks, score: 10_000,
        replayHash: `different-run-${index}`,
      }));
    }
    if (reason === 'belowCutoff') {
      for (let index = prefixTicks.length; index < BOARD_CAPACITY; index++) {
        await store.put(key, entry({ playerId: googleOwnerId(`prefix-cutoff-${index}`), score: 10_000 }));
      }
    }
    const put = vi.spyOn(store, 'put');
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      expect(await board.submit(submission, 'CA')).toEqual({ accepted: false, rank: null, reason });
      const hashedTicks: number[] = [];
      for (const [raw] of stringify.mock.calls) {
        const value: unknown = raw;
        if (typeof value === 'object' && value !== null && 'gameMode' in value && value.gameMode === 'marathon' &&
          'frames' in value && 'totalTicks' in value && typeof value.totalTicks === 'number') {
          hashedTicks.push(value.totalTicks);
        }
      }
      expect(hashedTicks).toEqual(expectedTicks);
      expect(put).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
  });

  it.each(['marathon', 'architect'] as const)('verifies and retains lower-scoring new %s inputs instead of comparing against another input best', async (gameMode) => {
    const { board, store } = leaderboardWith();
    const key = { gameMode, scope: 'solo' as const };
    const playerId = googleOwnerId('four-inputs');
    const scores: number[] = [];
    for (const [index, controlType] of controls.entries()) {
      const ticks = 60 - index * 15;
      const run = genuineRun(gameMode, 2024, ticks);
      const submission: SoloScoreSubmission = {
        rulesVersion: SCORE_RULES_VERSION,
        playerId, name: 'AdaLove', gameMode, seed: 2024, softDropMultiplier: 20,
        controlType, frames: run.frames, totalTicks: ticks, claim: run.result,
      };
      if (index > 0) expect(run.result.score).toBeLessThan(scores[index - 1]!);
      scores.push(run.result.score);
      expect(await board.submit(submission, 'CA')).toEqual({ accepted: true, rank: index + 1 });
    }
    expect(await store.top(key)).toHaveLength(MAX_SCORES_PER_PLAYER);
    const page = await board.page(key, playerId);
    expect(page.entries.map((row) => [row.controlType, row.score, row.rank, row.isMine]))
      .toEqual(controls.map((controlType, index) => [controlType, scores[index], index + 1, true]));
    expect((await board.page(key)).entries.every((row) => !row.isMine)).toBe(true);
    expect(JSON.stringify(page)).not.toContain(playerId);
    expect(JSON.stringify(page)).not.toContain('replayHash');
  });

  it.each(['marathon', 'sprint'] as const)('ranks concurrent distinct %s slots and same-slot improvements independently', async (gameMode) => {
    const store = new MemoryScoreStore();
    const first = leaderboardWith(store).board;
    const second = leaderboardWith(store).board;
    const boardKey = { ...key, gameMode };
    const records = controls.map((controlType, index) => entry({
      controlType, score: 4000 - index * 1000, elapsedTicks: 1000 + index * 1000, replayHash: `run-${controlType}`,
    }));
    expect(await Promise.all(records.map((row, index) => (index % 2 === 0 ? first : second).record(boardKey, row))))
      .toEqual(controls.map((_, index) => ({ accepted: true, rank: index + 1 })));
    const original = records[2]!;
    const better = { ...original, score: original.score + 100, elapsedTicks: original.elapsedTicks - 100, replayHash: 'better' };
    const weaker = { ...original, score: original.score + 50, elapsedTicks: original.elapsedTicks - 50, replayHash: 'weaker' };
    expect(await Promise.all([first.record(boardKey, better), second.record(boardKey, weaker)]))
      .toEqual([{ accepted: true, rank: 3 }, { accepted: false, rank: null, reason: 'notBetter' }]);
    expect(await store.top(boardKey)).toEqual([records[0], records[1], better, records[3]]);
    expect(await second.record(boardKey, { ...records[1]!, controlType: 'gamepad', source: 'online' }))
      .toEqual({ accepted: true, rank: 2 });
    expect(await store.top(boardKey)).toEqual([records[0], records[1], better, records[3]]);
  });

  it('returns the fingerprint row rank for lost acknowledgements and changed-input terminal-tail retries', async () => {
    const { board, store } = leaderboardWith();
    const submission = submissionFor('marathon', { controlType: 'touch' });
    const keyboard = entry({ playerId: submission.playerId, controlType: 'keyboard', score: 5000, replayHash: 'keyboard' });
    const gamepad = entry({ playerId: submission.playerId, controlType: 'gamepad', score: 4000, replayHash: 'gamepad' });
    const other = entry({ playerId: googleOwnerId('another-owner'), controlType: 'touch', score: 3000, replayHash: 'other' });
    await store.put(key, keyboard);
    await store.put(key, gamepad);
    await store.put(key, other);
    const write = store.put.bind(store);
    const put = vi.spyOn(store, 'put').mockImplementationOnce(async (...args) => {
      await write(...args);
      throw new Error('lost acknowledgement');
    });
    await expect(board.submit(submission, 'CA')).rejects.toMatchObject({ stage: 'write' });
    const saved = await store.top(key);
    expect(saved).toHaveLength(4);
    expect(saved[3]).toMatchObject({ playerId: submission.playerId, controlType: 'touch' });
    expect(saved[3]!.replayId).toEqual(expect.any(String));
    for (const controlType of controls) {
      expect(await board.submit({ ...submission, controlType }, 'FR')).toEqual({ accepted: true, rank: 4 });
      expect(await leaderboardWith(store).board.submit({
        ...submission, controlType, totalTicks: submission.totalTicks + 1,
      }, 'FR')).toEqual({ accepted: true, rank: 4 });
    }
    expect(put).toHaveBeenCalledTimes(1);
    expect(await store.top(key)).toEqual(saved);
    expect((await board.page(key, submission.playerId)).entries.map((row) => row.isMine)).toEqual([true, true, false, true]);
  });

  it('joins concurrent hosted receipts across input labels without cloning a run into another slot', async () => {
    const { board, store } = leaderboardWith();
    const keyboard = entry({ controlType: 'keyboard', score: 5000, replayHash: 'keyboard' });
    await store.put(key, keyboard);
    const touch = entry({ controlType: 'touch', score: 2000, replayHash: 'hosted-touch', source: 'online' });
    const put = vi.spyOn(store, 'put');
    expect(await Promise.all([
      board.record(key, touch),
      board.record(key, { ...touch, controlType: 'gamepad' }),
      board.record(key, { ...touch, playerId: googleOwnerId('copied-hosted') }),
    ])).toEqual([
      { accepted: true, rank: 2 }, { accepted: true, rank: 2 },
      { accepted: false, rank: null, reason: 'duplicate' },
    ]);
    expect(put).toHaveBeenCalledTimes(1);
    expect(await store.top(key)).toEqual([keyboard, touch]);
  });

  it.each([undefined, null, 'mouse', 'controller', '', 0, false, {}, ['keyboard']])(
    'rejects invalid hosted control metadata %j before reading or writing', async (controlType) => {
      const { board, store } = leaderboardWith();
      const top = vi.spyOn(store, 'top');
      const put = vi.spyOn(store, 'put');
      expect(await board.record(key, entry({ controlType: controlType as never })))
        .toEqual({ accepted: false, rank: null, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID' });
      expect(top).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
    },
  );

  it('requires a new input slot to meet the unchanged 200-row cutoff', async () => {
    const { board, store } = leaderboardWith();
    const playerId = googleOwnerId('cutoff-owner');
    await store.put(key, entry({ playerId, controlType: 'keyboard', score: 5000 }));
    for (let index = 1; index < BOARD_CAPACITY; index++) {
      await store.put(key, entry({ playerId: googleOwnerId(`cutoff-${index}`), score: 2000 - index }));
    }
    const put = vi.spyOn(store, 'put');
    expect(await board.record(key, entry({ playerId, controlType: 'touch', score: 1000 })))
      .toEqual({ accepted: false, rank: null, reason: 'belowCutoff' });
    expect(put).not.toHaveBeenCalled();
    expect(await board.record(key, entry({ playerId, controlType: 'touch', score: 2500 })))
      .toEqual({ accepted: true, rank: 2 });
    const rows = await store.top(key);
    expect(rows).toHaveLength(BOARD_CAPACITY);
    expect(rows.filter((row) => row.playerId === playerId).map((row) => row.controlType)).toEqual(['keyboard', 'touch']);
  });
});

describe('public leaderboard results', () => {
  it.each(LEADERBOARD_SCOPES)('verifies and replays Architect %s rewards, crediting P1 despite early elimination or second-team ownership', async (scope) => {
    const matchMode = leaderboardMatchMode(scope);
    const playerCount = scope === 'solo' ? 1 : 4;
    const playerOrder = playerCount === 1 ? [0] : [2, 3, 0, 1];
    const config = localMatchConfig({ gameMode: 'architect', matchMode, seed: 19, playerCount, playerOrder,
      extended: scope === 'coopWide', powers: scope === 'powers', gameConfig: { rotationMode: 'stable', softDropMultiplier: 20 } });
    const match = new Match(config);
    const recorder = new MatchReplayRecorder(config);
    match.setRecorder(recorder);
    expect(match.snapshot().boards.every((board) => board.architect?.current === 'lowProfile')).toBe(true);
    let completions = 0;
    for (let tick = 1; tick <= 200 && !match.finished; tick++) {
      for (const board of config.boards) for (const player of board.players) {
        if (tick <= 3 && player !== board.players[0]) continue;
        if (tick >= 4 && tick < 40 && player.id !== 'p1') continue;
        const moves: InputAction[] = tick === 1 ? Array<InputAction>(5).fill('moveLeft')
          : tick === 2 ? Array<InputAction>(5).fill('moveRight') : [];
        match.enqueue(player.id, [...moves, 'hardDrop']);
      }
      completions += match.step().flatMap((board) => board.events).filter((event) => event.kind === 'blueprintComplete').length;
    }
    const terminal = match.snapshot();
    const own = terminal.boards.find((board) => board.players.some((player) => player.id === 'p1'))!;
    expect(terminal.finished).toBe(true);
    expect(completions).toBeGreaterThanOrEqual(config.boards.length);
    expect(own.architect).toMatchObject({ completed: 1, lastCompletion: { blueprint: 'lowProfile', reward: 999 } });
    expect(own.stats.score).toBeGreaterThan(own.architect!.lastCompletion!.reward);
    for (const board of terminal.boards) {
      expect(board.stats.score).toBe(board.pilots.reduce((total, pilot) => total + pilot.stats.score, 0));
    }
    if (matchMode === 'versus' || matchMode === 'versusWar') expect(own.stats.elapsedTicks).toBeLessThan(terminal.tick);
    if (matchMode === 'teamWar') expect(own.boardId).toBe('b2');
    const replay = recorder.finish(terminal.tick);
    const submission = {
      rulesVersion: scoreRulesVersionFor('architect', scope),
      playerId: googleOwnerId(`architect-${scope}`), name: 'ArchOwner', gameMode: 'architect', seed: 19,
      rotationMode: 'stable', softDropMultiplier: 20, frames: replay.frames, totalTicks: replay.totalTicks,
      claim: { score: 99999999, lines: 9999, elapsedTicks: 1 },
      ...(scope === 'solo' ? {} : { matchMode, playerCount, playerOrder }),
      ...(matchMode === 'coop' ? { extended: scope === 'coopWide' } : {}),
      ...(matchMode === 'versusWar' ? { powers: scope === 'powers' } : {}),
    };
    if (!isScoreSubmission(submission)) throw new Error('Expected a canonical Architect submission');
    expect(await verifyRun(submission, { budgetMs: 2000, now: () => 0 })).toMatchObject({
      ok: true, finished: true, replayTicks: terminal.tick,
      run: { score: own.stats.score, lines: own.stats.lines, elapsedTicks: own.stats.elapsedTicks, playerCount },
    });
    const { board, store } = leaderboardWith();
    const key = { gameMode: 'architect' as const, scope };
    expect(await board.submit({ ...submission, controlType: 'gamepad' }, 'CA')).toEqual({ accepted: true, rank: 1 });
    const page = await board.page(key, submission.playerId);
    expect(page.entries[0]).toMatchObject({ source: 'local', controlType: 'gamepad', isMine: true, score: own.stats.score, playerCount });
    const published = await board.replay(key, page.entries[0].replayId!);
    if (!isLeaderboardReplay(published)) throw new Error('Missing Architect winning replay');
    expect(published.version).toBe(publicReplayVersionFor('architect', scope));
    const played = playMatchReplay(leaderboardMatchReplay(published)).snapshot();
    const state = (snapshot: typeof terminal) => snapshot.boards.map(({ boardId, cells, pilots, stats, architect }) =>
      ({ boardId, cells, pilots, stats, architect }));
    expect(played.tick).toBe(terminal.tick);
    expect(played.finished).toBe(true);
    expect(state(played)).toEqual(state(terminal));
    expect(JSON.stringify(published)).not.toMatch(/acct:|replayHash|objectiveSeed|lastCompletion|remaining|rng|matchId/);
    expect(await store.top({ ...key, gameMode: 'marathon' })).toEqual([]);
    const put = vi.spyOn(store, 'put');
    expect(await board.submit({ ...submission, controlType: 'touch' }, 'CA')).toEqual({ accepted: true, rank: 1 });
    expect(put).not.toHaveBeenCalled();
    expect((await board.page(key)).entries[0]).toMatchObject({ replayId: published.replayId, controlType: 'gamepad' });
  });

  it.each(LEADERBOARD_SCOPES)('verifies, saves and replays Cosmic %s after real hazards, crediting the canonical P1 well', async (scope) => {
    const matchMode = leaderboardMatchMode(scope);
    const playerCount = scope === 'solo' ? 1 : 4;
    const playerOrder = playerCount === 1 ? [0] : [2, 3, 0, 1];
    const config = localMatchConfig({ gameMode: 'cosmic', matchMode, seed: 7, playerCount, playerOrder,
      extended: scope === 'coopWide', powers: scope === 'powers', gameConfig: { rotationMode: 'stable', softDropMultiplier: 20 } });
    const match = new Match(config);
    const recorder = new MatchReplayRecorder(config);
    match.setRecorder(recorder);
    let impacts = 0;
    for (let tick = 1; tick <= 1400 && !match.finished; tick++) {
      for (const player of match.players) {
        if (tick === 1 || tick >= 1100 || (tick >= 1000 && player.id === 'p1')) match.enqueue(player.id, ['hardDrop']);
      }
      impacts += match.step().flatMap((board) => board.events).filter((event) => event.kind === 'cosmicImpact').length;
    }
    const terminal = match.snapshot();
    const own = terminal.boards.find((board) => board.players.some((player) => player.id === 'p1'))!;
    expect(terminal.finished).toBe(true);
    expect(impacts).toBeGreaterThanOrEqual(config.boards.length);
    if (matchMode === 'versus' || matchMode === 'versusWar') expect(own.stats.elapsedTicks).toBeLessThan(terminal.tick);
    if (matchMode === 'teamWar') expect(own.boardId).toBe('b2');
    const replay = recorder.finish(terminal.tick);
    const submission = {
      rulesVersion: scoreRulesVersionFor('cosmic', scope),
      playerId: googleOwnerId(`cosmic-${scope}`), name: 'CosmicOwnr', gameMode: 'cosmic', seed: 7,
      rotationMode: 'stable', softDropMultiplier: 20, frames: replay.frames, totalTicks: replay.totalTicks,
      claim: { score: 99999999, lines: 9999, elapsedTicks: 1 },
      ...(scope === 'solo' ? {} : { matchMode, playerCount, playerOrder }),
      ...(matchMode === 'coop' ? { extended: scope === 'coopWide' } : {}),
      ...(matchMode === 'versusWar' ? { powers: scope === 'powers' } : {}),
    };
    if (!isScoreSubmission(submission)) throw new Error('Expected a canonical Cosmic submission');
    expect(await verifyRun(submission, { budgetMs: 2000, now: () => 0 })).toMatchObject({ ok: true,
      finished: true, replayTicks: terminal.tick, run: { score: own.stats.score, lines: own.stats.lines,
        elapsedTicks: own.stats.elapsedTicks, playerCount } });
    const { board, store } = leaderboardWith();
    expect(await board.submit({ ...submission, controlType: 'gamepad' }, 'CA')).toEqual({ accepted: true, rank: 1 });
    const key = { gameMode: 'cosmic' as const, scope };
    const page = await board.page(key);
    expect(page.entries[0]).toMatchObject({ source: 'local', controlType: 'gamepad', score: own.stats.score, playerCount });
    const published = await board.replay(key, page.entries[0].replayId!);
    if (!isLeaderboardReplay(published)) throw new Error('Missing Cosmic winning replay');
    expect(published.version).toBe(publicReplayVersionFor('cosmic', scope));
    expect(await board.submit({ ...submission, rulesVersion: 0 }, 'CA'))
      .toEqual({ accepted: false, rank: null, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID' });
    const played = playMatchReplay(leaderboardMatchReplay(published)).snapshot();
    expect(played.tick).toBe(terminal.tick);
    expect(played.finished).toBe(true);
    const state = (snapshot: typeof terminal) => snapshot.boards.map(({ boardId, cells, pilots, stats, cosmicWarning }) =>
      ({ boardId, cells, pilots, stats, cosmicWarning }));
    expect(state(played)).toEqual(state(terminal));
    expect(JSON.stringify(published)).not.toMatch(/playerId.*acct:|replayHash|cosmicWarning|hazardSeed|private-room/);
    expect(await store.top({ ...key, gameMode: 'marathon' })).toEqual([]);
    expect(await board.submit(submission, 'CA')).toEqual({ accepted: true, rank: 1 });
    expect((await board.page(key)).entries[0].replayId).toBe(published.replayId);
  });

  it('rejects the removed mixed co-op category before accessing stored scores', async () => {
    const { board, store } = leaderboardWith();
    const legacy = { gameMode: 'marathon', scope: 'coop' } as unknown as BoardKey;
    const top = vi.spyOn(store, 'top');
    const put = vi.spyOn(store, 'put');
    const leader = vi.spyOn(store, 'leader');
    await expect(board.page(legacy)).rejects.toThrow('This game mode has no leaderboard');
    expect(await board.record(legacy, entry({ score: 5000, playerCount: 2 }))).toMatchObject({ reason: 'ineligible' });
    expect(await board.replay(legacy, '00000000-0000-4000-8000-000000000001')).toBeNull();
    expect(top).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(leader).not.toHaveBeenCalled();
  });

  it.each([0, PUBLIC_REPLAY_VERSION - 1, PUBLIC_REPLAY_VERSION + 1])('does not advertise or decode v%i ordinary recordings or change their stored score', async (replayVersion) => {
    const { board, store } = leaderboardWith();
    const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
    const replayId = '00000000-0000-4000-8000-000000000001';
    await store.put(key, { ...entry(), replayId, replayVersion, replayData: 'must-not-decode' });
    const before = await store.top(key);
    const decode = vi.spyOn(recordingCodec, 'decodeReplayRecording');
    try {
      expect((await board.page(key)).entries[0]).not.toHaveProperty('replayId');
      expect(await board.replay(key, replayId)).toBeNull();
      expect(decode).not.toHaveBeenCalled();
      expect(await store.top(key)).toEqual(before);
    } finally {
      decode.mockRestore();
    }
  });

  it('keeps a verified score ranked when optional recording compression fails', async () => {
    const encode = vi.spyOn(recordingCodec, 'encodeReplayRecording').mockRejectedValue(new Error('Compression failed'));
    try {
      const { board, store } = leaderboardWith();
      const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
      expect(await board.submit(submissionFor('marathon'), 'CA')).toEqual({ accepted: true, rank: 1 });
      expect(encode).toHaveBeenCalledOnce();
      const saved = (await store.top(key))[0];
      expect(saved.score).toBeGreaterThan(0);
      expect(saved.replayHash).toBeTypeOf('string');
      expect(saved).not.toHaveProperty('replayId');
      expect(saved).not.toHaveProperty('replayData');
      expect((await board.page(key)).entries[0]).not.toHaveProperty('replayId');
    } finally {
      encode.mockRestore();
    }
  });

  it('does not authorize a stale cached leader after another shard replaces first place', async () => {
    const store = new MemoryScoreStore();
    const board = new Leaderboard({ store, queue: new VerificationQueue(4), now: () => 1000, cacheMs: 10000, budgetMs: 2000 });
    const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
    await board.submit(submissionFor('marathon'), 'CA');
    const original = (await board.page(key)).entries[0];
    await store.put(key, { ...entry({ score: original.score + 1 }), replayVersion: PUBLIC_REPLAY_VERSION,
      replayId: '00000000-0000-4000-8000-000000000001', replayData: 'must-not-download' });
    expect((await board.page(key)).entries[0].replayId).toBe(original.replayId);
    expect(await board.replay(key, original.replayId!)).toBe('changed');
  });

  it('retains complete verified replays, keeps list reads small, and exposes only the observed leader', async () => {
    const { board, store } = leaderboardWith();
    const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
    const submission = submissionFor('marathon');
    expect(await board.submit(submission, 'FR')).toEqual({ accepted: true, rank: 1 });
    const page = await board.page(key);
    const replayId = page.entries[0].replayId!;
    expect(replayId).toBeTypeOf('string');
    expect(JSON.stringify(page)).not.toMatch(/frames|replayHash|playerId|replayData|replayVersion|replayTicks/);
    expect((await store.top(key))[0]).not.toHaveProperty('replayData');
    const replay = await board.replay(key, replayId);
    expect(isLeaderboardReplay(replay)).toBe(true);
    if (!replay || replay === 'changed') throw new Error('Missing replay');
    const snapshot = playMatchReplay(leaderboardMatchReplay(replay)).snapshot();
    expect(snapshot.finished).toBe(true);
    expect(snapshot.boards[0].stats).toMatchObject({ score: replay.entry.score, elapsedTicks: replay.entry.elapsedTicks });
    expect(replay.totalTicks).toBeLessThan(submission.totalTicks);
    expect(await board.submit(submission, 'FR')).toEqual({ accepted: true, rank: 1 });
    expect((await board.page(key)).entries[0].replayId).toBe(replayId);
    await board.record(key, entry({ score: 99999 }));
    expect(await board.replay(key, replayId)).toBe('changed');
    expect((await board.page(key)).entries.every((row) => row.replayId === undefined)).toBe(true);
  });

  it('keeps partial solo scores eligible without advertising an unplayable recording', async () => {
    const { board, store } = leaderboardWith();
    const run = genuineRun('marathon', 2024, 15);
    const submission = submissionFor('marathon', { ...run, claim: run.result });
    expect(await verifyRun(submission, { budgetMs: 2000, now: () => 0 })).toMatchObject({ ok: true, finished: false });
    expect(await board.submit(submission, 'FR')).toMatchObject({ accepted: true });
    expect((await store.top({ gameMode: 'marathon', scope: 'solo' }))[0]).not.toHaveProperty('replayId');
  });

  it('preserves the stored recording ID when a write acknowledgement is lost', async () => {
    const { board, store } = leaderboardWith();
    const put = store.put.bind(store);
    vi.spyOn(store, 'put').mockImplementationOnce(async (...args) => { await put(...args); throw new Error('Lost acknowledgement'); });
    const submission = submissionFor('marathon');
    const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
    await expect(board.submit(submission, 'FR')).rejects.toThrow();
    const replayId = (await store.top(key))[0].replayId;
    expect(await board.submit(submission, 'FR')).toEqual({ accepted: true, rank: 1 });
    expect((await board.page(key)).entries[0].replayId).toBe(replayId);
    expect(store.put).toHaveBeenCalledTimes(1);
  });

  it('never exposes the device identifier used to replace a score', async () => {
    const { board, store } = leaderboardWith();
    const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
    await store.put(key, entry({
      playerId: 'private-device-guid', name: 'AdaLove', replayHash: 'private-replay-hash', replayTicks: 7000,
    }));

    const page = await board.page(key);

    expect(page.entries).toEqual([{
      rank: 1,
      isMine: false,
      playerCount: 1,
      controlType: 'unknown',
      blockGeometry: 'planar',
      source: 'local',
      name: 'AdaLove',
      country: 'XX',
      score: 1_000,
      lines: 40,
      level: 1,
      elapsedTicks: 6_000,
      piecesPlaced: 10,
      createdAt: 1,
    }]);
    expect(JSON.stringify(page)).not.toContain('private-device-guid');
    expect(JSON.stringify(page)).not.toContain('private-replay-hash');
    expect(page.entries[0]).not.toHaveProperty('replayTicks');
  });

  it.each(['keyboard', 'touch', 'gamepad', 'unknown'] as const)('exposes the saved %s control label', async (controlType) => {
    const { board, store } = leaderboardWith();
    const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
    await store.put(key, entry({ controlType }));
    expect((await board.page(key)).entries[0].controlType).toBe(controlType);
  });

  it('personalizes shared cached rows without exposing or mixing device identities', async () => {
    const store = new MemoryScoreStore();
    const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
    await store.put(key, entry({ playerId: 'first-private-id', name: 'SameName', score: 2_000 }));
    await store.put(key, entry({ playerId: 'second-private-id', name: 'SameName', score: 1_000 }));
    const top = vi.spyOn(store, 'top');
    const board = new Leaderboard({
      store, queue: new VerificationQueue(4), now: () => 1_000, cacheMs: 10_000, budgetMs: 2_000,
    });

    const first = await board.page(key, 'first-private-id');
    const second = await board.page(key, 'second-private-id');
    const anonymous = await board.page(key);

    expect(first.entries.map((row) => row.isMine)).toEqual([true, false]);
    expect(second.entries.map((row) => row.isMine)).toEqual([false, true]);
    expect(anonymous.entries.map((row) => row.isMine)).toEqual([false, false]);
    expect(top).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([first, second, anonymous])).not.toContain('private-id');
  });
});

describe('concurrent score placement', () => {
  function deferred<Result>() {
    let resolve!: (result: Result) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<Result>((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
  }

  it.each(['marathon', 'sprint'] as const)('preserves the best %s run across two shard instances', async (gameMode) => {
    const store = new MemoryScoreStore();
    const first = leaderboardWith(store).board;
    const second = leaderboardWith(store).board;
    const key = { gameMode, scope: 'solo' as const };
    const better = entry({ score: 2_000, elapsedTicks: 3_000 });
    const weaker = entry({ score: 1_000, elapsedTicks: 6_000 });

    const results = await Promise.all([first.record(key, better), second.record(key, weaker)]);

    expect(await store.top(key)).toEqual([better]);
    expect(results[1]).toMatchObject({ accepted: false, reason: 'notBetter' });
  });

  it('keeps both concurrently saved players visible in a warm cache', async () => {
    const store = new MemoryScoreStore();
    const board = new Leaderboard({
      store, queue: new VerificationQueue(4), now: () => 1_000, cacheMs: 10_000, budgetMs: 2_000,
    });
    const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
    const first = entry({ playerId: googleOwnerId('first'), name: 'First', score: 2_000 });
    const second = entry({ playerId: googleOwnerId('second'), name: 'Second', score: 1_000 });

    await Promise.all([board.record(key, first), board.record(key, second)]);

    expect((await board.page(key)).entries.map((row) => row.name)).toEqual(['First', 'Second']);
    expect(await store.top(key)).toEqual([first, second]);
  });

  it.each([false, true])('ignores an obsolete read after a write (failed read: %s)', async (failed) => {
    const store = new MemoryScoreStore();
    const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
    const commit = deferred<void>();
    const writeStarted = deferred<void>();
    const stale = deferred<ScoreMetadata[]>();
    const current = deferred<ScoreMetadata[]>();
    const freshStarted = deferred<void>();
    const originalTop = store.top.bind(store);
    const originalPut = store.put.bind(store);
    const top = vi.spyOn(store, 'top').mockImplementation(originalTop)
      .mockResolvedValueOnce([])
      .mockImplementationOnce(() => stale.promise)
      .mockImplementationOnce(() => { freshStarted.resolve(); return current.promise; });
    vi.spyOn(store, 'put').mockImplementationOnce(async (board, row) => {
      writeStarted.resolve();
      await commit.promise;
      return originalPut(board, row);
    });
    let now = 1_000;
    const board = new Leaderboard({
      store, queue: new VerificationQueue(4), now: () => now, cacheMs: 10_000, budgetMs: 2_000,
    });
    const placing = board.record(key, entry());
    await writeStarted.promise;
    now += 10_001;
    expect((await board.page(key)).entries).toEqual([]);
    commit.resolve();
    await freshStarted.promise;
    if (failed) stale.reject(new Error('obsolete read failure'));
    else stale.resolve([]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const page = board.page(key);
    expect(top).toHaveBeenCalledTimes(3);
    current.resolve(await originalTop(key));
    expect(await placing).toEqual({ accepted: true, rank: 1 });
    expect((await page).entries.map((row) => row.name)).toEqual(['Filler']);
    expect((await board.page(key)).entries).toHaveLength(1);
  });

  it.each([false, true])('preserves a read cooldown across an in-flight write (failed write: %s)', async (failed) => {
    const store = new MemoryScoreStore();
    const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
    const writeStarted = deferred<void>();
    const completeWrite = deferred<void>();
    const originalPut = store.put.bind(store);
    const originalTop = store.top.bind(store);
    const top = vi.spyOn(store, 'top').mockImplementation(originalTop)
      .mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('read unavailable'));
    vi.spyOn(store, 'put').mockImplementationOnce(async (board, row) => {
      writeStarted.resolve();
      await completeWrite.promise;
      if (failed) throw new Error('write unavailable');
      return originalPut(board, row);
    });
    let now = 1_000;
    const board = new Leaderboard({
      store, queue: new VerificationQueue(4), now: () => now, cacheMs: 10_000, budgetMs: 2_000,
    });
    const placing = board.record(key, entry()).then((result) => result, (error: unknown) => error);
    await writeStarted.promise;
    now += 10_001;
    expect((await board.page(key)).entries).toEqual([]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await board.page(key)).entries).toEqual([]);
    expect(top).toHaveBeenCalledTimes(2);

    completeWrite.resolve();
    if (failed) expect(await placing).toMatchObject({ stage: 'write' });
    else expect(await placing).toEqual({ accepted: true, rank: null });
    await expect(board.page(key)).rejects.toMatchObject({ stage: 'read' });
    now += 4_999;
    await expect(board.page(key)).rejects.toMatchObject({ stage: 'read' });
    expect(top).toHaveBeenCalledTimes(2);
    now++;
    expect((await board.page(key)).entries).toHaveLength(failed ? 0 : 1);
    expect(top).toHaveBeenCalledTimes(3);
  });

  it('coalesces contended rank reloads within the existing store limits', async () => {
    const raw = new MemoryScoreStore();
    const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
    const originalTop = raw.top.bind(raw);
    const originalPut = raw.put.bind(raw);
    const writes = Array.from({ length: 3 }, () => deferred<void>());
    const startedWrites = Array.from({ length: 3 }, () => deferred<void>());
    const reads = Array.from({ length: 3 }, () => deferred<ScoreMetadata[]>());
    const startedReads = Array.from({ length: 3 }, () => deferred<void>());
    let writeIndex = 0;
    let readIndex = 0;
    vi.spyOn(raw, 'put').mockImplementation(async (board, row) => {
      const index = writeIndex++;
      startedWrites[index].resolve();
      await writes[index].promise;
      return originalPut(board, row);
    });
    const top = vi.spyOn(raw, 'top').mockImplementation(() => {
      const index = readIndex++ - 1;
      if (index < 0) return Promise.resolve([]);
      startedReads[index].resolve();
      return reads[index].promise;
    });
    const store = new LimitedScoreStore(raw, {
      maxConcurrent: 4, reads: { capacity: 12, refillMs: 1_000 },
      writes: { capacity: 4, refillMs: 5_000 }, now: () => 1_000,
    });
    const board = new Leaderboard({
      store, queue: new VerificationQueue(4), now: () => 1_000, cacheMs: 10_000, budgetMs: 2_000,
    });
    const entries = ['First', 'Second', 'Third'].map((name, index) => entry({
      name, playerId: googleOwnerId(name), score: 3_000 - index * 1_000,
    }));
    const placements = entries.map((row) => board.record(key, row));
    await Promise.all(startedWrites.map((started) => started.promise));
    for (let index = 0; index < writes.length; index++) {
      writes[index].resolve();
      await startedReads[index].promise;
    }
    reads[0].resolve(entries.slice(0, 1));
    reads[1].resolve(entries.slice(0, 2));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(top).toHaveBeenCalledTimes(4);
    reads[2].resolve(await originalTop(key));
    expect(await Promise.all(placements)).toEqual([
      { accepted: true, rank: 1 }, { accepted: true, rank: 2 }, { accepted: true, rank: 3 },
    ]);
    expect((await board.page(key)).entries.map((row) => row.name)).toEqual(['First', 'Second', 'Third']);
    expect(top).toHaveBeenCalledTimes(4);
  });

  it('acknowledges a committed score even when its rank read is unavailable', async () => {
    const store = new MemoryScoreStore();
    const originalTop = store.top.bind(store);
    vi.spyOn(store, 'top').mockImplementation(originalTop)
      .mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('rank read unavailable'));
    const { board } = leaderboardWith(store);
    const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
    expect(await board.record(key, entry())).toEqual({ accepted: true, rank: null });
    expect(await originalTop(key)).toEqual([entry()]);
  });
});

describe('submitting a solo run', () => {
  it('constructs only the terminal snapshot during replay verification', async () => {
    const submission = submissionFor('marathon');
    const snapshot = vi.spyOn(Match.prototype, 'snapshot');
    try {
      expect(await verifyRun(submission, { budgetMs: 2_000, now: () => 0 })).toMatchObject({ ok: true });
      expect(snapshot).toHaveBeenCalledTimes(1);
    } finally {
      snapshot.mockRestore();
    }
  });

  it('rejects new guest writes at the shared layer without reading, verifying or storing', async () => {
    const { board, store } = leaderboardWith();
    const top = vi.spyOn(store, 'top');
    const put = vi.spyOn(store, 'put');
    for (const playerId of ['guest-id', 'acct:forged']) {
      expect(await board.submit(submissionFor('marathon', { playerId }), 'XX'))
        .toMatchObject({ accepted: false, code: 'SCORE_AUTH_REQUIRED' });
      expect(await board.record({ gameMode: 'marathon', scope: 'solo' }, entry({ playerId })))
        .toMatchObject({ accepted: false, code: 'SCORE_AUTH_REQUIRED' });
    }
    expect(top).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('reconstructs stable rotations before verifying and saving the real score', async () => {
    const run = genuineRun('marathon', 2024, 900, 'stable', ['rotateCcw', 'hardDrop']);
    const submission = submissionFor('marathon', {
      rotationMode: 'stable', frames: run.frames, totalTicks: run.totalTicks, claim: { ...run.result, score: 999_999 },
    });
    const options = { budgetMs: 10_000, now: () => 0 };
    const verified = await verifyRun(submission, options);
    expect(verified).toMatchObject({ ok: true, run: { score: run.result.score, lines: run.result.lines } });
    expect(await verifyRun({ ...submission, rotationMode: 'srs' }, options)).not.toEqual(verified);
    const { board, store } = leaderboardWith();
    expect(await board.submit(submission, 'FR')).toEqual({ accepted: true, rank: 1 });
    expect((await store.top({ gameMode: 'marathon', scope: 'solo' }))[0].score).toBe(run.result.score);
    expect(await verifyRun({ ...submission, rotationMode: 'unsupported' as never }, options))
      .toEqual({ ok: false, code: 'SCORE_PAYLOAD_INVALID' });
  });

  it('namespaces solo fingerprints while preserving current-rule SRS equivalence and distinct stable runs', async () => {
    const submission = submissionFor('marathon');
    const verified = await verifyRun(submission, { budgetMs: 10_000, now: () => 0 });
    expect(verified.ok).toBe(true);
    if (!verified.ok) throw new Error('Expected a verified fixture');
    const fingerprint = {
      gameMode: submission.gameMode, seed: submission.seed, softDropMultiplier: submission.softDropMultiplier,
      totalTicks: verified.replayTicks,
      frames: submission.frames.filter((frame) => frame.tick <= verified.replayTicks).map((frame) => [frame.tick, frame.actions]),
    };
    const legacyHash = createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex');
    const currentHash = createHash('sha256').update(JSON.stringify({ rulesVersion: SCORE_RULES_VERSION, ...fingerprint })).digest('hex');
    const { board, store } = leaderboardWith();
    expect(await board.submit({ ...submission, rotationMode: 'srs' }, 'FR')).toMatchObject({ accepted: true });
    const [saved] = await store.top({ gameMode: 'marathon', scope: 'solo' });
    expect(saved.replayHash).toBe(currentHash);
    expect(saved.replayHash).not.toBe(legacyHash);
    expect(await board.submit(submission, 'FR')).toEqual({ accepted: true, rank: 1 });
    expect(await leaderboardWith(store).board.submit({ ...submission, playerId: googleOwnerId('copy') }, 'US'))
      .toMatchObject({ reason: 'duplicate' });
    expect(await board.submit({ ...submission, playerId: googleOwnerId('stable'), rotationMode: 'stable' }, 'FR'))
      .toMatchObject({ accepted: true });
    const stable = (await store.top({ gameMode: 'marathon', scope: 'solo' })).find((row) => row.playerId === googleOwnerId('stable'))!;
    expect(stable.replayHash).not.toBe(currentHash);
  });

  it('verifies a real sixty-second Blitz finish and ignores an inflated claim and recorder tail', async () => {
    const match = new Match(soloMatchConfig({ gameMode: 'blitz', seed: 2024 }));
    const frames: MatchReplayFrame[] = [{ tick: 1, playerId: 'p1', actions: ['hardDrop'] }];
    match.enqueue('p1', frames[0].actions);
    for (let tick = 1; tick <= 3_600; tick++) match.advance();
    const snapshot = match.snapshot();
    const stats = snapshot.boards[0].stats;
    expect(snapshot.finished).toBe(true);
    expect(stats.elapsedTicks).toBe(3_600);
    expect(stats.score).toBeGreaterThan(0);

    const submission: SoloScoreSubmission = {
      rulesVersion: SCORE_RULES_VERSION,
      playerId: googleOwnerId('blitz-device'), name: 'BlitzPlayr', gameMode: 'blitz',
      seed: 2024, softDropMultiplier: 20, controlType: 'touch',
      frames: [...frames, { tick: 4_200, playerId: 'p1', actions: ['hardDrop'] }],
      totalTicks: 4_200, claim: { ...stats, score: 999_999 },
    };
    expect(await verifyRun(submission, { budgetMs: 10_000, now: () => 0 })).toMatchObject({
      ok: true, replayTicks: 3_600,
      run: { score: stats.score, elapsedTicks: 3_600, piecesPlaced: stats.piecesPlaced, playerCount: 1 },
    });
    const { board, store } = leaderboardWith();
    expect(await board.submit(submission, 'FR')).toEqual({ accepted: true, rank: 1 });
    const key = { gameMode: 'blitz' as const, scope: 'solo' as const };
    const [saved] = await store.top(key);
    expect(saved).toMatchObject({
      playerId: googleOwnerId('blitz-device'), name: 'BlitzPlayr', country: 'FR', playerCount: 1,
      controlType: 'touch', score: stats.score, elapsedTicks: 3_600,
    });
    const put = vi.spyOn(store, 'put');
    expect(await leaderboardWith(store).board.submit({
      ...submission, frames, totalTicks: 3_600, controlType: 'gamepad',
    }, 'US')).toEqual({ accepted: true, rank: 1 });
    expect(await board.submit({ ...submission, playerId: googleOwnerId('another-device') }, 'US'))
      .toMatchObject({ accepted: false, reason: 'duplicate' });
    expect(put).not.toHaveBeenCalled();
    expect(await store.top(key)).toEqual([saved]);
    expect(await store.top({ gameMode: 'ultra', scope: 'solo' })).toEqual([]);
    expect(await store.top({ gameMode: 'blitz', scope: 'coopStandard' })).toEqual([]);
  });

  it('rejects Blitz replays beyond 4200 ticks before verification or database work', async () => {
    const submission = submissionFor('blitz', { totalTicks: 4_201 });
    const { board, store } = leaderboardWith();
    const top = vi.spyOn(store, 'top');
    const put = vi.spyOn(store, 'put');
    expect(await verifyRun(submission, { budgetMs: 10_000, now: () => 0 }))
      .toEqual({ ok: false, code: 'SCORE_PAYLOAD_INVALID' });
    expect(await board.submit(submission, 'FR'))
      .toEqual({ accepted: false, rank: null, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID' });
    expect(top).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'immediate compensated drop', actions: ['hardDrop'], tick: 1, score: 38 },
    { name: 'direct descent cancels credit', actions: ['moveDown', 'hardDrop'], tick: 1, score: 35 },
    { name: 'gravity cancels credit', actions: ['hardDrop'], tick: 61, score: 34 },
    { name: 'hold recalculates credit', actions: ['moveDown', 'hold', 'hardDrop'], tick: 1, score: 39 },
  ] satisfies Array<{ name: string; actions: InputAction[]; tick: number; score: number }>)(
    'verifies and persists $name, not an inflated claim', async ({ actions, tick, score }) => {
      const { board, store } = leaderboardWith();
      const submission: SoloScoreSubmission = {
        rulesVersion: SCORE_RULES_VERSION,
        playerId: googleOwnerId('spawn-credit'), name: 'AdaLove', gameMode: 'marathon', seed: 1,
        softDropMultiplier: 20, totalTicks: tick,
        frames: [{ tick, playerId: 'p1', actions }],
        claim: { score: 999_999, lines: 0, elapsedTicks: tick },
      };
      expect(await verifyRun(submission, { budgetMs: 10_000, now: () => 0 }))
        .toMatchObject({ ok: true, run: { score, piecesPlaced: 1, elapsedTicks: tick } });
      expect(await board.submit(submission, 'FR')).toEqual({ accepted: true, rank: 1 });
      expect((await store.top({ gameMode: 'marathon', scope: 'solo' }))[0])
        .toMatchObject({ score, piecesPlaced: 1, playerCount: 1 });
    },
  );

  it('distinguishes verification timeout from invalid input without relaxing the budget', async () => {
    const submission = submissionFor('marathon');
    let now = 0;
    const board = new Leaderboard({
      store: new MemoryScoreStore(), queue: new VerificationQueue(4),
      now: () => now++, cacheMs: 0, budgetMs: 0,
    });
    expect(await board.submit(submission, 'XX')).toMatchObject({
      accepted: false, reason: 'invalid', code: 'SCORE_VERIFY_TIMEOUT',
    });
    expect(await board.submit({ ...submission, totalTicks: 0 }, 'XX')).toMatchObject({
      accepted: false, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID',
    });
  });

  it.each(['keyboard', 'touch', 'gamepad', 'unknown', undefined] as const)('stores verified totals with the %s control label', async (controlType) => {
    const { board, store } = leaderboardWith();
    const submission = submissionFor('marathon', controlType === undefined ? {} : { controlType });

    const result = await board.submit(submission, 'FR');
    expect(result).toEqual({ accepted: true, rank: 1 });

    const [row] = await store.top({ gameMode: 'marathon', scope: 'solo' });
    expect(row?.score).toBe(submission.claim.score);
    expect(row?.country).toBe('FR');
    expect(row?.controlType).toBe(controlType ?? 'unknown');
  });

  it.each(['mouse', 'controller', '', null, 0, false, {}, ['keyboard']])('rejects invalid supplied control metadata %j before writing', async (controlType) => {
    const { board, store } = leaderboardWith();
    const put = vi.spyOn(store, 'put');
    const submission = submissionFor('marathon', { controlType: controlType as never });
    expect(await board.submit(submission, 'XX')).toMatchObject({
      accepted: false, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID',
    });
    expect(put).not.toHaveBeenCalled();
  });

  it('ignores an inflated claim and records the truth instead', async () => {
    const { board, store } = leaderboardWith();
    const honest = submissionFor('marathon');
    const lying = submissionFor('marathon', {
      claim: { ...honest.claim, score: 9_999_999 },
    });

    await board.submit(lying, 'XX');

    const [row] = await store.top({ gameMode: 'marathon', scope: 'solo' });
    expect(row?.score).toBe(honest.claim.score);
    expect(row?.score).toBeLessThan(9_999_999);
  });

  it('gives a fabricated run the nothing it really scored', async () => {
    const { board } = leaderboardWith();
    const invented = submissionFor('marathon', { frames: [], claim: { score: 500_000, lines: 300, elapsedTicks: 600 } });

    // No inputs means no pieces locked, so the replay scores nothing and cannot place.
    expect(await board.submit(invented, 'XX')).toEqual({
      accepted: false,
      rank: null,
      reason: 'ineligible',
    });
  });

  it('turns away a race that never reached its goal without simulating it', async () => {
    const { board } = leaderboardWith();
    const short = submissionFor('sprint', { claim: { score: 900, lines: 12, elapsedTicks: 600 } });

    expect(await board.submit(short, 'XX')).toEqual({
      accepted: false,
      rank: null,
      reason: 'ineligible',
    });
  });

  it.each([0, -1])('does not replace a same-input second run with score difference %i', async (difference) => {
    const { board, store } = leaderboardWith();
    const put = vi.spyOn(store, 'put');
    const submission = submissionFor('marathon', { controlType: 'keyboard' });

    await board.submit(submission, 'XX');
    const [saved] = await store.top({ gameMode: 'marathon', scope: 'solo' });
    expect(await board.submit({
      ...submission, seed: submission.seed + 1,
      claim: { ...submission.claim, score: submission.claim.score + difference },
    }, 'XX')).toEqual({
      accepted: false,
      rank: null,
      reason: 'notBetter',
    });
    expect(await store.top({ gameMode: 'marathon', scope: 'solo' })).toEqual([saved]);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('answers busy rather than queueing without limit', async () => {
    const store = new MemoryScoreStore();
    const board = new Leaderboard({
      store,
      queue: new VerificationQueue(0),
      now: () => 1,
      cacheMs: 0,
      budgetMs: 10_000,
    });

    expect(await board.submit(submissionFor('marathon'), 'XX')).toEqual({
      accepted: false,
      rank: null,
      reason: 'busy',
      code: 'SCORE_QUEUE_BUSY',
    });
  });

  it('rejects the same replay under a new device id without another write', async () => {
    const { board, store } = leaderboardWith();
    const put = vi.spyOn(store, 'put');
    const submission = submissionFor('marathon', { controlType: 'keyboard' });

    expect((await board.submit(submission, 'US')).accepted).toBe(true);
    expect(await board.submit({ ...submission, playerId: googleOwnerId('new-device'), name: 'Another', controlType: 'gamepad' }, 'FR'))
      .toMatchObject({ accepted: false, reason: 'duplicate' });
    expect(put).toHaveBeenCalledTimes(1);
    expect((await store.top({ gameMode: 'marathon', scope: 'solo' }))[0].controlType).toBe('keyboard');
  });

  it('canonicalizes trailing recorder ticks and input when detecting duplicates', async () => {
    const { board, store } = leaderboardWith();
    const put = vi.spyOn(store, 'put');
    const submission = submissionFor('marathon');
    const terminalTick = submission.claim.elapsedTicks;
    expect(terminalTick).toBeLessThan(submission.totalTicks);
    expect(await verifyRun(submission, { budgetMs: 10_000, now: () => 0 }))
      .toMatchObject({ ok: true, replayTicks: terminalTick, run: { elapsedTicks: terminalTick } });
    expect((await board.submit(submission, 'US')).accepted).toBe(true);

    const variants = [
      { totalTicks: submission.totalTicks + 1, frames: submission.frames },
      { totalTicks: terminalTick, frames: submission.frames.filter((frame) => frame.tick <= terminalTick) },
      {
        totalTicks: submission.totalTicks + 2,
        frames: [...submission.frames, {
          tick: submission.totalTicks + 2, playerId: 'p1', actions: ['hold', 'moveLeft'] as InputAction[],
        }],
      },
    ];
    for (const [index, variant] of variants.entries()) {
      expect(await leaderboardWith(store).board.submit({
        ...submission, ...variant, playerId: googleOwnerId(`tail-device-${index}`),
      }, 'FR')).toMatchObject({ accepted: false, reason: 'duplicate' });
    }
    expect(put).toHaveBeenCalledTimes(1);
    expect(await store.top({ gameMode: 'marathon', scope: 'solo' })).toHaveLength(1);
  });

  it('deduplicates concurrent terminal-tail variants before they can write twice', async () => {
    const { board, store } = leaderboardWith();
    const put = vi.spyOn(store, 'put');
    const submission = submissionFor('marathon');
    const results = await Promise.all([900, 901, 902].map((totalTicks, index) =>
      board.submit({ ...submission, totalTicks, playerId: googleOwnerId(`device-${index}`) }, 'US'),
    ));

    expect(results.filter((result) => result.accepted)).toHaveLength(1);
    expect(results.filter((result) => result.reason === 'duplicate')).toHaveLength(2);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('recognizes same-owner terminal-tail retries without writing again', async () => {
    const { board, store } = leaderboardWith();
    const put = vi.spyOn(store, 'put');
    const submission = submissionFor('marathon', { controlType: 'touch' });
    expect(await board.submit(submission, 'US')).toEqual({ accepted: true, rank: 1 });
    const [saved] = await store.top({ gameMode: 'marathon', scope: 'solo' });
    expect(await leaderboardWith(store).board.submit({
      ...submission, totalTicks: submission.totalTicks + 1, controlType: 'gamepad',
    }, 'US')).toEqual({ accepted: true, rank: 1 });
    expect(put).toHaveBeenCalledTimes(1);
    expect(await store.top({ gameMode: 'marathon', scope: 'solo' })).toEqual([saved]);
  });

  it.each([
    { restart: false, staleClaim: false },
    { restart: true, staleClaim: false },
    { restart: false, staleClaim: true },
    { restart: true, staleClaim: true },
  ].flatMap((options) => (['keyboard', 'touch'] as const).map((controlType) => ({ ...options, controlType }))))(
    'continues an unfinished solo run instead of mistaking its prefix for a retry: %j', async ({ restart, staleClaim, controlType }) => {
    const { board, store } = leaderboardWith();
    const put = vi.spyOn(store, 'put');
    const longer = submissionFor('marathon', { controlType });
    const prefix = genuineRun('marathon', longer.seed, 60);
    const shorter: SoloScoreSubmission = {
      ...longer, controlType: 'keyboard', frames: prefix.frames, totalTicks: prefix.totalTicks,
      claim: {
        score: prefix.result.score, lines: prefix.result.lines, elapsedTicks: prefix.result.elapsedTicks,
      },
    };
    expect(shorter.claim.elapsedTicks).toBe(60);
    expect(longer.frames.filter((frame) => frame.tick <= 60)).toEqual(shorter.frames);
    expect(longer.claim.score).toBeGreaterThan(shorter.claim.score);
    expect(await board.submit(shorter, 'US')).toEqual({ accepted: true, rank: 1 });

    const continued = restart ? leaderboardWith(store).board : board;
    expect(await continued.submit({
      ...longer, claim: staleClaim ? shorter.claim : longer.claim,
    }, 'US')).toEqual({ accepted: true, rank: 1 });
    const rows = await store.top({ gameMode: 'marathon', scope: 'solo' });
    const [row] = rows;
    expect(row.score).toBe(longer.claim.score);
    expect(row.elapsedTicks).toBe(longer.claim.elapsedTicks);
    expect(row.controlType).toBe(controlType);
    expect(rows).toHaveLength(controlType === 'keyboard' ? 1 : 2);
    if (controlType === 'touch') expect(rows[1]).toMatchObject({ controlType: 'keyboard', score: shorter.claim.score });
    expect(put).toHaveBeenCalledTimes(2);
  });

  it('keeps genuinely different consumed inputs distinct despite equal recorder tails', async () => {
    const { board, store } = leaderboardWith();
    const submission = submissionFor('marathon');
    expect((await board.submit(submission, 'US')).accepted).toBe(true);
    expect((await board.submit({
      ...submission, playerId: googleOwnerId('different-run'),
      frames: [{ tick: 1, playerId: 'p1', actions: ['moveLeft'] }, ...submission.frames],
    }, 'FR')).accepted).toBe(true);
    expect(await store.top({ gameMode: 'marathon', scope: 'solo' })).toHaveLength(2);
  });

  it('still rejects malformed trailing input before canonical duplicate checks', async () => {
    const { board } = leaderboardWith();
    const submission = submissionFor('marathon');
    await board.submit(submission, 'US');
    for (const frame of [
      { tick: submission.totalTicks + 1, playerId: 'p1', actions: ['hardDrop'] },
      { tick: submission.totalTicks, playerId: 'p1', actions: ['not-an-action'] },
    ]) {
      expect(await board.submit({
        ...submission, playerId: googleOwnerId('malformed-tail'), frames: [...submission.frames, frame] as never,
      }, 'FR')).toMatchObject({ accepted: false, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID' });
    }
  });

  it('rejects concurrent duplicates before either can write twice', async () => {
    const { board, store } = leaderboardWith();
    const put = vi.spyOn(store, 'put');
    const submission = submissionFor('marathon');

    const first = board.submit(submission, 'US');
    const second = board.submit({ ...submission, playerId: googleOwnerId('new-device') }, 'XX');

    expect(await second).toMatchObject({ accepted: false, reason: 'duplicate' });
    expect((await first).accepted).toBe(true);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('joins concurrent same-owner retries and recognizes a stored run after restart', async () => {
    const { board, store } = leaderboardWith();
    const put = vi.spyOn(store, 'put');
    const submission = submissionFor('marathon', { controlType: 'keyboard' });
    const results = await Promise.all(Array.from({ length: 8 }, (_, index) => board.submit({
      ...submission, controlType: index === 0 ? 'keyboard' : 'touch',
    }, 'US')));
    expect(results).toEqual(Array.from({ length: 8 }, () => ({ accepted: true, rank: 1 })));
    const [saved] = await store.top({ gameMode: 'marathon', scope: 'solo' });
    expect(await leaderboardWith(store).board.submit({ ...submission, controlType: 'gamepad' }, 'US'))
      .toEqual({ accepted: true, rank: 1 });
    expect(put).toHaveBeenCalledTimes(1);
    expect(saved.controlType).toBe('keyboard');
    expect(await store.top({ gameMode: 'marathon', scope: 'solo' })).toEqual([saved]);
  });

  it('reconciles a committed write whose acknowledgement was lost without writing again', async () => {
    const store = new MemoryScoreStore();
    const originalPut = store.put.bind(store);
    const put = vi.spyOn(store, 'put').mockImplementationOnce(async (key, row) => {
      await originalPut(key, row);
      throw new Error('lost acknowledgement');
    });
    const queue = new VerificationQueue(4);
    const verify = vi.spyOn(queue, 'run');
    const board = new Leaderboard({ store, queue, now: () => 0, cacheMs: 10_000, budgetMs: 2_000 });
    const submission = submissionFor('marathon');
    await expect(board.submit(submission, 'XX')).rejects.toMatchObject({ stage: 'write' });
    expect(await board.submit(submission, 'XX')).toEqual({ accepted: true, rank: 1 });
    expect(put).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('releases failed in-flight submissions so a later attempt can succeed', async () => {
    const store = new MemoryScoreStore();
    vi.spyOn(store, 'put').mockRejectedValueOnce(new Error('unavailable'));
    const { board } = leaderboardWith(store);
    const submission = submissionFor('marathon');
    await expect(board.submit(submission, 'XX')).rejects.toMatchObject({ stage: 'write' });
    expect(await board.submit(submission, 'XX')).toEqual({ accepted: true, rank: 1 });
  });

  it('uses persisted fingerprints after a restart or on another shard', async () => {
    const { board, store } = leaderboardWith();
    const submission = submissionFor('marathon');
    await board.submit(submission, 'US');
    const second = leaderboardWith(store).board;
    const put = vi.spyOn(store, 'put');

    expect(await second.submit({ ...submission, playerId: googleOwnerId('another-device') }, 'XX'))
      .toMatchObject({ reason: 'duplicate' });
    expect(put).not.toHaveBeenCalled();
  });

  it('ignores forged claims, frame identities, ordering, and empty frames when deduplicating', async () => {
    const { board } = leaderboardWith();
    const submission = submissionFor('marathon');
    await board.submit(submission, 'US');

    const duplicate: ScoreSubmission = {
      ...submission,
      playerId: googleOwnerId('another-device'),
      claim: { ...submission.claim, score: 999_999 },
      frames: [
        ...submission.frames.map((frame) => ({ ...frame, playerId: 'ignored' })).reverse(),
        { tick: 1, playerId: 'ignored', actions: [] },
      ],
    };
    expect(await board.submit(duplicate, 'FR')).toMatchObject({ reason: 'duplicate' });
  });
});

describe('Blitz leaderboard partitions', () => {
  it('keeps solo, co-op and Ultra apart while ranking Blitz on score and recency', async () => {
    const { board, store } = leaderboardWith();
    for (const scope of ['solo', 'coopStandard', 'coopWide'] as const) {
      const playerCount = scope === 'solo' ? 1 : 2;
      const ultra = { gameMode: 'ultra' as const, scope };
      const blitz = { gameMode: 'blitz' as const, scope };
      await board.record(ultra, entry({ playerId: googleOwnerId('same-owner'), playerCount, score: 99_999 }));
      expect(await board.record(blitz, entry({
        playerId: googleOwnerId('same-owner'), playerCount, score: 1_000, elapsedTicks: 3_600, createdAt: 1,
        controlType: 'keyboard',
      }))).toEqual({ accepted: true, rank: 1 });
      await board.record(blitz, entry({
        playerId: googleOwnerId('low-score'), playerCount, score: 10, elapsedTicks: 1, createdAt: 3,
      }));
      await board.record(blitz, entry({
        playerId: googleOwnerId('newer-tie'), playerCount, score: 1_000, elapsedTicks: 4_000, createdAt: 2,
      }));
      expect(await board.record(blitz, entry({
        playerId: googleOwnerId('same-owner'), playerCount, score: 1_000, elapsedTicks: 1, createdAt: 4,
        controlType: 'keyboard',
      }))).toEqual({ accepted: false, rank: null, reason: 'notBetter' });
      expect(await board.record(blitz, entry({
        playerId: googleOwnerId('same-owner'), playerCount, score: 1_000, elapsedTicks: 1, createdAt: 4,
        controlType: 'gamepad',
      }))).toEqual({ accepted: true, rank: 1 });
      const page = await board.page(blitz, googleOwnerId('same-owner'));
      expect(page.entries.map(({ score, rank, isMine }) => [score, rank, isMine]))
        .toEqual([[1_000, 1, true], [1_000, 2, false], [1_000, 3, true], [10, 4, false]]);
      expect(page.entries[0].controlType).toBe('gamepad');
      expect(page.entries[2].controlType).toBe('keyboard');
      expect(page.entries.every((row) => row.playerCount === playerCount)).toBe(true);
      expect(JSON.stringify(page)).not.toContain('same-owner');
      expect(await store.top(ultra)).toEqual([
        expect.objectContaining({ playerId: googleOwnerId('same-owner'), score: 99_999, playerCount }),
      ]);
    }
    expect((await store.top({ gameMode: 'blitz', scope: 'solo' })).every((row) => row.playerCount === 1)).toBe(true);
  });
});

describe('a board that is already full', () => {
  async function fullBoard() {
    const { board, store } = leaderboardWith();
    const key = { gameMode: 'marathon' as const, scope: 'coopStandard' as const };

    for (let i = 0; i < BOARD_CAPACITY; i++) {
      await store.put(key, entry({ playerId: `p${i}`, score: 1_000 + i, createdAt: 10 }));
    }
    return { board, store, key };
  }

  it('keeps exactly its capacity, however many arrive', async () => {
    const { board, store, key } = await fullBoard();

    await board.record(key, entry({ playerId: googleOwnerId('newcomer'), score: 99_999, createdAt: 20 }));

    const rows = await store.top(key);
    expect(rows).toHaveLength(BOARD_CAPACITY);
    expect(rows[0]?.playerId).toBe(googleOwnerId('newcomer'));
    expect(rows.some((row) => row.playerId === 'p0')).toBe(false);
  });

  it('turns away anything short of the last place on it', async () => {
    const { board, key } = await fullBoard();

    expect(await board.record(key, entry({ playerId: googleOwnerId('nope'), score: 999 }))).toEqual({
      accepted: false,
      rank: null,
      reason: 'belowCutoff',
    });
  });

  it('gives the last slot to a newcomer who ties it', async () => {
    const { board, store, key } = await fullBoard();
    const cutoff = (await store.top(key))[BOARD_CAPACITY - 1];

    const result = await board.record(
      key,
      entry({ playerId: googleOwnerId('tied'), score: cutoff?.score ?? 0, createdAt: 999 }),
    );

    expect(result.accepted).toBe(true);
    const rows = await store.top(key);
    expect(rows).toHaveLength(BOARD_CAPACITY);
    expect(rows.some((row) => row.playerId === googleOwnerId('tied'))).toBe(true);
    expect(rows.some((row) => row.playerId === cutoff?.playerId)).toBe(false);
  });
});

describe('database read protection', () => {
  const key = { gameMode: 'marathon' as const, scope: 'coopStandard' as const };

  it('shares a single read across concurrent cache misses', async () => {
    let release: (rows: ScoreMetadata[]) => void = () => {};
    const top = vi.fn(() => new Promise<ScoreMetadata[]>((resolve) => { release = resolve; }));
    const board = new Leaderboard({
      store: { top, put: async () => 'written', leader: async () => null, deleteOwner: async () => 0 },
      queue: new VerificationQueue(4),
      now: () => 1_000,
      cacheMs: 10_000,
      budgetMs: 2_000,
    });

    const pages = Array.from({ length: 40 }, () => board.page(key));
    expect(top).toHaveBeenCalledTimes(1);
    release([entry()]);
    await Promise.all(pages);
    await board.page(key);
    expect(top).toHaveBeenCalledTimes(1);
  });

  it('serves stale results during refresh and backs off after a failed read', async () => {
    let now = 1_000;
    let fail: (reason: Error) => void = () => {};
    const top = vi.fn<() => Promise<ScoreMetadata[]>>()
      .mockResolvedValueOnce([entry()])
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
      .mockResolvedValue([entry({ name: 'Updated' })]);
    const board = new Leaderboard({
      store: { top, put: async () => 'written', leader: async () => null, deleteOwner: async () => 0 },
      queue: new VerificationQueue(4),
      now: () => now,
      cacheMs: 10_000,
      budgetMs: 2_000,
    });

    await board.page(key);
    now += 10_001;
    const stale = await Promise.all(Array.from({ length: 40 }, () => board.page(key)));
    expect(top).toHaveBeenCalledTimes(2);
    expect(stale.every((page) => page.entries[0]?.name === 'Filler')).toBe(true);
    fail(new Error('database unavailable'));
    await new Promise<void>((resolve) => setImmediate(resolve));

    await board.page(key);
    expect(top).toHaveBeenCalledTimes(2);
    now += 5_001;
    await board.page(key);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((await board.page(key)).entries[0]?.name).toBe('Updated');
    expect(top).toHaveBeenCalledTimes(3);
  });

  it('backs off on cold failures without launching another read for every request', async () => {
    const top = vi.fn<() => Promise<ScoreMetadata[]>>().mockRejectedValue(new Error('offline'));
    const board = new Leaderboard({
      store: { top, put: async () => 'written', leader: async () => null, deleteOwner: async () => 0 },
      queue: new VerificationQueue(4),
      now: () => 1_000,
      cacheMs: 10_000,
      budgetMs: 2_000,
    });

    await expect(board.page(key)).rejects.toMatchObject({ stage: 'read' });
    const retries = await Promise.allSettled(Array.from({ length: 40 }, () => board.page(key)));
    expect(retries.every((result) => result.status === 'rejected')).toBe(true);
    expect(top).toHaveBeenCalledTimes(1);
  });

  it('rejects ineligible online results without touching the store', async () => {
    const store = new MemoryScoreStore();
    const top = vi.spyOn(store, 'top');
    const put = vi.spyOn(store, 'put');
    const { board } = leaderboardWith(store);

    expect(await board.record(key, entry({ score: 0 }))).toMatchObject({ reason: 'ineligible' });
    expect(await board.record({ gameMode: 'sprint', scope: 'coopStandard' }, entry({ lines: 0 })))
      .toMatchObject({ reason: 'ineligible' });
    expect(top).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });
});

describe('submitting a local versus run', () => {
  function versusRun(playerCount: number, survives: boolean, gameMode: GameModeId = 'marathon', rotationMode: RotationMode = 'srs') {
    const playerOrder = Array.from({ length: playerCount }, (_, index) => playerCount - index - 1);
    const config = versusMatchConfig({
      gameMode, seed: 4, playerCount, playerOrder, gameConfig: { softDropMultiplier: 20, rotationMode },
    });
    const match = new Match(config);
    const frames: MatchReplayFrame[] = [];
    for (let tick = 1; tick <= 900 && !match.finished; tick++) {
      for (const board of config.boards) {
        const player = board.players[0];
        if (survives && player.id === 'p1' ? tick !== 1 : tick % (15 * (player.seat + 1)) !== 0) continue;
        const actions: InputAction[] = player.id === 'p1' ? ['rotateCcw', 'hardDrop'] : ['hardDrop'];
        frames.push({ tick, playerId: player.id, actions });
        match.enqueue(player.id, actions);
      }
      match.advance();
    }
    const snapshot = match.snapshot();
    const stats = snapshot.boards.find((board) => board.players[0].id === 'p1')!.stats;
    const submission: VersusScoreSubmission = {
      rulesVersion: SCORE_RULES_VERSION,
      playerId: googleOwnerId('versus-p1'), name: 'AdaLove', matchMode: 'versus', gameMode,
      seed: 4, playerCount, playerOrder, softDropMultiplier: 20, rotationMode,
      frames, totalTicks: snapshot.tick, claim: stats,
    };
    return { submission, snapshot, stats };
  }

  it.each([2, 3, 4, 5])('saves only P1 from a reordered %i-player match, win or lose', async (playerCount) => {
    for (const survives of [false, true]) {
      const { submission, snapshot, stats } = versusRun(playerCount, survives);
      expect(snapshot.finished).toBe(true);
      expect(snapshot.boards[0].players[0].id).not.toBe('p1');
      expect(snapshot.outcome.winnerId === 'p1').toBe(survives);
      if (survives) expect(snapshot.boards.find((board) => board.players[0].id === 'p1')!.status).toBe('playing');
      const { board, store } = leaderboardWith();
      expect(await board.submit({ ...submission, claim: { ...submission.claim, score: 999_999 } }, 'FR'))
        .toEqual({ accepted: true, rank: 1 });
      const key = { gameMode: 'marathon' as const, scope: 'versus' as const };
      expect(await store.top(key)).toEqual([expect.objectContaining({
        playerId: submission.playerId, name: 'AdaLove', playerCount, score: stats.score,
        lines: stats.lines, elapsedTicks: stats.elapsedTicks, piecesPlaced: stats.piecesPlaced,
        replayTicks: snapshot.tick,
      })]);
      expect(await store.top({ ...key, scope: 'solo' })).toEqual([]);
      expect(await store.top({ ...key, scope: 'coopStandard' })).toEqual([]);
      expect((await board.page(key, submission.playerId)).entries[0]).not.toHaveProperty('replayTicks');
    }
  });

  it('rejects unfinished whole matches even after P1 is eliminated', async () => {
    const { submission, stats } = versusRun(3, false);
    expect(stats.elapsedTicks).toBeLessThan(submission.totalTicks);
    const partial = {
      ...submission, totalTicks: stats.elapsedTicks,
      frames: submission.frames.filter((frame) => frame.tick <= stats.elapsedTicks),
    };
    expect(await verifyRun(partial, { budgetMs: 10_000, now: () => 0 }))
      .toEqual({ ok: false, code: 'SCORE_REPLAY_UNFINISHED' });
  });

  it('reconciles terminal-tail retries after restart when P1 stopped before the match', async () => {
    const { submission, stats } = versusRun(3, false);
    expect(stats.elapsedTicks).toBeLessThan(submission.totalTicks);
    const { board, store } = leaderboardWith();
    expect(await board.submit(submission, 'FR')).toEqual({ accepted: true, rank: 1 });
    const put = vi.spyOn(store, 'put');
    const retry = { ...submission, totalTicks: submission.totalTicks + 20, frames: [
      ...submission.frames, { tick: submission.totalTicks + 1, playerId: 'p2', actions: ['hold'] as InputAction[] },
    ] };
    expect(await leaderboardWith(store).board.submit(retry, 'FR')).toEqual({ accepted: true, rank: 1 });
    expect(await leaderboardWith(store).board.submit({ ...retry, playerId: googleOwnerId('other') }, 'FR'))
      .toMatchObject({ accepted: false, reason: 'duplicate' });
    expect(put).not.toHaveBeenCalled();
  });

  it.each(['srs', 'stable'] as const)('reconstructs %s preferences and all participant inputs', async (rotationMode) => {
    const { submission, stats } = versusRun(3, false, 'marathon', rotationMode);
    expect(await verifyRun(submission, { budgetMs: 10_000, now: () => 0 }))
      .toMatchObject({ ok: true, replayTicks: submission.totalTicks, run: {
        score: stats.score, lines: stats.lines, elapsedTicks: stats.elapsedTicks, playerCount: 3,
      } });
    const { board, store } = leaderboardWith();
    expect(await board.submit(submission, 'FR')).toMatchObject({ accepted: true });
    const duplicate = { ...submission, playerId: googleOwnerId('split-copy'), frames: [...submission.frames].reverse()
      .flatMap((frame) => [
        { ...frame, actions: [] }, ...frame.actions.map((action) => ({ ...frame, actions: [action] })),
      ]) };
    expect(await leaderboardWith(store).board.submit(duplicate, 'US')).toMatchObject({ reason: 'duplicate' });
    expect(await verifyRun({ ...submission, frames: submission.frames.filter((frame) => frame.playerId === 'p1') },
      { budgetMs: 10_000, now: () => 0 })).toEqual({ ok: false, code: 'SCORE_REPLAY_UNFINISHED' });
  });

  it.each([['ultra', 7200], ['blitz', 3600]] as const)('accepts the full %s match-clock finish', async (gameMode, totalTicks) => {
    const config = versusMatchConfig({ gameMode, seed: 4, playerCount: 2, playerOrder: [1, 0] });
    const match = new Match(config);
    const planner = new HeuristicBot({ playerId: 'p1', seat: 0, difficulty: 'hard', rng: createRng(4) });
    const frames: MatchReplayFrame[] = [];
    for (let tick = 1; tick <= totalTicks; tick++) {
      const current = match.snapshot();
      const board = current.boards[1];
      const actions = [...planner.observe({
        tick: current.tick, matchMode: 'versus', gameMode, board,
        pilot: board.pilots[0], opponents: [current.boards[0]],
      })];
      if (actions.length) {
        frames.push({ tick, playerId: 'p1', actions });
        match.enqueue('p1', actions);
      }
      match.advance();
    }
    const snapshot = match.snapshot();
    expect(snapshot.finished).toBe(true);
    expect(snapshot.tick).toBe(totalTicks);
    const stats = snapshot.boards[1].stats;
    expect(stats.elapsedTicks).toBe(totalTicks);
    const submission: VersusScoreSubmission = {
      rulesVersion: SCORE_RULES_VERSION,
      playerId: googleOwnerId('timed-p1'), name: 'AdaLove', gameMode, matchMode: 'versus',
      seed: 4, playerCount: 2, playerOrder: [1, 0], softDropMultiplier: 20, frames,
      totalTicks: totalTicks + 10, claim: { ...stats, score: 999_999 },
    };
    const { board, store } = leaderboardWith();
    expect(await board.submit(submission, 'FR')).toEqual({ accepted: true, rank: 1 });
    expect((await store.top({ gameMode, scope: 'versus' }))[0])
      .toMatchObject({ score: stats.score, elapsedTicks: totalTicks, replayTicks: totalTicks });
  });

  it('requires P1, not an opponent, to finish Sprint and stores the verified completion time', async () => {
    const config = versusMatchConfig({ gameMode: 'sprint', seed: 4, playerCount: 2, playerOrder: [1, 0] });
    const match = new Match(config);
    const planner = new HeuristicBot({ playerId: 'p1', seat: 0, difficulty: 'hard', rng: createRng(4) });
    const frames: MatchReplayFrame[] = [];
    for (let tick = 1; tick <= 15_000 && !match.finished; tick++) {
      const snapshot = match.snapshot();
      const board = snapshot.boards[1];
      const actions = [...planner.observe({
        tick: snapshot.tick, matchMode: 'versus', gameMode: 'sprint', board,
        pilot: board.pilots[0], opponents: [snapshot.boards[0]],
      })];
      if (actions.length) {
        frames.push({ tick, playerId: 'p1', actions });
        match.enqueue('p1', actions);
      }
      match.advance();
    }
    const snapshot = match.snapshot();
    const stats = snapshot.boards[1].stats;
    expect(snapshot.finished).toBe(true);
    expect(stats.lines).toBeGreaterThanOrEqual(40);
    expect(snapshot.outcome.winnerId).toBe('p1');
    const submission: VersusScoreSubmission = {
      rulesVersion: SCORE_RULES_VERSION,
      playerId: googleOwnerId('sprint-p1'), name: 'AdaLove', gameMode: 'sprint', matchMode: 'versus',
      seed: 4, playerCount: 2, playerOrder: [1, 0], softDropMultiplier: 20, frames,
      totalTicks: snapshot.tick, claim: { ...stats, elapsedTicks: 1 },
    };
    const { board, store } = leaderboardWith();
    expect(await board.submit(submission, 'FR')).toEqual({ accepted: true, rank: 1 });
    expect((await store.top({ gameMode: 'sprint', scope: 'versus' }))[0]).toMatchObject({
      lines: stats.lines, elapsedTicks: stats.elapsedTicks, replayTicks: snapshot.tick,
    });
    const opponent = { ...submission, playerId: googleOwnerId('sprint-loser'),
      frames: frames.map((frame) => ({ ...frame, playerId: 'p2' })),
    };
    expect(await board.submit(opponent, 'FR')).toMatchObject({ accepted: false, reason: 'ineligible' });
    expect(await store.top({ gameMode: 'sprint', scope: 'versus' })).toHaveLength(1);
  });

  it('reconciles a lost acknowledgement without a second versus write', async () => {
    const { submission } = versusRun(3, false);
    const { board, store } = leaderboardWith();
    const original = store.put.bind(store);
    const put = vi.spyOn(store, 'put').mockImplementationOnce(async (key, row) => {
      await original(key, row);
      throw new Error('Lost acknowledgement');
    });
    await expect(board.submit(submission, 'FR')).rejects.toMatchObject({ stage: 'write' });
    expect(await board.submit({ ...submission, totalTicks: submission.totalTicks + 10 }, 'FR'))
      .toEqual({ accepted: true, rank: 1 });
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed input and respects verification budgets', async () => {
    const { submission } = versusRun(2, false);
    for (const invalid of [
      { playerOrder: [0, 0] }, { rotationMode: 'unsupported' },
      { frames: [{ tick: 1, playerId: 'p3', actions: ['hardDrop'] }] },
      { frames: [{ tick: 1, playerId: 'p1', actions: ['hardDrop', 'hardDrop'] }] },
      { totalTicks: 216_001 }, { powers: true }, { bots: [] },
    ]) expect(await verifyRun({ ...submission, ...invalid } as VersusScoreSubmission, { budgetMs: 10_000, now: () => 0 }))
      .toEqual({ ok: false, code: 'SCORE_PAYLOAD_INVALID' });
    let clock = 0;
    expect(await verifyRun(submission, { budgetMs: 0, now: () => clock++ }))
      .toEqual({ ok: false, code: 'SCORE_VERIFY_TIMEOUT' });
  });

  it('rejects any seat placing faster than human pace before simulating the match', async () => {
    const { submission } = versusRun(2, false);
    const burst: MatchReplayFrame[] = Array.from({ length: 51 }, (_, index) => ({ tick: index * 5 + 1, playerId: 'p2', actions: ['hardDrop'] }));
    const paced = {
      ...submission, totalTicks: Math.max(submission.totalTicks, 251),
      frames: [...submission.frames.filter((frame) => frame.playerId !== 'p2'), ...burst],
    };
    const queue = new VerificationQueue(4);
    const board = new Leaderboard({ store: new MemoryScoreStore(), queue, now: () => 1_000, cacheMs: 0, budgetMs: 10_000 });
    const simulate = vi.spyOn(Match.prototype, 'step');
    const logs = captureLogs('warn');
    try {
      expect(await board.submit(paced, 'FR')).toEqual({ accepted: false, rank: null, reason: 'invalid', code: 'SCORE_REPLAY_IMPLAUSIBLE' });
      expect(simulate).not.toHaveBeenCalled();
      expect(logs.records).toEqual([expect.objectContaining({
        event: 'scoreIntegrityRejection', check: 'pace', code: 'SCORE_REPLAY_IMPLAUSIBLE', source: 'local',
        windowTicks: 300, limit: 50, observed: 51, frames: paced.frames.length, totalTicks: paced.totalTicks,
      })]);
      expect(JSON.stringify(logs.records)).not.toContain(paced.playerId);
    } finally {
      logs.restore();
      simulate.mockRestore();
    }
  });
});

describe('submitting local competitive runs', () => {
  it.each([
    { matchMode: 'versusWar', powers: false, playerCount: 3 },
    { matchMode: 'versusWar', powers: true, playerCount: 3 },
    { matchMode: 'teamWar', powers: false, playerCount: 4 },
  ] as const)('verifies and records P1 on a reordered $matchMode match (powers=$powers)', async ({ matchMode, powers, playerCount }) => {
    const playerOrder = playerCount === 4 ? [2, 3, 0, 1] : [2, 1, 0];
    const config = localMatchConfig({ gameMode: 'marathon', seed: 4, matchMode, powers, playerCount, playerOrder,
      gameConfig: { softDropMultiplier: 20, rotationMode: 'stable' } });
    const match = new Match(config);
    const frames: MatchReplayFrame[] = [];
    for (let tick = 1; tick <= 1000 && !match.finished; tick++) {
      for (const player of match.players) {
        if ((player.id === 'p1' || (matchMode === 'teamWar' && player.id === 'p2')) && tick % 2 !== 0) continue;
        const actions: InputAction[] = player.id === 'p1' ? ['moveDown', 'rotateCcw', 'hardDrop'] : ['hardDrop'];
        frames.push({ tick, playerId: player.id, actions });
        match.enqueue(player.id, actions);
      }
      match.step();
    }
    const snapshot = match.snapshot();
    expect(snapshot.finished).toBe(true);
    const scoring = snapshot.boards.find((board) => board.players.some((player) => player.id === 'p1'))!;
    expect(scoring.boardId).not.toBe(snapshot.boards[0].boardId);
    const expectedStats = { score: scoring.stats.score, lines: scoring.stats.lines, level: scoring.stats.level,
      elapsedTicks: scoring.stats.elapsedTicks, piecesPlaced: scoring.stats.piecesPlaced };
    const common = { rulesVersion: scoreRulesVersionFor('marathon', scoreScopeFor(config)!),
      playerId: googleOwnerId(`local-${matchMode}-${powers}`), name: 'Owner', gameMode: 'marathon' as const,
      seed: 4, softDropMultiplier: 20, rotationMode: 'stable' as const, playerCount, playerOrder,
      totalTicks: snapshot.tick, frames, claim: { ...scoring.stats, score: 999999 } };
    const submission: ScoreSubmission = matchMode === 'teamWar' ? { ...common, matchMode }
      : { ...common, matchMode, powers };
    expect(await verifyRun(submission, { now: () => 0, budgetMs: 10000 })).toMatchObject({
      ok: true, finished: true, replayTicks: snapshot.tick, run: { ...expectedStats, playerCount },
    });
    expect(await verifyRun({ ...submission, frames: [], totalTicks: 1 }, { now: () => 0, budgetMs: 10000 }))
      .toMatchObject({ ok: false, code: 'SCORE_REPLAY_UNFINISHED' });
    const { board, store } = leaderboardWith();
    expect(await board.submit(submission, 'CA')).toEqual({ accepted: true, rank: 1 });
    const scope = scoreScopeFor(config)!;
    const key = { gameMode: 'marathon' as const, scope };
    const saved = (await store.top(key))[0];
    expect(saved).toMatchObject({ ...expectedStats, playerCount, replayTicks: snapshot.tick });
    const replay = await board.replay(key, saved.replayId!);
    expect(isLeaderboardReplay(replay)).toBe(true);
    if (!replay || replay === 'changed') throw new Error('Missing competitive replay');
    expect(playMatchReplay(leaderboardMatchReplay(replay)).snapshot().boards.map((board) => [Array.from(board.cells), board.stats]))
      .toEqual(snapshot.boards.map((board) => [Array.from(board.cells), board.stats]));
  });
});

describe('submission telemetry', () => {
  it('logs one scoreSubmitted line per well-formed account upload, with its outcome and no private ids', async () => {
    const logs = captureLogs('info', new Uint8Array(32).fill(3));
    try {
      const { board } = leaderboardWith();
      const submission = submissionFor('marathon', { controlType: 'touch' });
      expect(await board.submit(submission, 'CA')).toMatchObject({ accepted: true });
      expect(await board.submit({ ...submission, claim: { ...submission.claim, score: 0 } }, 'CA'))
        .toMatchObject({ accepted: false, reason: 'ineligible' });
      expect(await board.submit({ nonsense: true } as unknown as ScoreSubmission, 'CA')).toMatchObject({ reason: 'invalid' });
      const lines = logs.records.filter((record) => record.event === 'scoreSubmitted');
      expect(lines).toEqual([
        expect.objectContaining({
          source: 'local', gameMode: 'marathon', scope: 'solo', controlType: 'touch', playerCount: 1, outcome: 'accepted',
        }),
        expect.objectContaining({ outcome: 'ineligible' }),
      ]);
      expect(lines[0]!.tag).toMatch(/^[0-9a-f]{12}$/);
      expect(JSON.stringify(lines)).not.toContain(submission.playerId);
      expect(JSON.stringify(lines)).not.toContain('AdaLove');
    } finally {
      logs.restore();
    }
  });
});

describe('daily lines from ordinary uploads', () => {
  const ACCOUNT = 'L'.repeat(22);
  const OWNER = googleOwnerId('lines-player');
  const SEED = 77;
  const START = Date.parse('2026-10-01T12:00:00Z');

  /** A Hard bot's solo Blitz, which clears real lines at a human pace. */
  const blitz = (() => {
    const config = soloMatchConfig({ gameMode: 'blitz', seed: SEED, gameConfig: { softDropMultiplier: 20, rotationMode: 'srs' } });
    const match = new Match(config);
    const planner = new HeuristicBot({ playerId: 'p1', seat: 0, difficulty: 'hard', rng: createRng(SEED) });
    const frames: MatchReplayFrame[] = [];
    for (let tick = 1; !match.finished; tick++) {
      const current = match.snapshot();
      const board = current.boards[0];
      const actions = [...planner.observe({ tick: current.tick, matchMode: 'solo', gameMode: 'blitz', board, pilot: board.pilots[0], opponents: [] })];
      if (actions.length) {
        frames.push({ tick, playerId: 'p1', actions });
        match.enqueue('p1', actions);
      }
      match.advance();
    }
    const snapshot = match.snapshot();
    return { frames, totalTicks: snapshot.tick, stats: snapshot.boards[0].stats };
  })();

  function setup() {
    const profiles = new MemoryProfileStore();
    const queue = new VerificationQueue(4);
    const store = new MemoryScoreStore();
    /** Every shard and restart signs with the same key, as production does. */
    const newTickets = () => new RunTickets({ key: new Uint8Array(32).fill(5), now: () => START, randomInt: () => SEED - 1, required: false });
    const tickets = newTickets();
    const board = new Leaderboard({ store, queue, now: () => START, cacheMs: 0, budgetMs: 60_000, profiles, tickets });
    const submission = (overrides: Partial<SoloScoreSubmission> = {}): SoloScoreSubmission => ({
      rulesVersion: scoreRulesVersionFor('blitz', 'solo'), playerId: OWNER, name: 'AdaLove', gameMode: 'blitz', seed: SEED,
      softDropMultiplier: 20, claim: { score: blitz.stats.score, lines: blitz.stats.lines, elapsedTicks: blitz.stats.elapsedTicks },
      frames: blitz.frames, totalTicks: blitz.totalTicks,
      ticket: tickets.issue(OWNER, { kind: 'ordinary', gameMode: 'blitz', matchMode: 'solo', playerCount: 1 })!.ticket,
      ...overrides,
    });
    const receivedAt = START + Math.ceil(blitz.totalTicks * 1000 / 60) + 5_000;
    const lines = async () => (await profiles.read(ACCOUNT))?.progress.dailyLines;
    /** Lets the best-effort profile write and any idle replay settle. */
    const settle = () => vi.waitFor(async () => { if (!queue.idle) throw new Error('replaying'); }).then(() => new Promise((done) => setTimeout(done, 0)));
    const better = () => store.put({ gameMode: 'blitz', scope: 'solo' }, entry({ playerId: OWNER, score: blitz.stats.score * 10, elapsedTicks: 3_600 }));
    return { profiles, queue, store, board, submission, receivedAt, lines, settle, better, newTickets };
  }

  it('counts a placing run\'s verified lines once, however often it is retried', async () => {
    expect(blitz.stats.lines).toBeGreaterThan(0);
    const h = setup();
    const run = h.submission({ claim: { score: blitz.stats.score, lines: 9_999, elapsedTicks: blitz.stats.elapsedTicks, ownLines: 9_999 } });
    expect(await h.board.submit(run, 'FR', h.receivedAt, ACCOUNT)).toMatchObject({ accepted: true });
    await h.settle();
    expect(await h.lines()).toMatchObject({ lines: blitz.stats.lines, trusted: 0 });
    expect(await h.board.submit(run, 'FR', h.receivedAt, ACCOUNT)).toMatchObject({ accepted: true });
    await h.settle();
    expect((await h.lines())!.lines).toBe(blitz.stats.lines);
    expect((await h.profiles.read(ACCOUNT))!.progress.totals).toEqual({
      games: 1, lines: blitz.stats.lines, pieces: blitz.stats.piecesPlaced, ticks: blitz.stats.elapsedTicks,
    });
    expect(await h.board.submit(h.submission(), 'FR', h.receivedAt)).toMatchObject({ accepted: true });
  });

  it('replays a run that cannot place while the shard is idle, counting only what it verifies', async () => {
    const h = setup();
    await h.better();
    const claimed = h.submission({ claim: { score: 1, lines: blitz.stats.lines + 50, elapsedTicks: blitz.stats.elapsedTicks } });
    expect(await h.board.submit(claimed, 'FR', h.receivedAt, ACCOUNT)).toMatchObject({ reason: 'notBetter' });
    await h.settle();
    expect(await h.lines()).toMatchObject({ lines: blitz.stats.lines, trusted: 0 });
  });

  it('counts a terminal-tail retry as the same game, even after a restart', async () => {
    const h = setup();
    const run = h.submission();
    expect(await h.board.submit(run, 'FR', h.receivedAt, ACCOUNT)).toMatchObject({ accepted: true });
    await h.settle();
    for (const extra of [1, 2]) {
      const restarted = new Leaderboard({
        store: h.store, queue: h.queue, now: () => START, cacheMs: 0, budgetMs: 60_000, profiles: h.profiles, tickets: h.newTickets(),
      });
      await restarted.submit({ ...run, totalTicks: run.totalTicks + extra }, 'FR', h.receivedAt, ACCOUNT);
      await h.settle();
    }
    expect(await h.lines()).toMatchObject({ lines: blitz.stats.lines, keys: [expect.any(String)] });
  });

  it('counts only ticketed runs, so dropping or adding the ticket cannot count a game again', async () => {
    const h = setup();
    await h.better();
    const claim = { score: 1, lines: blitz.stats.lines, elapsedTicks: blitz.stats.elapsedTicks };
    const { ticket: _ticket, ...ticketless } = h.submission({ claim });
    expect(await h.board.submit(ticketless, 'FR', h.receivedAt, ACCOUNT)).toMatchObject({ reason: 'notBetter' });
    await h.settle();
    expect(await h.lines()).toBeUndefined();
    const ticketed = h.submission({ claim });
    expect(await h.board.submit(ticketed, 'FR', h.receivedAt, ACCOUNT)).toMatchObject({ reason: 'notBetter' });
    await h.settle();
    expect(await h.board.submit(ticketless, 'FR', h.receivedAt, ACCOUNT)).toMatchObject({ reason: 'notBetter' });
    await h.settle();
    expect(await h.lines()).toMatchObject({ lines: blitz.stats.lines, keys: [expect.any(String)] });
  });

  it('never counts an idle replay that arrived sooner than its ticket allows', async () => {
    const h = setup();
    await h.better();
    const run = h.submission({ claim: { score: 1, lines: blitz.stats.lines, elapsedTicks: blitz.stats.elapsedTicks } });
    expect(await h.board.submit(run, 'FR', START, ACCOUNT)).toMatchObject({ reason: 'notBetter' });
    await h.settle();
    expect(await h.lines()).toBeUndefined();
    expect(await h.board.submit(run, 'FR', h.receivedAt, ACCOUNT)).toMatchObject({ reason: 'notBetter' });
    await h.settle();
    expect(await h.lines()).toMatchObject({ lines: blitz.stats.lines, trusted: 0 });
  });

  it('believes a bounded, ticketed claim only while the replay queue is busy', async () => {
    const h = setup();
    await h.better();
    let release: () => void = () => undefined;
    const blocker = h.queue.run(() => new Promise<void>((done) => { release = done; }))!;
    try {
      const claim = { score: 1, lines: blitz.stats.lines, elapsedTicks: blitz.stats.elapsedTicks };
      expect(await h.board.submit(h.submission({ claim: { ...claim, lines: 100_000 } }), 'FR', h.receivedAt, ACCOUNT))
        .toMatchObject({ reason: 'notBetter' });
      expect(await h.board.submit(h.submission({ claim: { ...claim, ownLines: claim.lines + 1 } }), 'FR', h.receivedAt, ACCOUNT))
        .toMatchObject({ reason: 'notBetter' });
      expect(await h.board.submit(h.submission({ claim: { ...claim, ownPieces: 100_000 } }), 'FR', h.receivedAt, ACCOUNT))
        .toMatchObject({ reason: 'notBetter' });
      expect(await h.board.submit(h.submission({ claim }), 'FR', START, ACCOUNT)).toMatchObject({ accepted: false });
      const { ticket: _ticket, ...ticketless } = h.submission({ claim });
      expect(await h.board.submit(ticketless, 'FR', h.receivedAt, ACCOUNT))
        .toMatchObject({ reason: 'notBetter' });
      await new Promise((done) => setTimeout(done, 0));
      expect(await h.lines()).toBeUndefined();
      expect(await h.board.submit(h.submission({ claim: { ...claim, ownPieces: blitz.stats.piecesPlaced } }), 'FR', h.receivedAt, ACCOUNT))
        .toMatchObject({ reason: 'notBetter' });
      await new Promise((done) => setTimeout(done, 0));
      expect(await h.lines()).toMatchObject({ lines: blitz.stats.lines, trusted: blitz.stats.lines });
      expect((await h.profiles.read(ACCOUNT))!.progress.totals).toEqual({
        games: 1, lines: blitz.stats.lines, pieces: blitz.stats.piecesPlaced, ticks: blitz.stats.elapsedTicks,
      });
    } finally {
      release();
      await blocker;
    }
  });
});

describe('submitting a co-op run', () => {
  it.each([false, true])(
    'verifies a completed team run with compensated and descended pilots (extended=%s)',
    async (extended) => {
      const config = coopMatchConfig({ gameMode: 'marathon', seed: 4, playerCount: 2, extended });
      const match = new Match(config);
      const frames: MatchReplayFrame[] = [];
      while (!match.finished && match.snapshot().tick < 100) {
        const tick = match.snapshot().tick + 1;
        for (const playerId of ['p1', 'p2']) {
          const actions: InputAction[] = tick === 1
            ? playerId === 'p1' ? ['hold', 'hardDrop'] : ['moveDown', 'hardDrop']
            : ['hardDrop'];
          frames.push({ tick, playerId, actions });
          match.enqueue(playerId, actions);
        }
        match.advance();
        if (tick === 1) {
          expect(match.snapshot().boards[0]!.pilots.map((pilot) => pilot.stats.score)).toEqual([38, 35]);
        }
      }
      expect(match.finished).toBe(true);
      const snapshot = match.snapshot();
      const stats = snapshot.boards[0]!.stats;
      expect(snapshot.boards[0]!.pilots.reduce((sum, pilot) => sum + pilot.stats.score, 0)).toBe(stats.score);
      const submission: CoopScoreSubmission = {
        rulesVersion: SCORE_RULES_VERSION,
        playerId: googleOwnerId('team-credit'), name: 'TeamPlay', matchMode: 'coop', gameMode: 'marathon',
        playerCount: 2, extended, playerOrder: [0, 1], seed: 4, softDropMultiplier: 20,
        frames, totalTicks: snapshot.tick, claim: { ...stats, score: stats.score + 999 },
      };
      const { board, store } = leaderboardWith();
      const verified = await verifyRun(submission, { budgetMs: 60_000, now: Date.now });
      expect(verified.ok && [verified.run.ownLines, verified.run.ownPieces])
        .toEqual([snapshot.boards[0]!.pilots[0]!.stats.lines, snapshot.boards[0]!.pilots[0]!.stats.piecesPlaced]);
      expect(snapshot.boards[0]!.pilots[0]!.stats.piecesPlaced).toBeLessThan(stats.piecesPlaced);
      expect(await board.submit(submission, 'FR')).toEqual({ accepted: true, rank: 1 });
      expect((await store.top({ gameMode: 'marathon', scope: extended ? 'coopWide' : 'coopStandard' }))[0])
        .toMatchObject({ score: stats.score, piecesPlaced: stats.piecesPlaced, playerCount: 2 });
    },
  );

  function teamRun(playerCount: number, extended: boolean, gameMode: GameModeId = 'marathon', rotationMode: RotationMode = 'srs', actions: InputAction[] = ['hardDrop']): CoopScoreSubmission {
    const playerOrder = Array.from({ length: playerCount }, (_, index) => playerCount - index - 1);
    const config = coopMatchConfig({
      gameMode, seed: 4, playerCount, extended, playerOrder,
      gameConfig: { softDropMultiplier: 20, rotationMode },
    });
    const match = new Match(config);
    const frames: MatchReplayFrame[] = [];
    while (!match.finished && match.snapshot().tick < 900) {
      const tick = match.snapshot().tick + 1;
      if (tick % 15 === 0) {
        for (const player of config.boards[0].players) {
          const frame: MatchReplayFrame = { tick, playerId: player.id, actions: [...actions] };
          frames.push(frame);
          match.enqueue(player.id, frame.actions);
        }
      }
      match.advance();
    }
    expect(match.finished).toBe(true);
    const snapshot = match.snapshot();
    return {
      rulesVersion: SCORE_RULES_VERSION,
      playerId: googleOwnerId('host-device'), name: 'TeamPlay', matchMode: 'coop', gameMode,
      playerCount, extended, playerOrder, seed: 4, softDropMultiplier: 20,
      ...(rotationMode === 'stable' ? { rotationMode } : {}),
      frames, totalTicks: snapshot.tick, claim: snapshot.boards[0].stats,
    };
  }

  it.each([false, true])('verifies a finished Blitz co-op replay on either width (extended=%s)', async (extended) => {
    const run = teamRun(2, extended, 'blitz');
    const submission = { ...run, totalTicks: 4_200, controlType: 'gamepad' as const };
    const options = { budgetMs: 10_000, now: () => 0 };
    expect(await verifyRun(submission, options)).toMatchObject({
      ok: true, replayTicks: run.totalTicks,
      run: { score: run.claim.score, lines: run.claim.lines, elapsedTicks: run.claim.elapsedTicks, playerCount: 2 },
    });
    expect(await verifyRun({ ...submission, totalTicks: 4_201 }, options))
      .toEqual({ ok: false, code: 'SCORE_PAYLOAD_INVALID' });
    expect(await verifyRun({ ...submission, frames: [], totalTicks: 1 }, options))
      .toEqual({ ok: false, code: 'SCORE_REPLAY_UNFINISHED' });
    const { board, store } = leaderboardWith();
    expect(await board.submit({ ...submission, claim: { ...run.claim, score: 999_999 } }, 'FR'))
      .toEqual({ accepted: true, rank: 1 });
    expect(await store.top({ gameMode: 'blitz', scope: extended ? 'coopWide' : 'coopStandard' })).toEqual([
      expect.objectContaining({
        score: run.claim.score, lines: run.claim.lines, elapsedTicks: run.claim.elapsedTicks,
        playerId: googleOwnerId('host-device'), playerCount: 2, controlType: 'gamepad', country: 'FR',
      }),
    ]);
    expect(await store.top({ gameMode: 'blitz', scope: 'solo' })).toEqual([]);
    expect(await store.top({ gameMode: 'ultra', scope: extended ? 'coopWide' : 'coopStandard' })).toEqual([]);
  });

  it.each([false, true])('verifies stable team rotations on either width (extended=%s)', async (extended) => {
    const submission = teamRun(2, extended, 'marathon', 'stable', ['rotateCcw', 'hardDrop']);
    const options = { budgetMs: 10_000, now: () => 0 };
    const verified = await verifyRun(submission, options);
    expect(verified).toMatchObject({ ok: true, run: {
      score: submission.claim.score, lines: submission.claim.lines, elapsedTicks: submission.claim.elapsedTicks,
    } });
    expect(await verifyRun({ ...submission, rotationMode: 'srs' }, options)).not.toEqual(verified);
    expect(await leaderboardWith().board.submit(submission, 'FR')).toMatchObject({ accepted: true });
  });

  it('namespaces team fingerprints while preserving current-rule SRS equivalence and distinct stable runs', async () => {
    const submission = teamRun(2, true);
    const ticks = [...new Set(submission.frames.map((frame) => frame.tick))];
    const fingerprint = {
      matchMode: 'coop', gameMode: submission.gameMode, seed: submission.seed,
      playerCount: submission.playerCount, extended: submission.extended, playerOrder: submission.playerOrder,
      softDropMultiplier: submission.softDropMultiplier, totalTicks: submission.totalTicks,
      frames: ticks.map((tick) => [tick, submission.frames.filter((frame) => frame.tick === tick)
        .map((frame) => [frame.playerId, frame.actions])]),
    };
    const legacyHash = createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex');
    const currentHash = createHash('sha256').update(JSON.stringify({ rulesVersion: SCORE_RULES_VERSION, ...fingerprint })).digest('hex');
    const { board, store } = leaderboardWith();
    expect(await board.submit({ ...submission, rotationMode: 'srs' }, 'FR')).toMatchObject({ accepted: true });
    expect((await store.top({ gameMode: 'marathon', scope: 'coopWide' }))[0].replayHash).toBe(currentHash);
    expect(currentHash).not.toBe(legacyHash);
    expect(await board.submit(submission, 'FR')).toEqual({ accepted: true, rank: 1 });
    expect(await leaderboardWith(store).board.submit({ ...submission, playerId: googleOwnerId('copy') }, 'US'))
      .toMatchObject({ reason: 'duplicate' });
    expect(await board.submit({ ...submission, playerId: googleOwnerId('stable'), rotationMode: 'stable' }, 'FR'))
      .toMatchObject({ accepted: true });
    const stable = (await store.top({ gameMode: 'marathon', scope: 'coopWide' })).find((row) => row.playerId === googleOwnerId('stable'))!;
    expect(stable.replayHash).not.toBe(currentHash);
  });

  it.each([2, 3, 4, 5])('verifies shared totals and count for %i people on either width', async (count) => {
    for (const extended of [false, true]) {
      const { board, store } = leaderboardWith();
      const submission = { ...teamRun(count, extended), controlType: 'gamepad' as const };
      expect(await board.submit(submission, 'FR')).toMatchObject({ accepted: true, rank: 1 });
      const [row] = await store.top({ gameMode: 'marathon', scope: extended ? 'coopWide' : 'coopStandard' });
      expect(row).toMatchObject({
        playerId: googleOwnerId('host-device'), playerCount: count, score: submission.claim.score,
        lines: submission.claim.lines, elapsedTicks: submission.claim.elapsedTicks, controlType: 'gamepad',
      });
      expect(await store.top({ gameMode: 'marathon', scope: 'solo' })).toEqual([]);
    }
  });

  it('ignores inflated team claims and rejects unfinished or malformed replays', async () => {
    const { board, store } = leaderboardWith();
    const submission = teamRun(2, false);
    expect((await board.submit({ ...submission, claim: { ...submission.claim, score: 999_999 } }, 'XX')).accepted).toBe(true);
    expect((await store.top({ gameMode: 'marathon', scope: 'coopStandard' }))[0].score).toBe(submission.claim.score);
    const options = { budgetMs: 10_000, now: () => 0 };
    expect(await verifyRun({ ...submission, frames: [], totalTicks: 1 }, options))
      .toEqual({ ok: false, code: 'SCORE_REPLAY_UNFINISHED' });
    expect(await verifyRun({ ...submission, playerOrder: [0, 0] }, options))
      .toEqual({ ok: false, code: 'SCORE_PAYLOAD_INVALID' });
    let now = 0;
    expect(await verifyRun(submission, { budgetMs: 0, now: () => now++ }))
      .toEqual({ ok: false, code: 'SCORE_VERIFY_TIMEOUT' });
  });

  it('rejects a real placement sequence compressed past the per-player input cadence', async () => {
    const { board, store } = leaderboardWith();
    const submission = teamRun(2, true);
    const compressed = {
      ...submission,
      totalTicks: 1,
      frames: submission.frames.map((frame) => ({ ...frame, tick: 1 })),
    };
    expect(await verifyRun(compressed, { budgetMs: 10_000, now: () => 0 }))
      .toEqual({ ok: false, code: 'SCORE_PAYLOAD_INVALID' });
    expect(await board.submit(compressed, 'FR'))
      .toMatchObject({ accepted: false, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID' });
    expect(await store.top({ gameMode: 'marathon', scope: 'coopWide' })).toHaveLength(0);
  });

  it('canonicalizes co-op terminal tails just as it does solo recorder tails', async () => {
    const { board, store } = leaderboardWith();
    const submission = teamRun(2, true);
    expect((await board.submit(submission, 'FR')).accepted).toBe(true);
    const duplicate: CoopScoreSubmission = {
      ...submission, playerId: googleOwnerId('other-host'), totalTicks: submission.totalTicks + 20,
      frames: [...submission.frames, {
        tick: submission.totalTicks + 1, playerId: 'p2', actions: ['rotateCw', 'hardDrop'],
      }],
    };
    expect(await verifyRun(duplicate, { budgetMs: 10_000, now: () => 0 }))
      .toMatchObject({ ok: true, replayTicks: submission.totalTicks });
    expect(await leaderboardWith(store).board.submit(duplicate, 'US'))
      .toMatchObject({ accepted: false, reason: 'duplicate' });
    expect(await board.submit({
      ...duplicate,
      frames: [...duplicate.frames, { tick: duplicate.totalTicks + 1, playerId: 'p2', actions: ['hold'] }],
    }, 'US')).toMatchObject({ accepted: false, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID' });
    expect(await store.top({ gameMode: 'marathon', scope: 'coopWide' })).toHaveLength(1);
  });

  it('deduplicates co-op replays across owners and split frames, including after restart', async () => {
    const { board, store } = leaderboardWith();
    const submission = { ...teamRun(2, true), controlType: 'touch' as const };
    await board.submit(submission, 'FR');
    const restarted = leaderboardWith(store).board;
    const put = vi.spyOn(store, 'put');
    const duplicate: CoopScoreSubmission = {
      ...submission, playerId: googleOwnerId('different-owner'), name: 'Other', controlType: 'keyboard',
      frames: submission.frames.flatMap((frame) => [
        { ...frame, actions: [] },
        ...frame.actions.map((action) => ({ ...frame, actions: [action] })),
      ]),
    };
    expect(await restarted.submit(duplicate, 'US')).toMatchObject({ reason: 'duplicate' });
    expect(put).not.toHaveBeenCalled();
    expect((await store.top({ gameMode: 'marathon', scope: 'coopWide' }))[0].controlType).toBe('touch');
  });

  it('changes stored player count and control label only when the new team result is better', async () => {
    const { board, store } = leaderboardWith();
    const key = { gameMode: 'marathon' as const, scope: 'coopStandard' as const };
    await board.record(key, entry({ playerCount: 2, score: 100, controlType: 'keyboard' }));
    await board.record(key, entry({ playerCount: 4, score: 50, controlType: 'touch' }));
    await board.record(key, entry({ playerCount: 4, score: 100, controlType: 'unknown' }));
    expect((await store.top(key))[0]).toMatchObject({ playerCount: 2, controlType: 'keyboard' });
    await board.record(key, entry({ playerCount: 3, score: 200, controlType: 'gamepad' }));
    expect((await board.page(key)).entries[0]).toMatchObject({ playerCount: 3, controlType: 'gamepad' });
  });
});
