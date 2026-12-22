import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { Match, type MatchMode, type MatchReplayFrame } from '@neonfall/core/game';
import { MatchHost } from '@neonfall/core/host';
import type { GameModeId } from '@neonfall/core/engine/modes';
import type { RotationMode } from '@neonfall/core/engine/types';
import { SCORE_RULES_VERSION, isScoreSubmission, leaderboardMatchMode, LEADERBOARD_SCOPES, scoreRulesVersionFor, scoreScopeFor } from '@neonfall/core/net';
import { Room } from '../rooms/Room';
import { readyPlayers } from '../rooms/testHelpers';
import { Leaderboard } from './Leaderboard';
import { awardOnlineLines, recordOnlineResults } from './online';
import { MemoryProfileStore } from '../profiles/ProfileStore';
import { MemoryScoreStore } from './store/ScoreStore';
import { VerificationQueue } from './verify';
import { googleOwnerId } from '../auth/session';
import { captureLogs } from '../log';

const hostAccountId = googleOwnerId('host-google-subject');
const HOST_PROFILE = 'H'.repeat(22);

function idleHost() {
  return new MatchHost({ post: () => {} }, { running: false, start: () => {}, stop: () => {} });
}

function scenario(options: {
  matchMode?: MatchMode; gameMode?: GameModeId; playerCount?: number;
  bot?: boolean; extended?: boolean; identity?: boolean; guestHost?: boolean; powers?: boolean; teamOrder?: number[];
  rotationModes?: RotationMode[];
  beforeFinish?: (room: Room, matchId: string) => void;
  play?: (match: Match) => void;
} = {}) {
  let token = 0;
  const room = new Room({ code: 'ABCDEF', randomInt: () => 4, token: () => `token-${token++}`, now: () => 0 });
  const owner = room.join('Host', () => {}, false,
    options.identity === false ? {} : options.guestHost ? { clientId: 'guest-host', country: 'FR' } : {
      clientId: hostAccountId, accountSessionId: 'host-session-123456', profileAccount: HOST_PROFILE, leaderboardName: 'AlexM', country: 'FR',
    }, options.rotationModes?.[0]);
  for (let index = 1; index < (options.playerCount ?? 2); index++) {
    room.join(`Guest ${index}`, () => {}, false, { clientId: `guest-device-${index}` }, options.rotationModes?.[index]);
  }
  room.join('Watcher', () => {}, true, { clientId: 'spectator-device' });
  if (options.bot) room.addBot(owner.id, { kind: 'heuristic', difficulty: 'normal' }, room.lobbyRevision);
  expect(room.configure(owner.id, {
    matchMode: options.matchMode ?? 'coop', gameMode: options.gameMode ?? 'marathon',
    extended: options.extended ?? false,
    powers: options.powers ?? false,
    ...(options.teamOrder ? { teamOrder: options.teamOrder } : {}),
  }, room.lobbyRevision)).toBe(true);
  readyPlayers(room);
  const config = room.buildConfig();
  expect(room.start(owner.id, idleHost(), config, room.lobbyRevision)).toBe(true);
  options.beforeFinish?.(room, config.matchId);
  const match = new Match(config);
  options.play?.(match);
  const snapshot = match.snapshot();
  if (options.play) {
    expect(snapshot.finished).toBe(true);
  } else {
    snapshot.finished = true;
    snapshot.outcome.finished = true;
    const scoreBoard = snapshot.boards.find((board) => board.players.some((player) => player.id === owner.id))!;
    Object.assign(scoreBoard.stats, { score: 500, lines: 40, elapsedTicks: 600, piecesPlaced: 100 });
    for (const result of snapshot.outcome.results) Object.assign(result, { score: 250, lines: 20 });
    snapshot.boards.forEach((board) => board.pilots.forEach((pilot, index) => Object.assign(pilot.stats, { lines: 7 + index })));
  }
  const round = room.finishRound(config.matchId, snapshot)!;
  expect(round).not.toBeNull();
  const store = new MemoryScoreStore();
  const leaderboard = new Leaderboard({
    store, queue: new VerificationQueue(4), now: () => 1_000, cacheMs: 0, budgetMs: 2_000,
  });
  return { room, owner, snapshot, round, store, leaderboard };
}

describe('game telemetry', () => {
  it('logs each finished round once, with pseudonymous players and no names or private ids', () => {
    const logs = captureLogs('info', new Uint8Array(32).fill(7));
    try {
      const { room, round, snapshot } = scenario({ matchMode: 'versusWar', bot: true });
      const ranked = scenario();
      try {
        const lines = logs.records.filter((record) => record.event === 'gameFinished');
        expect(lines).toEqual([
          expect.objectContaining({
            kind: 'realtime', matchType: 'war', gameMode: 'marathon', room: 'ABCDEF', humans: 2, bots: 1, spectators: 1,
            length: snapshot.tick, botAssisted: false, ranked: false, tournament: false,
          }),
          expect.objectContaining({ matchType: 'coop', humans: 2, bots: 0, ranked: true }),
        ]);
        expect(lines[0]!.players).toHaveLength(2);
        expect(lines[0]!.players).toEqual(lines[1]!.players);
        const text = JSON.stringify(lines);
        for (const secret of [hostAccountId, 'guest-device-1', 'spectator-device', 'AlexM', 'Guest 1']) expect(text).not.toContain(secret);
        expect(room.finishRound(round.config.matchId, snapshot)).toBeNull();
        expect(logs.records.filter((record) => record.event === 'gameFinished')).toHaveLength(2);
      } finally {
        room.dispose();
        ranked.room.dispose();
      }
    } finally {
      logs.restore();
    }
  });
});

describe('daily lines from online rounds', () => {
  it('credits each signed-in human their own pilot lines once, never guests, CPUs or unranked rounds', async () => {
    const { room, round } = scenario();
    try {
      const profiles = new MemoryProfileStore();
      expect(round.participants.find((participant) => participant.playerId === 'p1')?.profileAccount).toBe(HOST_PROFILE);
      expect(round.participants.filter((participant) => participant.profileAccount)).toHaveLength(1);
      expect(JSON.stringify(room.state())).not.toContain(HOST_PROFILE);
      await awardOnlineLines(profiles, round, () => Date.parse('2026-10-01T12:00:00Z'));
      await awardOnlineLines(profiles, round, () => Date.parse('2026-10-01T12:00:01Z'));
      expect((await profiles.read(HOST_PROFILE))!.progress.dailyLines).toMatchObject({ lines: 7, trusted: 0 });
      const board = round.snapshot.boards.find((candidate) => candidate.pilots.some((pilot) => pilot.playerId === 'p1'))!;
      const pilot = board.pilots.find((candidate) => candidate.playerId === 'p1')!;
      expect((await profiles.read(HOST_PROFILE))!.progress.totals)
        .toEqual({ games: 1, lines: 7, pieces: pilot.stats.piecesPlaced, ticks: board.stats.elapsedTicks });
    } finally {
      room.dispose();
    }
    for (const unranked of [scenario({ bot: true, matchMode: 'versus' }), scenario({ guestHost: true })]) {
      try {
        const profiles = new MemoryProfileStore();
        await awardOnlineLines(profiles, unranked.round, () => 1_000);
        expect(await profiles.read(HOST_PROFILE)).toBeNull();
      } finally {
        unranked.room.dispose();
      }
    }
    const assisted = scenario();
    try {
      const profiles = new MemoryProfileStore();
      await awardOnlineLines(profiles, { ...assisted.round, botAssisted: true }, () => 1_000);
      expect(await profiles.read(HOST_PROFILE)).toBeNull();
    } finally {
      assisted.room.dispose();
    }
  });

  it('credits nothing for a round placed faster than human pace, recorded or not', async () => {
    const { room, round } = scenario();
    try {
      const profiles = new MemoryProfileStore();
      const burst: MatchReplayFrame[] = Array.from({ length: 51 }, (_, index) => ({ tick: index * 5 + 1, playerId: 'p2', actions: ['hardDrop'] }));
      await awardOnlineLines(profiles, {
        ...round, snapshot: { ...round.snapshot, tick: 600 },
        replay: { version: 1 as const, config: round.config, frames: burst, totalTicks: 600 },
      }, () => 1_000);
      const snapshot = structuredClone(round.snapshot);
      snapshot.boards[0].stats.piecesPlaced = 1_000;
      const { replay: _replay, ...unrecorded } = round;
      await awardOnlineLines(profiles, { ...unrecorded, snapshot }, () => 1_000);
      expect(await profiles.read(HOST_PROFILE)).toBeNull();
    } finally {
      room.dispose();
    }
  });
});

describe('authoritative match score eligibility', () => {
  it('namespaces hosted receipts by current rules while retaining same-round retries', async () => {
    const { room, round, store, leaderboard } = scenario();
    try {
      expect(await recordOnlineResults(leaderboard, round, () => 1000)).toEqual({ accepted: true, rank: 1 });
      const key = { gameMode: round.config.gameMode, scope: scoreScopeFor(round.config)! };
      const original = (await store.top(key))[0];
      expect(original.replayHash).toBe(createHash('sha256').update(`hosted:${SCORE_RULES_VERSION}:${round.config.matchId}`).digest('hex'));
      expect(original.replayHash).not.toBe(createHash('sha256').update(`hosted:${round.config.matchId}`).digest('hex'));
      const writes = vi.spyOn(store, 'put');
      expect(await recordOnlineResults(leaderboard, { ...round, controlType: 'touch' }, () => 2000))
        .toEqual({ accepted: true, rank: 1 });
      expect(writes).not.toHaveBeenCalled();
      expect(await store.top(key)).toEqual([original]);
    } finally {
      room.dispose();
    }
  });

  it('namespaces hosted receipts by the board\'s own rules version', async () => {
    for (const gameMode of ['marathon', 'cosmic'] as const) {
      const { room, round, store, leaderboard } = scenario({ gameMode, matchMode: 'coop', extended: true });
      try {
        expect(await recordOnlineResults(leaderboard, round, () => 1000)).toEqual({ accepted: true, rank: 1 });
        const saved = (await store.top({ gameMode, scope: 'coopWide' }))[0];
        const version = scoreRulesVersionFor(gameMode, 'coopWide');
        expect(saved.replayHash).toBe(createHash('sha256').update(`hosted:${version}:${round.config.matchId}`).digest('hex'));
      } finally {
        room.dispose();
      }
    }
  });

  it('keeps hosted rounds off the boards when any seat placed faster than human pace', async () => {
    const { room, round, store, leaderboard } = scenario();
    const sendScoreStatus = vi.fn();
    const implausible = { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_REPLAY_IMPLAUSIBLE' };
    const logs = captureLogs('warn', Buffer.alloc(32, 3));
    try {
      const burst: MatchReplayFrame[] = Array.from({ length: 51 }, (_, index) => ({ tick: index * 5 + 1, playerId: 'p2', actions: ['hardDrop'] }));
      const recorded = {
        ...round, sendScoreStatus, snapshot: { ...round.snapshot, tick: 600 },
        replay: { version: 1 as const, config: round.config, frames: burst, totalTicks: 600 },
      };
      expect(await recordOnlineResults(leaderboard, recorded, () => 1000)).toEqual(implausible);
      const snapshot = structuredClone(round.snapshot);
      snapshot.boards[0].stats.piecesPlaced = 1_000;
      const { replay: _replay, ...unrecorded } = round;
      expect(await recordOnlineResults(leaderboard, { ...unrecorded, sendScoreStatus, snapshot }, () => 1000)).toEqual(implausible);
      expect(sendScoreStatus).toHaveBeenCalledWith({ state: 'result', result: implausible });
      expect(await store.top({ gameMode: 'marathon', scope: 'coopStandard' })).toEqual([]);
      expect(logs.records).toEqual([
        expect.objectContaining({
          event: 'scoreIntegrityRejection', check: 'pace', code: 'SCORE_REPLAY_IMPLAUSIBLE', source: 'online',
          gameMode: 'marathon', scope: 'coopStandard', windowTicks: 300, limit: 50, observed: 51, player: 0, name: 'AlexM',
          tag: expect.stringMatching(/^[0-9a-f]{12}$/),
        }),
        expect.objectContaining({ event: 'scoreIntegrityRejection', check: 'pieceRate', board: 0, piecesPlaced: 1_000 }),
      ]);
      expect(JSON.stringify(logs.records)).not.toContain(hostAccountId);
    } finally {
      logs.restore();
      room.dispose();
    }
  });

  it('keeps unknown modes rejected without hosted score writes or status messages', async () => {
    const { room, round, store, leaderboard } = scenario({ gameMode: 'architect', matchMode: 'solo', playerCount: 1 });
    const record = vi.spyOn(leaderboard, 'record');
    const put = vi.spyOn(store, 'put');
    const sendScoreStatus = vi.fn();
    try {
      expect(await recordOnlineResults(leaderboard, {
        ...round, config: { ...round.config, gameMode: 'unknown' as GameModeId },
        snapshot: { ...round.snapshot, gameMode: 'unknown' as GameModeId }, sendScoreStatus,
      }, () => 1000)).toBeUndefined();
      expect(record).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect(sendScoreStatus).not.toHaveBeenCalled();
    } finally {
      room.dispose();
    }
  });

  it.each(LEADERBOARD_SCOPES.flatMap((scope) => (['marathon', 'cosmic', 'architect'] as const).map((gameMode) => ({ scope, gameMode }))))(
    'keeps one $gameMode $scope account/input best across local uploads and hosted writes', async ({ scope, gameMode }) => {
    for (const localFirst of [true, false]) for (const localWins of [true, false]) {
      const matchMode = leaderboardMatchMode(scope);
      const playerCount = scope === 'solo' ? 1 : scope === 'teamWar' ? 4 : 2;
      const { room, round, store, leaderboard } = scenario({ matchMode, gameMode, playerCount,
        extended: scope === 'coopWide', powers: scope === 'powers' });
      try {
        const match = new Match(round.config);
        const frames: MatchReplayFrame[] = [];
        for (let tick = 1; tick <= 200 && !match.finished; tick++) {
          for (const player of match.players) {
            const actions: MatchReplayFrame['actions'] = ['hardDrop'];
            frames.push({ tick, playerId: player.id, actions });
            match.enqueue(player.id, actions);
          }
          match.advance();
        }
        const snapshot = match.snapshot();
        expect(snapshot.finished).toBe(true);
        const stats = snapshot.boards.find((board) => board.players.some((player) => player.id === 'p1'))!.stats;
        expect(stats.score).toBeGreaterThan(1);
        const submission = {
          rulesVersion: scoreRulesVersionFor(gameMode, scope),
          playerId: hostAccountId, name: 'AlexM', gameMode, matchMode,
          seed: round.config.seed, softDropMultiplier: 20,
          claim: { score: stats.score, lines: stats.lines, elapsedTicks: stats.elapsedTicks },
          frames, totalTicks: snapshot.tick,
          ...(matchMode === 'solo' ? {} : { playerCount,
            playerOrder: round.config.boards.flatMap((board) => board.players.map((player) => player.seat)) }),
          ...(matchMode === 'coop' ? { extended: scope === 'coopWide' } : {}),
          ...(matchMode === 'versusWar' ? { powers: scope === 'powers' } : {}),
        };
        if (!isScoreSubmission(submission)) throw new Error('Expected a canonical local submission');
        const hostedSnapshot = structuredClone(round.snapshot);
        hostedSnapshot.boards.find((board) => board.players.some((player) => player.id === round.scorePlayerId))!
          .stats.score = stats.score + (localWins ? -1 : 1);
        const hosted = { ...round, snapshot: hostedSnapshot };
        const key = { gameMode, scope };
        const accepted = { accepted: true, rank: 1 };
        const notBetter = { accepted: false, rank: null, reason: 'notBetter' };
        expect((await leaderboard.page(key)).entries).toEqual([]);
        if (localFirst) expect(await leaderboard.submit(submission, 'FR')).toEqual(accepted);
        expect(await recordOnlineResults(leaderboard, hosted, () => 2000)).toEqual(localFirst && localWins ? notBetter : accepted);
        expect(await leaderboard.submit(submission, 'FR')).toEqual(localWins ? accepted : notBetter);
        const bestScore = stats.score + (localWins ? 0 : 1);
        const source = localWins ? 'local' : 'online';
        expect(await store.top(key)).toEqual([expect.objectContaining({ playerId: hostAccountId, score: bestScore, playerCount, source })]);
        const page = await leaderboard.page(key, hostAccountId);
        expect(page.entries).toEqual([expect.objectContaining({ rank: 1, isMine: true, score: bestScore, source })]);
        if (localWins) expect(page.entries[0].replayId).toEqual(expect.any(String));
        else expect(page.entries[0]).not.toHaveProperty('replayId');
        expect(JSON.stringify(page)).not.toContain(hostAccountId);
      } finally {
        room.dispose();
      }
    }
  });

  it.each(['keyboard', 'touch', 'gamepad', 'unknown'] as const)(
    'shares the %s slot between verified local uploads and hosted rounds, preserving another input best', async (controlType) => {
      const { room, round, store, leaderboard } = scenario({ matchMode: 'solo', playerCount: 1 });
      try {
        const match = new Match(round.config);
        const frames: MatchReplayFrame[] = [];
        for (let tick = 1; tick <= 60; tick++) {
          if (tick % 15 === 0) {
            const actions: MatchReplayFrame['actions'] = ['hardDrop'];
            frames.push({ tick, playerId: 'p1', actions });
            match.enqueue('p1', actions);
          }
          match.step();
        }
        const claim = match.snapshot().boards[0]!.stats;
        expect(claim.score).toBeGreaterThan(0);
        const key = { gameMode: 'marathon' as const, scope: 'solo' as const };
        const otherControl = controlType === 'keyboard' ? 'touch' : 'keyboard';
        const other = {
          playerId: hostAccountId, playerCount: 1, name: 'AlexM', country: 'FR',
          controlType: otherControl, blockGeometry: 'planar', source: 'local', score: claim.score + 100,
          lines: 40, level: 1, elapsedTicks: 600, piecesPlaced: 100, createdAt: 1, replayHash: 'other',
        } as const;
        await store.put(key, other);
        const local = {
          rulesVersion: SCORE_RULES_VERSION,
          playerId: hostAccountId, name: 'AlexM', gameMode: 'marathon' as const, controlType,
          seed: round.config.seed, softDropMultiplier: 20, claim, frames, totalTicks: 60,
        };
        expect(await leaderboard.submit(local, 'FR')).toEqual({ accepted: true, rank: 2 });
        const snapshot = structuredClone(round.snapshot);
        snapshot.boards[0]!.stats.score = claim.score + 1;
        const hosted = { ...round, snapshot, controlType };
        expect(await recordOnlineResults(leaderboard, hosted, () => 2000)).toEqual({ accepted: true, rank: 2 });
        const saved = await store.top(key);
        expect(saved).toEqual([other, expect.objectContaining({
          playerId: hostAccountId, controlType, source: 'online', score: claim.score + 1,
        })]);
        expect(await leaderboard.submit(local, 'FR')).toEqual({ accepted: false, rank: null, reason: 'notBetter' });
        const put = vi.spyOn(store, 'put');
        expect(await recordOnlineResults(leaderboard, { ...hosted, controlType: otherControl }, () => 3000))
          .toEqual({ accepted: true, rank: 2 });
        expect(put).not.toHaveBeenCalled();
        expect(await store.top(key)).toEqual(saved);
        expect((await leaderboard.page(key, hostAccountId)).entries.map((row) => row.isMine)).toEqual([true, true]);
      } finally {
        room.dispose();
      }
    },
  );

  it.each([null, 'mouse', 'controller', '', 0, false, {}, ['keyboard']])(
    'rejects malformed completed-round attribution %j without retrying or writing', async (controlType) => {
      const { room, round, store, leaderboard } = scenario();
      try {
        const top = vi.spyOn(store, 'top');
        const put = vi.spyOn(store, 'put');
        const sendScoreStatus = vi.fn();
        const wait = vi.fn();
        const result = { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID' };
        expect(await recordOnlineResults(leaderboard, { ...round, controlType: controlType as never, sendScoreStatus },
          () => 1000, { wait })).toEqual(result);
        expect(sendScoreStatus).toHaveBeenCalledExactlyOnceWith({ state: 'result', result });
        expect(top).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        expect(wait).not.toHaveBeenCalled();
      } finally {
        room.dispose();
      }
    },
  );

  it.each((['coop', 'teamWar'] as const).flatMap((matchMode) => (['marathon', 'cosmic', 'architect'] as const).map((gameMode) => ({ matchMode, gameMode }))))(
    'rejects an assisted $gameMode $matchMode round even though its starting roster was all human', async ({ matchMode, gameMode }) => {
    const { round, store, leaderboard } = scenario({ gameMode, matchMode, playerCount: matchMode === 'teamWar' ? 4 : 2 });
    const put = vi.spyOn(store, 'put');
    const top = vi.spyOn(store, 'top');
    const sendScoreStatus = vi.fn();
    expect(await recordOnlineResults(leaderboard, { ...round, botAssisted: true, sendScoreStatus }, () => 1000))
      .toEqual({ accepted: false, rank: null, reason: 'ineligible' });
    expect(put).not.toHaveBeenCalled();
    expect(top).not.toHaveBeenCalled();
    expect(sendScoreStatus).toHaveBeenCalledExactlyOnceWith({
      state: 'result', result: { accepted: false, rank: null, reason: 'ineligible' },
    });
  });

  it.each(['solo', 'coop', 'versus', 'versusWar', 'teamWar'] as const)(
    'never stores or publishes hosted Chill %s scores', async (matchMode) => {
      const { round, store, leaderboard } = scenario({ gameMode: 'chill', matchMode,
        playerCount: matchMode === 'solo' ? 1 : matchMode === 'teamWar' ? 4 : 2 });
      const top = vi.spyOn(store, 'top');
      const put = vi.spyOn(store, 'put');
      const sendScoreStatus = vi.fn();
      expect(await recordOnlineResults(leaderboard, { ...round, sendScoreStatus }, () => 1000)).toBeUndefined();
      expect(top).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect(sendScoreStatus).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])('keeps guest-host rounds unranked even with a signed-in teammate: %s', async (signedTeammate) => {
    const { round, store, leaderboard } = scenario({
      guestHost: true,
      beforeFinish: room => {
        if (signedTeammate) Object.assign(room.member('p2')!, {
          clientId: googleOwnerId('teammate'), accountSessionId: 'teammate-session-123', leaderboardName: 'JamieS',
        });
      },
    });
    const top = vi.spyOn(store, 'top');
    const put = vi.spyOn(store, 'put');
    expect(round.scoreOwner).toBeNull();
    expect(await recordOnlineResults(leaderboard, round, () => 1_000)).toBeUndefined();
    expect(top).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('uses the account name with guest teammates and never exposes private membership fields', async () => {
    const { room, owner, round, store, leaderboard } = scenario();
    expect(room.member('p2')?.accountSessionId).toBeUndefined();
    expect(owner.name).toBe('Host');
    expect(round.scoreOwner).toMatchObject({ playerId: hostAccountId, name: 'AlexM' });
    const publicState = JSON.stringify(room.state());
    expect(publicState).not.toContain('leaderboardName');
    expect(publicState).not.toContain('accountSessionId');
    expect(publicState).not.toContain(hostAccountId);
    owner.leaderboardName = 'ChangedN';
    expect(await recordOnlineResults(leaderboard, round, () => 1_000)).toMatchObject({ accepted: true });
    expect((await store.top({ gameMode: 'marathon', scope: 'coopStandard' }))[0].name).toBe('AlexM');
  });

  it('saves a real mixed-rotation co-op round exactly once', async () => {
    const { round, store, leaderboard } = scenario({
      rotationModes: ['stable', 'srs'],
      play: (match) => {
        for (let tick = 0; tick < 100 && !match.finished; tick++) {
          for (const player of match.players) match.enqueue(player.id, ['rotateCcw', 'hardDrop']);
          match.advance();
        }
      },
    });
    expect(round.config.boards[0].players.map((player) => player.config?.rotationMode)).toEqual(['stable', 'srs']);
    const put = vi.spyOn(store, 'put');
    expect(await recordOnlineResults(leaderboard, round, () => 1_000)).toMatchObject({ accepted: true });
    expect(await recordOnlineResults(leaderboard, round, () => 2_000)).toMatchObject({ accepted: true });
    expect(put).toHaveBeenCalledTimes(1);
    expect((await store.top({ gameMode: 'marathon', scope: 'coopStandard' }))[0].score).toBe(round.snapshot.boards[0].stats.score);
  });

  it.each([
    { playerCount: 1, extended: false, scope: 'solo' },
    { playerCount: 2, extended: false, scope: 'coopStandard' },
    { playerCount: 2, extended: true, scope: 'coopWide' },
  ] as const)('persists a real finished Blitz $scope round (extended=$extended)', async ({ playerCount, extended, scope }) => {
    const { round, snapshot, store, leaderboard } = scenario({
      gameMode: 'blitz', playerCount, extended,
      beforeFinish: (room, matchId) => {
        expect(room.enqueue('p1', ['hardDrop'], matchId, ['touch'])).toBe(true);
      },
      play: (match) => {
        for (let tick = 1; tick <= 100 && !match.finished; tick++) {
          for (const player of match.players) match.enqueue(player.id, ['hardDrop']);
          match.advance();
        }
      },
    });
    const stats = snapshot.boards[0].stats;
    expect(stats.score).toBeGreaterThan(0);
    expect(round.controlType).toBe('touch');
    expect(await recordOnlineResults(leaderboard, round, () => 1_000))
      .toEqual({ accepted: true, rank: 1 });
    expect(await store.top({ gameMode: 'blitz', scope })).toEqual([
      expect.objectContaining({
        playerId: hostAccountId, name: 'AlexM', country: 'FR', playerCount, controlType: 'touch',
        score: stats.score, lines: stats.lines, elapsedTicks: stats.elapsedTicks,
        level: stats.level, piecesPlaced: stats.piecesPlaced,
      }),
    ]);
    expect(await store.top({ gameMode: 'blitz', scope: scope === 'solo' ? 'coopStandard' : 'solo' })).toEqual([]);
    expect(await store.top({ gameMode: 'ultra', scope })).toEqual([]);
    const put = vi.spyOn(store, 'put');
    expect(await recordOnlineResults(leaderboard, round, () => 2_000))
      .toEqual({ accepted: true, rank: 1 });
    expect(put).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'persists real co-op totals with credit only for the undescended pilot (extended=%s)',
    async (extended) => {
      const { round, snapshot, store, leaderboard } = scenario({
        extended,
        play: (match) => {
          match.enqueue('p1', ['hold', 'hardDrop']);
          match.enqueue('p2', ['moveDown', 'hardDrop']);
          const opening = match.advance().snapshot.boards[0]!;
          expect(opening.stats.score).toBe(73);
          expect(opening.pilots.map((pilot) => pilot.stats.score)).toEqual([38, 35]);
          while (!match.finished && match.snapshot().tick < 100) {
            match.enqueue('p1', ['hardDrop']);
            match.enqueue('p2', ['hardDrop']);
            match.advance();
          }
        },
      });
      const stats = snapshot.boards[0]!.stats;
      expect(snapshot.boards[0]!.pilots.reduce((sum, pilot) => sum + pilot.stats.score, 0)).toBe(stats.score);
      expect(await recordOnlineResults(leaderboard, round, () => 1_000))
        .toMatchObject({ accepted: true });
      expect((await store.top({ gameMode: 'marathon', scope: extended ? 'coopWide' : 'coopStandard' }))[0]).toMatchObject({
        score: stats.score, lines: stats.lines, piecesPlaced: stats.piecesPlaced, playerCount: 2,
      });
    },
  );

  it.each(['keyboard', 'touch', 'gamepad', 'unknown'] as const)('persists team control attribution: %s', async (controlType) => {
    const { round, store, leaderboard } = scenario({
      beforeFinish: (room, matchId) => {
        expect(room.enqueue('p1', ['moveLeft'], matchId, ['keyboard'])).toBe(true);
        expect(room.enqueue('p2', ['moveDown', 'hardDrop'], matchId, [controlType, controlType])).toBe(true);
      },
    });
    expect(round.controlType).toBe(controlType);
    await recordOnlineResults(leaderboard, round, () => 1_000);
    expect((await store.top({ gameMode: 'marathon', scope: 'coopStandard' }))[0]).toMatchObject({
      playerId: hostAccountId, playerCount: 2, controlType,
    });
  });

  it('persists unknown for completed rounds without available attribution', async () => {
    const { round, store, leaderboard } = scenario();
    const { controlType: _controlType, ...unattributed } = round;
    await recordOnlineResults(leaderboard, unattributed, () => 1_000);
    expect((await store.top({ gameMode: 'marathon', scope: 'coopStandard' }))[0].controlType).toBe('unknown');
  });

  it('acknowledges only the original owner without exposing identity', async () => {
    const { room, owner, round, leaderboard } = scenario();
    const received = vi.fn();
    const other = vi.fn();
    owner.send = received;
    room.member('p2')!.send = other;
    expect(await recordOnlineResults(leaderboard, round, () => 1_000)).toMatchObject({ accepted: true });
    expect(received.mock.calls.map(([message]) => message.status.state)).toEqual(['submitting', 'result']);
    expect(other).not.toHaveBeenCalled();
    expect(JSON.stringify(received.mock.calls)).not.toContain(hostAccountId);
    expect(JSON.stringify(received.mock.calls)).not.toContain('replayHash');
  });

  it('reports database uncertainty without blocking the retained results', async () => {
    const { room, owner, snapshot, round, leaderboard, store } = scenario();
    const received = vi.fn();
    owner.send = received;
    const put = vi.spyOn(store, 'put').mockRejectedValue(new Error('offline'));
    const wait = vi.fn(async (_milliseconds: number) => {});
    const diagnose = vi.fn();
    await expect(recordOnlineResults(leaderboard, round, () => 1_000, { wait, diagnose, random: () => 0 }))
      .rejects.toMatchObject({ stage: 'write' });
    expect(put).toHaveBeenCalledTimes(4);
    expect(wait.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([5_000, 10_000, 20_000]);
    expect(diagnose).toHaveBeenCalledTimes(4);
    expect(received).toHaveBeenLastCalledWith({
      type: 'scoreStatus', matchId: snapshot.matchId,
      status: { state: 'unknown', code: 'SCORE_STORE_UNAVAILABLE', attempt: 4 },
    });
    expect(room.state()).toMatchObject({ phase: 'results', started: false, roundId: snapshot.matchId });
  });

  it.each(['marathon', 'sprint', 'ultra', 'blitz'] as const)('records one shared %s result for every human team size', async (gameMode) => {
    for (const playerCount of [2, 3, 4, 5]) {
      for (const extended of [false, true]) {
        const { round, store, leaderboard } = scenario({ gameMode, playerCount, extended });
        await recordOnlineResults(leaderboard, round, () => 1_000);
        expect(await store.top({ gameMode, scope: extended ? 'coopWide' : 'coopStandard' })).toEqual([expect.objectContaining({
          playerId: hostAccountId, name: 'AlexM', country: 'FR', playerCount,
          score: 500, lines: 40, elapsedTicks: 600, piecesPlaced: 100, controlType: 'unknown',
        })]);
        expect(await store.top({ gameMode, scope: 'solo' })).toEqual([]);
      }
    }
  });

  it.each(['marathon', 'sprint', 'ultra', 'blitz'] as const)('puts a one-person online %s run on the solo board', async (gameMode) => {
    const { round, store, leaderboard } = scenario({ playerCount: 1, gameMode });
    await recordOnlineResults(leaderboard, round, () => 1_000);
    expect((await store.top({ gameMode, scope: 'solo' }))[0].playerCount).toBe(1);
    expect(await store.top({ gameMode, scope: 'coopStandard' })).toEqual([]);
    expect(await store.top({ gameMode, scope: 'coopWide' })).toEqual([]);
  });

  it.each(['marathon', 'blitz', 'architect'] as const)('rejects bot-assisted %s matches before database work', async (gameMode) => {
    for (const options of [
      { matchMode: 'versus' as const, bot: true }, { matchMode: 'versusWar' as const, bot: true },
      { bot: true },
    ]) {
      const { room, round, store, leaderboard } = scenario({ ...options, gameMode });
      const top = vi.spyOn(store, 'top');
      const put = vi.spyOn(store, 'put');
      if ('bot' in options) room.remove('p3');
      await recordOnlineResults(leaderboard, round, () => 1_000);
      expect(top).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
    }
  });

  it.each(([
    { matchMode: 'versus', playerCount: 3, powers: false, scope: 'versus' },
    { matchMode: 'versusWar', playerCount: 3, powers: false, scope: 'war' },
    { matchMode: 'versusWar', playerCount: 3, powers: true, scope: 'powers' },
    { matchMode: 'teamWar', playerCount: 4, powers: false, scope: 'teamWar' },
  ] as const).flatMap((options) => (['marathon', 'architect'] as const).map((gameMode) => ({ ...options, gameMode }))))(
    'saves the original $gameMode host board for $scope, not an opponent or a later host', async (options) => {
    const { round, room, owner, leaderboard, store } = scenario({ ...options,
      ...(options.matchMode === 'teamWar' ? { teamOrder: [2, 3, 0, 1] } : {}),
      beforeFinish: (room, matchId) => {
        room.enqueue('p1', ['hardDrop'], matchId, ['touch']);
        room.enqueue('p2', ['moveLeft', 'hardDrop'], matchId, ['gamepad', 'gamepad']);
        room.enqueue('p3', ['moveLeft', 'rotateCw', 'hardDrop'], matchId, ['keyboard', 'keyboard', 'keyboard']);
      },
    });
    expect(scoreScopeFor(round.config)).toBe(options.scope);
    expect(round.scorePlayerId).toBe('p1');
    expect(round.controlType).toBe(options.matchMode === 'teamWar' ? 'gamepad' : 'touch');
    if (options.matchMode === 'teamWar') expect(round.snapshot.boards[1].stats.score).toBe(500);
    room.remove(owner.id);
    expect(room.state().players.some((player) => player.host && player.id !== 'p1')).toBe(true);
    expect(await recordOnlineResults(leaderboard, round, () => 1000)).toEqual({ accepted: true, rank: 1 });
    expect(await store.top({ gameMode: options.gameMode, scope: options.scope })).toEqual([expect.objectContaining({
      score: 500, playerId: hostAccountId, playerCount: options.playerCount,
      controlType: options.matchMode === 'teamWar' ? 'gamepad' : 'touch',
    })]);
    expect(await store.top({ gameMode: options.gameMode, scope: 'coopStandard' })).toEqual([]);
    const { scorePlayerId: _scorePlayerId, ...withoutOwnerSeat } = round;
    const put = vi.spyOn(store, 'put');
    expect(await recordOnlineResults(leaderboard, withoutOwnerSeat, () => 1001)).toBeUndefined();
    expect(put).not.toHaveBeenCalled();
    room.dispose();
  });

  it.each(['marathon', 'blitz'] as const)('keeps the original %s host and starting count after departures or host transfer', async (gameMode) => {
    const { room, owner, round, store, leaderboard } = scenario({ playerCount: 3, gameMode });
    room.disconnect('p2');
    owner.name = 'Changed later';
    owner.clientId = 'changed-private-id';
    room.remove(owner.id);
    expect(room.member('p3')?.host).toBe(true);
    await recordOnlineResults(leaderboard, round, () => 1_000);
    expect((await store.top({ gameMode, scope: 'coopStandard' }))[0]).toMatchObject({
      playerId: hostAccountId, name: 'AlexM', playerCount: 3,
    });
    expect(JSON.stringify(room.state())).not.toContain(hostAccountId);
    expect(JSON.stringify(room.runningMatch())).not.toContain(hostAccountId);
  });

  it('does not invent an owner or record unfinished and unrelated snapshots', async () => {
    for (const invalid of ['identity', 'unfinished', 'match'] as const) {
      const { round, snapshot, store, leaderboard } = scenario({ identity: invalid !== 'identity' });
      if (invalid === 'unfinished') snapshot.finished = false;
      if (invalid === 'match') snapshot.matchId = 'another-match';
      const put = vi.spyOn(store, 'put');
      await recordOnlineResults(leaderboard, { ...round, snapshot }, () => 1_000);
      expect(put).not.toHaveBeenCalled();
    }
  });

  it('recovers after a temporary write failure and confirms a lost acknowledgement', async () => {
    for (const committed of [false, true]) {
      const { round, snapshot, store, leaderboard, owner } = scenario();
      const originalPut = store.put.bind(store);
      const put = vi.spyOn(store, 'put').mockImplementationOnce(async (board, entry) => {
        if (committed) await originalPut(board, entry);
        throw new Error('lost response');
      });
      const received = vi.fn();
      owner.send = received;
      const options = { wait: vi.fn(async (_milliseconds: number) => {}), random: () => 0, diagnose: vi.fn() };
      expect(await recordOnlineResults(leaderboard, round, () => 1_000, options)).toEqual({ accepted: true, rank: 1 });
      expect(put).toHaveBeenCalledTimes(committed ? 1 : 2);
      expect(options.wait).toHaveBeenCalledWith(5_000);
      expect(received).toHaveBeenLastCalledWith({
        type: 'scoreStatus', matchId: snapshot.matchId,
        status: { state: 'result', result: { accepted: true, rank: 1 }, attempt: 2 },
      });
      expect(JSON.stringify(options.diagnose.mock.calls)).not.toContain(hostAccountId);
      expect((await store.top({ gameMode: 'marathon', scope: 'coopStandard' }))[0].createdAt).toBe(1_000);
    }
  });

  it('freezes the original match and score while a new match starts during backoff', async () => {
    const { room, round, snapshot, store, leaderboard, owner } = scenario({
      beforeFinish: (room, matchId) => {
        room.enqueue('p2', ['moveDown', 'hardDrop'], matchId, ['touch', 'touch']);
      },
    });
    vi.spyOn(store, 'put').mockRejectedValueOnce(new Error('unavailable'));
    const record = vi.spyOn(leaderboard, 'record');
    const received = vi.fn();
    owner.send = received;
    const wait = async () => {
      snapshot.boards[0].stats.score = 999_999;
      owner.name = 'Changed';
      owner.clientId = 'another-owner';
      expect(room.returnToLobby(owner.id, snapshot.matchId)).toBe(true);
      readyPlayers(room);
      expect(room.start(owner.id, idleHost(), room.buildConfig(), room.lobbyRevision)).toBe(true);
      expect(room.enqueue(owner.id, ['hardDrop'], room.roundId!, ['gamepad'])).toBe(true);
      expect(room.roundId).not.toBe(snapshot.matchId);
      received.mockClear();
    };
    expect(await recordOnlineResults(leaderboard, round, () => 1_000, { wait, diagnose: vi.fn() }))
      .toEqual({ accepted: true, rank: 1 });
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[0]).toEqual(record.mock.calls[1]);
    expect((await store.top({ gameMode: 'marathon', scope: 'coopStandard' }))[0]).toMatchObject({
      playerId: hostAccountId, name: 'AlexM', score: 500, createdAt: 1_000, controlType: 'touch',
    });
    expect(received).not.toHaveBeenCalled();
    room.dispose();
  });

  it('can begin an old result save after a new owner and mode have already started', async () => {
    const { room, round, owner, store, leaderboard } = scenario();
    expect(room.phase).toBe('results');
    room.remove(owner.id);
    const nextOwner = room.state().players.find((player) => player.host)!;
    expect(nextOwner).toMatchObject({ id: 'p2', name: 'Guest 1', host: true });
    expect(room.returnToLobby(nextOwner.id, round.config.matchId)).toBe(true);
    expect(room.configure(nextOwner.id, {
      matchMode: 'solo', gameMode: 'ultra', extended: false, powers: false,
    }, room.lobbyRevision)).toBe(true);
    readyPlayers(room);
    expect(room.start(nextOwner.id, idleHost(), room.buildConfig(), room.lobbyRevision)).toBe(true);
    const recipient = vi.fn();
    room.member('p1')!.send = recipient;
    await recordOnlineResults(leaderboard, round, () => 1_000);
    expect(await store.top({ gameMode: 'marathon', scope: 'coopStandard' })).toEqual([
      expect.objectContaining({ playerId: hostAccountId, name: 'AlexM', playerCount: 2 }),
    ]);
    expect(await store.top({ gameMode: 'ultra', scope: 'solo' })).toEqual([]);
    expect(recipient).not.toHaveBeenCalled();
    room.dispose();
  });
});
