import type { PlayerResult } from '../game/rules/MatchRules';
import { isValidTimeCap, localMatchConfig, type MatchConfig, type MatchReplay } from '../game';
import { DEFAULT_GAME_CONFIG, isRotationMode } from '../engine/types';
import { MAX_REPLAY_FRAMES } from './leaderboard';
import { publicReplayVersionFor, type ReplayPlayerSettings } from './publicReplay';
import {
  validateTournamentCatalog, validateTournamentMe, validateTournamentRankingPage, validateTournamentRegistration,
  validateTournamentReplay, validateTournamentView,
} from '@neonfall/contract/validators';
import type {
  RoomTournament, TournamentCatalog, TournamentEntrant, TournamentLiveMatch, TournamentMatchView, TournamentMe,
  TournamentRankingEntry, TournamentRankingPage, TournamentRegistration, TournamentReplay, TournamentSummary, TournamentView,
} from '@neonfall/contract/types';

export type {
  RoomTournament, TournamentCatalog, TournamentEntrant, TournamentLiveMatch, TournamentMatchView, TournamentMe,
  TournamentRankingEntry, TournamentRankingPage, TournamentRegistration, TournamentReplay, TournamentSummary, TournamentView,
};
export type TournamentMeState = TournamentMe['state'];

/** Daily slots in chronological UTC order, including 18:00 and 22:00 in JST, UTC and fixed EST (UTC-5). */
export const TOURNAMENT_SLOTS = ['est22', 'jst', 'jst22', 'utc', 'utc22', 'est'] as const;
export type TournamentSlot = (typeof TOURNAMENT_SLOTS)[number];
export const TOURNAMENT_SLOT_UTC_HOURS: Readonly<Record<TournamentSlot, number>> = {
  est22: 3,
  jst: 9,
  jst22: 13,
  utc: 18,
  utc22: 22,
  est: 23,
};

export const TOURNAMENT_RULES_VERSION = 1;
export const TOURNAMENT_MAX_ENTRANTS = 64;
export const TOURNAMENT_MIN_ENTRANTS = 2;
export const TOURNAMENT_REGISTRATION_MS = 15 * 60_000;
/** A registered player counts as present if their lobby polled this recently at the start. */
export const TOURNAMENT_CHECK_IN_MS = 60_000;
export const TOURNAMENT_GAME_TICKS = 5 * 60 * 60;
export const TOURNAMENT_WINS_NEEDED = 2;
export const TOURNAMENT_BEST_OF = 3;
export const TOURNAMENT_MAX_GAMES = 6;
export const TOURNAMENT_FIRST_GAME_WAIT_MS = 120_000;
export const TOURNAMENT_NEXT_GAME_WAIT_MS = 60_000;
export const TOURNAMENT_BETWEEN_GAMES_MS = 10_000;
/** The 3-2-1 countdown before every tournament game, during which the server holds the simulation. */
export const TOURNAMENT_START_HOLD_MS = 3_000;
/** Next pieces a tournament client is shown; the rest of the deal stays on the server. */
export const TOURNAMENT_PREVIEW_PIECES = 2;
/** After a host restart near the start, open lobbies get this long to check in again. */
export const TOURNAMENT_RECOVERY_CHECK_IN_MS = 45_000;
export const TOURNAMENT_ROOM_LINGER_MS = 60_000;
export const TOURNAMENT_MAX_SPECTATORS = 32;
export const TOURNAMENT_DEFAULT_RATING = 1500;
export const TOURNAMENT_MIN_RATING = 100;
export const TOURNAMENT_PROVISIONAL_MATCHES = 10;
/** Upper bound on one tournament's lifetime, used for visibility and deploy guards. */
export const TOURNAMENT_MAX_DURATION_MS = 4 * 60 * 60_000;
export const TOURNAMENT_DEPLOY_GUARD_MS = 20 * 60_000;
export const TOURNAMENT_RANKING_LIMIT = 200;
/** Marks a bracket side that can never be filled, so the other side advances on a bye. */
export const TOURNAMENT_EMPTY = -1;

const DAY_MS = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export type TournamentStatus = 'scheduled' | 'registration' | 'running' | 'finished' | 'cancelled';
export type TournamentSide = 0 | 1;
export type TournamentMatchStatus = 'pending' | 'ready' | 'playing' | 'done';
export type TournamentMatchEnd = 'played' | 'bye' | 'walkover' | 'noShow' | 'cap' | 'empty';

export interface TournamentTime {
  id: string;
  date: string;
  slot: TournamentSlot;
  startsAt: number;
  registrationOpensAt: number;
}

export interface TournamentGameResult {
  winner: TournamentSide | null;
  scores: [number, number];
  /** Private: lines each side cleared, for profile awards; never in public views. */
  lines?: [number, number];
  /** Private, like `lines`: pieces each side placed and its board's active ticks. */
  pieces?: [number, number];
  ticks?: [number, number];
}

export interface TournamentMatch {
  id: string;
  round: number;
  index: number;
  /** Seeded entrant indexes; null while a feeder match is unresolved, TOURNAMENT_EMPTY for a bye. */
  players: [number | null, number | null];
  status: TournamentMatchStatus;
  wins: [number, number];
  games: TournamentGameResult[];
  winner: TournamentSide | null;
  end?: TournamentMatchEnd;
}

export interface TournamentBracket {
  size: number;
  rounds: number;
  matches: TournamentMatch[];
}

export interface TournamentRating {
  rating: number;
  ratedMatches: number;
}

const UTC_DATE = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC', calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit',
});

function utcDate(timestamp: number): string {
  const parts = UTC_DATE.formatToParts(timestamp);
  return ['year', 'month', 'day'].map((type) => parts.find((part) => part.type === type)!.value
    .padStart(type === 'year' ? 4 : 2, '0')).join('-');
}

export function isTournamentDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE.test(value)) return false;
  const timestamp = Date.parse(`${value}T12:00:00.000Z`);
  return Number.isFinite(timestamp) && utcDate(timestamp) === value;
}

export function isTournamentSlot(value: unknown): value is TournamentSlot {
  return TOURNAMENT_SLOTS.includes(value as TournamentSlot);
}

export function tournamentId(date: string, slot: TournamentSlot): string {
  return `tournament:${date}:${slot}`;
}

export function parseTournamentId(value: unknown): { date: string; slot: TournamentSlot } | null {
  if (typeof value !== 'string') return null;
  const [prefix, date, slot, extra] = value.split(':');
  return prefix === 'tournament' && extra === undefined && isTournamentDate(date) && isTournamentSlot(slot)
    ? { date, slot } : null;
}

export function tournamentTime(date: string, slot: TournamentSlot): TournamentTime {
  const hour = String(TOURNAMENT_SLOT_UTC_HOURS[slot]).padStart(2, '0');
  const startsAt = Date.parse(`${date}T${hour}:00:00.000Z`);
  return { id: tournamentId(date, slot), date, slot, startsAt, registrationOpensAt: startsAt - TOURNAMENT_REGISTRATION_MS };
}

/** Tournaments that may still be running or start within the next day, oldest first. */
export function tournamentsAround(now: number): TournamentTime[] {
  const result: TournamentTime[] = [];
  for (let offset = -1; offset <= 1; offset++) {
    const date = utcDate(now + offset * DAY_MS);
    for (const slot of TOURNAMENT_SLOTS) {
      const time = tournamentTime(date, slot);
      if (time.startsAt + TOURNAMENT_MAX_DURATION_MS > now && time.startsAt <= now + DAY_MS) result.push(time);
    }
  }
  return result;
}

export function nextTournament(now: number): TournamentTime {
  return tournamentsAround(now).find((time) => time.startsAt > now)!;
}

export function scheduledStatus(time: Pick<TournamentTime, 'startsAt' | 'registrationOpensAt'>, now: number): 'scheduled' | 'registration' {
  return now >= time.registrationOpensAt && now < time.startsAt ? 'registration' : 'scheduled';
}

/** Highest rating first; experience then registration order break ties, so seeding never depends on chance. */
export function seedEntrants<T extends TournamentRating & { registeredAt: number }>(entrants: readonly T[]): T[] {
  return [...entrants].sort((left, right) => right.rating - left.rating ||
    right.ratedMatches - left.ratedMatches || left.registeredAt - right.registeredAt);
}

export function bracketSize(entrants: number): number {
  let size = 2;
  while (size < entrants) size *= 2;
  return size;
}

/** Standard placement: seed 1 and 2 can only meet in the final, and byes go to the top seeds. */
export function seedPlacement(size: number): number[] {
  let order = [1, 2];
  while (order.length < size) {
    const next = order.length * 2;
    order = order.flatMap((seed) => [seed, next + 1 - seed]);
  }
  return order;
}

export function isWatchableRound(round: number, rounds: number): boolean {
  return round >= rounds - 1;
}

function copyMatch(match: TournamentMatch): TournamentMatch {
  return {
    ...match,
    players: [...match.players],
    wins: [...match.wins],
    games: match.games.map(copyGame),
  };
}

function copyGame(game: TournamentGameResult): TournamentGameResult {
  return {
    winner: game.winner, scores: [...game.scores], ...(game.lines ? { lines: [...game.lines] } : {}),
    ...(game.pieces ? { pieces: [...game.pieces] } : {}), ...(game.ticks ? { ticks: [...game.ticks] } : {}),
  };
}

export function createBracket(entrants: number): TournamentBracket {
  if (!Number.isInteger(entrants) || entrants < TOURNAMENT_MIN_ENTRANTS || entrants > TOURNAMENT_MAX_ENTRANTS) {
    throw new Error('Invalid tournament size');
  }
  const size = bracketSize(entrants);
  const rounds = Math.log2(size);
  const placement = seedPlacement(size);
  const matches: TournamentMatch[] = [];
  for (let round = 1; round <= rounds; round++) {
    const count = size >> round;
    for (let index = 0; index < count; index++) {
      const players: [number | null, number | null] = round === 1
        ? [placement[index * 2]!, placement[index * 2 + 1]!].map((seed) => seed <= entrants ? seed - 1 : TOURNAMENT_EMPTY) as [number, number]
        : [null, null];
      matches.push({ id: `r${round}m${index}`, round, index, players, status: 'pending', wins: [0, 0], games: [], winner: null });
    }
  }
  return resolveBracket({ size, rounds, matches });
}

export function findMatch(bracket: TournamentBracket, id: string): TournamentMatch | undefined {
  return bracket.matches.find((match) => match.id === id);
}

function feeder(bracket: TournamentBracket, round: number, index: number): TournamentMatch {
  return bracket.matches.find((match) => match.round === round && match.index === index)!;
}

export function matchWinnerEntrant(match: TournamentMatch): number | null {
  if (match.status !== 'done') return null;
  return match.winner === null ? TOURNAMENT_EMPTY : match.players[match.winner] ?? TOURNAMENT_EMPTY;
}

/** Fills later rounds from finished feeders and settles byes; returns a new bracket. */
export function resolveBracket(bracket: TournamentBracket): TournamentBracket {
  const next: TournamentBracket = { ...bracket, matches: bracket.matches.map(copyMatch) };
  for (const match of next.matches.sort((left, right) => left.round - right.round || left.index - right.index)) {
    if (match.status !== 'pending') continue;
    if (match.round > 1) {
      match.players = [0, 1].map((side) => matchWinnerEntrant(feeder(next, match.round - 1, match.index * 2 + side))) as [number | null, number | null];
    }
    const [first, second] = match.players;
    if (first === null || second === null) continue;
    if (first === TOURNAMENT_EMPTY && second === TOURNAMENT_EMPTY) {
      Object.assign(match, { status: 'done', winner: null, end: 'empty' });
    } else if (first === TOURNAMENT_EMPTY || second === TOURNAMENT_EMPTY) {
      Object.assign(match, { status: 'done', winner: first === TOURNAMENT_EMPTY ? 1 : 0, end: 'bye' });
    } else match.status = 'ready';
  }
  return next;
}

function decided(match: TournamentMatch, winner: TournamentSide | null, end: TournamentMatchEnd): TournamentMatch {
  return { ...match, status: 'done', winner, end };
}

/** Applies one finished game; draws are replayed and a long series falls back to total score, then seed. */
export function recordGame(match: TournamentMatch, game: TournamentGameResult): TournamentMatch {
  if (match.status !== 'ready' && match.status !== 'playing') return match;
  const next = copyMatch(match);
  next.status = 'playing';
  next.games.push(copyGame(game));
  if (game.winner !== null) next.wins[game.winner]++;
  const leader = next.wins[0] >= TOURNAMENT_WINS_NEEDED ? 0 : next.wins[1] >= TOURNAMENT_WINS_NEEDED ? 1 : null;
  if (leader !== null) return decided(next, leader, 'played');
  if (next.games.length < TOURNAMENT_MAX_GAMES) return next;
  const totals = [0, 1].map((side) => next.games.reduce((sum, played) => sum + played.scores[side]!, 0));
  const winner: TournamentSide = next.wins[0] !== next.wins[1] ? (next.wins[0] > next.wins[1] ? 0 : 1)
    : totals[0] !== totals[1] ? (totals[0]! > totals[1]! ? 0 : 1)
      : (next.players[0] ?? 0) <= (next.players[1] ?? 0) ? 0 : 1;
  return decided(next, winner, 'cap');
}

/** Ends a series whose players did not show up in time. */
export function forfeitMatch(match: TournamentMatch, absent: readonly TournamentSide[]): TournamentMatch {
  if (match.status === 'done' || absent.length === 0) return match;
  const next = copyMatch(match);
  if (absent.includes(0) && absent.includes(1)) return decided(next, null, 'noShow');
  return decided(next, absent.includes(0) ? 1 : 0, 'walkover');
}

export function replaceMatch(bracket: TournamentBracket, match: TournamentMatch): TournamentBracket {
  return resolveBracket({ ...bracket, matches: bracket.matches.map((existing) => existing.id === match.id ? match : existing) });
}

export function isBracketFinished(bracket: TournamentBracket): boolean {
  return bracket.matches.every((match) => match.status === 'done');
}

export function bracketChampion(bracket: TournamentBracket): number | null {
  const final = bracket.matches.find((match) => match.round === bracket.rounds);
  const winner = final ? matchWinnerEntrant(final) : null;
  return winner === null || winner === TOURNAMENT_EMPTY ? null : winner;
}

/** The entrant's current or last match, used for their personal status. */
export function entrantMatch(bracket: TournamentBracket, entrant: number): TournamentMatch | undefined {
  let latest: TournamentMatch | undefined;
  for (const match of bracket.matches) {
    if (match.players.includes(entrant) && (!latest || match.round > latest.round)) latest = match;
  }
  return latest;
}

/** Game outcome from the two boards' results; same-tick top-outs and equal scores at the cap are draws. */
export function tournamentGameWinner(
  first: Pick<PlayerResult, 'survived' | 'elapsedTicks' | 'score'>,
  second: Pick<PlayerResult, 'survived' | 'elapsedTicks' | 'score'>,
): TournamentSide | null {
  if (first.survived !== second.survived) return first.survived ? 0 : 1;
  if (!first.survived) {
    return first.elapsedTicks === second.elapsedTicks ? null : first.elapsedTicks > second.elapsedTicks ? 0 : 1;
  }
  return first.score === second.score ? null : first.score > second.score ? 0 : 1;
}

export function eloExpected(rating: number, opponent: number): number {
  return 1 / (1 + 10 ** ((opponent - rating) / 400));
}

export function eloFactor(ratedMatches: number): number {
  return ratedMatches < TOURNAMENT_PROVISIONAL_MATCHES ? 48 : 32;
}

/** One rating update per finished series; walkovers never reach this. */
export function eloUpdate(winner: TournamentRating, loser: TournamentRating): { winner: number; loser: number } {
  const expected = eloExpected(winner.rating, loser.rating);
  return {
    winner: Math.max(TOURNAMENT_MIN_RATING, Math.round(winner.rating + eloFactor(winner.ratedMatches) * (1 - expected))),
    loser: Math.max(TOURNAMENT_MIN_RATING, Math.round(loser.rating - eloFactor(loser.ratedMatches) * (1 - expected))),
  };
}

export function isTournamentCatalog(value: unknown): value is TournamentCatalog {
  return validateTournamentCatalog(value) &&
    (value as TournamentCatalog).tournaments.every((summary) => parseTournamentId(summary.id) !== null);
}

export function isTournamentView(value: unknown): value is TournamentView {
  if (!validateTournamentView(value)) return false;
  const view = value as TournamentView;
  return parseTournamentId(view.summary.id) !== null &&
    view.matches.every((match) => match.players.every((player) => player === null || player < view.entrants.length));
}

export function isTournamentMe(value: unknown): value is TournamentMe {
  return validateTournamentMe(value) && parseTournamentId((value as TournamentMe).tournamentId) !== null;
}

export function isTournamentRankingPage(value: unknown): value is TournamentRankingPage {
  return validateTournamentRankingPage(value);
}

export function isTournamentRegistration(value: unknown): value is TournamentRegistration {
  if (typeof value === 'object' && value !== null && ['ownerId', 'name', 'rating'].some((key) => key in value)) return false;
  return validateTournamentRegistration(value) && parseTournamentId((value as TournamentRegistration).tournamentId) !== null;
}

/** Tournament games play War Marathon rules, so their recordings follow that board's replay version. */
export function tournamentReplayVersion(): number {
  return publicReplayVersionFor('marathon', 'war');
}

/** What is stored for one recorded game: enough to rebuild its exact configuration. */
export interface TournamentReplayRecording {
  version: number;
  seed: number;
  timeCapTicks: number;
  players: ReplayPlayerSettings[];
  frames: MatchReplay['frames'];
  totalTicks: number;
}

export function isTournamentMatchId(value: unknown): value is string {
  return typeof value === 'string' && /^r[1-6]m[0-9]{1,2}$/.test(value);
}

function tournamentGameConfig(recording: Pick<TournamentReplayRecording, 'seed' | 'timeCapTicks' | 'players'>): MatchConfig {
  const config = localMatchConfig({
    matchMode: 'versusWar', gameMode: 'marathon', seed: recording.seed, playerCount: 2, powers: false,
    timeCapTicks: recording.timeCapTicks, gameConfig: DEFAULT_GAME_CONFIG,
  });
  for (const board of config.boards) for (const player of board.players) {
    player.local = false;
    player.config = { ...DEFAULT_GAME_CONFIG, ...recording.players[player.seat] };
  }
  return config;
}

export function isTournamentReplayRecording(value: unknown): value is TournamentReplayRecording {
  if (typeof value !== 'object' || value === null) return false;
  const recording = value as Record<string, unknown>;
  if (recording.version !== tournamentReplayVersion() || !Number.isSafeInteger(recording.seed) ||
    (recording.seed as number) < 0 || (recording.seed as number) > 0x7fffffff ||
    !Array.isArray(recording.players) || recording.players.length !== 2 ||
    !recording.players.every((player: unknown) => typeof player === 'object' && player !== null &&
      isRotationMode((player as ReplayPlayerSettings).rotationMode) &&
      (player as ReplayPlayerSettings).softDropMultiplier === DEFAULT_GAME_CONFIG.softDropMultiplier) ||
    !Number.isSafeInteger(recording.timeCapTicks) ||
    !isValidTimeCap({ matchMode: 'versusWar', gameMode: 'marathon', timeCapTicks: recording.timeCapTicks } as MatchConfig) ||
    !Number.isSafeInteger(recording.totalTicks) || (recording.totalTicks as number) < 1 ||
    (recording.totalTicks as number) > (recording.timeCapTicks as number) + 1 ||
    !Array.isArray(recording.frames) || recording.frames.length > MAX_REPLAY_FRAMES) return false;
  let previousTick = 0;
  for (const frame of recording.frames as MatchReplay['frames']) {
    if (typeof frame !== 'object' || frame === null || !Number.isSafeInteger(frame.tick) || frame.tick < Math.max(1, previousTick) ||
      frame.tick > (recording.totalTicks as number) || (frame.playerId !== 'p1' && frame.playerId !== 'p2') ||
      !Array.isArray(frame.actions) || frame.actions.length === 0) return false;
    previousTick = frame.tick;
  }
  return true;
}

/** The public recording of a finished tournament game, or null when the replay does not describe one. */
export function tournamentReplayRecording(replay: MatchReplay): TournamentReplayRecording | null {
  const config = replay.config;
  const pilots = config.boards.flatMap((board) => board.players).sort((left, right) => left.seat - right.seat);
  if (replay.version !== 1 || config.matchMode !== 'versusWar' || config.gameMode !== 'marathon' || config.timeCapTicks === undefined ||
    config.boards.length !== 2 || pilots.length !== 2 || pilots.some((player) => player.bot)) return null;
  const recording: TournamentReplayRecording = {
    version: tournamentReplayVersion(), seed: config.seed, timeCapTicks: config.timeCapTicks,
    players: pilots.map((player) => ({
      rotationMode: player.config?.rotationMode ?? 'srs',
      softDropMultiplier: player.config?.softDropMultiplier ?? DEFAULT_GAME_CONFIG.softDropMultiplier,
    })),
    frames: replay.frames.filter((frame) => frame.tick <= replay.totalTicks && frame.actions.length > 0)
      .map((frame) => ({ tick: frame.tick, playerId: frame.playerId, actions: [...frame.actions] }))
      .sort((left, right) => left.tick - right.tick),
    totalTicks: replay.totalTicks,
  };
  if (!isTournamentReplayRecording(recording)) return null;
  const canonical = tournamentGameConfig(recording);
  const same = config.boards.every((board, index) => {
    const expected = canonical.boards[index]!;
    return board.boardId === expected.boardId && !board.powers && board.dimensions === expected.dimensions &&
      board.clearDelayTicks === expected.clearDelayTicks &&
      board.players.every((player, seat) => player.id === expected.players[seat]?.id && player.seat === expected.players[seat]?.seat);
  });
  return same ? recording : null;
}

export function isTournamentReplay(value: unknown): value is TournamentReplay {
  if (!validateTournamentReplay(value)) return false;
  const replay = value as TournamentReplay;
  const { tournamentId, matchId, round, game, games, names: _names, winner: _winner, scores: _scores, ...recording } = replay;
  return parseTournamentId(tournamentId) !== null && isTournamentMatchId(matchId) && matchId.startsWith(`r${round}m`) &&
    game < games && games <= TOURNAMENT_MAX_GAMES && isTournamentReplayRecording(recording);
}

/** Rebuilds the exact game configuration, with the players' public names, for the replay viewer. */
export function tournamentMatchReplay(replay: TournamentReplay): MatchReplay {
  if (!isTournamentReplay(replay)) throw new Error('Unsupported tournament replay');
  const config = tournamentGameConfig(replay);
  for (const board of config.boards) for (const player of board.players) player.name = replay.names[player.seat]!;
  return { version: 1, config, frames: replay.frames, totalTicks: replay.totalTicks };
}
