import { isBotDifficulty, type BotDifficulty } from '../engine/bots';
import { isChillLevel } from '../engine/modes';
import { isRoomGameMode, type RoomGameModeId } from '../engine/modes/capabilities';
import { TACTICS_LENGTHS, type TacticsLength } from '../engine/tactics';
import { supportsMatchGameMode } from '../game/Match';

/**
 * Party Mode (prototype): a private online lobby of 4-50 people that runs events, each turning
 * the party into games played in managed child rooms. These are the pure rules shared by the
 * server runner and the browser; the server owns every decision and the browser only displays.
 */

export const PARTY_MIN_MEMBERS = 4;
export const PARTY_MAX_MEMBERS = 50;
/** Games in one manual event, counting games added while it runs; bounds the state every poll copies. */
export const PARTY_MAX_MANUAL_GAMES = 100;
export const PARTY_BEST_OF = [1, 3, 5] as const;
/** Seconds back in the party lobby between games, chosen by the host per event. */
export const PARTY_BREAKS = [5, 10, 20, 30, 60] as const;
export type PartyBreak = (typeof PARTY_BREAKS)[number];
export const DEFAULT_PARTY_BREAK: PartyBreak = 20;
export type PartyBestOf = (typeof PARTY_BEST_OF)[number];
export const PARTY_GAMES = ['versus', 'war', 'powers', 'tactics', 'teamWar', 'coop', 'coopWide'] as const;
export type PartyGame = (typeof PARTY_GAMES)[number];
/** Solo: everyone for themselves. Pairs: Team War. Co-op: a team shares one well and teams compare results. */
export const PARTY_TEAMS = ['solo', 'pairs', 'coop'] as const;
export type PartyTeams = (typeof PARTY_TEAMS)[number];
export const PARTY_FORMATS = ['manual', 'bracket', 'roundRobin'] as const;
export type PartyFormat = (typeof PARTY_FORMATS)[number];
export const PARTY_SCHEDULES = ['sequential', 'parallel'] as const;
export type PartySchedule = (typeof PARTY_SCHEDULES)[number];
export const PARTY_TOKEN_HEADER = 'X-Party-Token';
/** Polls are about once a second; a member silent this long shows as away. */
export const PARTY_AWAY_MS = 15_000;
/** A host who stops polling for this long closes the party, like the lobby host grace. */
export const PARTY_HOST_GRACE_MS = 60_000;
/** Members who stop polling are dropped after this long, unless they hold a seat in a live game. */
export const PARTY_MEMBER_EXPIRY_MS = 10 * 60_000;

export interface PartySettings {
  teams: PartyTeams;
  game: PartyGame;
  gameMode: RoomGameModeId;
  chillLevel?: number;
  /**
   * Solo: seats in one game (2-6), CPUs filling the rest. Pairs: always 4 (two pairs).
   * Co-op: the size of one team, which plays in its own well (2-6).
   */
  playersPerGame: number;
  tacticsLength?: TacticsLength;
  /** The tier of CPUs that fill incomplete games. */
  cpu: BotDifficulty;
}

export const DEFAULT_PARTY_SETTINGS: PartySettings = {
  teams: 'solo', game: 'versus', gameMode: 'marathon', playersPerGame: 2, cpu: 'normal',
};

const TEAM_GAMES: Record<PartyTeams, readonly PartyGame[]> = {
  solo: ['versus', 'war', 'powers', 'tactics'],
  pairs: ['teamWar'],
  coop: ['coop', 'coopWide'],
};

export function partyGamesFor(teams: PartyTeams): readonly PartyGame[] {
  return TEAM_GAMES[teams];
}

/** Members per entrant: one, a Team War pair, or a whole co-op team. */
export function entrantSize(settings: PartySettings): number {
  return settings.teams === 'pairs' ? 2 : settings.teams === 'coop' ? settings.playersPerGame : 1;
}

export interface PartyEventRequest {
  format: PartyFormat;
  schedule: PartySchedule;
  bestOf: PartyBestOf;
  /** Seconds in the party lobby before each member's next game; the default when omitted. */
  breakSeconds?: PartyBreak;
  /**
   * Manual events: party member ids per group, in seat order. Team War groups are [A1, A2, B1, B2];
   * co-op groups are teams, and every team of a manual co-op event competes in one score attack.
   */
  groups?: string[][];
}

export interface PartyEntrant {
  /** Party member ids: one, a Team War pair or a co-op team (missing members are CPUs). */
  members: string[];
}

export type PartyMatchStatus = 'pending' | 'ready' | 'playing' | 'done';

export interface PartyGameRecord {
  /** Winning side, or null for a draw that is replayed. */
  winner: number | null;
  /** Each seat's party member id (null for a CPU), placement and own score. */
  seats: Array<{ member: string | null; side: number | null; rank: number; score: number }>;
}

export interface PartyMatch {
  id: string;
  stage: number;
  /** Entrant index per side, or null while a feeder match is undecided. */
  sides: Array<number | null>;
  /** Bracket matches only: the match feeding each side. */
  feeders?: string[];
  status: PartyMatchStatus;
  wins: number[];
  games: PartyGameRecord[];
  /** Side index of the series winner. */
  winner: number | null;
  bye?: boolean;
}

export interface PartyEventState {
  id: string;
  format: PartyFormat;
  schedule: PartySchedule;
  bestOf: PartyBestOf;
  breakSeconds: PartyBreak;
  status: 'running' | 'finished' | 'cancelled';
  entrants: PartyEntrant[];
  matches: PartyMatch[];
}

export interface PartyStanding {
  member: string;
  games: number;
  wins: number;
  losses: number;
  score: number;
}

/** What one member sees on every poll. */
export interface PartyView {
  code: string;
  revision: number;
  serverNow: number;
  you: string;
  host: string;
  members: Array<{ id: string; name: string; verified?: boolean; online: boolean; host?: boolean }>;
  settings: PartySettings;
  event: (PartyEventState & {
    /** Game room codes per match: one room, or one per side for co-op. */
    rooms: Record<string, string[]>;
    /** Server time each match's next game opens, while its players are on a break (or waiting for one to end). */
    nextGameAt: Record<string, number>;
    champion?: number;
  }) | null;
  standings: PartyStanding[];
  feedback: Array<{ member: string; preset: string; at: number }>;
}

export type PartyCommand =
  | { type: 'settings'; settings: PartySettings }
  | { type: 'start'; event: PartyEventRequest }
  | { type: 'addGame'; group: string[] }
  | { type: 'cancel' }
  | { type: 'kick'; member: string }
  | { type: 'say'; preset: string };

export function sidesPerGame(settings: PartySettings, format: PartyFormat): number {
  if (settings.teams !== 'solo' || format === 'roundRobin') return 2;
  return settings.playersPerGame;
}

/** Round robin is head to head: one player each (2 per game), or two teams. */
export function roundRobinAllowed(settings: PartySettings): boolean {
  return settings.teams !== 'solo' || settings.playersPerGame === 2;
}

export function partyMatchMode(settings: PartySettings): 'versus' | 'versusWar' | 'teamWar' | 'tactics' | 'coop' {
  switch (settings.game) {
    case 'teamWar': return 'teamWar';
    case 'tactics': return 'tactics';
    case 'versus': return 'versus';
    case 'coop':
    case 'coopWide': return 'coop';
    default: return 'versusWar';
  }
}

/** Every combination the host may choose; the browser offers exactly these and the server checks them. */
export function parsePartySettings(value: unknown): PartySettings | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!PARTY_TEAMS.includes(raw.teams as PartyTeams)) return null;
  const teams = raw.teams as PartyTeams;
  if (!TEAM_GAMES[teams].includes(raw.game as PartyGame) || !isBotDifficulty(raw.cpu)) return null;
  const game = raw.game as PartyGame;
  if (!Number.isInteger(raw.playersPerGame)) return null;
  const players = raw.playersPerGame as number;
  if (teams === 'pairs' ? players !== 4 : players < 2 || players > 6) return null;
  if (game === 'tactics') {
    if (!TACTICS_LENGTHS.includes(raw.tacticsLength as TacticsLength)) return null;
    return {
      teams, game, gameMode: 'marathon', playersPerGame: players,
      tacticsLength: raw.tacticsLength as TacticsLength, cpu: raw.cpu,
    };
  }
  if (!isRoomGameMode(raw.gameMode)) return null;
  const matchMode = partyMatchMode({ ...DEFAULT_PARTY_SETTINGS, game }) as Exclude<ReturnType<typeof partyMatchMode>, 'tactics'>;
  if (!supportsMatchGameMode(matchMode, raw.gameMode)) return null;
  if (raw.gameMode === 'chill' ? !isChillLevel(raw.chillLevel) : raw.chillLevel !== undefined) return null;
  return {
    teams, game, gameMode: raw.gameMode, playersPerGame: players, cpu: raw.cpu,
    ...(raw.gameMode === 'chill' ? { chillLevel: raw.chillLevel as number } : {}),
  };
}

export function parsePartyEventRequest(value: unknown, settings: PartySettings): PartyEventRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!PARTY_FORMATS.includes(raw.format as PartyFormat) || !PARTY_SCHEDULES.includes(raw.schedule as PartySchedule) ||
    !PARTY_BEST_OF.includes(raw.bestOf as PartyBestOf)) return null;
  if (raw.breakSeconds !== undefined && !PARTY_BREAKS.includes(raw.breakSeconds as PartyBreak)) return null;
  const event: PartyEventRequest = {
    format: raw.format as PartyFormat, schedule: raw.schedule as PartySchedule, bestOf: raw.bestOf as PartyBestOf,
    ...(raw.breakSeconds !== undefined ? { breakSeconds: raw.breakSeconds as PartyBreak } : {}),
  };
  if (raw.groups === undefined) return event;
  if (event.format !== 'manual' || !Array.isArray(raw.groups) || raw.groups.length > PARTY_MAX_MEMBERS) return null;
  const groups: string[][] = [];
  for (const group of raw.groups) {
    const parsed = parsePartyGroup(group, settings);
    if (!parsed) return null;
    groups.push(parsed);
  }
  return { ...event, groups };
}

/**
 * One manual group: distinct members, at most playersPerGame. A game needs two members (Team War: 2-4,
 * pairs by position); a co-op team may be a single member, since CPUs fill the rest of its well.
 */
export function parsePartyGroup(value: unknown, settings: PartySettings): string[] | null {
  const minimum = settings.teams === 'coop' ? 1 : 2;
  if (!Array.isArray(value) || value.length < minimum || value.length > settings.playersPerGame) return null;
  if (value.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 16)) return null;
  if (new Set(value).size !== value.length) return null;
  return [...value] as string[];
}

export function parsePartyCommand(value: unknown, settings: PartySettings): PartyCommand | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  switch (raw.type) {
    case 'settings': {
      const parsed = parsePartySettings(raw.settings);
      return parsed ? { type: 'settings', settings: parsed } : null;
    }
    case 'start': {
      const event = parsePartyEventRequest(raw.event, settings);
      return event ? { type: 'start', event } : null;
    }
    case 'addGame': {
      const group = parsePartyGroup(raw.group, settings);
      return group ? { type: 'addGame', group } : null;
    }
    case 'cancel':
      return { type: 'cancel' };
    case 'kick':
      return typeof raw.member === 'string' && raw.member.length <= 16 ? { type: 'kick', member: raw.member } : null;
    case 'say':
      return typeof raw.preset === 'string' && raw.preset.length <= 32 ? { type: 'say', preset: raw.preset } : null;
    default:
      return null;
  }
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [result[index], result[other]] = [result[other] as T, result[index] as T];
  }
  return result;
}

/**
 * Random entrants: members alone, random pairs for Team War (an odd member out gets a CPU partner),
 * or balanced co-op teams of at most playersPerGame (CPUs fill short teams).
 */
export function partyEntrants(members: readonly string[], settings: PartySettings, random: () => number): PartyEntrant[] {
  const order = shuffled(members, random);
  if (settings.teams === 'solo') return order.map((member) => ({ members: [member] }));
  if (settings.teams === 'coop') return balancedGroups(order, settings.playersPerGame).map((team) => ({ members: team }));
  const entrants: PartyEntrant[] = [];
  for (let index = 0; index < order.length; index += 2) entrants.push({ members: order.slice(index, index + 2) });
  return entrants;
}

/** As few groups of at most `size` as possible, with sizes differing by at most one. */
function balancedGroups(order: readonly string[], size: number): string[][] {
  const count = Math.max(1, Math.ceil(order.length / size));
  const groups: string[][] = Array.from({ length: count }, () => []);
  // Balanced sizes, so CPUs spread thinly rather than one game being mostly CPUs.
  order.forEach((member, index) => groups[index % count]!.push(member));
  return groups.filter((group) => group.length > 0);
}

/** Random groups for a manual event (co-op: teams), which the host can then edit. */
export function autoDispatch(members: readonly string[], settings: PartySettings, random: () => number): string[][] {
  return balancedGroups(shuffled(members, random), settings.playersPerGame);
}

/** Splits `count` items into `groups` nearly equal runs. */
function balanced(count: number, groups: number): number[] {
  const base = Math.floor(count / groups);
  const extra = count % groups;
  return Array.from({ length: groups }, (_, index) => base + (index < extra ? 1 : 0));
}

function match(id: string, stage: number, sides: Array<number | null>, feeders?: string[]): PartyMatch {
  return {
    id, stage, sides, ...(feeders ? { feeders } : {}), status: 'pending', wins: sides.map(() => 0), games: [], winner: null,
  };
}

/** Single elimination with any number of sides per game: winners advance, byes skip a game. */
export function createBracket(entrants: number, sides: number): PartyMatch[] {
  const matches: PartyMatch[] = [];
  let previous: string[] = [];
  let stage = 0;
  const first = Math.max(1, Math.ceil(entrants / sides));
  let next = 0;
  for (const [index, size] of balanced(entrants, first).entries()) {
    const seats = Array.from({ length: size }, () => next++);
    const id = `b0-${index}`;
    matches.push(match(id, 0, seats));
    previous.push(id);
  }
  while (previous.length > 1) {
    stage++;
    const count = Math.ceil(previous.length / sides);
    const round: string[] = [];
    let feeder = 0;
    for (const [index, size] of balanced(previous.length, count).entries()) {
      const feeders = previous.slice(feeder, feeder + size);
      feeder += size;
      const id = `b${stage}-${index}`;
      matches.push(match(id, stage, feeders.map(() => null), feeders));
      round.push(id);
    }
    previous = round;
  }
  return matches;
}

/** Circle method: every pair once, grouped into rounds so nobody plays twice in one round. */
export function createRoundRobin(entrants: number): PartyMatch[] {
  const players = Array.from({ length: entrants }, (_, index) => index as number | null);
  if (players.length % 2 === 1) players.push(null);
  const rounds = players.length - 1;
  const half = players.length / 2;
  const matches: PartyMatch[] = [];
  const ring = [...players];
  for (let round = 0; round < rounds; round++) {
    for (let index = 0; index < half; index++) {
      const home = ring[index];
      const away = ring[ring.length - 1 - index];
      if (home === null || away === null || home === undefined || away === undefined) continue;
      matches.push(match(`r${round}-${index}`, round, [home, away]));
    }
    ring.splice(1, 0, ring.pop()!);
  }
  return matches;
}

/**
 * One manual game per group; each group's members become entrants in seat order. Co-op is a score
 * attack instead: every team (group) is a side of one match, each playing in its own well.
 */
export function createManualMatches(groups: readonly string[][], settings: PartySettings, entrants: PartyEntrant[], offset = 0): PartyMatch[] {
  if (settings.teams === 'coop') {
    const sides = groups.map((team) => entrants.push({ members: [...team] }) - 1);
    return [match(`m${offset}`, offset, sides)];
  }
  return groups.map((group, index) => {
    const sides: number[] = [];
    if (settings.teams === 'pairs') {
      for (const pair of [group.slice(0, 2), group.slice(2, 4)]) {
        if (pair.length === 0) continue;
        sides.push(entrants.push({ members: pair }) - 1);
      }
    } else {
      for (const member of group) sides.push(entrants.push({ members: [member] }) - 1);
    }
    return match(`m${offset + index}`, offset + index, sides);
  });
}

export function winsRequired(bestOf: PartyBestOf): number {
  return Math.ceil(bestOf / 2);
}

export interface PartySeat {
  /** Party member id, or null for a CPU. */
  member: string | null;
  side: number | null;
}

/**
 * The game rooms of one match, each a list of seats in that room's seat order. Co-op gives every
 * side its own room (its own well); every other game puts all sides in one room.
 */
export function matchRooms(event: Pick<PartyEventState, 'entrants'>, partyMatch: PartyMatch, settings: PartySettings): PartySeat[][] {
  const sideSeats = (entrant: number | null, side: number, width: number): PartySeat[] => {
    if (entrant === null) return [];
    const members = event.entrants[entrant]?.members ?? [];
    return Array.from({ length: width }, (_, slot) => ({ member: members[slot] ?? null, side }));
  };
  if (settings.teams === 'coop') {
    return partyMatch.sides.flatMap((entrant, side) => entrant === null ? [] : [sideSeats(entrant, side, settings.playersPerGame)]);
  }
  const seats = partyMatch.sides.flatMap((entrant, side) => sideSeats(entrant, side, entrantSize(settings)));
  while (seats.length < settings.playersPerGame) seats.push({ member: null, side: null });
  return [seats];
}

/** Every seat of a match, across all of its rooms. */
export function matchSeats(event: Pick<PartyEventState, 'entrants'>, partyMatch: PartyMatch, settings: PartySettings): PartySeat[] {
  return matchRooms(event, partyMatch, settings).flat();
}

/** One co-op well's result, as the comparison between teams needs it. */
export interface PartyTeamResult {
  score: number;
  lines: number;
  /** Sprint: whether the team reached the line goal, and how long it took. */
  goalReached: boolean;
  elapsedTicks: number;
}

/**
 * Placement of each co-op team: Sprint teams that reached the goal rank first by time, then the rest
 * by lines and score; every other mode ranks by score. Equal results share a place.
 */
export function rankTeamResults(results: readonly PartyTeamResult[], sprint: boolean): number[] {
  const compare = (first: PartyTeamResult, second: PartyTeamResult): number => {
    if (!sprint) return second.score - first.score;
    if (first.goalReached !== second.goalReached) return first.goalReached ? -1 : 1;
    return first.goalReached ? first.elapsedTicks - second.elapsedTicks : second.lines - first.lines || second.score - first.score;
  };
  return results.map((result) => 1 + results.filter((other) => compare(other, result) < 0).length);
}

/** The side whose best-placed human finished highest; CPUs never win, equal places draw. */
export function partyGameWinner(seats: PartyGameRecord['seats']): number | null {
  const best = new Map<number, number>();
  for (const seat of seats) {
    if (seat.side === null || seat.member === null) continue;
    best.set(seat.side, Math.min(best.get(seat.side) ?? Infinity, seat.rank));
  }
  const ranked = [...best.entries()].sort((first, second) => first[1] - second[1]);
  if (ranked.length === 0) return null;
  if (ranked.length > 1 && ranked[0]![1] === ranked[1]![1]) return null;
  return ranked[0]![0];
}

/** First to the majority of best-of wins; draws replay; after 2N games most wins, then score, decides. */
export function recordPartyGame(partyMatch: PartyMatch, game: PartyGameRecord, bestOf: PartyBestOf): PartyMatch {
  const wins = [...partyMatch.wins];
  if (game.winner !== null) wins[game.winner] = (wins[game.winner] ?? 0) + 1;
  const games = [...partyMatch.games, game];
  const leader = wins.findIndex((count) => count >= winsRequired(bestOf));
  if (leader >= 0) return { ...partyMatch, wins, games, status: 'done', winner: leader };
  if (games.length < bestOf * 2) return { ...partyMatch, wins, games };
  const totals = wins.map((_, side) => games.reduce((sum, record) =>
    sum + record.seats.filter((seat) => seat.side === side).reduce((total, seat) => total + seat.score, 0), 0));
  const order = wins.map((_, side) => side)
    .sort((first, second) => wins[second]! - wins[first]! || totals[second]! - totals[first]! || first - second);
  return { ...partyMatch, wins, games, status: 'done', winner: order[0] ?? 0 };
}

/** Fills bracket sides from finished feeders and settles byes; returns true when something changed. */
export function resolvePartyEvent(event: PartyEventState): boolean {
  let changed = false;
  let progress = true;
  while (progress) {
    progress = false;
    for (const [index, current] of event.matches.entries()) {
      if (current.status !== 'pending') continue;
      let next = current;
      if (current.feeders) {
        const sources = current.feeders.map((feeder) => event.matches.find((entry) => entry.id === feeder));
        // Known sides show as soon as their feeder ends; the match waits for all of them.
        const sides = sources.map((source, side) => source?.status === 'done'
          ? source.winner === null ? null : source.sides[source.winner] ?? null
          : current.sides[side] ?? null);
        if (sides.some((side, slot) => side !== current.sides[slot])) {
          next = { ...current, sides };
          event.matches[index] = next;
          changed = true;
        }
        if (sources.some((source) => source?.status !== 'done')) continue;
      }
      const known = next.sides.filter((side) => side !== null);
      if (known.length <= 1) next = { ...next, status: 'done', winner: known.length === 1 ? next.sides.findIndex((side) => side !== null) : null, bye: true };
      else next = { ...next, status: 'ready' };
      event.matches[index] = next;
      changed = true;
      progress = true;
    }
  }
  if (event.status === 'running' && event.matches.every((entry) => entry.status === 'done')) {
    event.status = 'finished';
    changed = true;
  }
  return changed;
}

/** The bracket winner, once the final is decided. */
export function partyChampion(event: PartyEventState): number | null {
  if (event.format !== 'bracket' || event.status !== 'finished') return null;
  const final = event.matches[event.matches.length - 1];
  if (!final || final.winner === null) return null;
  return final.sides[final.winner] ?? null;
}

/** Adds a finished series' games to the party standings: a win for the winning side, a loss for the rest. */
export function applyStandings(standings: Map<string, PartyStanding>, partyMatch: PartyMatch): void {
  for (const game of partyMatch.games) {
    if (game.winner === null) continue;
    for (const seat of game.seats) {
      if (seat.member === null) continue;
      const row = standings.get(seat.member) ?? { member: seat.member, games: 0, wins: 0, losses: 0, score: 0 };
      row.games++;
      if (seat.side === game.winner) row.wins++;
      else row.losses++;
      row.score += seat.score;
      standings.set(seat.member, row);
    }
  }
}

export function sortStandings(rows: Iterable<PartyStanding>): PartyStanding[] {
  return [...rows].sort((first, second) => second.wins - first.wins || second.score - first.score ||
    first.losses - second.losses || first.member.localeCompare(second.member));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A light shape check of the poll reply; the server is the authority on every value. */
export function isPartyView(value: unknown): value is PartyView {
  if (!isObject(value)) return false;
  return typeof value.code === 'string' && Number.isSafeInteger(value.revision) && typeof value.serverNow === 'number' &&
    typeof value.you === 'string' && typeof value.host === 'string' && Array.isArray(value.members) &&
    value.members.every((member) => isObject(member) && typeof member.id === 'string' && typeof member.name === 'string') &&
    parsePartySettings(value.settings) !== null && (value.event === null || isObject(value.event)) &&
    Array.isArray(value.standings) && Array.isArray(value.feedback);
}

export interface PartyJoined {
  code: string;
  token: string;
  view: PartyView;
}

export function isPartyJoined(value: unknown): value is PartyJoined {
  return isObject(value) && typeof value.code === 'string' && typeof value.token === 'string' && isPartyView(value.view);
}
