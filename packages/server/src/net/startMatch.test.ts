import { describe, expect, it, onTestFinished } from 'vitest';
import type { InputAction } from '@neonfall/core/engine/actions';
import {
  matchFingerprint,
  playMatchReplay,
  type MatchReplayFrame,
  type MatchSnapshot,
} from '@neonfall/core/game';
import type { Clock } from '@neonfall/core/host';
import { isLeaderboardReplay, leaderboardMatchReplay, scoreScopeFor, SNAPSHOT_EVERY_TICKS, type ServerMessage } from '@neonfall/core/net';
import { SNAPSHOT_DELTA_PROTOCOL } from '@neonfall/core/net/protocol';
import { SnapshotFollower, SNAPSHOT_KEYFRAME_EVERY } from '@neonfall/core/net/snapshotDelta';
import { Room, type CompletedRoomRound } from '../rooms/Room';
import { googleOwnerId } from '../auth/session';
import { Leaderboard } from '../scores/Leaderboard';
import { MemoryScoreStore } from '../scores/store/ScoreStore';
import { VerificationQueue } from '../scores/verify';
import { recordOnlineResults } from '../scores/online';
import { botRunner, readyPlayers, snapshotRebuilder } from '../rooms/testHelpers';
import { restoreRoomRuntime, startMatch } from './startMatch';
import { captureLogs } from '../log';

function manualClock(): Clock & { tick: (times: number) => void } {
  let onTick: (() => void) | null = null;
  return {
    get running() {
      return onTick !== null;
    },
    start(handler) {
      onTick = handler;
    },
    stop() {
      onTick = null;
    },
    tick(times) {
      for (let i = 0; i < times; i++) onTick?.();
    },
  };
}

function roomWith(playerCount: number, now: () => number = () => 0) {
  let counter = 0;
  // Only the first seat is recorded: a broadcast reaches every member, so counting all
  // of them would just multiply by the player count.
  const received: ServerMessage[] = [];
  const raw: ServerMessage[] = [];
  const rebuild = snapshotRebuilder();
  const room = new Room({
    code: 'ABC23',
    randomInt: () => 987_654,
    token: () => `token-${counter++}`,
    now,
  });

  // The first seat's page also runs the room's CPU seats, as the host's browser does.
  const runner = botRunner((reply) => {
    if (reply.type === 'botPlan') room.acceptBotPlan('p1', reply.matchId, reply.playerId, reply.plan);
  });
  for (let i = 0; i < playerCount; i++) {
    const first = i === 0;
    room.join(`P${i + 1}`, (message) => {
      if (first) {
        raw.push(message);
        const rebuilt = rebuild(message);
        if (rebuilt) received.push(rebuilt);
        runner.receive(message);
      }
    });
  }
  room.setBotRunner('p1', true);

  readyPlayers(room);
  return { room, received, raw };
}

describe('the server runs the match', () => {
  it.each([
    { matchMode: 'coop', playerCount: 2, extended: false, powers: false },
    { matchMode: 'coop', playerCount: 2, extended: true, powers: false },
    { matchMode: 'versus', playerCount: 2, extended: false, powers: false },
    { matchMode: 'versusWar', playerCount: 2, extended: false, powers: false },
    { matchMode: 'versusWar', playerCount: 2, extended: false, powers: true },
    { matchMode: 'teamWar', playerCount: 4, extended: false, powers: false },
  ] as const)('round-trips real-time $matchMode checkpoints (wide=$extended, powers=$powers)', (settings) => {
    let now = 1000;
    const { room } = roomWith(settings.playerCount, () => now);
    expect(room.configure('p1', { ...settings, gameMode: 'marathon' }, room.lobbyRevision)).toBe(true);
    readyPlayers(room);
    const sourceClock = manualClock();
    expect(startMatch(room, 'p1', room.lobbyRevision, sourceClock)).toBe(true);
    sourceClock.tick(2);
    const matchId = room.roundId!;
    const checkpoint = JSON.parse(JSON.stringify(room.freezeForHandoff()));
    const expected = room.matchSnapshot!;
    const restored = Room.restore(checkpoint, {
      code: room.code, randomInt: () => 9, token: () => 'recovered-token', now: () => now,
    });
    const restoredClock = manualClock();
    restoreRoomRuntime(restored, checkpoint, restoredClock);
    expect(restoredClock.running).toBe(false);
    expect(restored.matchSnapshot?.matchMode).toBe(settings.matchMode);
    expect(restored.matchSnapshot?.boards.map((board) => Array.from(board.cells)))
      .toEqual(expected.boards.map((board) => Array.from(board.cells)));

    for (const player of checkpoint.round.participants) {
      const member = restored.member(player.playerId)!;
      expect(restored.resume(member, () => {}, false, member.protocolVersion, {
        resumeToken: member.resumeToken, resumeMatchId: matchId, resumeGeneration: member.resumeGeneration ?? 0,
      }, null)).toBe(true);
    }
    restored.resumeAfterHandoff();
    expect(restoredClock.running).toBe(true);
    restoredClock.tick(1);
    expect(restored.matchSnapshot?.tick).toBe(expected.tick + 1);
    restored.dispose();
    room.dispose();
    now += 1;
  });

  it.each(['architect', 'chill', 'cosmic'] as const)('round-trips %s mode-owned state', (gameMode) => {
    let now = 1000;
    const { room } = roomWith(2, () => now);
    expect(room.configure('p1', { matchMode: 'versus', gameMode, extended: false, powers: false }, room.lobbyRevision)).toBe(true);
    readyPlayers(room);
    const sourceClock = manualClock();
    expect(startMatch(room, 'p1', room.lobbyRevision, sourceClock)).toBe(true);
    sourceClock.tick(2);
    const checkpoint = JSON.parse(JSON.stringify(room.freezeForHandoff()));
    const restored = Room.restore(checkpoint, {
      code: room.code, randomInt: () => 9, token: () => 'recovered-token', now: () => now,
    });
    const restoredClock = manualClock();
    restoreRoomRuntime(restored, checkpoint, restoredClock);
    const original = room.matchSnapshot!;
    for (const player of checkpoint.round.participants) {
      const member = restored.member(player.playerId)!;
      expect(restored.resume(member, () => {}, false, member.protocolVersion, {
        resumeToken: member.resumeToken, resumeMatchId: checkpoint.round.config.matchId,
        resumeGeneration: member.resumeGeneration ?? 0,
      }, null)).toBe(true);
    }
    expect(restored.matchSnapshot).toMatchObject({ gameMode, tick: original.tick });
    expect(restored.matchSnapshot?.boards).toEqual(original.boards);
    restored.resumeAfterHandoff();
    restoredClock.tick(1);
    expect(restored.matchSnapshot?.tick).toBe(original.tick + 1);
    restored.dispose();
    room.dispose();
    now += 1;
  });

  it.each([
    { matchMode: 'coop', extended: false, powers: false },
    { matchMode: 'coop', extended: true, powers: false },
    { matchMode: 'versus', extended: false, powers: false },
    { matchMode: 'versusWar', extended: false, powers: false },
    { matchMode: 'versusWar', extended: false, powers: true },
    { matchMode: 'teamWar', extended: false, powers: false },
  ] as const)('plays Architect CPU $matchMode rooms (wide=$extended, powers=$powers) without starting score recording', (settings) => {
    const { room } = roomWith(settings.matchMode === 'teamWar' ? 3 : 2);
    const clock = manualClock();
    try {
      Object.assign(room.member('p1')!, { clientId: googleOwnerId('cpu-host'), accountSessionId: 'host-session-123456', leaderboardName: 'AlexM' });
      expect(room.configure('p1', { ...settings, gameMode: 'architect' }, room.lobbyRevision)).toBe(true);
      expect(room.addBot('p1', { kind: 'heuristic', difficulty: 'normal' }, room.lobbyRevision)).toBe(true);
      readyPlayers(room);
      expect(startMatch(room, 'p1', room.lobbyRevision, clock)).toBe(true);
      expect(room.recordMaxTicks).toBeUndefined();
      expect(scoreScopeFor(room.matchConfig!)).toBeNull();
      expect(room.matchConfig!.boards.flatMap((board) => board.players).filter((player) => player.bot)).toHaveLength(1);
      clock.tick(3);
      expect(room.matchSnapshot).toMatchObject({ tick: 3, gameMode: 'architect', finished: false });
      expect(room.state().leaderboardEligibility).toEqual({ state: 'unranked', reason: 'configuration' });
    } finally {
      room.dispose();
    }
    expect(clock.running).toBe(false);
  });

  it.each(([
    { matchMode: 'solo', playerCount: 1, extended: false, powers: false },
    { matchMode: 'coop', playerCount: 2, extended: false, powers: false },
    { matchMode: 'coop', playerCount: 4, extended: true, powers: false },
    { matchMode: 'versus', playerCount: 2, extended: false, powers: false },
    { matchMode: 'versusWar', playerCount: 3, extended: false, powers: false },
    { matchMode: 'versusWar', playerCount: 3, extended: false, powers: true },
    { matchMode: 'teamWar', playerCount: 4, extended: false, powers: false },
  ] as const).flatMap((options) => (['marathon', 'architect'] as const).map((gameMode) => ({ ...options, gameMode }))))(
    'captures a complete hosted $gameMode $matchMode recording (players=$playerCount, wide=$extended, powers=$powers)', async ({ playerCount, matchMode, extended, powers, gameMode }) => {
    const { room, received } = roomWith(playerCount);
    if (playerCount === 1) room.join('Watcher', () => {}, true);
    const ownerId = googleOwnerId('replay-host');
    Object.assign(room.member('p1')!, { clientId: ownerId, accountSessionId: 'host-session-123456', leaderboardName: 'AlexM' });
    if (playerCount > 1) room.member('p2')!.rotationMode = 'stable';
    room.configure('p1', { matchMode, gameMode, extended, powers,
      ...(matchMode === 'teamWar' ? { teamOrder: [2, 3, 0, 1] } : {}),
    }, room.lobbyRevision);
    readyPlayers(room);
    const clock = manualClock();
    const completed: CompletedRoomRound[] = [];
    expect(startMatch(room, 'p1', room.lobbyRevision, clock, (round) => completed.push(round))).toBe(true);
    expect(room.recordMaxTicks).toBe(216000);
    const config = room.matchConfig!;
    const scope = scoreScopeFor(config)!;
    for (let tick = 0; room.phase === 'playing' && tick < 1000; tick++) {
      for (const player of config.boards.flatMap((board) => board.players)) room.enqueue(player.id, ['rotateCw', 'hardDrop'], config.matchId);
      clock.tick(1);
    }
    expect(completed).toHaveLength(1);
    const round = completed[0];
    expect(round.replay?.totalTicks).toBe(round.snapshot.tick);
    expect(Object.isFrozen(round.replay!.frames)).toBe(true);
    expect(playMatchReplay(round.replay!).snapshot()).toEqual(round.snapshot);
    expect(received.every((message) => message.type !== ('replay' as string))).toBe(true);
    expect(JSON.stringify(received)).not.toContain('replayData');
    expect(room.acceptReplay(config.matchId, round.replay!)).toBe(false);
    room.returnToLobby('p1', config.matchId);
    room.dispose();
    const leaderboard = new Leaderboard({ store: new MemoryScoreStore(), queue: new VerificationQueue(4),
      now: () => 1000, cacheMs: 0, budgetMs: 2000 });
    expect(await recordOnlineResults(leaderboard, round, () => 1000)).toEqual({ accepted: true, rank: 1 });
    const page = await leaderboard.page({ gameMode, scope });
    const replay = await leaderboard.replay({ gameMode, scope }, page.entries[0].replayId!);
    expect(isLeaderboardReplay(replay)).toBe(true);
    if (!replay || replay === 'changed') throw new Error('Missing hosted recording');
    const state = (snapshot: MatchSnapshot) => snapshot.boards.map(({ boardId, cells, pilots, stats, architect }) =>
      ({ boardId, cells, pilots, stats, architect }));
    expect(state(playMatchReplay(leaderboardMatchReplay(replay)).snapshot())).toEqual(state(round.snapshot));
    expect(replay.players.map((player) => player.rotationMode)).toEqual(playerCount === 1 ? ['srs'] :
      Array.from({ length: playerCount }, (_, index) => index === 1 ? 'stable' : 'srs'));
    expect(JSON.stringify(replay)).not.toContain(ownerId);
    expect(JSON.stringify(replay)).not.toContain(config.matchId);
  });

  it.each((['marathon', 'architect'] as const).flatMap((gameMode) =>
    (['coop', 'teamWar'] as const).flatMap((matchMode) => [false, true].map((takeover) => ({ gameMode, matchMode, takeover })))))(
    'keeps $gameMode $matchMode grace-only recovery ranked but permanently discards an assisted recording (takeover=$takeover)', async ({ gameMode, matchMode, takeover }) => {
    const { room, received } = roomWith(matchMode === 'teamWar' ? 4 : 2);
    const returningId = matchMode === 'teamWar' ? 'p3' : 'p2';
    Object.assign(room.member('p1')!, { clientId: googleOwnerId('recovering-coop'), accountSessionId: 'host-session-123456', leaderboardName: 'AlexM' });
    room.member(returningId)!.rotationMode = 'stable';
    room.configure('p1', { matchMode, gameMode, extended: false, powers: false }, room.lobbyRevision);
    readyPlayers(room);
    const clock = manualClock();
    const completed: CompletedRoomRound[] = [];
    try {
      expect(startMatch(room, 'p1', room.lobbyRevision, clock, (round) => completed.push(round))).toBe(true);
      const config = structuredClone(room.matchConfig!);
      expect(room.recordMaxTicks).toBe(216000);
      clock.tick(3);
      room.enqueue('p1', ['hardDrop'], config.matchId);
      clock.tick(3);
      const returning = room.member(returningId)!;
      const returnedBoard = () => room.matchSnapshot!.boards.find((board) => board.players.some((player) => player.id === returningId))!;
      room.disconnect(returning.id, takeover ? 0 : 5000);
      room.checkDeadlines();
      if (takeover) {
        expect(room.recordMaxTicks).toBeUndefined();
        clock.tick(600);
        expect(returnedBoard().pilots.find((pilot) => pilot.playerId === returningId)!.stats.piecesPlaced).toBeGreaterThan(0);
      }
      expect(room.resume(returning, () => {})).toBe(true);
      expect(room.recordMaxTicks).toBe(takeover ? undefined : 216000);
      expect(room.matchConfig).toEqual(config);
      expect(returning.rotationMode).toBe('stable');
      for (let tick = 0; room.phase === 'playing' && tick < 1000; tick++) {
        for (const player of config.boards.flatMap((board) => board.players)) room.enqueue(player.id, ['rotateCw', 'hardDrop'], config.matchId);
        clock.tick(1);
      }
      expect(completed).toHaveLength(1);
      const round = completed[0];
      expect(round.botAssisted === true).toBe(takeover);
      expect(round.participants.every((player) => !player.bot)).toBe(true);
      const returnedPlayer = round.snapshot.boards.flatMap((board) => board.players).find((player) => player.id === returningId)!;
      expect(returnedPlayer.botAssisted === true).toBe(takeover);
      expect(returnedPlayer.substituteBot).toBeUndefined();
      expect(round.replay !== undefined).toBe(!takeover);
      const leaderboard = new Leaderboard({ store: new MemoryScoreStore(), queue: new VerificationQueue(4),
        now: () => 1000, cacheMs: 0, budgetMs: 2000 });
      expect(await recordOnlineResults(leaderboard, round, () => 1000)).toEqual(takeover
        ? { accepted: false, rank: null, reason: 'ineligible' } : { accepted: true, rank: 1 });
      const page = await leaderboard.page({ gameMode, scope: matchMode === 'teamWar' ? 'teamWar' : 'coopStandard' });
      expect(page.entries).toHaveLength(takeover ? 0 : 1);
      if (takeover) {
        expect(received.filter((message) => message.type === 'scoreStatus').map((message) => message.status))
          .toEqual([{ state: 'result', result: { accepted: false, rank: null, reason: 'ineligible' } }]);
      }
    } finally { room.dispose(); }
  });

  it('finishes and preserves an unassisted recording before a same-turn takeover deadline can run', async () => {
    let now = 0;
    const { room } = roomWith(2, () => now);
    Object.assign(room.member('p1')!, { clientId: googleOwnerId('deadline-coop'), accountSessionId: 'host-session-123456', leaderboardName: 'AlexM' });
    room.configure('p1', { matchMode: 'coop', gameMode: 'blitz', extended: false, powers: false }, room.lobbyRevision);
    readyPlayers(room);
    const clock = manualClock();
    const completed: CompletedRoomRound[] = [];
    try {
      expect(startMatch(room, 'p1', room.lobbyRevision, clock, (round) => completed.push(round))).toBe(true);
      room.disconnect('p2');
      room.enqueue('p1', ['hardDrop'], room.roundId!);
      clock.tick(3599);
      expect(room.matchSnapshot).toMatchObject({ tick: 3599, finished: false });
      now = 5000;
      room.setPing('p1', 10);
      clock.tick(1);
      expect(room.phase).toBe('results');
      room.checkDeadlines();
      expect(completed).toHaveLength(1);
      const round = completed[0];
      expect(round.snapshot).toMatchObject({ tick: 3600, finished: true });
      expect(round.botAssisted).toBeUndefined();
      expect(round.replay?.totalTicks).toBe(3600);
      expect(room.state().players.every((player) => !player.substituteBot)).toBe(true);
      const leaderboard = new Leaderboard({ store: new MemoryScoreStore(), queue: new VerificationQueue(4),
        now: () => 1000, cacheMs: 0, budgetMs: 2000 });
      expect(await recordOnlineResults(leaderboard, round, () => 1000)).toEqual({ accepted: true, rank: 1 });
    } finally { room.dispose(); }
  });

  it('resets lobby heartbeat age and supplies the opening snapshot before an immediate takeover', () => {
    let now = 0;
    const { room } = roomWith(2, () => now);
    room.configure('p1', { matchMode: 'coop', gameMode: 'marathon', extended: false, powers: false }, room.lobbyRevision);
    readyPlayers(room);
    const clock = manualClock();
    now = 60_000;
    try {
      expect(startMatch(room, 'p1', room.lobbyRevision, clock)).toBe(true);
      expect(room.matchSnapshot).toMatchObject({ tick: 0, finished: false });
      room.checkDeadlines();
      expect(room.state().players.every((player) => player.connected)).toBe(true);
      room.disconnect('p2', 0);
      room.checkDeadlines();
      expect(room.state().players.find((player) => player.id === 'p2'))
        .toMatchObject({ connected: false, substituteBot: { difficulty: 'normal' }, botAssisted: true });
      expect(room.matchSnapshot?.tick).toBe(0);
      clock.tick(1);
      expect(room.matchSnapshot?.boards[0].players.find((player) => player.id === 'p2')?.substituteBot)
        .toEqual({ difficulty: 'normal' });
    } finally { room.dispose(); }
  });

  it('announces the config it built, never one a client supplied', () => {
    const { room, received } = roomWith(2);
    const clock = manualClock();

    expect(startMatch(room, 'p1', room.lobbyRevision, clock)).toBe(true);
    expect(room.recordMaxTicks).toBeUndefined();

    const started = received.find((message) => message.type === 'started');
    expect(started?.type).toBe('started');
    if (started?.type !== 'started') throw new Error('no started message');

    expect(started.config.matchMode).toBe('versus');
    expect(started.config.boards).toHaveLength(2);
    expect(started.config.boards.flatMap((board) => board.players).map((p) => p.name)).toEqual([
      'P1',
      'P2',
    ]);
    room.dispose();
  });

  it('withholds the seed it plays on', () => {
    const { room, received } = roomWith(2);
    startMatch(room, 'p1', room.lobbyRevision, manualClock());

    const started = received.find((message) => message.type === 'started');
    if (started?.type !== 'started') throw new Error('no started message');

    // Holding the seed means rebuilding the bag and reading the whole match ahead.
    expect(started.config.seed).toBe(0);
    expect(room.matchConfig?.seed).toBe(987_654);
    room.dispose();
  });

  it('marks every seat as remote so a client must claim its own', () => {
    const { room, received } = roomWith(2);
    startMatch(room, 'p1', room.lobbyRevision, manualClock());

    const started = received.find((message) => message.type === 'started');
    if (started?.type !== 'started') throw new Error('no started message');

    const players = started.config.boards.flatMap((board) => board.players);
    expect(players.every((player) => player.local === false)).toBe(true);
    room.dispose();
  });

  it('broadcasts snapshots below the simulation rate', () => {
    const { room, received } = roomWith(2);
    const clock = manualClock();
    startMatch(room, 'p1', room.lobbyRevision, clock);

    expect(room.matchSnapshot?.tick).toBe(0);
    for (let tick = 1; tick <= 30; tick++) {
      clock.tick(1);
      expect(room.matchSnapshot?.tick).toBe(tick);
    }

    const snapshots = received.filter((message) => message.type === 'snapshot');
    // The opening tick-0 snapshot, then one every third tick.
    expect(snapshots).toHaveLength(1 + 30 / SNAPSHOT_EVERY_TICKS);
    room.dispose();
  });

  it('sends one full snapshot a second and deltas between, rebuilding every broadcast exactly', () => {
    const { room, raw } = roomWith(2);
    const clock = manualClock();
    startMatch(room, 'p1', room.lobbyRevision, clock);
    const sent: Array<{ type: string; tick: number }> = [];
    const follower = new SnapshotFollower();
    const opening = raw.find((entry) => entry.type === 'snapshot');
    if (opening?.type !== 'snapshot') throw new Error('no opening snapshot');
    follower.full(opening.snapshot);
    for (let broadcast = 0; broadcast < 2 * SNAPSHOT_KEYFRAME_EVERY + 1; broadcast++) {
      raw.length = 0;
      clock.tick(SNAPSHOT_EVERY_TICKS);
      const message = raw.find((entry) => entry.type === 'snapshot' || entry.type === 'snapshotDelta')!;
      const rebuilt = message.type === 'snapshot' ? follower.full(message.snapshot)
        : message.type === 'snapshotDelta' ? follower.delta(message.delta) : null;
      expect(rebuilt?.tick).toBe(room.matchSnapshot!.tick);
      expect(rebuilt!.boards.map((board) => [...board.cells])).toEqual(room.matchSnapshot!.boards.map((board) => [...board.cells]));
      expect(rebuilt!.boards.map((board) => board.pilots)).toEqual(room.matchSnapshot!.boards.map((board) => board.pilots));
      sent.push({ type: message.type, tick: rebuilt!.tick });
    }
    const fulls = sent.flatMap((entry, index) => entry.type === 'snapshot' ? [index] : []);
    expect(fulls).toEqual([SNAPSHOT_KEYFRAME_EVERY - 1, 2 * SNAPSHOT_KEYFRAME_EVERY - 1]);
    room.dispose();
  });

  it('sends a full snapshot after a catch-up and to members below the delta protocol', () => {
    const { room, raw } = roomWith(2);
    const older: ServerMessage[] = [];
    // Admission now refuses pre-delta pages, so the fallback is reached by lowering an admitted member.
    room.join('Older', (message) => older.push(message), true).protocolVersion = SNAPSHOT_DELTA_PROTOCOL - 1;
    readyPlayers(room);
    const clock = manualClock();
    expect(startMatch(room, 'p1', room.lobbyRevision, clock)).toBe(true);
    clock.tick(4 * SNAPSHOT_EVERY_TICKS);
    expect(raw.filter((message) => message.type === 'snapshotDelta').length).toBeGreaterThan(0);
    expect(older.some((message) => message.type === 'snapshotDelta')).toBe(false);
    expect(older.filter((message) => message.type === 'snapshot')).toHaveLength(5);
    raw.length = 0;
    room.catchUp(room.member('p2')!);
    clock.tick(SNAPSHOT_EVERY_TICKS);
    expect(raw.map((message) => message.type)).toContain('snapshot');
    expect(raw.map((message) => message.type)).not.toContain('snapshotDelta');
    room.dispose();
  });

  it('logs the bytes each round put on the wire, per recipient, and restarts the count every round', () => {
    const logs = captureLogs('info');
    onTestFinished(logs.restore);
    const sent = { fullSnapshots: 0, deltas: 0, snapshotBytes: 0, maxSnapshotBytes: 0, maxDeltaBytes: 0, bytesOut: 0 };
    const tally = (message: ServerMessage, encoded?: Buffer) => {
      const bytes = encoded!.byteLength;
      sent.bytesOut += bytes;
      if (message.type === 'snapshot') {
        sent.fullSnapshots++;
        sent.snapshotBytes += bytes;
        sent.maxSnapshotBytes = Math.max(sent.maxSnapshotBytes, bytes);
      } else if (message.type === 'snapshotDelta') {
        sent.deltas++;
        sent.snapshotBytes += bytes;
        sent.maxDeltaBytes = Math.max(sent.maxDeltaBytes, bytes);
      }
    };
    let tokens = 0;
    const room = new Room({ code: 'ABC23', randomInt: () => 987_654, token: () => `token-${tokens++}`, now: () => 0 });
    room.join('P1', tally);
    room.join('P2', tally);
    room.join('Older', tally, true).protocolVersion = SNAPSHOT_DELTA_PROTOCOL - 1;
    const finish = () => {
      const snapshot = structuredClone(room.matchSnapshot!);
      snapshot.finished = true;
      snapshot.outcome.finished = true;
      expect(room.finishRound(room.roundId!, snapshot)).not.toBeNull();
      return logs.records.filter((record) => record.event === 'gameFinished').at(-1)!.wire;
    };
    for (const round of [1, 2]) {
      readyPlayers(room);
      const clock = manualClock();
      Object.assign(sent, { fullSnapshots: 0, deltas: 0, snapshotBytes: 0, maxSnapshotBytes: 0, maxDeltaBytes: 0, bytesOut: 0 });
      expect(startMatch(room, 'p1', room.lobbyRevision, clock)).toBe(true);
      clock.tick((SNAPSHOT_KEYFRAME_EVERY + 5) * SNAPSHOT_EVERY_TICKS);
      expect(sent.deltas, `round ${round}`).toBeGreaterThan(0);
      expect(finish()).toEqual({ ...sent, maxRecipients: 3, restored: false });
      expect(room.returnToLobby('p1', room.roundId!)).toBe(true);
    }
    room.dispose();
  });

  it('keeps the events of the ticks it skipped', () => {
    const { room, received } = roomWith(2);
    const clock = manualClock();
    startMatch(room, 'p1', room.lobbyRevision, clock);
    clock.tick(60);

    const spawned = received
      .filter((message) => message.type === 'snapshot')
      .flatMap((message) => (message.type === 'snapshot' ? message.events : []))
      .flatMap((entry) => entry.events)
      .filter((event) => event.kind === 'spawn');

    expect(spawned.length).toBeGreaterThan(0);
    room.dispose();
  });

  it('restores the same replay recorder and continues recording post-handoff inputs', () => {
    let now = 1000;
    const { room } = roomWith(2, () => now);
    const owner = room.member('p1')!;
    Object.assign(owner, {
      clientId: googleOwnerId('handoff-owner'), accountSessionId: 'handoff-session-12345', leaderboardName: 'AlexM',
    });
    const sourceClock = manualClock();
    expect(startMatch(room, 'p1', room.lobbyRevision, sourceClock)).toBe(true);
    const matchId = room.roundId!;
    expect(room.recordMaxTicks).toBeDefined();
    expect(room.enqueue('p1', ['moveLeft'], matchId, ['touch'])).toBe(true);
    sourceClock.tick(4);

    const checkpoint = JSON.parse(JSON.stringify(room.freezeForHandoff()));
    const initialHosted = checkpoint.round.hosted;
    expect(initialHosted.recorder?.frames).toHaveLength(1);
    const restored = Room.restore(checkpoint, {
      code: room.code, randomInt: () => 5, token: () => 'fresh-token', now: () => now,
    });
    const restoredClock = manualClock();
    restoreRoomRuntime(restored, checkpoint, restoredClock);
    expect(restoredClock.running).toBe(false);
    const restoredOwner = restored.memberByToken(owner.resumeToken)!;
    const guest = room.member('p2')!;
    const account = {
      ownerId: owner.clientId!, sessionId: owner.accountSessionId!, expiresAt: now + 60_000,
      leaderboardName: owner.leaderboardName!,
    };
    for (const [member, principal] of [[restoredOwner, account], [restored.memberByToken(guest.resumeToken)!, null]] as const) {
      expect(restored.resume(member, () => {}, false, member.protocolVersion, {
        resumeToken: member.resumeToken, resumeMatchId: matchId, resumeGeneration: 0,
      }, principal)).toBe(true);
    }
    restored.resumeAfterHandoff();
    const exact = JSON.parse(JSON.stringify(restored.freezeForHandoff()));
    expect(exact.round.hosted.match).toEqual(initialHosted.match);
    expect(exact.round.hosted.bots).toEqual(initialHosted.bots);
    expect(exact.round.hosted.recorder).toEqual(initialHosted.recorder);
    expect(exact.round.scoreOwner).toEqual(checkpoint.round.scoreOwner);

    restored.resumeAfterHandoff();
    expect(restored.enqueue('p1', ['rotateCw'], matchId, ['gamepad'])).toBe(true);
    restoredClock.tick(1);
    now += 17;
    const continued = JSON.parse(JSON.stringify(restored.freezeForHandoff()));
    expect(continued.round.hosted.recorder.frames).toHaveLength(2);
    expect(continued.round.hosted.recorder.frames[1]).toMatchObject({ tick: 5, playerId: 'p1', actions: ['rotateCw'] });
    expect(continued.round.controlCounts).toMatchObject({ touch: 1, gamepad: 1 });
    restored.dispose();
    room.dispose();
  });

  it('preserves the static CPU planner state across a hosted handoff', () => {
    const now = 1000;
    const { room } = roomWith(2, () => now);
    expect(room.addBot('p1', { difficulty: 'normal' }, room.lobbyRevision)).toBe(true);
    readyPlayers(room);
    const sourceClock = manualClock();
    expect(startMatch(room, 'p1', room.lobbyRevision, sourceClock)).toBe(true);
    sourceClock.tick(6);
    const checkpoint: ReturnType<Room['freezeForHandoff']> = JSON.parse(JSON.stringify(room.freezeForHandoff()));
    if (!checkpoint.round?.hosted) throw new Error('Expected a checkpointed active round');
    expect(checkpoint.round.hosted.recorder).toBeNull();
    const initialBots = checkpoint.round.hosted.bots;
    const restored = Room.restore(checkpoint, {
      code: room.code, randomInt: () => 9, token: () => 'recovered-token', now: () => now,
    });
    expect(restored.member('p3')).toMatchObject({ connected: true, bot: { difficulty: 'normal' } });
    const restoredClock = manualClock();
    restoreRoomRuntime(restored, checkpoint, restoredClock);
    for (const player of checkpoint.round.participants.filter((participant) => !participant.bot)) {
      const member = restored.member(player.playerId)!;
      expect(restored.resume(member, () => {}, false, member.protocolVersion, {
        resumeToken: member.resumeToken, resumeMatchId: checkpoint.round.config.matchId,
        resumeGeneration: member.resumeGeneration ?? 0,
      }, null)).toBe(true);
    }
    restored.resumeAfterHandoff();
    const resumed = JSON.parse(JSON.stringify(restored.freezeForHandoff()));
    expect(resumed.round.hosted.bots).toEqual(initialBots);
    restored.dispose();
    room.dispose();
  });

  it('refuses a start from a player who is not the host', () => {
    const { room } = roomWith(2);
    expect(startMatch(room, 'p2', room.lobbyRevision, manualClock())).toBe(false);
  });
});

describe('server and client simulate identically', () => {
  it('reaches the same board state as a replay of the same inputs', () => {
    const { room, received } = roomWith(3);
    const clock = manualClock();
    startMatch(room, 'p1', room.lobbyRevision, clock);

    // The broadcast config has no seed, so the replay needs the room's own copy.
    const config = room.matchConfig;
    if (!config) throw new Error('no match config');

    // Scripted so the run is reproducible; the point is that both sides agree.
    const script: Array<[number, string, InputAction]> = [
      [5, 'p1', 'moveLeft'],
      [9, 'p2', 'rotateCw'],
      [14, 'p3', 'hardDrop'],
      [21, 'p1', 'hardDrop'],
      [30, 'p2', 'moveRight'],
      [44, 'p3', 'hold'],
      [57, 'p1', 'rotateCcw'],
    ];
    const frames: MatchReplayFrame[] = [];

    for (let tick = 1; tick <= 90; tick++) {
      for (const [at, playerId, action] of script) {
        if (at !== tick) continue;
        room.enqueue(playerId, [action], config.matchId);
        // The reducer applies queued input on the following tick.
        frames.push({ tick: tick + 1, playerId, actions: [action] });
      }
      clock.tick(1);
    }

    const snapshots = received.filter(
      (message): message is Extract<ServerMessage, { type: 'snapshot' }> =>
        message.type === 'snapshot',
    );
    const final = snapshots.at(-1)?.snapshot as MatchSnapshot;
    expect(final.tick).toBe(90);

    const replayed = playMatchReplay({
      version: 1,
      config,
      frames,
      totalTicks: 90,
    });

    expect(matchFingerprint(replayed)).toBe(
      final.boards
        .map((board) =>
          [
            board.boardId,
            board.tick,
            board.status,
            board.endReason ?? '-',
            board.stats.score,
            board.stats.lines,
            board.stats.attackSent,
            board.stats.garbageSent,
            board.stats.garbageReceived,
            board.pilots.map((pilot) => `${pilot.playerId}:${pilot.stats.score}`).join(','),
            Array.from(board.cells).join(''),
          ].join('|'),
        )
        .join('#'),
    );
    room.dispose();
  });
});
