import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  tournamentReplayVersion, tournamentTime, type TournamentCatalog, type TournamentMe, type TournamentReplay, type TournamentSummary,
} from '@neonfall/core/net';
import { AccountIdentity } from './account';
import { getConnectivity, setConnectivity } from './connectivity';
import {
  fetchTournamentCatalog, fetchTournamentMe, fetchTournamentRanking, fetchTournamentReplay, fetchTournamentView, tournamentNow,
  writeTournamentRegistration,
} from './tournaments';

const shards = [{ id: 0, url: 'http://s0', accepting: true }, { id: 1, url: 'http://s1', accepting: true }];
const time = tournamentTime('2026-09-28', 'utc');
const summary: TournamentSummary = {
  id: time.id, slot: 'utc', date: time.date, startsAt: time.startsAt, registrationOpensAt: time.registrationOpensAt,
  status: 'registration', entrants: 3, maxEntrants: 64, hostShard: 1, rounds: 0, currentRound: 0, live: [],
};
const catalog: TournamentCatalog = { serverNow: time.registrationOpensAt, tournaments: [summary] };
const me: TournamentMe = { tournamentId: time.id, serverNow: 1, state: 'registered', rating: 1500, ratedMatches: 0 };
const account = () => new AccountIdentity({
  sessionId: 'tournament-session-1234', expiresAt: Date.now() + 60_000, leaderboardName: 'Ada',
}, getConnectivity());

beforeEach(() => { setConnectivity('online', 'AdaGuest'); });
afterEach(() => { setConnectivity('offline', ''); vi.unstubAllGlobals(); });

describe('tournament browser transport', () => {
  it('reads the public catalog and ranking from any shard without credentials, skipping invalid replies', async () => {
    const request = vi.fn<typeof fetch>(async (url, init) => {
      expect(init?.credentials).toBe('omit');
      if (String(url).startsWith('http://s0')) return Response.json({ ...catalog, tournaments: [{ ...summary, id: 'nope' }] });
      return Response.json(String(url).endsWith('/ranking') ? { entries: [] } : catalog);
    });
    expect(await fetchTournamentCatalog({ shards, request, random: () => 0 })).toEqual(catalog);
    expect(await fetchTournamentRanking({ shards, request, random: () => 0 })).toEqual({ entries: [] });
  });

  it('follows the server clock from the latest valid read', async () => {
    const ahead = Date.now() + 90_000;
    const request = vi.fn<typeof fetch>(async () => Response.json({ ...catalog, serverNow: ahead }));
    await fetchTournamentCatalog({ shards, request, random: () => 0 });
    expect(Math.abs(tournamentNow() - ahead)).toBeLessThan(1_000);
  });

  it('sends account reads and registrations only to the host shard with the session marker', async () => {
    const identity = account();
    const request = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url).startsWith('http://s1/')).toBe(true);
      expect(init?.credentials).toBe('include');
      expect((init?.headers as Record<string, string>)['X-Neonfall-Session']).toBe(identity.sessionId);
      if (init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({ tournamentId: time.id });
        return String(url).endsWith('/register') ? Response.json(me) : new Response('{"error":"closed"}', { status: 409 });
      }
      return Response.json(me);
    });
    expect(await fetchTournamentMe(time.id, 1, identity, { shards, request })).toEqual(me);
    expect(request.mock.calls[0]![0]).toBe(`http://s1/account/tournaments/me?id=${encodeURIComponent(time.id)}`);
    expect(await writeTournamentRegistration('register', time.id, 1, identity, { shards, request })).toEqual({ state: 'ok', me });
    expect(await writeTournamentRegistration('unregister', time.id, 1, identity, { shards, request })).toEqual({ state: 'closed' });
    expect(await fetchTournamentMe(time.id, 7, identity, { shards, request })).toBeNull();
  });

  it('reads a bracket from its host shard and gives up quietly Offline', async () => {
    const view = { serverNow: 1, summary, entrants: [], matches: [] };
    const request = vi.fn<typeof fetch>(async () => Response.json(view));
    expect(await fetchTournamentView(time.id, 1, { shards, request })).toEqual(view);
    expect(request.mock.calls[0]![0]).toBe(`http://s1/tournaments/view?id=${encodeURIComponent(time.id)}`);
    setConnectivity('offline', 'AdaGuest');
    expect(await fetchTournamentCatalog({ shards, request })).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('reports a signed-out session on registration', async () => {
    const request = vi.fn<typeof fetch>(async () => new Response('{"error":"auth"}', { status: 401 }));
    expect(await writeTournamentRegistration('register', time.id, 1, account(), { shards, request })).toEqual({ state: 'signedOut' });
  });

  it('downloads a final replay from the host shard and reports an unrecorded game as unavailable', async () => {
    const replay: TournamentReplay = {
      tournamentId: time.id, matchId: 'r1m0', round: 1, game: 1, games: 2, names: ['Ada', 'Grace'], winner: 0, scores: [120, 40],
      version: tournamentReplayVersion(), seed: 9, timeCapTicks: 18_000,
      players: [{ rotationMode: 'srs', softDropMultiplier: 20 }, { rotationMode: 'stable', softDropMultiplier: 20 }],
      frames: [{ tick: 3, playerId: 'p2', actions: ['hardDrop'] }], totalTicks: 400,
    };
    const request = vi.fn<typeof fetch>(async (url, init) => {
      expect(init?.credentials).toBe('omit');
      return String(url).endsWith('game=1') ? Response.json(replay) : new Response('{"error":"none"}', { status: 404 });
    });
    expect(await fetchTournamentReplay(time.id, 'r1m0', 1, 1, { shards, request })).toEqual({ state: 'ready', replay });
    expect(request.mock.calls[0]![0]).toBe(`http://s1/tournaments/replay?id=${encodeURIComponent(time.id)}&match=r1m0&game=1`);
    expect(await fetchTournamentReplay(time.id, 'r1m0', 0, 1, { shards, request })).toEqual({ state: 'unavailable' });
    expect(await fetchTournamentReplay(time.id, 'final', 0, 1, { shards, request })).toEqual({ state: 'unavailable' });
    expect(request).toHaveBeenCalledTimes(2);
  });
});
