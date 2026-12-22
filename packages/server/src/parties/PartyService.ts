import type { BotDifficulty } from '@neonfall/core/engine/bots';
import type { Clock } from '@neonfall/core/host';
import { isAnonGuestTag, isGuestPlayerId, isLobbyFeedbackPreset, type RoomSettings } from '@neonfall/core/net';
import {
  applyStandings, createBracket, createManualMatches, createRoundRobin, matchRooms, matchSeats, partyChampion, partyEntrants,
  partyGameWinner, partyMatchMode, rankTeamResults, recordPartyGame, resolvePartyEvent, roundRobinAllowed, sidesPerGame, sortStandings,
  DEFAULT_PARTY_BREAK, DEFAULT_PARTY_SETTINGS, PARTY_AWAY_MS, PARTY_MAX_MANUAL_GAMES, PARTY_HOST_GRACE_MS, PARTY_MAX_MEMBERS, PARTY_MEMBER_EXPIRY_MS, PARTY_MIN_MEMBERS,
  type PartyCommand, type PartyEventRequest, type PartyEventState, type PartyGameRecord, type PartyMatch,
  type PartySettings, type PartyStanding, type PartyTeamResult, type PartyView,
} from '@neonfall/core/net/party';
import type { AccountPrincipal } from '../auth/session';
import type { CompletedRoomRound, Room, RoomPartySeat } from '../rooms/Room';
import type { RoomRegistry } from '../rooms/RoomRegistry';
import { startPartyGame } from '../net/startMatch';
import { errorFields, log } from '../log';

/** How long a game room waits for its players before CPUs cover whoever is missing, and the other waits. */
export interface PartyTimings {
  firstGameWaitMs: number;
  nextGameWaitMs: number;
  /**
   * A finished game's room stays open this long (never longer than the event's break) so players can
   * read its results; then it closes and everyone is back in the party lobby for the rest of the break.
   */
  resultsMs: number;
}

export const PARTY_TIMINGS: PartyTimings = {
  firstGameWaitMs: 30_000, nextGameWaitMs: 10_000, resultsMs: 6_000,
};
const FEEDBACK_MS = 10_000;
const FEEDBACK_COOLDOWN_MS = 3_000;
const MAX_PARTIES = 64;
const TICK_MS = 1_000;

export interface PartyServiceDeps {
  registry: RoomRegistry;
  now: () => number;
  random: () => number;
  token: () => string;
  createClock?: () => Clock;
  timings?: Partial<PartyTimings>;
}

interface PartyMemberRecord {
  id: string;
  name: string;
  token: string;
  /** Account owner id or guest device id: the private key that claims this member's game seats. */
  identity: string;
  account?: { accountSessionId: string; profileAccount?: string; leaderboardName: string };
  lastSeen: number;
}

type RoomResult =
  | { kind: 'team'; team: PartyTeamResult }
  | { kind: 'seats'; seats: ReadonlyArray<{ rank: number; score: number } | undefined> };

interface MatchRunner {
  /**
   * The current game's rooms: one, or one per co-op team, all playing at the same time. Each game of a
   * series gets fresh rooms; between games there are none while the players are back in the lobby.
   */
  rooms: Room[];
  phase: 'waiting' | 'playing' | 'between' | 'done';
  waitUntil: number;
  nextGameAt: number;
  closeAt: number;
  gameIds: Array<string | null>;
  results: Array<RoomResult | null>;
}

interface Party {
  code: string;
  hostId: string;
  members: Map<string, PartyMemberRecord>;
  nextMember: number;
  settings: PartySettings;
  event: PartyEventState | null;
  eventCount: number;
  standings: Map<string, PartyStanding>;
  feedback: Array<{ member: string; preset: string; at: number }>;
  blocked: Set<string>;
  runners: Map<string, MatchRunner>;
  /** Members on a break after a game: their next game opens no sooner than this. */
  restUntil: Map<string, number>;
  /** One game at a time: the next game opens no sooner than this, for everyone. */
  pauseUntil: number;
  revision: number;
  closed: boolean;
}

export type PartyResult<T> = { ok: true; value: T } | { ok: false; status: number; message: string };

export interface PartyIdentity {
  /** Guest device id from the request, ignored for accounts. */
  deviceId?: string | undefined;
  /** Guest Anon tag, ignored for accounts. */
  name?: string | undefined;
  account: AccountPrincipal | null;
}

interface Who {
  key: string;
  name: string;
  account?: PartyMemberRecord['account'];
}

function fail<T>(status: number, message: string): PartyResult<T> {
  return { ok: false, status, message };
}

/** In-memory parties on this shard (prototype: not checkpointed; a handover closes them). */
export class PartyService {
  private readonly deps: PartyServiceDeps;
  private readonly parties = new Map<string, Party>();
  private readonly timings: PartyTimings;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: PartyServiceDeps) {
    this.deps = deps;
    this.timings = { ...PARTY_TIMINGS, ...deps.timings };
    deps.registry.onBeforeFreeze(() => this.closeAll('The party closed for a server update.'));
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get size(): number {
    return this.parties.size;
  }

  private identityOf(identity: PartyIdentity): Who | null {
    if (identity.account) {
      return {
        key: identity.account.ownerId, name: identity.account.leaderboardName,
        account: {
          accountSessionId: identity.account.sessionId, profileAccount: identity.account.account,
          leaderboardName: identity.account.leaderboardName,
        },
      };
    }
    if (!isGuestPlayerId(identity.deviceId) || !isAnonGuestTag(identity.name)) return null;
    return { key: identity.deviceId, name: identity.name };
  }

  create(identity: PartyIdentity): PartyResult<{ code: string; token: string; view: PartyView }> {
    const who = this.identityOf(identity);
    if (!who) return fail(400, 'A gamer tag is required.');
    if (this.deps.registry.maintenance) return fail(503, 'This server is temporarily unavailable.');
    if (this.parties.size >= MAX_PARTIES) return fail(503, 'This server has too many parties.');
    const code = this.deps.registry.reserveCode();
    const party: Party = {
      code, hostId: 'm1', members: new Map(), nextMember: 1, settings: { ...DEFAULT_PARTY_SETTINGS },
      event: null, eventCount: 0, standings: new Map(), feedback: [], blocked: new Set(), runners: new Map(),
      restUntil: new Map(), pauseUntil: 0, revision: 0, closed: false,
    };
    const member = this.addMember(party, who);
    this.parties.set(code, party);
    log.info('partyCreated', { code });
    return { ok: true, value: { code, token: member.token, view: this.view(party, member) } };
  }

  join(code: string, identity: PartyIdentity): PartyResult<{ code: string; token: string; view: PartyView }> {
    const party = this.parties.get(code);
    if (!party || party.closed) return fail(404, 'No party with that code.');
    const who = this.identityOf(identity);
    if (!who) return fail(400, 'A gamer tag is required.');
    if (party.blocked.has(who.key)) return fail(403, 'The host removed you from this party.');
    const existing = [...party.members.values()].find((member) => member.identity === who.key);
    if (existing) {
      existing.lastSeen = this.deps.now();
      return { ok: true, value: { code, token: existing.token, view: this.view(party, existing) } };
    }
    if (party.members.size >= PARTY_MAX_MEMBERS) return fail(409, 'This party is full.');
    const member = this.addMember(party, who);
    this.touch(party);
    return { ok: true, value: { code, token: member.token, view: this.view(party, member) } };
  }

  /** True when a code names a party here, so code entry can join it instead of a room. */
  has(code: string): boolean {
    return this.parties.has(code);
  }

  settingsOf(code: string): PartySettings | null {
    return this.parties.get(code)?.settings ?? null;
  }

  private addMember(party: Party, who: Who): PartyMemberRecord {
    const taken = new Set([...party.members.values()].map((member) => member.name));
    let name = who.name;
    for (let suffix = 2; taken.has(name); suffix++) name = `${who.name} ${suffix}`;
    const member: PartyMemberRecord = {
      id: `m${party.nextMember++}`, name, token: this.deps.token(), identity: who.key,
      ...(who.account ? { account: who.account } : {}), lastSeen: this.deps.now(),
    };
    party.members.set(member.id, member);
    return member;
  }

  private authorize(code: string, token: string): { party: Party; member: PartyMemberRecord } | null {
    const party = this.parties.get(code);
    if (!party || party.closed) return null;
    const member = [...party.members.values()].find((entry) => entry.token === token);
    return member ? { party, member } : null;
  }

  poll(code: string, token: string): PartyResult<PartyView> {
    const found = this.authorize(code, token);
    if (!found) return fail(404, 'That party is over.');
    found.member.lastSeen = this.deps.now();
    return { ok: true, value: this.view(found.party, found.member) };
  }

  leave(code: string, token: string): PartyResult<null> {
    const found = this.authorize(code, token);
    if (!found) return { ok: true, value: null };
    if (found.member.id === found.party.hostId) this.close(found.party, 'The host closed the party.');
    else {
      found.party.members.delete(found.member.id);
      this.touch(found.party);
    }
    return { ok: true, value: null };
  }

  command(code: string, token: string, command: PartyCommand): PartyResult<PartyView> {
    const found = this.authorize(code, token);
    if (!found) return fail(404, 'That party is over.');
    const { party, member } = found;
    member.lastSeen = this.deps.now();
    if (command.type === 'say') {
      if (!isLobbyFeedbackPreset(command.preset)) return fail(400, 'Unknown message.');
      const now = this.deps.now();
      const last = [...party.feedback].reverse().find((entry) => entry.member === member.id);
      if (last && now - last.at < FEEDBACK_COOLDOWN_MS) return fail(429, 'Wait a moment before saying something else.');
      party.feedback = [...party.feedback.filter((entry) => now - entry.at < FEEDBACK_MS), { member: member.id, preset: command.preset, at: now }];
      this.touch(party);
      return { ok: true, value: this.view(party, member) };
    }
    if (member.id !== party.hostId) return fail(403, 'Only the host can do that.');
    const error = this.hostCommand(party, command);
    if (error) return fail(409, error);
    this.touch(party);
    return { ok: true, value: this.view(party, member) };
  }

  private hostCommand(party: Party, command: Exclude<PartyCommand, { type: 'say' }>): string | null {
    const running = party.event?.status === 'running';
    switch (command.type) {
      case 'settings':
        if (running) return 'Finish or cancel the current event first.';
        party.settings = command.settings;
        return null;
      case 'start':
        if (running) return 'An event is already running.';
        return this.startEvent(party, command.event);
      case 'addGame': {
        if (!running || party.event!.format !== 'manual') return 'Games can be added only to a running manual event.';
        if (party.settings.teams === 'coop') return 'A co-op score attack already includes every team.';
        if (command.group.some((id) => !party.members.has(id))) return 'Someone in that game has left the party.';
        const event = party.event!;
        if (event.matches.length >= PARTY_MAX_MANUAL_GAMES) return `An event can have at most ${PARTY_MAX_MANUAL_GAMES} games.`;
        event.matches.push(...createManualMatches([command.group], party.settings, event.entrants, event.matches.length));
        resolvePartyEvent(event);
        this.pump(party, this.deps.now());
        return null;
      }
      case 'cancel':
        if (!running) return 'No event is running.';
        party.event!.status = 'cancelled';
        this.closeRunners(party, 'The host cancelled this event.');
        return null;
      case 'kick': {
        const target = party.members.get(command.member);
        if (!target || target.id === party.hostId) return 'That member cannot be removed.';
        party.blocked.add(target.identity);
        party.members.delete(target.id);
        // Their game seats fall to CPU stand-ins, and they can no longer watch.
        for (const runner of party.runners.values()) for (const room of runner.rooms) room.revokePartyIdentity(target.identity);
        return null;
      }
    }
  }

  private startEvent(party: Party, request: PartyEventRequest): string | null {
    const settings = party.settings;
    const members = [...party.members.keys()];
    if (request.format === 'roundRobin' && !roundRobinAllowed(settings)) return 'Round robin needs two sides per game.';
    let entrants: PartyEventState['entrants'];
    let matches: PartyMatch[];
    if (request.format === 'manual') {
      const groups = request.groups;
      if (!groups || groups.length === 0) return 'Add at least one game.';
      if (settings.teams === 'coop' && groups.length < 2) return 'A co-op score attack needs at least two teams.';
      // Every co-op team plays at the same moment, so nobody can be on two of them.
      if (settings.teams === 'coop' && new Set(groups.flat()).size !== groups.flat().length) return 'A member can be on only one team.';
      if (groups.some((group) => group.some((id) => !party.members.has(id)))) return 'Someone in those games has left the party.';
      entrants = [];
      matches = createManualMatches(groups, settings, entrants);
    } else {
      if (members.length < PARTY_MIN_MEMBERS) return `An event needs at least ${PARTY_MIN_MEMBERS} members.`;
      entrants = partyEntrants(members, settings, this.deps.random);
      if (entrants.length < 2) return 'An event needs at least two teams.';
      matches = request.format === 'bracket'
        ? createBracket(entrants.length, sidesPerGame(settings, request.format))
        : createRoundRobin(entrants.length);
    }
    this.closeRunners(party, 'A new event started.');
    party.eventCount++;
    party.event = {
      id: `e${party.eventCount}`, format: request.format, schedule: request.schedule, bestOf: request.bestOf,
      breakSeconds: request.breakSeconds ?? DEFAULT_PARTY_BREAK, status: 'running', entrants, matches,
    };
    // A new event starts at once; breaks are between its games.
    party.restUntil.clear();
    party.pauseUntil = 0;
    resolvePartyEvent(party.event);
    log.info('partyEventStarted', { code: party.code, format: request.format, schedule: request.schedule, matches: matches.length });
    this.pump(party, this.deps.now());
    return null;
  }

  private touch(party: Party): void {
    party.revision++;
  }

  tick(): void {
    const now = this.deps.now();
    for (const party of [...this.parties.values()]) {
      try {
        const host = party.members.get(party.hostId);
        if (!host || now - host.lastSeen > PARTY_HOST_GRACE_MS) {
          this.close(party, 'The host left. The party is closed.');
          continue;
        }
        for (const member of [...party.members.values()]) {
          if (member.id !== party.hostId && now - member.lastSeen > PARTY_MEMBER_EXPIRY_MS) {
            party.members.delete(member.id);
            this.touch(party);
          }
        }
        this.pump(party, now);
      } catch (error) {
        log.error('partyTickFailed', { code: party.code, ...errorFields(error) });
      }
    }
  }

  /** Called when someone claims a seat, so a game starts without waiting for the next tick. */
  onPresence(room: Room): void {
    for (const party of this.parties.values()) {
      for (const runner of party.runners.values()) {
        if (!runner.rooms.includes(room)) continue;
        try { this.pump(party, this.deps.now()); } catch (error) {
          log.error('partyTickFailed', { code: party.code, ...errorFields(error) });
        }
        return;
      }
    }
  }

  private busyMembers(party: Party): Set<string> {
    const busy = new Set<string>();
    const event = party.event;
    if (!event) return busy;
    for (const [matchId, runner] of party.runners) {
      if (runner.phase === 'done') continue;
      const current = event.matches.find((entry) => entry.id === matchId);
      if (!current) continue;
      for (const seat of matchSeats(event, current, party.settings)) if (seat.member) busy.add(seat.member);
    }
    return busy;
  }

  private pump(party: Party, now: number): void {
    const event = party.event;
    for (const [matchId, runner] of [...party.runners]) this.pumpRunner(party, matchId, runner, now);
    if (!event || event.status !== 'running') return;
    if (resolvePartyEvent(event)) this.touch(party);
    const active = [...party.runners.values()].filter((runner) => runner.phase !== 'done').length;
    if (event.schedule === 'sequential' && active > 0) return;
    const busy = this.busyMembers(party);
    for (const current of event.matches) {
      if (current.status !== 'ready' || party.runners.has(current.id)) continue;
      const seats = matchSeats(event, current, party.settings);
      if (seats.some((seat) => seat.member !== null && busy.has(seat.member))) continue;
      // One at a time keeps the match order: the first ready match waits out the break, nothing jumps ahead.
      if (now < this.opensAt(party, current)) {
        if (event.schedule === 'sequential') return;
        continue;
      }
      if (!this.openRooms(party, current, now)) return;
      for (const seat of seats) if (seat.member) busy.add(seat.member);
      if (event.schedule === 'sequential') return;
    }
  }

  /** When a ready match may open: after every member's break, and the event's pause one game at a time. */
  private opensAt(party: Party, current: PartyMatch): number {
    const event = party.event!;
    let at = event.schedule === 'sequential' ? party.pauseUntil : 0;
    for (const seat of matchSeats(event, current, party.settings)) {
      if (seat.member) at = Math.max(at, party.restUntil.get(seat.member) ?? 0);
    }
    return at;
  }

  private breakMs(party: Party): number {
    return (party.event?.breakSeconds ?? DEFAULT_PARTY_BREAK) * 1_000;
  }

  private roomSettings(settings: PartySettings): RoomSettings {
    if (settings.game === 'tactics') {
      return {
        matchMode: 'versus', gameMode: 'marathon', extended: false, powers: false,
        tactics: { length: settings.tacticsLength ?? 'standard' },
      };
    }
    const matchMode = partyMatchMode(settings) as 'versus' | 'versusWar' | 'teamWar' | 'coop';
    return {
      matchMode, gameMode: settings.gameMode, extended: settings.game === 'coopWide', powers: settings.game === 'powers',
      ...(settings.gameMode === 'chill' ? { chillLevel: settings.chillLevel ?? 1 } : {}),
      ...(matchMode === 'teamWar' ? { teamOrder: [0, 1, 2, 3] } : {}),
    };
  }

  /** One room for the match, or one per co-op team. */
  private openRooms(party: Party, current: PartyMatch, now: number): boolean {
    const event = party.event!;
    const rooms = this.createRooms(party, current);
    if (!rooms) return false;
    party.runners.set(current.id, {
      rooms, phase: 'waiting', waitUntil: now + this.timings.firstGameWaitMs, nextGameAt: now, closeAt: Infinity,
      gameIds: rooms.map(() => null), results: rooms.map(() => null),
    });
    const index = event.matches.indexOf(current);
    event.matches[index] = { ...current, status: 'playing' };
    this.touch(party);
    return true;
  }

  /** Fresh rooms for one game of a match, every seat reserved before anyone arrives. */
  private createRooms(party: Party, current: PartyMatch): Room[] | null {
    const event = party.event!;
    const rooms: Room[] = [];
    for (const roomSeats of matchRooms(event, current, party.settings)) {
      const seats: RoomPartySeat[] = roomSeats.map((seat) => {
        const member = seat.member ? party.members.get(seat.member) : undefined;
        if (!member) return { kind: 'cpu', bot: { difficulty: party.settings.cpu as BotDifficulty } };
        return { kind: 'human', name: member.name, identity: member.identity, ...(member.account ? { account: member.account } : {}) };
      });
      try {
        rooms.push(this.deps.registry.createPartyRoom({
          partyCode: party.code, settings: this.roomSettings(party.settings), seats, spectators: PARTY_MAX_MEMBERS, blocked: party.blocked,
        }));
      } catch (error) {
        log.warn('partyRoomUnavailable', { code: party.code, ...errorFields(error) });
        for (const room of rooms) room.closeParty();
        return null;
      }
    }
    return rooms;
  }

  /** The results have been read: the game's rooms close and their players return to the party lobby. */
  private closeGameRooms(party: Party, runner: MatchRunner, message: string): void {
    const rooms = runner.rooms;
    runner.rooms = [];
    for (const room of rooms) room.closeParty(message);
    this.touch(party);
  }

  private pumpRunner(party: Party, matchId: string, runner: MatchRunner, now: number): void {
    if (runner.phase === 'done') {
      if (now >= runner.closeAt) {
        party.runners.delete(matchId);
        this.closeGameRooms(party, runner, 'This party game is over.');
      }
      return;
    }
    if (runner.rooms.some((room) => this.deps.registry.get(room.code) !== room)) {
      // A room vanished; the series ends with what it has.
      this.settle(party, matchId, runner, now, true);
      return;
    }
    if (runner.phase === 'between') {
      if (runner.rooms.length > 0 && now >= runner.closeAt) this.closeGameRooms(party, runner, 'Back to the party for a short break.');
      if (now < runner.nextGameAt) return;
      const current = party.event?.matches.find((entry) => entry.id === matchId);
      const rooms = current ? this.createRooms(party, current) : null;
      // Rooms are retried on the next tick if the shard is momentarily full.
      if (!rooms) return;
      runner.rooms = rooms;
      runner.gameIds = rooms.map(() => null);
      runner.results = rooms.map(() => null);
      runner.phase = 'waiting';
      runner.waitUntil = now + this.timings.nextGameWaitMs;
      this.touch(party);
    }
    if (runner.phase !== 'waiting' || runner.rooms.some((room) => room.phase !== 'lobby')) return;
    const present = runner.rooms.every((room) => room.partySeatsPresent.every(Boolean));
    if (!present && now < runner.waitUntil) return;
    this.startGame(party, matchId, runner);
  }

  /** Every room of the match starts together; co-op teams share one seed, so they get the same deal. */
  private startGame(party: Party, matchId: string, runner: MatchRunner): void {
    runner.results = runner.rooms.map(() => null);
    const seed = Math.max(1, Math.floor(this.deps.random() * 0x7ffffffe) + 1);
    runner.rooms.forEach((room, index) => {
      if (party.settings.game === 'tactics') {
        runner.gameIds[index] = room.startPartyTactics(() => this.onTacticsFinished(party, matchId, runner, index)) ? room.roundId : null;
      } else {
        runner.gameIds[index] = startPartyGame(room, 0, this.deps.createClock?.(),
          (round) => this.onRealtimeFinished(party, matchId, runner, index, round), seed);
      }
    });
    if (runner.gameIds.some((id) => id === null)) {
      log.warn('partyGameNotStarted', { code: party.code, match: matchId });
      return;
    }
    runner.phase = 'playing';
    this.touch(party);
  }

  private onRealtimeFinished(party: Party, matchId: string, runner: MatchRunner, index: number, round: CompletedRoomRound): void {
    if (runner.gameIds[index] !== round.config.matchId || party.runners.get(matchId) !== runner) return;
    if (party.settings.teams === 'coop') {
      const board = round.snapshot.boards[0];
      runner.results[index] = {
        kind: 'team',
        team: {
          score: board?.stats.score ?? 0, lines: board?.stats.lines ?? 0,
          goalReached: board?.endReason === 'goalReached', elapsedTicks: board?.stats.elapsedTicks ?? 0,
        },
      };
    } else {
      const results = round.snapshot.outcome.results;
      const seats = matchRooms(party.event!, party.event!.matches.find((entry) => entry.id === matchId)!, party.settings)[index] ?? [];
      runner.results[index] = {
        kind: 'seats',
        seats: seats.map((_, seat) => {
          const result = results.find((entry) => entry.playerId === `p${seat + 1}`);
          return result ? { rank: result.rank, score: result.score } : undefined;
        }),
      };
    }
    this.gameFinished(party, matchId, runner);
  }

  private onTacticsFinished(party: Party, matchId: string, runner: MatchRunner, index: number): void {
    if (party.runners.get(matchId) !== runner) return;
    const standings = runner.rooms[index]?.partyTacticsStandings;
    if (!standings) return;
    runner.results[index] = { kind: 'seats', seats: standings };
    this.gameFinished(party, matchId, runner);
  }

  /** Once every room of the match finished its game, the game's result is recorded. */
  private gameFinished(party: Party, matchId: string, runner: MatchRunner): void {
    if (runner.results.some((result) => result === null)) return;
    const event = party.event!;
    const current = event.matches.find((entry) => entry.id === matchId);
    if (!current) return;
    const rooms = matchRooms(event, current, party.settings);
    let seats: PartyGameRecord['seats'];
    if (party.settings.teams === 'coop') {
      // Each member of a team gets the team's placement and score.
      const teams = runner.results.map((result) => (result as Extract<RoomResult, { kind: 'team' }>).team);
      const ranks = rankTeamResults(teams, party.settings.gameMode === 'sprint');
      seats = rooms.flatMap((roomSeats, index) => roomSeats.map((seat) => ({
        member: seat.member, side: seat.side, rank: ranks[index] ?? Number.MAX_SAFE_INTEGER, score: teams[index]?.score ?? 0,
      })));
    } else {
      const results = (runner.results[0] as Extract<RoomResult, { kind: 'seats' }>).seats;
      seats = (rooms[0] ?? []).map((seat, index) => ({
        member: seat.member, side: seat.side,
        rank: results[index]?.rank ?? Number.MAX_SAFE_INTEGER, score: results[index]?.score ?? 0,
      }));
    }
    runner.gameIds = runner.rooms.map(() => null);
    this.recordGame(party, matchId, runner, seats);
  }

  private recordGame(party: Party, matchId: string, runner: MatchRunner, seats: PartyGameRecord['seats']): void {
    const event = party.event!;
    const index = event.matches.findIndex((entry) => entry.id === matchId);
    if (index < 0 || event.status !== 'running') return;
    const updated = recordPartyGame(event.matches[index]!, { winner: partyGameWinner(seats), seats }, event.bestOf);
    event.matches[index] = updated;
    const now = this.deps.now();
    // Everyone who played rests before their next game; one at a time, so does the whole party.
    const rest = now + this.breakMs(party);
    for (const seat of seats) if (seat.member) party.restUntil.set(seat.member, rest);
    if (event.schedule === 'sequential') party.pauseUntil = rest;
    runner.closeAt = now + Math.min(this.timings.resultsMs, this.breakMs(party));
    if (updated.status === 'done') {
      this.settle(party, matchId, runner, now, false);
      return;
    }
    runner.phase = 'between';
    runner.nextGameAt = rest;
    this.touch(party);
  }

  /** Ends a series: its games join the standings and the bracket moves on. */
  private settle(party: Party, matchId: string, runner: MatchRunner, now: number, vanished: boolean): void {
    const event = party.event!;
    const index = event.matches.findIndex((entry) => entry.id === matchId);
    if (index >= 0) {
      let current = event.matches[index]!;
      if (current.status !== 'done') {
        // A vanished room ends its series; the side ahead (or the first) advances so the event can finish.
        const leader = current.wins.indexOf(Math.max(...current.wins));
        current = { ...current, status: 'done', winner: Math.max(0, leader) };
      }
      event.matches[index] = current;
      applyStandings(party.standings, current);
    }
    runner.phase = 'done';
    if (vanished) runner.closeAt = now;
    resolvePartyEvent(event);
    this.touch(party);
    if (event.status === 'finished') log.info('partyEventFinished', { code: party.code, event: event.id });
  }

  private closeRunners(party: Party, message: string): void {
    const runners = [...party.runners.values()];
    party.runners.clear();
    for (const runner of runners) for (const room of runner.rooms) room.closeParty(message);
  }

  private close(party: Party, message: string): void {
    if (party.closed) return;
    party.closed = true;
    this.closeRunners(party, message);
    this.parties.delete(party.code);
    this.deps.registry.releaseCode(party.code);
    log.info('partyClosed', { code: party.code });
  }

  closeAll(message: string): void {
    for (const party of [...this.parties.values()]) this.close(party, message);
  }

  private view(party: Party, viewer: PartyMemberRecord): PartyView {
    const now = this.deps.now();
    const event = party.event;
    const rooms: Record<string, string[]> = {};
    const nextGameAt: Record<string, number> = {};
    for (const [matchId, runner] of party.runners) {
      if (runner.rooms.length > 0) rooms[matchId] = runner.rooms.map((room) => room.code);
      if (runner.phase === 'between') nextGameAt[matchId] = runner.nextGameAt;
    }
    if (event?.status === 'running') {
      for (const current of event.matches) {
        if (current.status !== 'ready' || party.runners.has(current.id)) continue;
        const at = this.opensAt(party, current);
        if (at > now) nextGameAt[current.id] = at;
        // One at a time, only the game next in line counts down; the rest are simply up later.
        if (event.schedule === 'sequential') break;
      }
    }
    const champion = event ? partyChampion(event) : null;
    return {
      code: party.code,
      revision: party.revision,
      serverNow: now,
      you: viewer.id,
      host: party.hostId,
      members: [...party.members.values()].map((member) => ({
        id: member.id, name: member.name,
        ...(member.account ? { verified: true } : {}),
        online: now - member.lastSeen < PARTY_AWAY_MS,
        ...(member.id === party.hostId ? { host: true } : {}),
      })),
      settings: { ...party.settings },
      event: event ? {
        ...structuredClone(event), rooms, nextGameAt, ...(champion !== null ? { champion } : {}),
      } : null,
      standings: sortStandings(party.standings.values()),
      feedback: party.feedback.filter((entry) => now - entry.at < FEEDBACK_MS),
    };
  }
}
