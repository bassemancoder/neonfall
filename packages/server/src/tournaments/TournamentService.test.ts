import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NETWORK_PROTOCOL_VERSION, SNAPSHOT_EVERY_TICKS, TOURNAMENT_MAX_ENTRANTS, TOURNAMENT_PREVIEW_PIECES, isTournamentReplay, tournamentTime,
  type ServerMessage, type TournamentMe, type TournamentTime,
} from '@neonfall/core/net';
import { Connection } from '../net/Connection';
import type { Room } from '../rooms/Room';
import { RoomRegistry } from '../rooms/RoomRegistry';
import { manualClock, snapshotRebuilder } from '../rooms/testHelpers';
import { TournamentService, type TournamentTimings } from './TournamentService';
import { MemoryTournamentStore } from './TournamentStore';
import { devTournamentFrom, tournamentHostsFrom } from './config';
import { captureLogs } from '../log';
import { MemoryProfileStore } from '../profiles/ProfileStore';

const GAME_TICKS = 30;
const TIMINGS: Partial<TournamentTimings> = {
  gameTicks: GAME_TICKS, firstGameWaitMs: 5_000, nextGameWaitMs: 5_000, betweenGamesMs: 1_000, lingerMs: 1_000, startHoldMs: 0,
};

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }); });
afterEach(() => { vi.useRealTimers(); });

const settle = async () => {
  for (let index = 0; index < 20; index++) await new Promise((resolve) => setImmediate(resolve));
};

const principal = (index: number) => ({ ownerId: `acct:owner-${index}`, leaderboardName: `Player${index}`, account: String(index).padStart(22, 'a') });

function harness(options: { store?: MemoryTournamentStore; profiles?: MemoryProfileStore; time?: TournamentTime; timings?: Partial<TournamentTimings>; now?: number } = {}) {
  const time = options.time ?? tournamentTime('2026-09-28', 'jst');
  let now = options.now ?? time.registrationOpensAt;
  let counter = 0;
  let random = 0;
  const clocks: ReturnType<typeof manualClock>[] = [];
  const registry = new RoomRegistry({
    shardId: 0, randomInt: (bound) => (random += 7) % bound, token: () => `token-${counter++}`, now: () => now,
  });
  const store = options.store ?? new MemoryTournamentStore();
  const service = new TournamentService({
    ...(options.profiles ? { profiles: options.profiles } : {}),
    store, registry, hostShards: { est22: 2, jst: 0, jst22: 0, utc: 1, utc22: 1, est: 2 }, shardId: 0, now: () => now,
    createClock: () => {
      const clock = manualClock();
      clocks.push(clock);
      return clock;
    },
    timings: { ...TIMINGS, ...options.timings }, remoteCacheMs: 0, rankingCacheMs: 0,
  });
  const at = (value: number) => { now = value; };
  const advance = (ms: number) => { now += ms; };
  const me = async (index: number) => service.me(time.id, principal(index)) as Promise<TournamentMe>;
  const join = (index: number, code: string) => {
    const room = registry.get(code)!;
    const admission = room.tournamentAdmission(principal(index).ownerId);
    expect(admission.kind).toBe('player');
    room.join(principal(index).leaderboardName, () => {}, false, {
      clientId: principal(index).ownerId, leaderboardName: principal(index).leaderboardName,
    });
    service.onPresence(room);
    return room;
  };
  const play = (room: Room, winner: 0 | 1) => {
    const matchId = room.roundId!;
    expect(room.phase).toBe('playing');
    expect(room.enqueue(`p${winner + 1}`, ['hardDrop'], matchId)).toBe(true);
    clocks.at(-1)!.tick(GAME_TICKS + 1);
    expect(room.phase).toBe('results');
  };
  /** Joins both players, then wins two games for the given side. */
  const decide = async (first: number, second: number, winner: 0 | 1) => {
    const code = (await me(first)).roomCode!;
    expect((await me(second)).roomCode).toBe(code);
    join(first, code);
    const room = join(second, code);
    play(room, winner);
    advance(1_000);
    service.tick();
    expect(room.phase).toBe('playing');
    play(room, winner);
    await settle();
    return room;
  };
  return { time, service, store, registry, clocks, at, advance, me, join, play, decide, now: () => now };
}

async function startWith(h: ReturnType<typeof harness>, count: number) {
  for (let index = 0; index < count; index++) expect((await h.service.register(h.time.id, principal(index))) as TournamentMe).toMatchObject({ state: 'registered' });
  h.at(h.time.startsAt - 1_000);
  for (let index = 0; index < count; index++) await h.me(index);
  h.at(h.time.startsAt);
  h.service.tick();
  await settle();
  h.service.tick();
  await settle();
}

describe('tournament registration', () => {
  it('opens 15 minutes before the start, closes at the start and refuses other shards\u2019 slots', async () => {
    const h = harness();
    h.at(h.time.registrationOpensAt - 1);
    expect(await h.service.register(h.time.id, principal(0))).toBe('closed');
    h.at(h.time.registrationOpensAt);
    expect(await h.service.register(h.time.id, principal(0))).toMatchObject({ state: 'registered', rating: 1500 });
    expect(await h.service.register(h.time.id, principal(0))).toMatchObject({ state: 'registered' });
    expect(await h.service.unregister(h.time.id, principal(0))).toMatchObject({ state: 'notRegistered' });
    h.at(h.time.startsAt);
    expect(await h.service.register(h.time.id, principal(1))).toBe('closed');
    expect(await h.service.register(tournamentTime('2026-09-28', 'utc').id, principal(1))).toBe('notHost');
    expect(await h.service.register('tournament:2020-01-01:jst', principal(1))).toBe('notFound');
  });

  it('never admits more than 64 entrants, even when requests arrive together', async () => {
    const h = harness();
    const results = await Promise.all(Array.from({ length: TOURNAMENT_MAX_ENTRANTS + 6 }, (_, index) =>
      h.service.register(h.time.id, principal(index))));
    expect(results.filter((result) => typeof result === 'object')).toHaveLength(TOURNAMENT_MAX_ENTRANTS);
    expect(results.filter((result) => result === 'full')).toHaveLength(6);
    expect(await h.store.registrationCount(h.time.id)).toBe(TOURNAMENT_MAX_ENTRANTS);
  });

  it('drops registered players who were not in the lobby at the start, and cancels below two', async () => {
    const h = harness();
    for (let index = 0; index < 3; index++) await h.service.register(h.time.id, principal(index));
    h.at(h.time.startsAt - 30_000);
    await h.me(0);
    await h.me(1);
    h.at(h.time.startsAt);
    h.service.tick();
    await settle();
    expect(await h.me(2)).toMatchObject({ state: 'dropped' });
    expect((await h.service.view(h.time.id))!.entrants.map((entrant) => [entrant.name, entrant.dropped]))
      .toEqual([['Player0', false], ['Player1', false], ['Player2', true]]);

    const lonely = harness({ time: tournamentTime('2026-09-29', 'jst') });
    await lonely.service.register(lonely.time.id, principal(0));
    lonely.at(lonely.time.startsAt);
    lonely.service.tick();
    await settle();
    expect(await lonely.me(0)).toMatchObject({ state: 'cancelled' });
    expect((await lonely.service.catalog()).tournaments.find((summary) => summary.id === lonely.time.id)!.status).toBe('cancelled');
  });
});

describe('a live tournament', () => {
  it('awards both participants, retries profiles independently and preserves frozen account identity', async () => {
    const profiles = new MemoryProfileStore();
    const h = harness({ profiles });
    await startWith(h, 2);
    expect((await h.store.loadState(h.time.id))!.state.entrants.map((entrant) => entrant.account)).toEqual([principal(0).account, principal(1).account]);
    const award = vi.spyOn(profiles, 'award').mockRejectedValueOnce(new Error('profile unavailable'));
    await h.decide(0, 1, 0);
    expect((await h.service.ranking()).entries.find((entry) => entry.name === 'Player0')).toMatchObject({ titles: 1, matchWins: 1 });
    expect(await profiles.read(principal(0).account)).toBeNull();
    h.advance(5_000);
    for (let index = 0; index < 3; index++) { h.service.tick(); await settle(); }
    expect(Object.keys((await profiles.read(principal(0).account))!.unlocks).sort()).toEqual(['tournament_champion', 'tournament_first_match', 'tournament_first_win']);
    expect(Object.keys((await profiles.read(principal(1).account))!.unlocks)).toEqual(['tournament_first_match']);
    const games = (await h.store.loadState(h.time.id))!.state.bracket!.matches.find((match) => match.id === 'r1m0')!.games;
    expect(games).toHaveLength(2);
    for (const side of [0, 1] as const) {
      const sum = (field: 'lines' | 'pieces' | 'ticks') => games.reduce((total, game) => total + game[field]![side], 0);
      expect(award).toHaveBeenCalledWith(principal(side).account, expect.objectContaining({
        kind: 'tournamentMatch', lines: {
          key: `tournament:${h.time.id}:r1m0:${side}`, count: sum('lines'),
          played: { games: 2, pieces: sum('pieces'), ticks: sum('ticks') },
        },
      }), expect.any(Number));
      expect((await profiles.read(principal(side).account))!.progress.totals)
        .toEqual({ games: 2, lines: sum('lines'), pieces: sum('pieces'), ticks: sum('ticks') });
    }
    expect(JSON.stringify(await h.service.view(h.time.id))).not.toMatch(/"(lines|pieces|ticks)"/);
    const calls = award.mock.calls.length;
    const recovered = harness({ profiles, store: h.store, now: h.now() });
    await recovered.service.view(h.time.id);
    recovered.service.tick();
    await settle();
    expect(award.mock.calls).toHaveLength(calls);
    expect((await recovered.service.ranking()).entries.find((entry) => entry.name === 'Player0')).toMatchObject({ titles: 1, matchWins: 1 });
  });

  it('an official walkover champion gains only the title achievement', async () => {
    const profiles = new MemoryProfileStore();
    const h = harness({ profiles });
    await startWith(h, 2);
    h.join(0, (await h.me(0)).roomCode!);
    h.advance(5_000);
    for (let index = 0; index < 3; index++) { h.service.tick(); await settle(); }
    expect(Object.keys((await profiles.read(principal(0).account))!.unlocks)).toEqual(['tournament_champion']);
    expect(await profiles.read(principal(1).account)).toBeNull();
  });

  it('checkpoints each participant so a one-write refill cannot starve the runner-up', async () => {
    const profiles = new MemoryProfileStore();
    const h = harness({ profiles });
    const award = profiles.award.bind(profiles);
    let tokens = 1;
    vi.spyOn(profiles, 'award').mockImplementation(async (...args) => {
      if (tokens === 0) throw new Error('budget busy');
      tokens--;
      await award(...args);
    });
    await startWith(h, 2);
    await h.decide(0, 1, 0);
    h.service.tick();
    await settle();
    for (let refill = 0; refill < 2; refill++) {
      tokens = 1;
      h.advance(5_000);
      h.service.tick();
      await settle();
    }
    expect((await profiles.read(principal(1).account))!.unlocks.tournament_first_match).toBeDefined();
    expect((await profiles.read(principal(0).account))!.unlocks.tournament_champion).toBeDefined();
  });

  it('seeds by rating, plays best-of-three series, crowns a champion and updates ratings once', async () => {
    const h = harness();
    await h.store.updateRating(principal(3).ownerId, () => ({
      ...principal(3), name: 'Player3', rating: 1700, ratedMatches: 12, matchWins: 8, titles: 1, applied: [], firstRatedAt: 1, updatedAt: 1,
    }));
    await startWith(h, 4);
    const view = (await h.service.view(h.time.id))!;
    expect(view.summary).toMatchObject({ status: 'running', rounds: 2, currentRound: 1, entrants: 4 });
    expect(view.entrants[0]).toMatchObject({ name: 'Player3', rating: 1700, seed: 1 });
    expect(await h.me(3)).toMatchObject({ state: 'ready', seed: 1, round: 1, opponent: { name: 'Player2' } });

    // Seed 1 (Player3) meets seed 4 (Player2); seed 2 (Player0) meets seed 3 (Player1).
    await h.decide(3, 2, 1);
    expect(await h.me(3)).toMatchObject({ state: 'eliminated' });
    expect(await h.me(2)).toMatchObject({ state: 'waiting' });
    await h.decide(0, 1, 0);

    const semis = await h.service.ranking();
    expect(semis.entries.find((entry) => entry.name === 'Player2')).toMatchObject({ ratedMatches: 1, matchWins: 1 });
    expect(semis.entries.find((entry) => entry.name === 'Player2')!.rating).toBeGreaterThan(1500 + 24);
    expect(semis.entries.find((entry) => entry.name === 'Player3')!.rating).toBeLessThan(1700);

    expect(await h.me(2)).toMatchObject({ state: 'ready', round: 2, opponent: { name: 'Player0' } });
    const catalog = await h.service.catalog();
    expect(catalog.tournaments.find((summary) => summary.id === h.time.id)!.live).toEqual([
      expect.objectContaining({ matchId: 'r2m0', round: 2, names: ['Player2', 'Player0'] }),
    ]);
    await h.decide(2, 0, 0);
    h.service.tick();
    await settle();

    expect(await h.me(2)).toMatchObject({ state: 'champion' });
    expect(await h.me(0)).toMatchObject({ state: 'eliminated' });
    const finished = (await h.service.view(h.time.id))!;
    expect(finished.summary).toMatchObject({ status: 'finished', champion: 'Player2', currentRound: 2 });
    const ranking = await h.service.ranking(principal(2).ownerId);
    // Player3 keeps the higher rating after one upset loss, so the champion ranks second.
    expect(ranking.own).toMatchObject({ name: 'Player2', rank: 2, ratedMatches: 2, matchWins: 2, titles: 1, isMine: true });

    // Recovery or a repeated pump must never charge the same series twice.
    const before = await h.store.ratings([principal(2).ownerId]);
    h.service.tick();
    await settle();
    expect(await h.store.ratings([principal(2).ownerId])).toEqual(before);
  });

  it('awards a walkover to the player who showed up, without changing ratings', async () => {
    const h = harness();
    await startWith(h, 2);
    const code = (await h.me(0)).roomCode!;
    h.join(0, code);
    h.advance(4_999);
    h.service.tick();
    expect(await h.me(0)).toMatchObject({ state: 'ready' });
    h.advance(1);
    h.service.tick();
    await settle();
    expect(await h.me(0)).toMatchObject({ state: 'champion' });
    expect((await h.service.view(h.time.id))!.matches[0]).toMatchObject({ end: 'walkover', winner: 0 });
    expect((await h.service.ranking()).entries).toEqual([expect.objectContaining({ name: 'Player0', titles: 1, ratedMatches: 0 })]);

    // The finished final's room lingers, and handovers wait until it closes.
    expect(h.registry.get(code)).toBeDefined();
    expect(h.service.busyReason()).toMatch(/match rooms open/);
    h.advance(1_000);
    h.service.tick();
    expect(h.registry.get(code)).toBeUndefined();
    expect(h.service.busyReason()).toBeNull();
  });

  it('retries a partly saved rating with the same pre-match pair', async () => {
    const h = harness();
    const update = h.store.updateRating.bind(h.store);
    let ratingWrites = 0;
    vi.spyOn(h.store, 'updateRating').mockImplementation(async (ownerId, change) => {
      // The loser's write (the second series write) fails once, after the winner's succeeded.
      const series = change(null)?.applied.some((key) => key.endsWith(':r1m0'));
      if (series && ++ratingWrites === 2) throw new Error('store busy');
      return update(ownerId, change);
    });
    await startWith(h, 2);
    await h.decide(0, 1, 0);
    expect((await h.service.ranking()).entries.map((entry) => entry.ratedMatches)).toEqual([1]);
    h.service.tick();
    await settle();
    const ratings = (await h.service.ranking()).entries.map((entry) => entry.rating).sort();
    expect(ratings).toEqual([1476, 1524]);
  });

  it('rates each player\u2019s matches in bracket order, holding a later match until the earlier one saves', async () => {
    const h = harness();
    const update = h.store.updateRating.bind(h.store);
    let failing = true;
    vi.spyOn(h.store, 'updateRating').mockImplementation(async (ownerId, change) => {
      const semifinal = change(null)?.applied.some((key) => /:r1m\d+$/.test(key));
      if (failing && semifinal && ownerId === principal(2).ownerId) throw new Error('store busy');
      return update(ownerId, change);
    });
    await startWith(h, 4);
    // Equal ratings seed by registration: Player0 meets Player3 and Player1 meets Player2.
    await h.decide(0, 3, 0);
    await h.decide(1, 2, 1);
    await h.decide(0, 2, 1);
    h.service.tick();
    await settle();
    const matches = async (index: number) =>
      (await h.service.ranking()).entries.find((entry) => entry.name === `Player${index}`)?.ratedMatches ?? 0;
    // Player2's semifinal never saved, so the final waits instead of rating from a stale value.
    expect(await matches(2)).toBe(0);
    expect(await matches(0)).toBe(1);
    failing = false;
    for (let pass = 0; pass < 3; pass++) {
      h.service.tick();
      await settle();
    }
    expect(await matches(2)).toBe(2);
    expect(await matches(0)).toBe(2);
  });

  it('holds each game for its start countdown: no ticks and no input until it ends', async () => {
    const h = harness({ timings: { startHoldMs: 3_000 } });
    await startWith(h, 2);
    const code = (await h.me(0)).roomCode!;
    h.join(0, code);
    const room = h.join(1, code);
    expect(room.phase).toBe('playing');
    const matchId = room.roundId!;
    expect(room.state().tournament?.gameStartsAt).toBe(h.now() + 3_000);
    expect(room.startHeld).toBe(true);
    expect(room.enqueue('p1', ['hardDrop'], matchId)).toBe(false);
    h.clocks.at(-1)!.tick(GAME_TICKS + 1);
    expect(room.phase).toBe('playing');

    h.advance(3_000);
    expect(room.startHeld).toBe(false);
    expect(room.enqueue('p1', ['hardDrop'], matchId)).toBe(true);
    h.clocks.at(-1)!.tick(GAME_TICKS + 1);
    expect(room.phase).toBe('results');
    expect(room.state().tournament?.gameStartsAt).toBeUndefined();
  });

  it('lets anyone watch the semifinals and final but no earlier round', async () => {
    const h = harness();
    await startWith(h, 5);
    const view = (await h.service.view(h.time.id))!;
    expect(view.summary.rounds).toBe(3);
    const firstRound = view.matches.find((match) => match.round === 1 && match.status === 'ready')!;
    expect(firstRound.watchable).toBe(false);
    expect(firstRound.roomCode).toBeUndefined();
    const code = (await h.me(3)).roomCode!;
    const room = h.registry.get(code)!;
    expect(room.tournamentAdmission(undefined)).toMatchObject({ kind: 'reject', code: 'roomFull' });
    expect(room.tournamentAdmission('acct:stranger')).toMatchObject({ kind: 'reject' });
    expect(room.state().tournament).toMatchObject({ round: 1, rounds: 3, watchable: false, bestOf: 3 });
    expect(room.state().maxSpectators).toBe(0);
  });

  it('keeps watchers out of the game and caps them at 32 in the final', async () => {
    const h = harness();
    await startWith(h, 2);
    const code = (await h.me(0)).roomCode!;
    const room = h.registry.get(code)!;
    expect(room.state().maxSpectators).toBe(32);
    for (let index = 0; index < 32; index++) {
      expect(room.tournamentAdmission(undefined).kind).toBe('spectator');
      room.join(`Watcher${index}`, () => {}, true);
    }
    expect(room.tournamentAdmission(undefined)).toMatchObject({ kind: 'reject', code: 'spectatorsFull' });
    h.join(0, code);
    expect(room.phase).toBe('lobby');
    h.join(1, code);
    expect(room.phase).toBe('playing');
    expect(room.state().players.filter((player) => !player.spectator).map((player) => player.name)).toEqual(['Player0', 'Player1']);
  });

  it('gives a returning player their seat back by account, even without a resume token', async () => {
    const h = harness();
    await startWith(h, 2);
    const code = (await h.me(0)).roomCode!;
    h.join(0, code);
    const room = h.join(1, code);
    expect(room.phase).toBe('playing');
    room.disconnect('p2');
    const admission = room.tournamentAdmission(principal(1).ownerId);
    expect(admission.kind).toBe('resume');
    const messages: ServerMessage[] = [];
    if (admission.kind === 'resume') expect(room.resume(admission.member, (message) => messages.push(message), true)).toBe(true);
    expect(room.state().players.find((player) => player.id === 'p2')).toMatchObject({ connected: true, name: 'Player1' });
  });

  it('recovers a running bracket from the store after a restart and reopens its rooms', async () => {
    const first = harness();
    await startWith(first, 2);
    const oldCode = (await first.me(0)).roomCode!;
    first.join(0, oldCode);
    const room = first.join(1, oldCode);
    first.play(room, 1);
    await settle();
    first.service.dispose();

    const second = harness({ store: first.store });
    second.at(first.now());
    second.service.tick();
    await settle();
    second.service.tick();
    await settle();
    const resumed = await second.me(0);
    expect(resumed).toMatchObject({ state: 'ready', wins: [0, 1] });
    expect(resumed.roomCode).toBeDefined();
    expect(second.registry.get(resumed.roomCode!)!.state().tournament).toMatchObject({ wins: [0, 1], games: 1 });
  });

  it('replays only the game a crash interrupted, keeping the series score and a full join window', async () => {
    const first = harness();
    await startWith(first, 2);
    const oldCode = (await first.me(0)).roomCode!;
    first.join(0, oldCode);
    const room = first.join(1, oldCode);
    first.play(room, 1);
    await settle();
    first.advance(1_000);
    first.service.tick();
    expect(room.phase).toBe('playing');
    const interrupted = room.roundId;
    await settle();
    first.service.dispose();

    const second = harness({ store: first.store, now: first.now() });
    second.service.tick();
    await settle();
    second.service.tick();
    await settle();
    const resumed = await second.me(0);
    expect(resumed).toMatchObject({ state: 'ready', wins: [0, 1] });
    expect(second.registry.get(resumed.roomCode!)!.state().tournament).toMatchObject({ wins: [0, 1], games: 1 });

    // The forfeit window starts when the room reopens, not when the crashed game began.
    second.advance(4_999);
    second.service.tick();
    expect(await second.me(1)).toMatchObject({ state: 'ready' });
    second.join(0, resumed.roomCode!);
    const reopened = second.join(1, resumed.roomCode!);
    expect(reopened.phase).toBe('playing');
    expect(reopened.roundId).not.toBe(interrupted);
    second.play(reopened, 1);
    await settle();
    expect(await second.me(1)).toMatchObject({ state: 'champion' });
    expect((await second.service.view(second.time.id))!.matches[0]).toMatchObject({ wins: [0, 2], games: [{ winner: 1 }, { winner: 1 }] });
  });

  it('gives open lobbies time to check in again when the host restarts around the start', async () => {
    const first = harness();
    for (let index = 0; index < 2; index++) await first.service.register(first.time.id, principal(index));
    first.at(first.time.startsAt - 30_000);
    await first.me(0);
    await first.me(1);
    first.service.dispose();

    // The restarted process lost every check-in; starting at once would cancel the tournament.
    const second = harness({ store: first.store, now: first.time.startsAt + 10_000 });
    second.service.tick();
    await settle();
    second.service.tick();
    await settle();
    expect((await second.service.view(second.time.id))!.summary.status).not.toBe('cancelled');
    await second.me(0);
    await second.me(1);
    second.advance(45_000);
    second.service.tick();
    await settle();
    expect(await second.me(0)).toMatchObject({ state: 'ready' });
  });

  it('retries the champion\u2019s title after a failed write', async () => {
    const h = harness();
    const update = h.store.updateRating.bind(h.store);
    let failTitle = true;
    vi.spyOn(h.store, 'updateRating').mockImplementation(async (ownerId, change) => {
      if (failTitle && change(null)?.applied.some((key) => key.endsWith(':title'))) {
        failTitle = false;
        throw new Error('store busy');
      }
      return update(ownerId, change);
    });
    await startWith(h, 2);
    await h.decide(0, 1, 0);
    const titles = async () => (await h.service.ranking()).entries.find((entry) => entry.name === 'Player0')?.titles;
    expect(await titles()).toBe(0);
    h.service.tick();
    await settle();
    expect(await titles()).toBe(1);
  });

  it('keeps ticking when one tournament throws, instead of crashing the shard', async () => {
    const h = harness();
    await startWith(h, 2);
    const code = (await h.me(0)).roomCode!;
    const capture = captureLogs();
    const get = vi.spyOn(h.registry, 'get').mockImplementation(() => { throw new Error('boom'); });
    try {
      expect(() => h.service.tick()).not.toThrow();
      expect(capture.records.some((record) => record.event === 'tournamentTickFailed')).toBe(true);
    } finally {
      capture.restore();
      get.mockRestore();
    }
    h.join(0, code);
    expect(h.join(1, code).phase).toBe('playing');
  });

  it('records every game of the final, lists them once played and serves them to anyone', async () => {
    const h = harness();
    await startWith(h, 4);
    // Registration order seeds Player0-Player3 against each other and Player1-Player2.
    await h.decide(0, 3, 0);
    await h.decide(1, 2, 1);
    const semifinal = (await h.service.view(h.time.id))!.matches.find((match) => match.id === 'r1m0')!;
    expect(semifinal.replays).toBeUndefined();
    expect(await h.service.replay(h.time.id, 'r1m0', 0)).toBeNull();

    await h.decide(0, 2, 0);
    h.service.tick();
    await vi.waitFor(async () => {
      expect((await h.service.view(h.time.id))!.matches.find((match) => match.id === 'r2m0')!.replays).toEqual([0, 1]);
    });
    const replay = (await h.service.replay(h.time.id, 'r2m0', 1))!;
    expect(isTournamentReplay(replay)).toBe(true);
    // The personal rating follows the played matches, not the value cached at registration.
    expect((await h.me(0)).rating).toBeGreaterThan(1500);
    expect(replay).toMatchObject({ matchId: 'r2m0', round: 2, game: 1, games: 2, names: ['Player0', 'Player2'], winner: 0, timeCapTicks: GAME_TICKS });
    expect(JSON.stringify(replay)).not.toContain('acct:');
    expect(replay.frames.some((frame) => frame.playerId === 'p1' && frame.actions.includes('hardDrop'))).toBe(true);
    expect(await h.service.replay(h.time.id, 'r2m0', 2)).toBeNull();
    expect(await h.service.replay('tournament:2020-01-01:jst', 'r2m0', 0)).toBeNull();

    // Another shard answers from the shared store alone.
    const other = new TournamentService({
      store: h.store, registry: h.registry, hostShards: { est22: 1, jst: 1, jst22: 1, utc: 1, utc22: 1, est: 1 }, shardId: 0, now: h.now,
    });
    expect(await other.replay(h.time.id, 'r2m0', 0)).toMatchObject({ game: 0, names: ['Player0', 'Player2'] });
  });

  it('shares one store read between simultaneous catalog requests on another shard', async () => {
    const h = harness();
    const loads = vi.spyOn(h.store, 'loadState');
    const other = new TournamentService({
      store: h.store, registry: h.registry, hostShards: { est22: 1, jst: 1, jst22: 1, utc: 1, utc22: 1, est: 1 }, shardId: 0, now: h.now, remoteCacheMs: 0,
    });
    await Promise.all([other.catalog(), other.catalog(), other.catalog()]);
    const ids = loads.mock.calls.map(([id]) => id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('refuses handovers while a hosted tournament runs or is about to start', async () => {
    const h = harness();
    h.at(h.time.startsAt - 21 * 60_000);
    expect(h.service.busyReason()).toBeNull();
    h.at(h.time.startsAt - 20 * 60_000);
    expect(h.service.busyReason()).toMatch(/about to start/);
    h.at(h.time.registrationOpensAt);
    await startWith(h, 2);
    expect(h.service.busyReason()).toMatch(/running/);
  });
});

describe('tournament rooms over a real connection', () => {
  it('admits the scheduled account as a player and a guest only as a watcher of the final', async () => {
    const h = harness();
    await startWith(h, 2);
    const code = (await h.me(0)).roomCode!;
    const presence = vi.fn((room: Room) => h.service.onPresence(room));
    const connect = (sessionId?: string) => {
      const received: ServerMessage[] = [];
      const connection = new Connection({
        registry: h.registry, now: h.now, onTournamentPresence: presence,
        verifyAccount: async (session) => ({
          ownerId: principal(Number(session.slice(-1))).ownerId, sessionId: session,
          leaderboardName: principal(Number(session.slice(-1))).leaderboardName, expiresAt: Infinity,
        } as never),
      }, (message) => received.push(message));
      connection.handle({
        type: 'join', protocolVersion: NETWORK_PROTOCOL_VERSION, code, nickname: 'Anon-10008',
        ...(sessionId ? { accountSessionId: sessionId } : {}),
      });
      return received;
    };
    const guest = connect();
    await settle();
    const joined = guest.find((message) => message.type === 'joined');
    expect(joined?.type === 'joined' && joined.playerId.startsWith('s')).toBe(true);
    const player = connect('session-marker-0');
    await settle();
    const seat = player.find((message) => message.type === 'joined');
    expect(seat?.type === 'joined' && seat.playerId.startsWith('p')).toBe(true);
    expect(presence).toHaveBeenCalled();
    expect(seat?.type === 'joined' && seat.room.tournament).toMatchObject({ matchId: 'r1m0', watchable: true });

    // Neither a player nor a watcher learns the seed or more than the first two next pieces.
    h.join(1, code);
    h.clocks.at(-1)!.tick(SNAPSHOT_EVERY_TICKS * 3);
    for (const received of [guest, player]) {
      const started = received.find((message) => message.type === 'started');
      expect(started?.type === 'started' && started.config.seed).toBe(0);
      const rebuild = snapshotRebuilder();
      const snapshots = received.map(rebuild).filter((message) => message?.type === 'snapshot');
      expect(snapshots.length).toBeGreaterThan(1);
      for (const message of snapshots) {
        if (message?.type !== 'snapshot') continue;
        for (const pilot of message.snapshot.boards.flatMap((board) => board.pilots)) {
          expect(pilot.next.length).toBeLessThanOrEqual(TOURNAMENT_PREVIEW_PIECES);
        }
      }
    }
  });
});

describe('tournament slot configuration', () => {
  it('defaults every slot to shard 0 and requires a complete mapping otherwise', () => {
    expect(tournamentHostsFrom(undefined)).toEqual({ est22: 0, jst: 0, jst22: 0, utc: 0, utc22: 0, est: 0 });
    expect(tournamentHostsFrom('jst=2,jst22=2,utc=1,utc22=1,est=0,est22=0'))
      .toEqual({ est22: 0, jst: 2, jst22: 2, utc: 1, utc22: 1, est: 0 });
    for (const bad of [
      'jst=2',
      'jst=2,jst22=2,utc=1,utc22=1,est=0,est22=0,jst=1',
      'jst=x,jst22=2,utc=1,utc22=1,est=0,est22=0',
      'pst=1,jst22=2,utc=1,utc22=1,est=0,est22=0',
      'jst=40,jst22=2,utc=1,utc22=1,est=0,est22=0',
    ]) {
      expect(() => tournamentHostsFrom(bad)).toThrow();
    }
  });

  it('schedules a local dev tournament only without Cosmos', () => {
    expect(devTournamentFrom(undefined, 1_000, false)).toBeNull();
    expect(devTournamentFrom('', 1_000, false)).toBeNull();
    expect(devTournamentFrom('2', 1_000, false)).toEqual({
      id: 'tournament:2100-01-01:est', date: '2100-01-01', slot: 'est', startsAt: 121_000, registrationOpensAt: 1_000,
    });
    expect(() => devTournamentFrom('2', 1_000, true)).toThrow('local servers only');
    for (const bad of ['0', '-1', '61', 'soon']) expect(() => devTournamentFrom(bad, 1_000, false)).toThrow('minutes');
  });

  it('keeps the registry sweep away from coordinator-owned rooms', async () => {
    const h = harness();
    await startWith(h, 2);
    const code = (await h.me(0)).roomCode!;
    h.advance(60 * 60_000);
    expect(h.registry.sweep()).toBe(0);
    expect(h.registry.get(code)).toBeDefined();
  });
});
