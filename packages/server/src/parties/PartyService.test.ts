import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NETWORK_PROTOCOL_VERSION, type ServerMessage } from '@neonfall/core/net';
import {
  DEFAULT_PARTY_BREAK, DEFAULT_PARTY_SETTINGS, PARTY_AWAY_MS, PARTY_MAX_MANUAL_GAMES, PARTY_HOST_GRACE_MS, PARTY_MAX_MEMBERS, PARTY_MEMBER_EXPIRY_MS,
  type PartyCommand, type PartyEventRequest, type PartySettings, type PartyView,
} from '@neonfall/core/net/party';
import type { AccountPrincipal } from '../auth/session';
import { Connection } from '../net/Connection';
import type { Room } from '../rooms/Room';
import { RoomRegistry } from '../rooms/RoomRegistry';
import { manualClock } from '../rooms/testHelpers';
import { PartyService, type PartyIdentity, type PartyResult, type PartyTimings } from './PartyService';

const TIMINGS: PartyTimings = { firstGameWaitMs: 5_000, nextGameWaitMs: 5_000, resultsMs: 1_000 };
/** The break between games when an event does not choose one. */
const BREAK_MS = DEFAULT_PARTY_BREAK * 1_000;
const VERSUS: PartySettings = { ...DEFAULT_PARTY_SETTINGS };
const BLITZ: PartySettings = { ...DEFAULT_PARTY_SETTINGS, gameMode: 'blitz' };
const PAIRS: PartySettings = { teams: 'pairs', game: 'teamWar', gameMode: 'marathon', playersPerGame: 4, cpu: 'normal' };
const COOP: PartySettings = { teams: 'coop', game: 'coop', gameMode: 'blitz', playersPerGame: 2, cpu: 'easy' };
const TACTICS: PartySettings = { teams: 'solo', game: 'tactics', gameMode: 'marathon', playersPerGame: 2, tacticsLength: 'quick', cpu: 'normal' };

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }); });
afterEach(() => { vi.useRealTimers(); });

function value<T>(result: PartyResult<T>): T {
  if (!result.ok) throw new Error(`${result.status} ${result.message}`);
  return result.value;
}

const guest = (index: number): PartyIdentity => ({ deviceId: `device-${index}`, name: `Anon-${10000 + index}`, account: null });

function account(index: number): AccountPrincipal {
  return {
    ownerId: `acct:owner-${index}`, sessionId: `session-${index}`, leaderboardName: `Player${index}`,
    expiresAt: Number.MAX_SAFE_INTEGER, account: String(index).padStart(22, 'a'),
  } as AccountPrincipal;
}

function harness(timings: Partial<PartyTimings> = TIMINGS) {
  let now = 1_000_000;
  let counter = 0;
  let draws = 0;
  const clocks: ReturnType<typeof manualClock>[] = [];
  const registry = new RoomRegistry({
    shardId: 0, randomInt: (bound) => (draws += 7) % bound, token: () => `token-${counter++}`, now: () => now,
  });
  // A fixed draw order keeps entrant shuffles and seeds reproducible.
  const fractions = [0.13, 0.71, 0.42, 0.9, 0.27, 0.55, 0.08, 0.64];
  const service = new PartyService({
    registry, now: () => now, random: () => fractions[counter++ % fractions.length]!, token: () => `party-token-${counter++}`,
    createClock: () => {
      const clock = manualClock();
      clocks.push(clock);
      return clock;
    }, timings,
  });
  const tokens = new Map<number, string>();
  let code = '';
  const host = (identity: PartyIdentity = guest(0)) => {
    const created = value(service.create(identity));
    code = created.code;
    tokens.set(0, created.token);
    return created;
  };
  const join = (index: number, identity: PartyIdentity = guest(index)) => {
    const joined = value(service.join(code, identity));
    tokens.set(index, joined.token);
    return joined;
  };
  /** A party of `count` guests, every one of them polling. */
  const party = (count: number) => {
    host();
    for (let index = 1; index < count; index++) join(index);
  };
  const poll = (index: number) => value(service.poll(code, tokens.get(index)!));
  const leave = (index: number) => service.leave(code, tokens.get(index)!);
  const command = (index: number, next: PartyCommand) => service.command(code, tokens.get(index)!, next);
  const settings = (next: PartySettings) => value(command(0, { type: 'settings', settings: next }));
  const start = (event: PartyEventRequest) => value(command(0, { type: 'start', event }));
  const pollAll = () => { for (const index of tokens.keys()) service.poll(code, tokens.get(index)!); };
  const rooms = () => Object.values(poll(0).event?.rooms ?? {}).flat().map((roomCode) => registry.get(roomCode)!);
  /** Opens member `index`'s socket in a game room, as their page does. */
  const enter = (room: Room, index: number, identity: PartyIdentity = guest(index)) => {
    const received: ServerMessage[] = [];
    const connection = new Connection({ registry, now: () => now, onPartyPresence: (target) => service.onPresence(target) },
      (message) => { received.push(message); });
    connection.handle({
      type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code: room.code, nickname: identity.name ?? '',
      ...(identity.deviceId ? { clientId: identity.deviceId } : {}),
    });
    const joined = received.find((message) => message.type === 'joined') as Extract<ServerMessage, { type: 'joined' }> | undefined;
    return { connection, received, joined, playerId: joined?.playerId };
  };
  /** Every member seated in a room opens their socket in it. */
  const seatAll = (room: Room) => {
    for (const player of room.state().players) {
      if (player.bot || player.spectator) continue;
      const index = [...tokens.keys()].find((key) => player.name === `Anon-${10000 + key}`);
      if (index !== undefined) enter(room, index);
    }
  };
  /** Steps every running game; `droppers` hard drop each step so they top out first. */
  const run = (rooms: readonly Room[], droppers: readonly string[], limit = 6_000) => {
    for (let step = 0; step < limit && rooms.some((room) => room.phase === 'playing'); step++) {
      for (const room of rooms) {
        if (room.phase !== 'playing') continue;
        for (const id of droppers) room.enqueue(id, ['hardDrop'], room.roundId!);
      }
      for (const clock of clocks) clock.tick(1);
    }
    for (const room of rooms) expect(room.phase).toBe('results');
  };
  const advance = (ms: number) => { now += ms; };
  return {
    service, registry, clocks, host, join, party, poll, leave, pollAll, command, settings, start, rooms, enter, seatAll, run, advance,
    code: () => code, now: () => now,
  };
}

function match(view: PartyView, id: string) {
  return view.event!.matches.find((entry) => entry.id === id)!;
}

describe('party membership', () => {
  it('creates a private party whose code shares the room-code space without being a room', () => {
    const h = harness();
    const created = h.host();
    expect(created.view).toMatchObject({ code: created.code, you: 'm1', host: 'm1', event: null, standings: [] });
    expect(h.registry.get(created.code)).toBeUndefined();
    const other = value(h.service.create(guest(9)));
    expect(other.code).not.toBe(created.code);
    expect(h.registry.publicRooms()).toEqual([]);
  });

  it('admits guests by device and Anon tag, and accounts by their gamer tag, once each', () => {
    const h = harness();
    h.host();
    expect(h.service.join(h.code(), { deviceId: 'device-1', name: 'Bob', account: null })).toMatchObject({ ok: false, status: 400 });
    expect(h.service.join(h.code(), { name: 'Anon-10001', account: null })).toMatchObject({ ok: false, status: 400 });
    const first = h.join(1);
    expect(h.join(1).token).toBe(first.token);
    const signedIn = h.join(2, { account: account(2) });
    expect(signedIn.view.members.find((member) => member.id === signedIn.view.you))
      .toEqual({ id: 'm3', name: 'Player2', verified: true, online: true });
    expect(h.service.join('ZZZZZZ', guest(3))).toMatchObject({ ok: false, status: 404 });
  });

  it('suffixes a repeated name and refuses the fifty-first member', () => {
    const h = harness();
    h.host();
    h.join(1, { deviceId: 'device-x', name: 'Anon-10000', account: null });
    expect(h.poll(0).members.map((member) => member.name)).toEqual(['Anon-10000', 'Anon-10000 2']);
    for (let index = 2; index < PARTY_MAX_MEMBERS; index++) h.join(index);
    expect(h.poll(0).members).toHaveLength(PARTY_MAX_MEMBERS);
    expect(h.service.join(h.code(), guest(99))).toMatchObject({ ok: false, status: 409 });
  });

  it('requires the member token for every read and command', () => {
    const h = harness();
    h.host();
    expect(h.service.poll(h.code(), 'forged')).toMatchObject({ ok: false, status: 404 });
    expect(h.service.command(h.code(), 'forged', { type: 'cancel' })).toMatchObject({ ok: false, status: 404 });
    expect(h.service.leave(h.code(), 'forged')).toEqual({ ok: true, value: null });
  });

  it('lets members leave, and closes the whole party and its games when the host leaves', () => {
    const h = harness();
    h.party(4);
    h.leave(1);
    expect(h.poll(0).members.map((member) => member.id)).toEqual(['m1', 'm3', 'm4']);
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m3', 'm4']] });
    const [room] = h.rooms();
    const watcher = h.enter(room!, 2);
    h.leave(0);
    expect(h.service.size).toBe(0);
    expect(h.service.poll(h.code(), 'any')).toMatchObject({ ok: false, status: 404 });
    expect(h.registry.get(room!.code)).toBeUndefined();
    expect(watcher.received.at(-1)).toMatchObject({ type: 'error', code: 'roomNotFound', message: 'The host closed the party.' });
    // The released code may be dealt again.
    expect(h.registry.reserveCode()).toMatch(/^[A-Z0-9]{6}$/);
  });

  it('closes the party when the host stops polling, and drops long-silent members', () => {
    const h = harness();
    h.party(3);
    h.advance(PARTY_AWAY_MS);
    expect(h.poll(0).members.map((member) => member.online)).toEqual([true, false, false]);
    h.poll(1);
    h.advance(PARTY_MEMBER_EXPIRY_MS - PARTY_AWAY_MS + 1);
    h.poll(0);
    h.poll(1);
    h.service.tick();
    expect(h.poll(0).members.map((member) => member.id)).toEqual(['m1', 'm2']);
    h.advance(PARTY_HOST_GRACE_MS + 1);
    h.service.tick();
    expect(h.service.size).toBe(0);
    expect(h.service.join(h.code(), guest(3))).toMatchObject({ ok: false, status: 404 });
  });
});

describe('party commands', () => {
  it('lets only the host change settings, start, cancel or remove members', () => {
    const h = harness();
    h.party(4);
    for (const next of [
      { type: 'settings', settings: BLITZ }, { type: 'cancel' }, { type: 'kick', member: 'm3' },
      { type: 'start', event: { format: 'bracket', schedule: 'parallel', bestOf: 1 } },
    ] as PartyCommand[]) {
      expect(h.command(1, next)).toMatchObject({ ok: false, status: 403 });
    }
    expect(h.settings(BLITZ).settings).toEqual(BLITZ);
  });

  it('removes a member for good, and never the host', () => {
    const h = harness();
    h.party(3);
    expect(h.command(0, { type: 'kick', member: 'm1' })).toMatchObject({ ok: false, status: 409 });
    value(h.command(0, { type: 'kick', member: 'm2' }));
    expect(h.poll(0).members.map((member) => member.id)).toEqual(['m1', 'm3']);
    expect(h.service.join(h.code(), guest(1))).toMatchObject({ ok: false, status: 403 });
  });

  it('takes a removed member out of their running game and every game they watch, for good', () => {
    const h = harness();
    h.party(4);
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m2', 'm3']] });
    const [room] = h.rooms();
    const player = h.enter(room!, 1);
    h.enter(room!, 2);
    const watcher = h.enter(room!, 3);
    expect(room!.phase).toBe('playing');
    const seat = player.playerId!;
    value(h.command(0, { type: 'kick', member: 'm2' }));
    value(h.command(0, { type: 'kick', member: 'm4' }));
    for (const removed of [player, watcher]) {
      expect(removed.received.at(-1)).toMatchObject({ type: 'error', code: 'kicked', message: 'The host removed you from this party.' });
    }
    // The seat stays in the game, now without its human; the watcher is gone.
    const players = room!.state().players;
    expect(players.find((entry) => entry.id === seat)).toMatchObject({ connected: false });
    expect(players.some((entry) => entry.name === 'Anon-10003')).toBe(false);
    // The old socket has lost its authority, and neither identity can come back as a player or a watcher.
    expect(room!.member(seat)!.send).toBeNull();
    for (const index of [1, 3]) {
      expect(h.enter(room!, index).received.at(-1)).toMatchObject({ type: 'error', code: 'kicked' });
    }
  });

  it('bounds the games a running manual event can collect', () => {
    const h = harness();
    h.party(2);
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m1', 'm2']] });
    for (let game = 1; game < PARTY_MAX_MANUAL_GAMES; game++) value(h.command(0, { type: 'addGame', group: ['m1', 'm2'] }));
    expect(h.poll(0).event!.matches).toHaveLength(PARTY_MAX_MANUAL_GAMES);
    expect(h.command(0, { type: 'addGame', group: ['m1', 'm2'] }))
      .toMatchObject({ ok: false, status: 409, message: `An event can have at most ${PARTY_MAX_MANUAL_GAMES} games.` });
    expect(h.poll(0).event!.matches).toHaveLength(PARTY_MAX_MANUAL_GAMES);
  });

  it('shares Say presets for ten seconds, one per member every three seconds', () => {
    const h = harness();
    h.party(2);
    expect(h.command(1, { type: 'say', preset: 'nope' })).toMatchObject({ ok: false, status: 400 });
    value(h.command(1, { type: 'say', preset: 'hi' }));
    expect(h.command(1, { type: 'say', preset: 'goodGame' })).toMatchObject({ ok: false, status: 429 });
    value(h.command(0, { type: 'say', preset: 'goodLuck' }));
    expect(h.poll(0).feedback.map((entry) => [entry.member, entry.preset])).toEqual([['m2', 'hi'], ['m1', 'goodLuck']]);
    h.advance(3_000);
    value(h.command(1, { type: 'say', preset: 'goodGame' }));
    h.advance(10_000);
    expect(h.poll(0).feedback).toEqual([]);
  });

  it('refuses events the party cannot play', () => {
    const h = harness();
    h.party(3);
    expect(h.command(0, { type: 'start', event: { format: 'bracket', schedule: 'parallel', bestOf: 1 } }))
      .toMatchObject({ ok: false, status: 409, message: 'An event needs at least 4 members.' });
    h.join(3);
    h.settings({ ...VERSUS, playersPerGame: 3 });
    expect(h.command(0, { type: 'start', event: { format: 'roundRobin', schedule: 'parallel', bestOf: 1 } }))
      .toMatchObject({ ok: false, message: 'Round robin needs two sides per game.' });
    expect(h.command(0, { type: 'start', event: { format: 'manual', schedule: 'parallel', bestOf: 1 } }))
      .toMatchObject({ ok: false, message: 'Add at least one game.' });
    expect(h.command(0, { type: 'start', event: { format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m1', 'm9']] } }))
      .toMatchObject({ ok: false, message: 'Someone in those games has left the party.' });
    h.settings(COOP);
    expect(h.command(0, { type: 'start', event: { format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m1', 'm2']] } }))
      .toMatchObject({ ok: false, message: 'A co-op score attack needs at least two teams.' });
    // Co-op teams all play at once, so one member cannot be on two of them.
    expect(h.command(0, { type: 'start', event: { format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m1', 'm2'], ['m1', 'm3']] } }))
      .toMatchObject({ ok: false, message: 'A member can be on only one team.' });
    expect(h.poll(0).event).toBeNull();
    h.settings({ ...COOP, playersPerGame: 6 });
    expect(h.command(0, { type: 'start', event: { format: 'bracket', schedule: 'parallel', bestOf: 1 } }))
      .toMatchObject({ ok: false, message: 'An event needs at least two teams.' });
  });

  it('locks the setup while an event runs, and frees it after a cancel', () => {
    const h = harness();
    h.party(2);
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m1', 'm2']] });
    expect(h.command(0, { type: 'settings', settings: BLITZ })).toMatchObject({ ok: false, status: 409 });
    expect(h.command(0, { type: 'start', event: { format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m1', 'm2']] } }))
      .toMatchObject({ ok: false, message: 'An event is already running.' });
    value(h.command(0, { type: 'cancel' }));
    expect(h.command(0, { type: 'cancel' })).toMatchObject({ ok: false, message: 'No event is running.' });
    expect(h.settings(BLITZ).settings).toEqual(BLITZ);
  });
});

describe('party game rooms', () => {
  it('reserves every seat by identity, fills the rest with CPUs at the chosen tier and has no host', () => {
    const h = harness();
    h.party(3);
    h.settings({ ...VERSUS, playersPerGame: 4, cpu: 'ace' });
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m2', 'm3']] });
    const [room] = h.rooms();
    expect(room!.isParty).toBe(true);
    expect(room!.state()).toMatchObject({ visibility: 'private', name: null, phase: 'lobby', matchMode: 'versus', gameMode: 'marathon' });
    expect(room!.state().players.map((player) => [player.id, player.name, player.bot?.difficulty ?? null, player.connected, player.host]))
      .toEqual([
        ['p1', 'Anon-10001', null, false, false], ['p2', 'Anon-10002', null, false, false],
        ['p3', 'CPU', 'ace', true, false], ['p4', 'CPU 2', 'ace', true, false],
      ]);
    const player = h.enter(room!, 2);
    expect(player.playerId).toBe('p2');
    const watcher = h.enter(room!, 0);
    expect(watcher.playerId).toMatch(/^s\d+$/);
    expect(room!.member('p2')?.connected).toBe(true);
    expect(room!.state().players.every((entry) => !entry.host)).toBe(true);
    expect(room!.configure('p2', { matchMode: 'versusWar', gameMode: 'marathon', extended: false, powers: false }, room!.lobbyRevision)).toBe(false);
    expect(h.registry.sweep()).toBe(0);
  });

  it('uses the party setup for every match type: War, Powers, Team War, Co-op Wide, Chill and Tactics', () => {
    const cases: Array<[PartySettings, Record<string, unknown>]> = [
      [{ ...VERSUS, game: 'war' }, { matchMode: 'versusWar', powers: false }],
      [{ ...VERSUS, game: 'powers', gameMode: 'cosmic' }, { matchMode: 'versusWar', powers: true, gameMode: 'cosmic' }],
      [{ ...PAIRS, gameMode: 'chill', chillLevel: 7 }, { matchMode: 'teamWar', chillLevel: 7, teamOrder: [0, 1, 2, 3] }],
      [{ ...COOP, game: 'coopWide', gameMode: 'sprint' }, { matchMode: 'coop', extended: true, gameMode: 'sprint' }],
      [TACTICS, { tactics: { length: 'quick' } }],
    ];
    for (const [settings, expected] of cases) {
      const h = harness();
      h.party(4);
      h.settings(settings);
      h.start({ format: 'bracket', schedule: 'parallel', bestOf: 1 });
      expect(h.rooms()[0]!.state(), settings.game).toMatchObject(expected);
    }
  });

  it('starts as soon as every seat is claimed, and covers a no-show with a CPU after the wait', () => {
    const h = harness();
    h.party(3);
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m2', 'm3']] });
    const [room] = h.rooms();
    h.enter(room!, 1);
    h.service.tick();
    expect(room!.phase).toBe('lobby');
    h.advance(TIMINGS.firstGameWaitMs);
    h.service.tick();
    expect(room!.phase).toBe('playing');
    room!.checkDeadlines();
    expect(room!.state().players.find((player) => player.id === 'p2')).toMatchObject({ connected: false, substituteBot: { difficulty: 'normal' } });
    expect(room!.state().botAssisted).toBe(true);
    // The member reclaims the seat by identity, without a resume token.
    const returning = h.enter(room!, 2);
    expect(returning.playerId).toBe('p2');
    expect(room!.state().players.find((player) => player.id === 'p2')).not.toHaveProperty('substituteBot');

    const quick = harness();
    quick.party(2);
    quick.start({ format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m1', 'm2']] });
    const [ready] = quick.rooms();
    quick.enter(ready!, 0);
    quick.enter(ready!, 1);
    expect(ready!.phase).toBe('playing');
  });

  it('opens every manual game at once in parallel, and one at a time in sequence', () => {
    const groups = [['m1', 'm2'], ['m3', 'm4'], ['m5', 'm6']];
    const parallel = harness();
    parallel.party(6);
    parallel.start({ format: 'manual', schedule: 'parallel', bestOf: 1, groups });
    expect(parallel.rooms()).toHaveLength(3);
    expect(parallel.poll(0).event!.matches.map((entry) => entry.status)).toEqual(['playing', 'playing', 'playing']);

    const sequential = harness();
    sequential.party(6);
    sequential.start({ format: 'manual', schedule: 'sequential', bestOf: 1, groups });
    expect(sequential.rooms()).toHaveLength(1);
    const [first] = sequential.rooms();
    sequential.seatAll(first!);
    sequential.run([first!], ['p1']);
    // Results first, then everyone is back in the lobby: the next game waits out the break even though
    // its players did not just play.
    sequential.advance(TIMINGS.resultsMs);
    sequential.service.tick();
    expect(sequential.registry.get(first!.code)).toBeUndefined();
    let view = sequential.poll(0);
    expect(view.event!.matches.map((entry) => entry.status)).toEqual(['done', 'ready', 'ready']);
    expect(view.event!.nextGameAt).toEqual({ m1: sequential.now() - TIMINGS.resultsMs + BREAK_MS });
    sequential.advance(BREAK_MS - TIMINGS.resultsMs);
    sequential.service.tick();
    view = sequential.poll(0);
    expect(view.event!.matches.map((entry) => entry.status)).toEqual(['done', 'playing', 'ready']);
    expect(view.event!.nextGameAt).toEqual({});
  });

  it('gives each member a break before their next game, while other games open at once', () => {
    const h = harness();
    h.party(4);
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 1, breakSeconds: 10, groups: [['m1', 'm2']] });
    // m2 is busy, so their next game queues; m3 and m4 are free and start straight away.
    value(h.command(0, { type: 'addGame', group: ['m2', 'm3'] }));
    const [first] = h.rooms();
    h.seatAll(first!);
    h.run([first!], ['p1']);
    let view = h.poll(0);
    expect(view.event!.breakSeconds).toBe(10);
    expect(match(view, 'm1').status).toBe('ready');
    expect(view.event!.nextGameAt.m1).toBe(h.now() + 10_000);
    value(h.command(0, { type: 'addGame', group: ['m3', 'm4'] }));
    expect(match(h.poll(0), 'm2').status).toBe('playing');
    // m3 is now playing, so m1 waits for them as well as for m2's break.
    h.advance(10_000);
    h.service.tick();
    view = h.poll(0);
    expect(match(view, 'm1').status).toBe('ready');
    expect(view.event!.nextGameAt.m1).toBeUndefined();
  });

  it('keeps every member in one game at a time in a parallel round robin', () => {
    const h = harness();
    h.party(4);
    h.start({ format: 'roundRobin', schedule: 'parallel', bestOf: 1 });
    const view = h.poll(0);
    expect(view.event!.matches).toHaveLength(6);
    const playing = view.event!.matches.filter((entry) => entry.status === 'playing');
    expect(playing).toHaveLength(2);
    expect(new Set(playing.flatMap((entry) => entry.sides)).size).toBe(4);
  });

  it('adds games to a running manual event, but never to a co-op score attack', () => {
    const h = harness();
    h.party(4);
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m1', 'm2']] });
    value(h.command(0, { type: 'addGame', group: ['m3', 'm4'] }));
    expect(h.rooms()).toHaveLength(2);
    expect(h.command(0, { type: 'addGame', group: ['m3', 'm9'] })).toMatchObject({ ok: false });
    value(h.command(0, { type: 'cancel' }));
    expect(h.command(0, { type: 'addGame', group: ['m3', 'm4'] })).toMatchObject({ ok: false });
    h.settings(COOP);
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m1'], ['m2']] });
    expect(h.command(0, { type: 'addGame', group: ['m3', 'm4'] }))
      .toMatchObject({ ok: false, message: 'A co-op score attack already includes every team.' });
  });

  it('closes every game room when the host cancels, and the unfinished series counts nothing', () => {
    const h = harness();
    h.party(2);
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 3, groups: [['m1', 'm2']] });
    const [room] = h.rooms();
    const player = h.enter(room!, 1);
    h.enter(room!, 0);
    h.run([room!], ['p1']);
    value(h.command(0, { type: 'cancel' }));
    expect(h.registry.get(room!.code)).toBeUndefined();
    expect(player.received.at(-1)).toMatchObject({ type: 'error', code: 'roomNotFound', message: 'The host cancelled this event.' });
    const view = h.poll(0);
    expect(view.event).toMatchObject({ status: 'cancelled', rooms: {} });
    expect(match(view, 'm0')).toMatchObject({ wins: [0, 1], games: [expect.anything()] });
    expect(view.standings).toEqual([]);
  });

  it('closes parties and their games before a handover freeze, leaving ordinary rooms to transfer', () => {
    const h = harness();
    h.party(2);
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m1', 'm2']] });
    const [room] = h.rooms();
    const ordinary = h.registry.create('private');
    const checkpoint = h.registry.freezeForHandoff();
    expect(checkpoint.rooms.map((saved) => saved.code)).toEqual([ordinary.code]);
    expect(h.service.size).toBe(0);
    expect(h.registry.get(room!.code)).toBeUndefined();
  });
});

describe('party series and standings', () => {
  it('plays a best of three to two wins with a lobby break between games, then records standings', () => {
    const h = harness();
    h.party(2);
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 3, breakSeconds: 5, groups: [['m1', 'm2']] });
    const [room] = h.rooms();
    const player = h.enter(room!, 0);
    h.enter(room!, 1);
    const first = room!.matchConfig!.seed;
    // p1 tops out, so p2 (m2) survives and wins.
    h.run([room!], ['p1']);
    let view = h.poll(0);
    const ends = h.now();
    expect(match(view, 'm0')).toMatchObject({ status: 'playing', wins: [0, 1] });
    expect(view.event!.nextGameAt.m0).toBe(ends + 5_000);
    // The results stay up briefly; then the room closes and the players are back in the party lobby.
    h.service.tick();
    expect(room!.phase).toBe('results');
    h.advance(TIMINGS.resultsMs);
    h.service.tick();
    expect(h.registry.get(room!.code)).toBeUndefined();
    expect(player.received.at(-1)).toMatchObject({ type: 'error', code: 'roomNotFound', message: 'Back to the party for a short break.' });
    view = h.poll(0);
    expect(view.event!.rooms).toEqual({});
    expect(match(view, 'm0')).toMatchObject({ status: 'playing', wins: [0, 1] });
    expect(view.event!.nextGameAt.m0).toBe(ends + 5_000);
    h.advance(5_000 - TIMINGS.resultsMs - 1);
    h.service.tick();
    expect(h.poll(0).event!.rooms).toEqual({});
    // The break is over: a fresh room opens for game two, with the seats reserved again.
    h.advance(1);
    h.service.tick();
    const [second] = h.rooms();
    expect(second!.code).not.toBe(room!.code);
    expect(second!.phase).toBe('lobby');
    expect(h.poll(0).event!.nextGameAt).toEqual({});
    h.seatAll(second!);
    expect(second!.phase).toBe('playing');
    expect(second!.matchConfig!.seed).not.toBe(first);
    h.run([second!], ['p1']);
    view = h.poll(0);
    expect(match(view, 'm0')).toMatchObject({ status: 'done', winner: 1, wins: [0, 2] });
    expect(view.event!.status).toBe('finished');
    expect(view.standings.map((row) => [row.member, row.games, row.wins, row.losses])).toEqual([['m2', 2, 2, 0], ['m1', 2, 0, 2]]);
    expect(h.registry.get(second!.code)).toBe(second);
    h.advance(TIMINGS.resultsMs);
    h.service.tick();
    expect(h.registry.get(second!.code)).toBeUndefined();
  });

  it('never keeps a results room open longer than a short break', () => {
    const h = harness({ ...TIMINGS, resultsMs: 8_000 });
    h.party(2);
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 3, breakSeconds: 5, groups: [['m1', 'm2']] });
    const [room] = h.rooms();
    h.seatAll(room!);
    h.run([room!], ['p1']);
    h.advance(5_000);
    h.service.tick();
    const [second] = h.rooms();
    expect(h.registry.get(room!.code)).toBeUndefined();
    expect(second!.code).not.toBe(room!.code);
  });

  it('runs a sequential bracket to a champion, the second semifinal waiting for the first', () => {
    const h = harness();
    h.party(4);
    h.start({ format: 'bracket', schedule: 'sequential', bestOf: 1 });
    let view = h.poll(0);
    expect(view.event!.matches.map((entry) => [entry.id, entry.status])).toEqual([['b0-0', 'playing'], ['b0-1', 'ready'], ['b1-0', 'pending']]);
    for (let game = 0; game < 3; game++) {
      const [room] = h.rooms();
      h.seatAll(room!);
      h.run([room!], ['p1']);
      h.advance(BREAK_MS);
      h.service.tick();
    }
    view = h.poll(0);
    expect(view.event!.status).toBe('finished');
    const final = match(view, 'b1-0');
    expect(view.event!.champion).toBe(final.sides[1]);
    expect(view.standings[0]).toMatchObject({ wins: 2, losses: 0 });
    expect(view.standings.reduce((sum, row) => sum + row.games, 0)).toBe(6);
  });

  it('credits both Team War partners with their team result', () => {
    const h = harness();
    h.party(4);
    h.settings(PAIRS);
    h.start({ format: 'bracket', schedule: 'parallel', bestOf: 1 });
    const [room] = h.rooms();
    expect(room!.state().players).toHaveLength(4);
    h.seatAll(room!);
    // Team A's pilots both drop: their shared well tops out and Team B wins.
    h.run([room!], ['p1', 'p2']);
    const view = h.poll(0);
    const winners = view.event!.entrants[match(view, 'b0-0').sides[1]!]!.members;
    expect(view.event!.champion).toBe(match(view, 'b0-0').sides[1]);
    expect(view.standings.filter((row) => row.wins === 1).map((row) => row.member).sort()).toEqual([...winners].sort());
    expect(view.standings).toHaveLength(4);
  });

  it('gives a CPU-filled game to the best human, never the CPU', () => {
    const h = harness();
    h.party(2);
    h.settings({ ...BLITZ, playersPerGame: 3 });
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m1', 'm2']] });
    const [room] = h.rooms();
    h.seatAll(room!);
    // Blitz runs out the clock; p2 scores with hard drops and finishes first among humans.
    h.run([room!], ['p2']);
    const view = h.poll(0);
    expect(match(view, 'm0')).toMatchObject({ status: 'done', winner: 1 });
    expect(view.standings.map((row) => row.member)).toEqual(['m2', 'm1']);
  });

  it('plays co-op teams in their own wells on the same deal, and ranks teams by score', () => {
    const h = harness();
    h.party(3);
    h.settings(COOP);
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m1', 'm2'], ['m3']] });
    const rooms = h.rooms();
    expect(rooms).toHaveLength(2);
    expect(rooms.map((room) => room.state().players.map((player) => player.bot?.difficulty ?? player.name)))
      .toEqual([['Anon-10000', 'Anon-10001'], ['Anon-10002', 'easy']]);
    for (const room of rooms) h.seatAll(room);
    expect(rooms.map((room) => room.phase)).toEqual(['playing', 'playing']);
    expect(rooms[0]!.matchConfig!.seed).toBe(rooms[1]!.matchConfig!.seed);
    // Only team 1's pilots score; Blitz ends both wells together and team 1 wins.
    h.run([rooms[0]!], ['p1', 'p2']);
    h.run([rooms[1]!], []);
    const view = h.poll(0);
    const game = match(view, 'm0').games[0]!;
    expect(game.winner).toBe(0);
    expect(game.seats.filter((seat) => seat.side === 0).map((seat) => seat.rank)).toEqual([1, 1]);
    const team = game.seats[0]!.score;
    expect(team).toBeGreaterThan(0);
    expect(game.seats.filter((seat) => seat.side === 0).every((seat) => seat.score === team)).toBe(true);
    expect(view.standings.map((row) => [row.member, row.wins, row.score])).toEqual([['m1', 1, team], ['m2', 1, team], ['m3', 0, 0]]);
    // The finished wells stay open briefly for their results, then close.
    expect(Object.values(view.event!.rooms).flat()).toEqual(rooms.map((room) => room.code));
    h.advance(TIMINGS.resultsMs);
    h.service.tick();
    expect(h.poll(0).event!.rooms).toEqual({});
    expect(rooms.map((room) => h.registry.get(room.code))).toEqual([undefined, undefined]);
  });

  it('records a Tactics game from its final standings', () => {
    const h = harness();
    h.party(2);
    h.settings(TACTICS);
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 1, groups: [['m1', 'm2']] });
    const [room] = h.rooms();
    h.seatAll(room!);
    expect(room!.phase).toBe('playing');
    // Every turn runs out its clock, which drops the default piece.
    for (let turn = 0; turn < 200 && room!.phase === 'playing'; turn++) {
      h.advance(65_000);
      room!.checkDeadlines();
    }
    expect(room!.phase).toBe('results');
    const view = h.poll(0);
    expect(match(view, 'm0').status).toBe('done');
    expect(match(view, 'm0').games[0]!.seats.map((seat) => seat.member)).toEqual(['m1', 'm2']);
    expect(view.standings).toHaveLength(2);
  });

  it('shows rooms, wins and the between-games countdown in every member\u2019s view', () => {
    const h = harness();
    h.party(4);
    h.start({ format: 'manual', schedule: 'parallel', bestOf: 3, groups: [['m3', 'm4']] });
    const [room] = h.rooms();
    const view = h.poll(1);
    expect(view.you).toBe('m2');
    expect(view.event!.rooms).toEqual({ m0: [room!.code] });
    expect(JSON.stringify(view)).not.toContain('device-');
    expect(JSON.stringify(view)).not.toContain('party-token');
  });
});
