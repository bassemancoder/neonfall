import { describe, expect, it, onTestFinished } from 'vitest';
import { STANDARD_BOARD } from '@neonfall/core/engine/constants';
import {
  tacticsAnimationTimeline, tacticsCurrentPlayer, tacticsHistory, TACTICS_ANIMATION_MS, TACTICS_BOARD, TACTICS_TURN_SECONDS,
} from '@neonfall/core/engine/tactics';
import {
  canStartRoomRound, decodeTacticsView, MIN_NETWORK_PROTOCOL_VERSION, NETWORK_PROTOCOL_VERSION, parseTacticsReplay,
  type ClientMessage, type RoomSettings, type ServerMessage, type TacticsMove, type TacticsRoundState,
} from '@neonfall/core/net';
import { TACTICS_BLOW_PROTOCOL, TACTICS_CASCADE_PROTOCOL, TACTICS_SHALLOW_PIT_PROTOCOL } from '@neonfall/core/net/protocol';
import type { BotDifficulty } from '@neonfall/core/engine/bots';
import { parseRoomSettings, roomMinimumProtocol } from './Room';
import { roomHarness } from './testHelpers';
import { RoomRegistry, type RoomRegistryCheckpoint } from './RoomRegistry';
import { Connection } from '../net/Connection';
import { captureLogs } from '../log';

const TACTICS: RoomSettings = {
  matchMode: 'versus', gameMode: 'marathon', extended: false, powers: false, tactics: { length: 'quick' },
};

type Client = ReturnType<ReturnType<typeof roomHarness>['open']>;

function count(client: Client, type: ServerMessage['type']): number {
  return client.received.filter((message) => message.type === type).length;
}

function view(state: TacticsRoundState) {
  return decodeTacticsView(state.view)!;
}

function move(state: TacticsRoundState, overrides: Partial<TacticsMove> = {}): TacticsMove {
  return { turn: view(state).turn, pick: 0, fromHold: false, path: [], ...overrides };
}

/** Host and guest, optionally with CPUs after them, already playing a quick Tactics game. */
function tacticsGame(bots: BotDifficulty[] = [], firstPlayer = 0) {
  const bounds: number[] = [];
  // Only the opener draw has a bound of at most six seats.
  const harness = roomHarness('private', {
    randomInt: (bound) => { bounds.push(bound); return bound <= 6 ? firstPlayer : 7; },
  });
  const { room } = harness;
  const host = harness.open('Anon-10004');
  // The host's page plans every CPU turn, as a browser would.
  host.runBots();
  const guest = harness.open('Anon-10008');
  host.send({ type: 'configure', lobbyRevision: room.lobbyRevision, settings: TACTICS });
  for (const difficulty of bots) expect(room.addBot('p1', { difficulty }, room.lobbyRevision)).toBe(true);
  host.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
  guest.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
  host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
  expect(room.phase).toBe('playing');
  const clients: Record<string, Client> = { p1: host, p2: guest };
  const state = () => host.last('tacticsState')!.state;
  const seat = (current = state()) => current.seats[tacticsCurrentPlayer(view(current))]!.playerId;
  // Room deadlines also expire silent members, so tests that jump the clock keep the humans alive.
  const wait = (milliseconds: number) => {
    harness.advance(milliseconds);
    for (const player of room.state().players) if (!player.bot && player.connected) room.setPing(player.id, 20);
    room.checkDeadlines();
  };
  return { ...harness, host, guest, clients, state, seat, wait, bounds };
}

describe('Tactics room settings', () => {
  it('needs a page that knows blows and the current burn falls, and keeps older pages out of Tactics', () => {
    expect(roomMinimumProtocol(TACTICS)).toBe(Math.max(TACTICS_BLOW_PROTOCOL, TACTICS_CASCADE_PROTOCOL, MIN_NETWORK_PROTOCOL_VERSION));
    expect(roomMinimumProtocol(TACTICS)).toBeLessThanOrEqual(NETWORK_PROTOCOL_VERSION);
    const { tactics: _tactics, ...realtime } = TACTICS;
    expect(roomMinimumProtocol(realtime)).toBe(MIN_NETWORK_PROTOCOL_VERSION);
    // Only testable while the previous protocol is still admitted at all.
    if (TACTICS_BLOW_PROTOCOL - 1 < MIN_NETWORK_PROTOCOL_VERSION) return;
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    room.join('OlderPage', () => {}, false, { protocolVersion: TACTICS_BLOW_PROTOCOL - 1 });
    host.send({ type: 'configure', lobbyRevision: room.lobbyRevision, settings: TACTICS });
    expect(room.state().tactics).toBeUndefined();
  });

  it('keeps only the length and resets the real-time fields to placeholders', () => {
    expect(parseRoomSettings({ matchMode: 'coop', gameMode: 'sprint', extended: true, powers: true, tactics: { length: 'long' } }))
      .toMatchObject({ matchMode: 'versus', gameMode: 'marathon', extended: false, powers: false, tactics: { length: 'long' } });
    expect(parseRoomSettings({ ...TACTICS, tactics: { length: 'epic' } })).toBeNull();
    expect(parseRoomSettings({ ...TACTICS, tactics: { length: 'quick', seed: 4 } })).toBeNull();
    expect(parseRoomSettings({ ...TACTICS, tactics: null })).toBeNull();
  });

  it('is always unranked and needs two playing seats', () => {
    const { room, open } = roomHarness();
    const host = open('Anon-10004');
    host.send({ type: 'configure', lobbyRevision: room.lobbyRevision, settings: TACTICS });
    expect(room.state().tactics).toEqual({ length: 'quick' });
    expect(room.leaderboardEligibility).toEqual({ state: 'unranked', reason: 'configuration' });

    const watcher = open('Anon-10022');
    expect(room.setSpectator('p2', 'p2', true, room.lobbyRevision)).toBe(true);
    expect(watcher.last('joined')).toBeDefined();
    host.send({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    expect(canStartRoomRound(room.state())).toBe(false);
    host.send({ type: 'start', lobbyRevision: room.lobbyRevision });
    expect(room.phase).toBe('lobby');
    expect(host.last('error')?.code).toBe('notReady');
  });
});

describe('online Tactics rounds', () => {
  it('restores a JSON checkpoint during a visible CPU move with the same deadline and animation state', () => {
    const game = tacticsGame(['easy'], 2);
    game.wait(900);
    const cpuDraft = game.host.last('tacticsDraft')!.move;
    const cpuDelay = Math.min(70 * cpuDraft.path.length, 900) + 250;
    const checkpoint = JSON.parse(JSON.stringify(game.registry.freezeForHandoff()));
    const target = new RoomRegistry({
      shardId: 0, randomInt: () => 3, token: () => 'target-token', now: game.getNow,
    });
    target.restoreFromHandoff(checkpoint);
    const room = target.get(game.room.code)!;

    target.resumeAfterHandoff();
    const connect = (resumeToken: string) => {
      const messages: ServerMessage[] = [];
      const connection = new Connection({ registry: target, now: game.getNow }, (message) => messages.push(message));
      connection.handle({
        type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: 'Anon-10050',
        resumeToken, resumeMatchId: game.room.roundId!, resumeGeneration: 0,
      });
      return { connection, messages };
    };
    const returnedHost = connect(game.host.member().resumeToken);
    const returnedGuest = connect(game.guest.member().resumeToken);
    const latestState = () => [...returnedHost.messages].reverse().find((message) => message.type === 'tacticsState');
    expect(latestState()?.type === 'tacticsState' ? latestState()!.state.view : null)
      .toEqual(game.host.last('tacticsState')?.state.view);
    expect(returnedHost.messages.some((message) => message.type === 'tacticsDraft' && message.move.turn === cpuDraft.turn)).toBe(true);
    expect(returnedGuest.messages.some((message) => message.type === 'joined')).toBe(true);

    game.advance(cpuDelay - 1);
    room.checkDeadlines();
    expect(latestState()?.type === 'tacticsState' ? view(latestState()!.state).turn : -1).toBe(cpuDraft.turn);
    game.advance(1);
    room.checkDeadlines();
    expect(latestState()?.type === 'tacticsState' ? view(latestState()!.state).turn : -1).toBe(cpuDraft.turn + 1);
    returnedHost.connection.close();
    returnedGuest.connection.close();
    target.delete(room.code);
    game.registry.retireAfterHandoff();
  });

  it('restores a checkpoint whose turn log played the second market piece', () => {
    const game = tacticsGame();
    const current = game.state();
    game.clients[game.seat(current)]!.send({ type: 'tacticsTurn', matchId: current.matchId, move: move(current, { pick: 1 }) });
    expect(view(game.state()).turn).toBe(1);
    const checkpoint = JSON.parse(JSON.stringify(game.registry.freezeForHandoff()));
    const target = new RoomRegistry({
      shardId: 0, randomInt: () => 3, token: () => 'target-token', now: game.getNow,
    });
    expect(() => target.restoreFromHandoff(checkpoint)).not.toThrow();
    expect(target.get(game.room.code)).toBeDefined();
    target.delete(game.room.code);
    game.registry.retireAfterHandoff();
  });

  it('fills the blow fields of a last outcome checkpointed before blows existed', () => {
    const game = tacticsGame();
    const current = game.state();
    game.clients[game.seat(current)]!.send({ type: 'tacticsTurn', matchId: current.matchId, move: move(current) });
    const checkpoint = JSON.parse(JSON.stringify(game.registry.freezeForHandoff())) as RoomRegistryCheckpoint;
    const outcome = checkpoint.rooms.find((candidate) => candidate.code === game.room.code)!.tacticsRound!.last!.outcome as
      unknown as Record<string, unknown>;
    for (const field of ['blow', 'pushed', 'knocked', 'blowBonus']) delete outcome[field];
    const target = new RoomRegistry({ shardId: 0, randomInt: () => 3, token: () => 'target-token', now: game.getNow });
    target.restoreFromHandoff(checkpoint);
    target.resumeAfterHandoff();
    const messages: ServerMessage[] = [];
    const connection = new Connection({ registry: target, now: game.getNow }, (message) => messages.push(message));
    connection.handle({
      type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: game.room.code, nickname: 'Anon-10052',
      resumeToken: game.host.member().resumeToken, resumeMatchId: game.room.roundId!, resumeGeneration: 0,
    });
    const restored = [...messages].reverse().find((message) => message.type === 'tacticsState');
    expect(restored?.type === 'tacticsState' ? restored.state.last?.outcome : null)
      .toMatchObject({ blow: false, pushed: 0, knocked: [], blowBonus: 0 });
    connection.close();
    target.delete(game.room.code);
    game.registry.retireAfterHandoff();
  });

  it('carries a round from before the shallow pit through a handover, then starts a new one only on the shallow pit', () => {
    const game = tacticsGame();
    // Once the admitted range passes the shallow pit, the round's members come back on current pages.
    const olderAdmitted = TACTICS_SHALLOW_PIT_PROTOCOL - 1 >= MIN_NETWORK_PROTOCOL_VERSION;
    const older = olderAdmitted ? TACTICS_SHALLOW_PIT_PROTOCOL - 1 : NETWORK_PROTOCOL_VERSION;
    const checkpoint = JSON.parse(JSON.stringify(game.registry.freezeForHandoff())) as RoomRegistryCheckpoint;
    const saved = checkpoint.rooms.find((candidate) => candidate.code === game.room.code)!;
    for (const member of saved.members) if (!member.bot) member.protocolVersion = older;
    saved.tacticsRound!.state.grid = {
      dimensions: { ...STANDARD_BOARD }, cells: new Array<number>(STANDARD_BOARD.width * STANDARD_BOARD.height).fill(0),
    };
    const target = new RoomRegistry({ shardId: 0, randomInt: () => 3, token: () => 'target-token', now: game.getNow });
    target.restoreFromHandoff(checkpoint);
    target.resumeAfterHandoff();
    const room = target.get(game.room.code)!;
    const connect = (protocolVersion: number, extra: Partial<Extract<ClientMessage, { type: 'join' }>>) => {
      const messages: ServerMessage[] = [];
      const connection = new Connection({ registry: target, now: game.getNow }, (message) => messages.push(message));
      connection.handle({ type: 'join', protocolVersion, code: room.code, nickname: 'Anon-10051', ...extra });
      const latest = () => [...messages].reverse().find((message) => message.type === 'tacticsState')?.state;
      return { connection, messages, latest };
    };
    const resume = (member: ReturnType<Client['member']>) => connect(older, {
      resumeToken: member.resumeToken, resumeMatchId: game.room.roundId!, resumeGeneration: 0,
    });
    const pages: Record<string, ReturnType<typeof resume>> = { p1: resume(game.host.member()), p2: resume(game.guest.member()) };
    expect(view(pages.p1!.latest()!).grid.dimensions).toEqual(STANDARD_BOARD);
    // Seats kept from before the change come back on their page, but that page cannot take a new seat.
    if (olderAdmitted) expect(connect(older, { nickname: 'Anon-10016' }).messages.at(-1)).toMatchObject({ type: 'error', code: 'versionMismatch' });

    while (pages.p1!.latest()!.remainingMs !== null) {
      const current = pages.p1!.latest()!;
      const mover = pages[current.seats[tacticsCurrentPlayer(view(current))]!.playerId]!;
      mover.connection.handle({ type: 'tacticsTurn', matchId: current.matchId, move: move(current) });
      const landed = pages.p1!.latest()!.last?.outcome;
      game.advance(100 + (landed ? tacticsAnimationTimeline(view(current).grid, landed)?.duration ?? 0 : 0));
      for (const player of room.state().players) if (player.connected) room.setPing(player.id, 20);
      room.checkDeadlines();
    }
    const final = pages.p1!.latest()!;
    expect(view(final).grid.dimensions).toEqual(STANDARD_BOARD);
    expect(final.stats!.players).toHaveLength(2);
    // Replays are rebuilt on the current board, which this round never used.
    expect(final.replay).toBeUndefined();

    pages.p1!.connection.handle({ type: 'returnToLobby', matchId: final.matchId });
    expect(room.phase).toBe('lobby');
    for (const page of Object.values(pages)) page.connection.handle({ type: 'ready', ready: true, lobbyRevision: room.lobbyRevision });
    pages.p1!.connection.handle({ type: 'start', lobbyRevision: room.lobbyRevision });
    if (olderAdmitted) expect(room.phase).toBe('lobby');
    else expect(view(pages.p1!.latest()!).grid.dimensions).toEqual(TACTICS_BOARD);
    for (const page of Object.values(pages)) page.connection.close();
    target.delete(room.code);
    game.registry.retireAfterHandoff();
  });

  it.each([5, 6])('starts on the last CPU and replays all %i seats through results', (players) => {
    const game = tacticsGame((['easy', 'normal', 'hard', 'ace'] as const).slice(0, players - 2), players - 1);
    const turns = players === 5 ? 25 : 24;
    expect(game.bounds.filter(bound => bound <= 6)).toEqual([players]);
    expect(game.seat()).toBe(`p${players}`);
    for (let turn = 0; turn < turns; turn++) {
      const current = game.state();
      expect(view(current).turn).toBe(turn);
      expect(current.replay).toBeUndefined();
      const client = game.clients[game.seat(current)];
      if (client) client.send({ type: 'tacticsTurn', matchId: current.matchId, move: move(current) });
      else {
        game.wait(900);
        const draft = game.host.last('tacticsDraft')!.move;
        expect(draft.turn).toBe(turn);
        game.wait(Math.min(70 * draft.path.length, 900) + 250);
      }
      // A turn that burns or clears lines plays out on every screen before the next one starts.
      const landed = game.state().last?.outcome;
      if (landed) game.wait(tacticsAnimationTimeline(view(current).grid, landed)?.duration ?? 0);
    }
    expect(game.room.phase).toBe('results');
    const final = game.state();
    expect(final.stats!.players).toHaveLength(players);
    const replay = parseTacticsReplay(final.replay)!;
    expect(replay.turns).toHaveLength(turns);
    expect(tacticsHistory(replay.config, replay.turns)!.states[turns]!.scores).toEqual(view(final).scores);
  });

  it('plays a whole game through the connections and returns to the lobby', () => {
    const logs = captureLogs('info');
    onTestFinished(logs.restore);
    const game = tacticsGame();
    let turns = 0;
    while (game.state().remainingMs !== null) {
      const current = game.state();
      const mover = game.clients[game.seat(current)]!;
      const other = mover === game.host ? game.guest : game.host;
      mover.send({ type: 'tacticsTurn', matchId: current.matchId, move: move(current, { fromHold: turns % 3 === 1, path: ['right'] }) });
      expect(view(other.last('tacticsState')!.state).turn).toBe(view(current).turn + 1);
      turns++;
      game.wait(100);
    }
    expect(turns).toBe(20);
    expect(game.room.phase).toBe('results');
    expect(logs.records.filter((record) => record.event === 'gameFinished')).toEqual([expect.objectContaining({
      kind: 'tactics', matchType: 'tactics', room: game.room.code, humans: 2, bots: 0, spectators: 0, length: 20,
      ranked: false, tournament: false, botAssisted: false,
      wire: expect.objectContaining({ fullSnapshots: 0, deltas: 0, snapshotBytes: 0, restored: false }),
    })]);
    expect((logs.records.find((record) => record.event === 'gameFinished')!.wire as { bytesOut: number }).bytesOut).toBeGreaterThan(0);
    const final = game.state();
    expect(final.stats?.players).toHaveLength(2);
    expect(final.seats.map((seat) => seat.name)).toEqual(['Anon-10004', 'Anon-10008']);
    // The seed and turn log only leave the server once nothing is left to deal.
    const states = game.guest.received.flatMap((message) => (message.type === 'tacticsState' ? [message.state] : []));
    expect(states.filter((state) => view(state).turn < 20).every((state) => state.replay === undefined)).toBe(true);
    const replay = parseTacticsReplay(JSON.parse(JSON.stringify(final.replay)))!;
    expect(replay.turns).toHaveLength(20);
    const history = tacticsHistory(replay.config, replay.turns)!;
    expect(history.states[20]!.scores).toEqual(view(final).scores);
    expect([...history.states[20]!.grid.cells]).toEqual([...view(final).grid.cells]);
    const token = game.guest.last('joined')!.resumeToken;
    game.guest.connection.close();
    const back = game.open('Anon-10008', token);
    expect(back.last('tacticsState')!.state.replay).toEqual(final.replay);
    // A turn after the game is over is refused cheaply, without replaying the log.
    const sent = count(game.host, 'tacticsState');
    game.host.send({ type: 'tacticsTurn', matchId: final.matchId, move: move(final) });
    expect(count(game.host, 'tacticsState')).toBe(sent);
    expect(game.host.last('error')?.code).toBe('staleRound');

    game.host.send({ type: 'returnToLobby', matchId: final.matchId });
    expect(game.room.phase).toBe('lobby');
    expect(game.room.state().tactics).toEqual({ length: 'quick' });
  });

  it('carries Say presets from players and watchers during play and results, with the lobby cooldown', () => {
    const game = tacticsGame(['easy']);
    const watcher = game.open('Anon-10022');
    expect(watcher.member().spectator).toBe(true);
    const revision = game.room.lobbyRevision;
    const say = (preset: 'goodLuck' | 'niceOne' | 'goodGame' | 'thanks') =>
      ({ type: 'lobbyFeedback' as const, preset, lobbyRevision: game.room.lobbyRevision });
    game.guest.send(say('goodLuck'));
    watcher.send(say('niceOne'));
    for (const client of [game.host, game.guest, watcher]) {
      expect(client.received.filter((message) => message.type === 'lobbyFeedback').slice(-2)).toEqual([
        { ...say('goodLuck'), playerId: game.guest.member().id },
        { ...say('niceOne'), playerId: watcher.member().id },
      ]);
    }
    // Presets never touch the round or the room's revision.
    expect(game.room.lobbyRevision).toBe(revision);
    expect(game.room.phase).toBe('playing');
    game.guest.send(say('thanks'));
    expect(game.guest.last('error')?.code).toBe('tooManyRequests');
    game.host.send({ ...say('goodLuck'), lobbyRevision: revision + 1 });
    expect(game.host.last('error')?.code).toBe('staleRound');
    const cpu = game.room.state().players.find((player) => player.bot)!;
    expect(game.room.sendLobbyFeedback(cpu.id, 'hi', game.room.lobbyRevision)).toBe('badRequest');

    while (game.state().remainingMs !== null) {
      const current = game.state();
      const mover = game.clients[game.seat(current)];
      if (mover) mover.send({ type: 'tacticsTurn', matchId: current.matchId, move: move(current) });
      game.wait(mover ? 100 : 3000);
    }
    expect(game.room.phase).toBe('results');
    game.host.send(say('goodGame'));
    expect(game.guest.last('lobbyFeedback')).toEqual({ ...say('goodGame'), playerId: game.host.member().id });
  });

  it('only lets the current seat move', () => {
    const game = tacticsGame();
    const current = game.state();
    expect(game.seat()).toBe('p1');
    game.guest.send({ type: 'tacticsTurn', matchId: current.matchId, move: move(current) });
    expect(game.guest.last('error')?.code).toBe('staleRound');
    expect(view(game.state()).turn).toBe(0);

    game.host.send({ type: 'tacticsTurn', matchId: 'another-round', move: move(current) });
    expect(game.host.last('error')?.code).toBe('staleRound');
    game.host.send({ type: 'tacticsTurn', matchId: current.matchId, move: { ...move(current), path: ['teleport'] } as never });
    expect(game.host.last('error')?.code).toBe('badRequest');
    expect(view(game.state()).turn).toBe(0);
  });

  it('draws the opening seat instead of always starting with the host', () => {
    const game = tacticsGame(['easy'], 1);
    expect(game.bounds.filter((bound) => bound <= 4)).toEqual([3]);
    const current = game.state();
    expect(game.seat()).toBe('p2');
    game.host.send({ type: 'tacticsTurn', matchId: current.matchId, move: move(current) });
    expect(game.host.last('error')?.code).toBe('staleRound');
    game.guest.send({ type: 'tacticsTurn', matchId: current.matchId, move: move(current) });
    expect(game.seat()).toBe('p3');
  });

  it('relays legal drafts to the other members at a bounded rate', () => {
    const game = tacticsGame();
    const current = game.state();
    const draft = move(current, { path: ['left'] });
    game.host.send({ type: 'tacticsDraft', matchId: current.matchId, move: draft });
    // A mismatched match ID must not reset the input window, and a second draft inside 100ms is dropped.
    game.host.send({ type: 'tacticsDraft', matchId: 'another-round', move: draft });
    game.host.send({ type: 'tacticsDraft', matchId: current.matchId, move: draft });
    expect(count(game.guest, 'tacticsDraft')).toBe(1);
    expect(count(game.host, 'tacticsDraft')).toBe(0);
    expect(game.guest.last('tacticsDraft')).toEqual({ type: 'tacticsDraft', matchId: current.matchId, move: draft });

    game.wait(100);
    game.host.send({ type: 'tacticsDraft', matchId: current.matchId, move: move(current, { path: Array(12).fill('left') }) });
    expect(count(game.guest, 'tacticsDraft')).toBe(1);
    game.guest.send({ type: 'tacticsDraft', matchId: current.matchId, move: draft });
    expect(count(game.host, 'tacticsDraft')).toBe(0);
    game.host.send({ type: 'tacticsDraft', matchId: current.matchId, move: move(current, { path: ['right'] }) });
    expect(count(game.guest, 'tacticsDraft')).toBe(2);
  });

  it('relays a burning draft and applies the burn', () => {
    const game = tacticsGame();
    const current = game.state();
    const burning = move(current, { path: ['left'], burn: true });
    game.host.send({ type: 'tacticsDraft', matchId: current.matchId, move: burning });
    expect(game.guest.last('tacticsDraft')!.move).toEqual(burning);
    game.host.send({ type: 'tacticsTurn', matchId: current.matchId, move: burning });
    const next = game.state();
    expect(next.last?.outcome).toMatchObject({ burn: true, burned: [] });
    // Burning on an empty well touches nothing, so the piece simply vanishes.
    expect(view(next).grid.cells.every((cell) => cell === 0)).toBe(true);
    expect(view(next).turn).toBe(1);
    // The next turn's clock waits for the burn to play out on every screen.
    const flame = tacticsAnimationTimeline(view(current).grid, next.last!.outcome)!;
    expect(flame.duration).toBe(TACTICS_ANIMATION_MS);
    expect(next.remainingMs).toBe(TACTICS_TURN_SECONDS * 1000 + flame.duration);

    // Until it has, the next seat can neither steer nor drop, even from a client that shows no animation.
    const early = move(next, { path: ['right'] });
    const states = count(game.guest, 'tacticsState');
    game.guest.send({ type: 'tacticsDraft', matchId: next.matchId, move: early });
    game.guest.send({ type: 'tacticsTurn', matchId: next.matchId, move: early });
    expect(count(game.host, 'tacticsDraft')).toBe(0);
    expect(view(game.state()).turn).toBe(1);
    expect(count(game.guest, 'tacticsState')).toBe(states + 1);
    game.wait(flame.duration - 1);
    game.guest.send({ type: 'tacticsTurn', matchId: next.matchId, move: early });
    expect(view(game.state()).turn).toBe(1);
    game.wait(1);
    game.guest.send({ type: 'tacticsTurn', matchId: next.matchId, move: early });
    expect(view(game.state()).turn).toBe(2);
    expect(game.state().last?.outcome.timePenalty).toBe(0);
  });

  it('keeps a CPU takeover and a returning player behind the animation wait', () => {
    const game = tacticsGame();
    game.guest.connection.close();
    game.wait(4_000);
    const current = game.state();
    game.host.send({ type: 'tacticsTurn', matchId: current.matchId, move: move(current, { burn: true }) });
    // The guest's takeover falls due mid-animation; the CPU still thinks only once the turn starts.
    game.wait(1_000);
    expect(game.state().seats[1]).toMatchObject({ substitute: true });
    game.wait(TACTICS_ANIMATION_MS - 1_000 + 899);
    expect(count(game.host, 'tacticsDraft')).toBe(0);
    game.wait(1);
    expect(game.host.last('tacticsDraft')!.move.turn).toBe(1);

    const again = tacticsGame();
    const guestToken = again.guest.last('joined')!.resumeToken;
    again.guest.connection.close();
    again.wait(4_000);
    const first = again.state();
    again.host.send({ type: 'tacticsTurn', matchId: first.matchId, move: move(first, { burn: true }) });
    again.wait(1_000);
    expect(again.state().seats[1]).toMatchObject({ substitute: true });
    // Reclaiming the seat mid-animation keeps the pending start rather than starting the clock at once.
    again.wait(500);
    again.open('Anon-10008', guestToken);
    expect(again.state().remainingMs).toBe(TACTICS_TURN_SECONDS * 1000 + TACTICS_ANIMATION_MS - 1_500);
  });

  it('hands the controls back after a rejected turn at most every 100ms', () => {
    const game = tacticsGame();
    const current = game.state();
    const illegal = move(current, { pick: 9 });
    const states = count(game.host, 'tacticsState');
    game.host.send({ type: 'tacticsTurn', matchId: current.matchId, move: illegal });
    expect(count(game.host, 'tacticsState')).toBe(states + 1);
    expect(count(game.host, 'error')).toBe(0);
    game.host.send({ type: 'tacticsTurn', matchId: current.matchId, move: illegal });
    expect(count(game.host, 'tacticsState')).toBe(states + 1);
    expect(game.host.last('error')?.code).toBe('staleRound');
    game.wait(100);
    game.host.send({ type: 'tacticsTurn', matchId: current.matchId, move: illegal });
    expect(count(game.host, 'tacticsState')).toBe(states + 2);
  });

  it('drops the last valid draft when the turn runs out, then the first market piece', () => {
    const game = tacticsGame();
    const first = game.state();
    expect(first.remainingMs).toBe(60_000);
    const draft = move(first, { path: ['left', 'left'] });
    game.host.send({ type: 'tacticsDraft', matchId: first.matchId, move: draft });
    game.wait(60_749);
    expect(view(game.state()).turn).toBe(0);
    game.wait(1);
    const second = game.state();
    expect(second.last?.move).toEqual(draft);
    expect(second.last?.outcome.timePenalty).toBe(8);
    expect(second.remainingMs).toBe(60_000);

    game.wait(60_750);
    const third = game.state();
    expect(third.last?.move).toEqual(move(second));
    expect(third.last?.outcome.player).toBe(1);
  });

  it('lands a runner-planned CPU blow as a blow, announced with its flag', () => {
    const game = tacticsGame(['hard', 'hard'], 2);
    let cpuBlows = 0;
    while (game.room.phase === 'playing') {
      const current = game.state();
      const client = game.clients[game.seat(current)];
      if (client) client.send({ type: 'tacticsTurn', matchId: current.matchId, move: move(current) });
      else {
        game.wait(900);
        const draft = game.host.last('tacticsDraft')!.move;
        game.wait(Math.min(70 * draft.path.length, 900) + 250);
        const last = game.state().last!;
        expect(last.byCpu).toBe(true);
        expect(last.move).toEqual(draft);
        if (draft.blow) {
          expect(last.outcome.blow).toBe(true);
          expect(last.outcome.pushed).toBeGreaterThan(0);
          cpuBlows++;
        }
      }
      const landed = game.state().last?.outcome;
      if (landed) game.wait(tacticsAnimationTimeline(view(current).grid, landed)?.duration ?? 0);
    }
    expect(cpuBlows).toBeGreaterThan(0);
  });

  it('shows a CPU seat its whole path before landing it', () => {
    const game = tacticsGame(['easy']);
    for (const player of ['p1', 'p2']) {
      const current = game.state();
      expect(game.seat()).toBe(player);
      game.clients[player]!.send({ type: 'tacticsTurn', matchId: current.matchId, move: move(current) });
    }
    expect(game.seat()).toBe('p3');
    game.wait(899);
    expect(count(game.host, 'tacticsDraft')).toBe(0);
    game.wait(1);
    const announced = game.host.last('tacticsDraft')!.move;
    expect(game.guest.last('tacticsDraft')!.move).toEqual(announced);
    expect(view(game.state()).turn).toBe(2);
    game.wait(Math.min(70 * announced.path.length, 900) + 250);
    const landed = game.state();
    expect(view(landed).turn).toBe(3);
    expect(landed.last).toMatchObject({ move: announced, byCpu: true });
  });

  it('substitutes an absent human and gives them a fresh turn on return', () => {
    const game = tacticsGame();
    const current = game.state();
    game.host.send({ type: 'tacticsTurn', matchId: current.matchId, move: move(current) });
    expect(game.seat()).toBe('p2');
    const token = game.guest.last('joined')!.resumeToken;
    game.guest.connection.close();
    let announced: TacticsMove | null = null;
    for (let step = 0; step < 20 && !announced; step++) {
      game.wait(500);
      const draft = game.host.last('tacticsDraft');
      if (draft?.move.turn === 1) announced = draft.move;
    }
    expect(announced).not.toBeNull();
    expect(game.room.state().botAssisted).toBe(true);
    expect(game.state().seats[1]).toMatchObject({ connected: false, substitute: true });

    const back = game.open('Anon-10008', token);
    expect(game.state().remainingMs).toBe(60_000);
    expect(back.last('tacticsState')!.state.seats[1]).toMatchObject({ connected: true, substitute: false });
    // The CPU's half-played move is discarded: the deadline drops the returning player's own fallback.
    game.wait(60_750);
    const after = game.state();
    expect(view(after).turn).toBe(2);
    expect(after.last?.byCpu).toBeUndefined();
    expect(after.last?.move).toEqual({ turn: 1, pick: 0, fromHold: false, path: [] });
  });

  it('catches a rejoining member up with the state and the live draft', () => {
    const game = tacticsGame();
    const current = game.state();
    const draft = move(current, { path: ['right'] });
    game.host.send({ type: 'tacticsDraft', matchId: current.matchId, move: draft });
    const token = game.guest.last('joined')!.resumeToken;
    game.guest.connection.close();
    const back = game.open('Anon-10008', token);
    expect(back.last('tacticsState')!.state.matchId).toBe(current.matchId);
    expect(back.last('tacticsDraft')!.move).toEqual(draft);
    expect(back.last('joined')?.protocolVersion).toBe(NETWORK_PROTOCOL_VERSION);
  });
});
