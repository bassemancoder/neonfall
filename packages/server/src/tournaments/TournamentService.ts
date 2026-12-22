import type { Clock } from '@neonfall/core/host';
import {
  TOURNAMENT_BETWEEN_GAMES_MS, TOURNAMENT_CHECK_IN_MS, TOURNAMENT_DEFAULT_RATING, TOURNAMENT_DEPLOY_GUARD_MS,
  TOURNAMENT_EMPTY, TOURNAMENT_FIRST_GAME_WAIT_MS, TOURNAMENT_GAME_TICKS, TOURNAMENT_MAX_DURATION_MS, TOURNAMENT_MAX_ENTRANTS,
  TOURNAMENT_MIN_ENTRANTS, TOURNAMENT_NEXT_GAME_WAIT_MS, TOURNAMENT_RANKING_LIMIT, TOURNAMENT_ROOM_LINGER_MS, TOURNAMENT_START_HOLD_MS,
  TOURNAMENT_RECOVERY_CHECK_IN_MS,
  bracketChampion, createBracket, eloUpdate, entrantMatch, findMatch, forfeitMatch, isBracketFinished, isTournamentReplayRecording,
  isWatchableRound, parseTournamentId, recordGame, replaceMatch, scheduledStatus, seedEntrants, tournamentGameWinner,
  tournamentReplayRecording, tournamentReplayVersion, tournamentsAround,
  type TournamentCatalog, type TournamentEntrant, type TournamentLiveMatch, type TournamentMatch, type TournamentMatchView,
  type TournamentMe, type TournamentRankingEntry, type TournamentRankingPage, type TournamentReplay, type TournamentSide,
  type TournamentSlot, type TournamentSummary, type TournamentTime, type TournamentView,
} from '@neonfall/core/net';
import type { MatchReplay } from '@neonfall/core/game';
import type { CompletedRoomRound, Room } from '../rooms/Room';
import type { RoomRegistry } from '../rooms/RoomRegistry';
import { startTournamentGame } from '../net/startMatch';
import { errorFields, log } from '../log';
import { measureBlocking } from '../blocking';
import { decodeReplayRecording, encodeReplayRecording } from '../scores/replay/ReplayRecording';
import type { ReplayReads } from '../scores/replay/ReplayReads';
import type { ProfileStore } from '../profiles/ProfileStore';
import {
  RATING_APPLIED_LIMIT, TournamentConflict,
  type TournamentRatingRecord, type TournamentRegistrationRecord, type TournamentStateRecord, type TournamentStore,
} from './TournamentStore';

export interface TournamentTimings {
  checkInMs: number;
  firstGameWaitMs: number;
  nextGameWaitMs: number;
  betweenGamesMs: number;
  lingerMs: number;
  gameTicks: number;
  startHoldMs: number;
  recoveryCheckInMs: number;
}

export const DEFAULT_TOURNAMENT_TIMINGS: TournamentTimings = {
  checkInMs: TOURNAMENT_CHECK_IN_MS,
  firstGameWaitMs: TOURNAMENT_FIRST_GAME_WAIT_MS,
  nextGameWaitMs: TOURNAMENT_NEXT_GAME_WAIT_MS,
  betweenGamesMs: TOURNAMENT_BETWEEN_GAMES_MS,
  lingerMs: TOURNAMENT_ROOM_LINGER_MS,
  gameTicks: TOURNAMENT_GAME_TICKS,
  startHoldMs: TOURNAMENT_START_HOLD_MS,
  recoveryCheckInMs: TOURNAMENT_RECOVERY_CHECK_IN_MS,
};

export interface TournamentPrincipal {
  ownerId: string;
  account?: string;
  leaderboardName: string;
}

export interface TournamentServiceDeps {
  store: TournamentStore;
  profiles?: ProfileStore;
  registry: RoomRegistry;
  /** Slot to hosting shard; this process runs the slots mapped to its own shard. */
  hostShards: Readonly<Record<TournamentSlot, number>>;
  shardId: number;
  now: () => number;
  createClock?: () => Clock;
  timings?: Partial<TournamentTimings>;
  tickMs?: number;
  remoteCacheMs?: number;
  rankingCacheMs?: number;
  /** Shared with the leaderboard replay endpoints, so replay downloads stay bounded together. */
  replayReads?: ReplayReads;
}

export type TournamentWriteResult = TournamentMe | 'notHost' | 'notFound' | 'closed' | 'full';

interface MatchRunner {
  room: Room;
  code: string;
  phase: 'waiting' | 'playing' | 'between' | 'done';
  waitUntil: number;
  nextGameAt: number;
  closeAt: number;
  gameMatchId: string | null;
}

interface LiveTournament {
  time: TournamentTime;
  timings: TournamentTimings;
  loaded: boolean;
  loading: Promise<void> | null;
  registrations: Map<string, TournamentRegistrationRecord>;
  ratings: Map<string, { rating: number; ratedMatches: number }>;
  lastSeen: Map<string, number>;
  state: TournamentStateRecord | null;
  etag: string | null;
  runners: Map<string, MatchRunner>;
  saving: Promise<void>;
  dirty: boolean;
  starting: boolean;
  rating: Set<string>;
  titling: boolean;
  awardingProfile: boolean;
  profileRetryAt: number;
  deferred: boolean;
  /** Elo pairs computed from pre-match ratings, kept until both sides are saved so a retry reuses them. */
  elo: Map<string, { winner: number; loser: number }>;
}

interface RemoteSnapshot {
  at: number;
  count: number;
  state: TournamentStateRecord | null;
}

export class TournamentService {
  private readonly deps: TournamentServiceDeps;
  private readonly timings: TournamentTimings;
  private readonly live = new Map<string, LiveTournament>();
  private readonly extra = new Map<string, TournamentTime & { timings: TournamentTimings }>();
  private readonly remote = new Map<string, RemoteSnapshot>();
  private readonly remoteReads = new Map<string, Promise<RemoteSnapshot>>();
  private rankingCache: { at: number; entries: TournamentRatingRecord[] } | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Check-ins live only in memory, so a process that booted near a start must let lobbies check in again. */
  private readonly bootAt: number;

  constructor(deps: TournamentServiceDeps) {
    this.deps = deps;
    this.timings = { ...DEFAULT_TOURNAMENT_TIMINGS, ...deps.timings };
    this.bootAt = deps.now();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => measureBlocking('tournamentTick', () => this.tick()), this.deps.tickMs ?? 1_000);
    this.timer.unref();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Adds an out-of-schedule tournament hosted here; only isolated E2E backends call this. */
  addTestTournament(time: TournamentTime, timings: Partial<TournamentTimings> = {}): void {
    this.extra.set(time.id, { ...time, timings: { ...this.timings, ...timings } });
  }

  private hosts(time: TournamentTime): boolean {
    return this.extra.has(time.id) || this.deps.hostShards[time.slot] === this.deps.shardId;
  }

  private hostShard(time: TournamentTime): number {
    return this.extra.has(time.id) ? this.deps.shardId : this.deps.hostShards[time.slot];
  }

  private visible(now: number): TournamentTime[] {
    const times = [...tournamentsAround(now), ...[...this.extra.values()]
      .filter((time) => time.startsAt + TOURNAMENT_MAX_DURATION_MS > now)
      .map(({ timings: _timings, ...time }) => time)];
    return times.sort((left, right) => left.startsAt - right.startsAt);
  }

  private find(id: string, now = this.deps.now()): TournamentTime | undefined {
    return this.visible(now).find((time) => time.id === id);
  }

  private liveFor(time: TournamentTime): LiveTournament {
    let live = this.live.get(time.id);
    if (!live) {
      live = {
        time, timings: this.extra.get(time.id)?.timings ?? this.timings,
        loaded: false, loading: null, registrations: new Map(), ratings: new Map(), lastSeen: new Map(),
        state: null, etag: null, runners: new Map(), saving: Promise.resolve(), dirty: false, starting: false, rating: new Set(),
        titling: false, awardingProfile: false, profileRetryAt: 0, deferred: false, elo: new Map(),
      };
      this.live.set(time.id, live);
    }
    return live;
  }

  private expiresAt(live: LiveTournament): number {
    return live.time.startsAt + 30 * 86_400_000;
  }

  private async ensureLoaded(live: LiveTournament): Promise<void> {
    if (live.loaded) return;
    live.loading ??= (async () => {
      const [registrations, saved] = await Promise.all([
        this.deps.store.registrations(live.time.id), this.deps.store.loadState(live.time.id),
      ]);
      for (const record of registrations) if (!live.registrations.has(record.ownerId)) live.registrations.set(record.ownerId, record);
      if (saved) {
        live.state = saved.state;
        live.etag = saved.etag;
      }
      const missing = [...live.registrations.keys()].filter((ownerId) => !live.ratings.has(ownerId));
      if (missing.length > 0) {
        const ratings = await this.deps.store.ratings(missing);
        for (const ownerId of missing) {
          const record = ratings.get(ownerId);
          live.ratings.set(ownerId, { rating: record?.rating ?? TOURNAMENT_DEFAULT_RATING, ratedMatches: record?.ratedMatches ?? 0 });
        }
      }
      live.loaded = true;
      if (live.state?.status === 'running') log.info('tournamentRecovered', { tournament: live.time.id });
    })().finally(() => { live.loading = null; });
    await live.loading;
  }

  private persist(live: LiveTournament): void {
    if (!live.state) return;
    live.state.updatedAt = this.deps.now();
    live.dirty = true;
    live.saving = live.saving.then(() => this.flush(live));
  }

  private async flush(live: LiveTournament): Promise<void> {
    if (!live.dirty || !live.state) return;
    live.dirty = false;
    try {
      live.etag = await this.deps.store.saveState(structuredClone(live.state), live.etag, this.expiresAt(live));
    } catch (error) {
      live.dirty = true;
      if (error instanceof TournamentConflict) {
        // This process owns the tournament; adopt the stored version and overwrite it on the next flush.
        live.etag = (await this.deps.store.loadState(live.time.id).catch(() => null))?.etag ?? live.etag;
      }
      log.warn('tournamentSaveFailed', { tournament: live.time.id, ...errorFields(error) });
    }
  }

  /** A reason while a hosted tournament is running, about to start or still has match rooms open, so deploys and handovers wait. */
  busyReason(now = this.deps.now()): string | null {
    for (const time of this.visible(now)) {
      if (!this.hosts(time)) continue;
      const state = this.live.get(time.id)?.state;
      if (state?.status === 'running') return `Tournament ${time.id} is running.`;
      if (!state && now >= time.startsAt - TOURNAMENT_DEPLOY_GUARD_MS && now < time.startsAt + 5 * 60_000) {
        return `Tournament ${time.id} is about to start.`;
      }
    }
    for (const live of this.live.values()) {
      if (live.runners.size > 0) return `Tournament ${live.time.id} still has match rooms open.`;
    }
    return null;
  }

  tick(): void {
    if (!this.deps.registry.runtimeAllowed || this.deps.registry.maintenance) return;
    const now = this.deps.now();
    for (const time of this.visible(now)) {
      if (!this.hosts(time) || now < time.registrationOpensAt) continue;
      // A bug in one tournament must not crash the process, which would take every room on this shard with it.
      try {
        this.tickTournament(time, now);
      } catch (error) {
        log.error('tournamentTickFailed', { tournament: time.id, ...errorFields(error) });
      }
    }
    for (const [id, live] of this.live) {
      if (live.time.startsAt + TOURNAMENT_MAX_DURATION_MS <= now && live.runners.size === 0 && !live.dirty) this.live.delete(id);
    }
  }

  private tickTournament(time: TournamentTime, now: number): void {
    const live = this.liveFor(time);
    if (!live.loaded) {
      void this.ensureLoaded(live).catch((error: unknown) => log.warn('tournamentLoadFailed', { tournament: time.id, ...errorFields(error) }));
      return;
    }
    if (!live.state && now >= time.startsAt && !live.starting) {
      // Only a process that booted after registration opened and inside the check-in window lost check-ins.
      const missedCheckIns = this.bootAt > time.registrationOpensAt && this.bootAt > time.startsAt - live.timings.checkInMs;
      const checkInUntil = this.bootAt + live.timings.recoveryCheckInMs;
      if (!missedCheckIns || now >= checkInUntil) void this.begin(live);
      else if (!live.deferred) {
        live.deferred = true;
        log.info('tournamentStartDeferred', { tournament: time.id, untilMs: checkInUntil - now });
      }
    }
    if (live.state?.bracket) this.pump(live, now);
    if (live.dirty) live.saving = live.saving.then(() => this.flush(live));
  }

  private async begin(live: LiveTournament): Promise<void> {
    live.starting = true;
    try {
      const now = this.deps.now();
      const present = [...live.registrations.values()]
        .filter((record) => (live.lastSeen.get(record.ownerId) ?? -Infinity) >= live.time.startsAt - live.timings.checkInMs);
      const base = { id: live.time.id, startedAt: now, rated: [], titled: false, rooms: {}, replays: {}, updatedAt: now };
      if (present.length < TOURNAMENT_MIN_ENTRANTS) {
        live.state = { ...base, status: 'cancelled', entrants: [], bracket: null };
        log.info('tournamentCancelled', { tournament: live.time.id, registered: live.registrations.size, present: present.length });
        this.persist(live);
        return;
      }
      const ratings = await this.deps.store.ratings(present.map((record) => record.ownerId));
      if (live.state) return;
      const seeded = seedEntrants(present.map((record) => ({
        ...record,
        rating: ratings.get(record.ownerId)?.rating ?? TOURNAMENT_DEFAULT_RATING,
        ratedMatches: ratings.get(record.ownerId)?.ratedMatches ?? 0,
      }))).slice(0, TOURNAMENT_MAX_ENTRANTS);
      live.state = {
        ...base, status: 'running',
        entrants: seeded.map((entrant, index) => ({ ...entrant, seed: index + 1 })),
        bracket: createBracket(seeded.length),
      };
      log.info('tournamentStarted', { tournament: live.time.id, entrants: seeded.length, rounds: live.state.bracket!.rounds });
      this.persist(live);
      this.pump(live, now);
    } catch (error) {
      log.warn('tournamentStartFailed', { tournament: live.time.id, ...errorFields(error) });
    } finally {
      live.starting = false;
    }
  }

  private pump(live: LiveTournament, now: number): void {
    const state = live.state;
    if (!state?.bracket) return;
    // A finished tournament still closes its lingering rooms and retries ratings that failed to save.
    const running = state.status === 'running';
    for (const match of running ? state.bracket.matches : []) {
      if ((match.status === 'ready' || match.status === 'playing') && !live.runners.has(match.id)) this.openRoom(live, match, now);
    }
    for (const [matchId, runner] of live.runners) this.pumpRunner(live, matchId, runner, now);
    // Rate in bracket order: a later match waits until each player's earlier match is saved.
    const unrated = new Set<number>();
    for (const match of [...state.bracket.matches].sort((left, right) => left.round - right.round)) {
      if (match.status !== 'done' || (match.end !== 'played' && match.end !== 'cap') || state.rated.includes(match.id)) continue;
      const players = match.players.filter((player): player is number => player !== null && player >= 0);
      if (!players.some((player) => unrated.has(player)) && !live.rating.has(match.id)) void this.applyRatings(live, match);
      for (const player of players) unrated.add(player);
    }
    if (running && isBracketFinished(state.bracket)) this.finish(live);
    if (state.status === 'finished' && !state.titled && !live.titling) {
      const champion = bracketChampion(state.bracket);
      if (champion !== null) void this.applyTitle(live, champion);
    }
    if (this.deps.profiles && !live.awardingProfile && now >= live.profileRetryAt) void this.applyProfileAwards(live);
  }

  private async applyProfileAwards(live: LiveTournament): Promise<void> {
    const state = live.state!;
    const profiles = this.deps.profiles!;
    const awarded = state.profileAwards ?? [];
    const participant = state.bracket!.matches.filter((candidate) => candidate.status === 'done' &&
      (candidate.end === 'played' || candidate.end === 'cap')).flatMap((match) =>
      ([0, 1] as const).map((side) => ({ match, side, key: `${match.id}:${side}` }))).find(({ key }) => !awarded.includes(key));
    const champion = state.status === 'finished' && state.titled && !awarded.includes('title') ? bracketChampion(state.bracket!) : null;
    if (!participant && champion === null) return;
    live.awardingProfile = true;
    try {
      if (participant) {
        const { match, side } = participant;
        const player = match.players[side];
        const entrant = player === null ? undefined : state.entrants[player];
        if (entrant?.account) {
          const sum = (field: 'lines' | 'pieces' | 'ticks') => match.games.reduce((total, game) => total + (game[field]?.[side] ?? 0), 0);
          await profiles.award(entrant.account, {
            kind: 'tournamentMatch', won: match.winner === side,
            lines: {
              key: `tournament:${live.time.id}:${match.id}:${side}`, count: sum('lines'),
              played: { games: match.games.length, pieces: sum('pieces'), ticks: sum('ticks') },
            },
          }, this.deps.now());
        }
      } else {
        const entrant = state.entrants[champion!]!;
        if (entrant.account) await profiles.award(entrant.account, { kind: 'tournamentTitle' }, this.deps.now());
      }
      state.profileAwards = [...awarded, participant?.key ?? 'title'];
      this.persist(live);
    } catch (error) {
      live.profileRetryAt = this.deps.now() + 5_000;
      log.warn('tournamentProfileAwardFailed', { tournament: live.time.id, ...errorFields(error) });
    } finally {
      live.awardingProfile = false;
    }
  }

  private openRoom(live: LiveTournament, match: TournamentMatch, now: number): void {
    const state = live.state!;
    const [first, second] = match.players;
    if (first === null || second === null || first === TOURNAMENT_EMPTY || second === TOURNAMENT_EMPTY) return;
    let room: Room;
    try {
      room = this.deps.registry.createTournamentRoom({
        tournamentId: live.time.id, matchId: match.id, round: match.round, rounds: state.bracket!.rounds,
        watchable: isWatchableRound(match.round, state.bracket!.rounds),
        owners: [state.entrants[first]!.ownerId, state.entrants[second]!.ownerId],
        gameTicks: live.timings.gameTicks,
        record: match.round === state.bracket!.rounds,
      });
    } catch (error) {
      log.warn('tournamentRoomUnavailable', { tournament: live.time.id, match: match.id, ...errorFields(error) });
      return;
    }
    const runner: MatchRunner = {
      room, code: room.code, phase: 'waiting', waitUntil: now + live.timings.firstGameWaitMs,
      nextGameAt: now, closeAt: Infinity, gameMatchId: null,
    };
    live.runners.set(match.id, runner);
    room.setTournamentProgress({ wins: [...match.wins], games: match.games.length, finished: false });
    state.rooms[match.id] = room.code;
    this.persist(live);
  }

  /** Called when a player joins or rejoins, so a game starts without waiting for the next tick. */
  onPresence(room: Room): void {
    if (!this.deps.registry.runtimeAllowed || this.deps.registry.maintenance) return;
    for (const live of this.live.values()) {
      for (const [matchId, runner] of live.runners) {
        if (runner.room !== room) continue;
        try {
          this.pumpRunner(live, matchId, runner, this.deps.now());
        } catch (error) {
          log.error('tournamentTickFailed', { tournament: live.time.id, match: matchId, ...errorFields(error) });
        }
      }
    }
  }

  private pumpRunner(live: LiveTournament, matchId: string, runner: MatchRunner, now: number): void {
    const state = live.state!;
    let match = findMatch(state.bracket!, matchId)!;
    if (runner.phase === 'done') {
      if (now >= runner.closeAt) {
        live.runners.delete(matchId);
        delete state.rooms[matchId];
        runner.room.closeTournament();
        this.persist(live);
      }
      return;
    }
    if (this.deps.registry.get(runner.code) !== runner.room) {
      // The room vanished; the next pump reopens it with the series score kept.
      live.runners.delete(matchId);
      delete state.rooms[matchId];
      return;
    }
    if (runner.phase === 'between' && now >= runner.nextGameAt && runner.room.phase === 'results') {
      runner.room.resetTournamentGame();
      runner.phase = 'waiting';
      runner.waitUntil = now + live.timings.nextGameWaitMs;
    }
    if (runner.phase !== 'waiting' || runner.room.phase !== 'lobby') return;
    const present = runner.room.tournamentPlayersPresent;
    if (present[0] && present[1]) {
      const gameMatchId = startTournamentGame(runner.room, this.deps.createClock?.(),
        (round) => this.onGameFinished(live, matchId, runner, round), live.timings.startHoldMs);
      if (gameMatchId) {
        runner.phase = 'playing';
        runner.gameMatchId = gameMatchId;
        if (match.status === 'ready') {
          match = { ...match, status: 'playing' };
          state.bracket = replaceMatch(state.bracket!, match);
          this.persist(live);
        }
      }
      return;
    }
    if (now < runner.waitUntil) return;
    const absent = ([0, 1] as const).filter((side) => !present[side]);
    log.info('tournamentForfeit', { tournament: live.time.id, match: matchId, absent: absent.length });
    this.settle(live, matchId, runner, forfeitMatch(match, absent), now);
  }

  private onGameFinished(live: LiveTournament, matchId: string, runner: MatchRunner, round: CompletedRoomRound): void {
    const state = live.state;
    if (!state?.bracket || runner.gameMatchId !== round.config.matchId || live.runners.get(matchId) !== runner) return;
    const results = round.snapshot.outcome.results;
    const first = results.find((result) => result.playerId === 'p1');
    const second = results.find((result) => result.playerId === 'p2');
    if (!first || !second) return;
    const now = this.deps.now();
    const winner = tournamentGameWinner(first, second);
    const match = recordGame(findMatch(state.bracket, matchId)!, {
      winner, scores: [first.score, second.score], lines: [first.lines, second.lines],
      pieces: [first.piecesPlaced, second.piecesPlaced], ticks: [first.elapsedTicks, second.elapsedTicks],
    });
    runner.gameMatchId = null;
    if (match.round === state.bracket.rounds && round.replay) void this.saveReplay(live, matchId, match.games.length - 1, round.replay);
    if (match.status === 'done') return this.settle(live, matchId, runner, match, now);
    state.bracket = replaceMatch(state.bracket, match);
    runner.phase = 'between';
    runner.nextGameAt = now + live.timings.betweenGamesMs;
    runner.room.setTournamentProgress({ wins: [...match.wins], games: match.games.length, finished: false, nextGameAt: runner.nextGameAt });
    this.persist(live);
  }

  private async saveReplay(live: LiveTournament, matchId: string, game: number, replay: MatchReplay): Promise<void> {
    const recording = tournamentReplayRecording(replay);
    if (!recording) {
      log.warn('tournamentReplayUnavailable', { tournament: live.time.id, match: matchId, game });
      return;
    }
    try {
      const stored = await encodeReplayRecording(recording);
      await this.deps.store.saveReplay(live.time.id, `${matchId}:${game}`, stored, this.expiresAt(live));
      log.info('tournamentReplaySaved', { tournament: live.time.id, match: matchId, game, frames: recording.frames.length });
      const state = live.state;
      const games = state?.replays?.[matchId] ?? [];
      if (!state || games.includes(game)) return;
      state.replays = { ...state.replays, [matchId]: [...games, game].sort((left, right) => left - right) };
      this.persist(live);
    } catch (error) {
      log.warn('tournamentReplaySaveFailed', { tournament: live.time.id, match: matchId, game, ...errorFields(error) });
    }
  }

  /** One recorded game of a finished final; any shard can answer from the shared store. */
  async replay(id: string, matchId: string, game: number): Promise<TournamentReplay | null> {
    if (!parseTournamentId(id)) return null;
    const load = async (): Promise<TournamentReplay | null> => {
      const state = this.live.get(id)?.state ?? (await this.deps.store.loadState(id))?.state ?? null;
      const match = state?.bracket ? findMatch(state.bracket, matchId) : undefined;
      const played = match?.games[game];
      if (!state || !match || !played || match.status !== 'done' || !state.replays?.[matchId]?.includes(game)) return null;
      const names = match.players.map((player) => player === null ? undefined : state.entrants[player]?.name);
      if (!names[0] || !names[1]) return null;
      const stored = await this.deps.store.loadReplay(id, `${matchId}:${game}`);
      if (!stored) return null;
      const recording = await decodeReplayRecording(stored, tournamentReplayVersion()).catch(() => null);
      if (!isTournamentReplayRecording(recording)) return null;
      return {
        tournamentId: id, matchId, round: match.round, game, games: match.games.length, names: [names[0], names[1]],
        winner: played.winner, scores: [...played.scores], ...recording,
      };
    };
    return this.deps.replayReads ? this.deps.replayReads.run(`tournament:${id}:${matchId}:${game}`, load) : load();
  }

  private settle(live: LiveTournament, matchId: string, runner: MatchRunner, match: TournamentMatch, now: number): void {
    const state = live.state!;
    state.bracket = replaceMatch(state.bracket!, match);
    runner.phase = 'done';
    runner.closeAt = now + live.timings.lingerMs;
    runner.room.setTournamentProgress({ wins: [...match.wins], games: match.games.length, finished: true });
    log.info('tournamentMatchDecided', { tournament: live.time.id, match: matchId, end: match.end ?? 'played', games: match.games.length });
    this.persist(live);
    this.pump(live, now);
  }

  private finish(live: LiveTournament): void {
    const state = live.state!;
    if (state.status !== 'running') return;
    state.status = 'finished';
    const champion = bracketChampion(state.bracket!);
    log.info('tournamentFinished', { tournament: live.time.id, champion: champion === null ? null : state.entrants[champion]!.name });
    this.persist(live);
  }

  private ratingRecord(
    current: TournamentRatingRecord | null, ownerId: string, name: string, now: number,
  ): TournamentRatingRecord {
    return current ? { ...current, name, applied: [...current.applied] } : {
      ownerId, name, rating: TOURNAMENT_DEFAULT_RATING, ratedMatches: 0, matchWins: 0, titles: 0, applied: [],
      firstRatedAt: now, updatedAt: now,
    };
  }

  private async applyRatings(live: LiveTournament, match: TournamentMatch): Promise<void> {
    const state = live.state!;
    if (match.winner === null) return;
    live.rating.add(match.id);
    try {
      const winner = state.entrants[match.players[match.winner]!]!;
      const loser = state.entrants[match.players[1 - match.winner as TournamentSide]!]!;
      const key = `${live.time.id}:${match.id}`;
      let next = live.elo.get(match.id);
      if (!next) {
        const ratings = await this.deps.store.ratings([winner.ownerId, loser.ownerId]);
        const current = (ownerId: string) => ratings.get(ownerId) ?? { rating: TOURNAMENT_DEFAULT_RATING, ratedMatches: 0 };
        next = eloUpdate(current(winner.ownerId), current(loser.ownerId));
        live.elo.set(match.id, next);
      }
      const now = this.deps.now();
      for (const [entrant, rating, won] of [[winner, next.winner, true], [loser, next.loser, false]] as const) {
        const saved = await this.deps.store.updateRating(entrant.ownerId, (record) => {
          if (record?.applied.includes(key)) return null;
          const base = this.ratingRecord(record, entrant.ownerId, entrant.name, now);
          return {
            ...base, rating, ratedMatches: base.ratedMatches + 1, matchWins: base.matchWins + (won ? 1 : 0),
            applied: [...base.applied, key].slice(-RATING_APPLIED_LIMIT), updatedAt: now,
          };
        });
        if (saved) live.ratings.set(entrant.ownerId, { rating: saved.rating, ratedMatches: saved.ratedMatches });
      }
      state.rated.push(match.id);
      live.elo.delete(match.id);
      this.rankingCache = null;
      this.persist(live);
    } catch (error) {
      log.warn('tournamentRatingFailed', { tournament: live.time.id, match: match.id, ...errorFields(error) });
    } finally {
      live.rating.delete(match.id);
    }
  }

  private async applyTitle(live: LiveTournament, champion: number): Promise<void> {
    const state = live.state!;
    const entrant = state.entrants[champion]!;
    const key = `${live.time.id}:title`;
    live.titling = true;
    try {
      const now = this.deps.now();
      await this.deps.store.updateRating(entrant.ownerId, (record) => {
        if (record?.applied.includes(key)) return null;
        const base = this.ratingRecord(record, entrant.ownerId, entrant.name, now);
        return { ...base, titles: base.titles + 1, applied: [...base.applied, key].slice(-RATING_APPLIED_LIMIT), updatedAt: now };
      });
      state.titled = true;
      this.rankingCache = null;
      this.persist(live);
    } catch (error) {
      log.warn('tournamentTitleFailed', { tournament: live.time.id, ...errorFields(error) });
    } finally {
      live.titling = false;
    }
  }

  private async remoteSnapshot(time: TournamentTime, now: number): Promise<RemoteSnapshot> {
    const cached = this.remote.get(time.id);
    if (cached && now - cached.at < (this.deps.remoteCacheMs ?? 5_000)) return cached;
    if (now < time.registrationOpensAt) return { at: now, count: 0, state: null };
    const pending = this.remoteReads.get(time.id);
    if (pending) return pending;
    const read = Promise.all([
      this.deps.store.loadState(time.id), this.deps.store.registrationCount(time.id),
    ]).then(([saved, count]) => {
      const snapshot = { at: now, count, state: saved?.state ?? null };
      this.remote.set(time.id, snapshot);
      return snapshot;
    }).finally(() => {
      if (this.remoteReads.get(time.id) === read) this.remoteReads.delete(time.id);
    });
    this.remoteReads.set(time.id, read);
    return read;
  }

  private async data(time: TournamentTime, now: number): Promise<{
    live: LiveTournament | null; state: TournamentStateRecord | null; count: number;
  }> {
    if (this.hosts(time) && now >= time.registrationOpensAt) {
      const live = this.liveFor(time);
      await this.ensureLoaded(live);
      return { live, state: live.state, count: live.registrations.size };
    }
    const snapshot = await this.remoteSnapshot(time, now);
    return { live: null, state: snapshot.state, count: snapshot.count };
  }

  private summary(time: TournamentTime, state: TournamentStateRecord | null, count: number, now: number): TournamentSummary {
    const bracket = state?.bracket ?? null;
    const status = state?.status ??
      (now < time.startsAt ? scheduledStatus(time, now) : now < time.startsAt + 2 * 60_000 ? 'running' : 'cancelled');
    const open = bracket?.matches.filter((match) => match.status !== 'done') ?? [];
    const champion = bracket && state?.status === 'finished' ? bracketChampion(bracket) : null;
    const live: TournamentLiveMatch[] = [];
    for (const match of open) {
      const code = state?.rooms[match.id];
      if (!code || !isWatchableRound(match.round, bracket!.rounds)) continue;
      live.push({
        matchId: match.id, round: match.round, roomCode: code,
        names: match.players.map((player) => player === null || player < 0 ? '?' : state!.entrants[player]?.name ?? '?'),
      });
    }
    return {
      id: time.id, slot: time.slot, date: time.date, startsAt: time.startsAt, registrationOpensAt: time.registrationOpensAt,
      status, entrants: state?.status === 'running' || state?.status === 'finished' ? state.entrants.length : Math.min(count, TOURNAMENT_MAX_ENTRANTS),
      maxEntrants: TOURNAMENT_MAX_ENTRANTS, hostShard: this.hostShard(time),
      rounds: bracket?.rounds ?? 0,
      currentRound: bracket ? (open.length > 0 ? Math.min(...open.map((match) => match.round)) : bracket.rounds) : 0,
      ...(champion !== null ? { champion: state!.entrants[champion]!.name } : {}),
      live: live.slice(0, 2),
    };
  }

  async catalog(): Promise<TournamentCatalog> {
    const now = this.deps.now();
    const tournaments: TournamentSummary[] = [];
    for (const time of this.visible(now).slice(0, 12)) {
      const { state, count } = await this.data(time, now);
      tournaments.push(this.summary(time, state, count, now));
    }
    return { serverNow: now, tournaments };
  }

  async view(id: string): Promise<TournamentView | null> {
    const now = this.deps.now();
    const time = this.find(id, now);
    if (!time) return null;
    const { live, state, count } = await this.data(time, now);
    const entrants: TournamentEntrant[] = [];
    if (state && state.status !== 'cancelled') {
      for (const entrant of state.entrants) {
        entrants.push({ name: entrant.name, rating: entrant.rating, seed: entrant.seed, checkedIn: true, dropped: false });
      }
    }
    if (live && (!state || state.status === 'cancelled')) {
      const projected = seedEntrants([...live.registrations.values()].map((record) => ({
        ...record, ...(live.ratings.get(record.ownerId) ?? { rating: TOURNAMENT_DEFAULT_RATING, ratedMatches: 0 }),
      })));
      projected.forEach((record, index) => entrants.push({
        name: record.name, rating: record.rating, seed: index + 1,
        checkedIn: (live.lastSeen.get(record.ownerId) ?? -Infinity) >= now - live.timings.checkInMs,
        dropped: state?.status === 'cancelled',
      }));
    } else if (live && state) {
      const playing = new Set(state.entrants.map((entrant) => entrant.ownerId));
      for (const record of live.registrations.values()) {
        if (playing.has(record.ownerId) || entrants.length >= TOURNAMENT_MAX_ENTRANTS) continue;
        entrants.push({
          name: record.name, rating: live.ratings.get(record.ownerId)?.rating ?? TOURNAMENT_DEFAULT_RATING,
          seed: entrants.length + 1, checkedIn: false, dropped: true,
        });
      }
    }
    const matches: TournamentMatchView[] = (state?.bracket?.matches ?? []).map((match) => {
      const watchable = isWatchableRound(match.round, state!.bracket!.rounds);
      const code = state!.rooms[match.id];
      return {
        id: match.id, round: match.round, index: match.index, players: [...match.players], status: match.status,
        wins: [...match.wins], games: match.games.map((game) => ({ winner: game.winner, scores: [...game.scores] })),
        winner: match.winner, ...(match.end ? { end: match.end } : {}), watchable,
        ...(watchable && code && match.status !== 'done' ? { roomCode: code } : {}),
        ...(match.status === 'done' && state!.replays?.[match.id]?.length ? { replays: [...state!.replays[match.id]!] } : {}),
      };
    });
    return { serverNow: now, summary: this.summary(time, state, count, now), entrants: entrants.slice(0, TOURNAMENT_MAX_ENTRANTS), matches };
  }

  private async hosted(id: string): Promise<LiveTournament | 'notHost' | 'notFound'> {
    const now = this.deps.now();
    const time = this.find(id, now);
    if (!time) return 'notFound';
    if (!this.hosts(time)) return 'notHost';
    const live = this.liveFor(time);
    await this.ensureLoaded(live);
    return live;
  }

  private async rating(live: LiveTournament, ownerId: string): Promise<{ rating: number; ratedMatches: number }> {
    const cached = live.ratings.get(ownerId);
    if (cached) return cached;
    const record = (await this.deps.store.ratings([ownerId])).get(ownerId);
    const value = { rating: record?.rating ?? TOURNAMENT_DEFAULT_RATING, ratedMatches: record?.ratedMatches ?? 0 };
    live.ratings.set(ownerId, value);
    return value;
  }

  private meFor(live: LiveTournament, ownerId: string, rating: { rating: number; ratedMatches: number }, now: number): TournamentMe {
    const base = { tournamentId: live.time.id, serverNow: now, rating: rating.rating, ratedMatches: rating.ratedMatches };
    const state = live.state;
    const registered = live.registrations.has(ownerId);
    if (state?.status === 'cancelled') return { ...base, state: registered ? 'cancelled' : 'notRegistered' };
    if (!state) return { ...base, state: registered ? 'registered' : 'notRegistered' };
    const index = state.entrants.findIndex((entrant) => entrant.ownerId === ownerId);
    if (index < 0) return { ...base, state: registered ? 'dropped' : 'notRegistered' };
    const seed = state.entrants[index]!.seed;
    const bracket = state.bracket!;
    const champion = state.status === 'finished' ? bracketChampion(bracket) : null;
    if (champion === index) return { ...base, seed, state: 'champion' };
    const match = entrantMatch(bracket, index);
    if (!match) return { ...base, seed, state: state.status === 'finished' ? 'finished' : 'waiting' };
    const side = match.players.indexOf(index) as TournamentSide;
    const other = match.players[1 - side];
    const details = {
      matchId: match.id, round: match.round, wins: [match.wins[side], match.wins[1 - side]] as [number, number],
      ...(other !== null && other !== undefined && other !== TOURNAMENT_EMPTY
        ? { opponent: { name: state.entrants[other]!.name, rating: state.entrants[other]!.rating } } : {}),
    };
    if (match.status === 'done') {
      if (match.winner !== side) return { ...base, seed, ...details, state: 'eliminated' };
      return { ...base, seed, ...details, state: state.status === 'finished' ? 'finished' : 'waiting' };
    }
    if (match.status === 'pending') return { ...base, seed, ...details, state: 'waiting' };
    const runner = live.runners.get(match.id);
    if (!runner) return { ...base, seed, ...details, state: 'waiting' };
    return { ...base, seed, ...details, roomCode: runner.code, state: runner.room.phase === 'playing' ? 'playing' : 'ready' };
  }

  async me(id: string, principal: TournamentPrincipal): Promise<TournamentMe | 'notHost' | 'notFound'> {
    const live = await this.hosted(id);
    if (typeof live === 'string') return live;
    const now = this.deps.now();
    if (live.registrations.has(principal.ownerId)) live.lastSeen.set(principal.ownerId, now);
    return this.meFor(live, principal.ownerId, await this.rating(live, principal.ownerId), now);
  }

  async register(id: string, principal: TournamentPrincipal): Promise<TournamentWriteResult> {
    if (this.deps.profiles && !principal.account) throw new Error('Tournament account required');
    const live = await this.hosted(id);
    if (typeof live === 'string') return live;
    const now = this.deps.now();
    if (live.registrations.has(principal.ownerId)) {
      live.lastSeen.set(principal.ownerId, now);
      return this.meFor(live, principal.ownerId, await this.rating(live, principal.ownerId), now);
    }
    if (live.state || now < live.time.registrationOpensAt || now >= live.time.startsAt) return 'closed';
    if (live.registrations.size >= TOURNAMENT_MAX_ENTRANTS) return 'full';
    // Reserve the seat before any await so simultaneous requests can never exceed the cap.
    const record = { ownerId: principal.ownerId, ...(principal.account ? { account: principal.account } : {}), name: principal.leaderboardName, registeredAt: now };
    live.registrations.set(principal.ownerId, record);
    try {
      const rating = await this.rating(live, principal.ownerId);
      await this.deps.store.register(live.time.id, record, this.expiresAt(live));
      live.lastSeen.set(principal.ownerId, this.deps.now());
      log.info('tournamentRegistered', { tournament: live.time.id, tag: log.tag(principal.ownerId), entrants: live.registrations.size });
      return this.meFor(live, principal.ownerId, rating, this.deps.now());
    } catch (error) {
      if (live.registrations.get(principal.ownerId) === record) live.registrations.delete(principal.ownerId);
      throw error;
    }
  }

  async unregister(id: string, principal: TournamentPrincipal): Promise<TournamentWriteResult> {
    const live = await this.hosted(id);
    if (typeof live === 'string') return live;
    const now = this.deps.now();
    if (live.state || now >= live.time.startsAt) return 'closed';
    const record = live.registrations.get(principal.ownerId);
    if (record) {
      await this.deps.store.unregister(live.time.id, principal.ownerId);
      if (live.registrations.get(principal.ownerId) === record) live.registrations.delete(principal.ownerId);
      live.lastSeen.delete(principal.ownerId);
    }
    return this.meFor(live, principal.ownerId, await this.rating(live, principal.ownerId), now);
  }

  async ranking(ownerId?: string): Promise<TournamentRankingPage> {
    const now = this.deps.now();
    if (!this.rankingCache || now - this.rankingCache.at >= (this.deps.rankingCacheMs ?? 10_000)) {
      this.rankingCache = { at: now, entries: await this.deps.store.ranking(TOURNAMENT_RANKING_LIMIT) };
    }
    const entry = (record: TournamentRatingRecord, rank: number): TournamentRankingEntry => ({
      rank, name: record.name, rating: record.rating, ratedMatches: record.ratedMatches, matchWins: record.matchWins,
      titles: record.titles, isMine: record.ownerId === ownerId,
    });
    const entries = this.rankingCache.entries.map((record, index) => entry(record, index + 1));
    if (ownerId === undefined) return { entries };
    const listed = entries.find((candidate) => candidate.isMine);
    if (listed) return { entries, own: listed };
    const record = (await this.deps.store.ratings([ownerId])).get(ownerId);
    return record ? { entries, own: entry(record, await this.deps.store.rank(record)) } : { entries };
  }

  async deleteOwner(ownerId: string): Promise<boolean> {
    const deleted = await this.deps.store.deleteRating(ownerId);
    if (deleted) this.rankingCache = null;
    return deleted;
  }

  /** Whether the account is entered in a tournament still open for registration or being played. */
  async activeEntry(ownerId: string): Promise<boolean> {
    const now = this.deps.now();
    for (const time of this.visible(now)) {
      if (now < time.registrationOpensAt) continue;
      const { live, state } = await this.data(time, now);
      if (state) {
        if (state.status === 'running' && state.entrants.some((entrant) => entrant.ownerId === ownerId)) return true;
        continue;
      }
      if (now >= time.startsAt + 2 * 60_000) continue;
      const registered = live
        ? live.registrations.has(ownerId)
        : (await this.deps.store.registrations(time.id)).some((record) => record.ownerId === ownerId);
      if (registered) return true;
    }
    return false;
  }
}
