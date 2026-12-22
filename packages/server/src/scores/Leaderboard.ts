import { createHash } from 'node:crypto';
import type { InputAction } from '@neonfall/core/engine/actions';
import type { MatchReplay } from '@neonfall/core/game';
import {
  BOARD_CAPACITY,
  improvesOn,
  isEligible,
  exceedsHumanPieceRate,
  humanPaceViolation,
  isRankedGameModeId,
  isAccountName,
  isAccountOwnerId,
  isControlType,
  isScoreSubmission,
  leaderboardSupportsMode,
  scoreScopeFor,
  qualifies,
  rankEntries,
  sameScoreSlot,
  type LeaderboardPage,
  type ScoreEntry,
  type ScoreSubmission,
  type SubmitResult,
  isLeaderboardReplay,
  isReplayId,
  publicReplayVersionFor,
  type LeaderboardReplay,
} from '@neonfall/core/net';
import { ACTIVE_BOARDS, ScoreStoreUnavailable, type BoardKey, type ScoreMetadata, type ScoreRecord, type ScoreStore } from './store/ScoreStore';
import { inlineVerifier, requiresFinishedReplay, scoreSubmissionConfig, storedRun, type RunVerifier, type VerificationQueue, type VerifiedRun } from './verify';
import { decodeLeaderboardReplay, encodeLeaderboardReplay } from './replay/LeaderboardReplay';
import { ReplayReads } from './replay/ReplayReads';
import { ticketMatchesRun, type RunTicketClaims, type RunTickets } from './RunTickets';
import { logIntegrityRejection, logScoreAccepted, logVerificationFailure, type RunContext } from './integrity';
import { trackSubmission, type SubmittedRun } from '../telemetry';
import { measureBlocking } from '../blocking';
import type { GamePlayed, ProfileStore } from '../profiles/ProfileStore';
import { errorFields, log } from '../log';
import { traffic } from '../traffic';

const RECENT_REPLAY_LIMIT = 4;
/** Longest run replayed only for the daily lines count, so it never holds a ranking replay for long. */
export const IDLE_REPLAY_MAX_TICKS = 72_000;
/** Upper bound on a claimed lines rate the shard believes without a replay; elite play stays below it. */
export const TRUSTED_LINES_PER_SECOND = 2;

export interface LeaderboardOptions {
  store: ScoreStore;
  queue: VerificationQueue;
  now: () => number;
  /** How long a board may be served from memory before it is read again. */
  cacheMs: number;
  /** Inline replay deadline, used when no `verifier` is supplied. */
  budgetMs: number;
  verifier?: RunVerifier;
  replayReads?: ReplayReads;
  tickets?: RunTickets;
  /** Receives each account run's own lines for the daily lines achievements; best-effort. */
  profiles?: ProfileStore;
}

function rejected(reason: SubmitResult['reason'], code?: SubmitResult['code']): SubmitResult {
  return { accepted: false, rank: null, ...(reason ? { reason } : {}), ...(code ? { code } : {}) };
}

/** A ticket names one game, whatever recorder tail a retry carries, and bounds when it can be retried. */
function ticketKey(ticket: RunTicketClaims): string {
  return `ticket:${ticket.jti}`;
}

function verifiedGame(run: VerifiedRun): GamePlayed {
  return { games: 1, pieces: run.ownPieces, ticks: run.elapsedTicks };
}

/** Only well-formed account uploads describe a game; malformed bodies are not counted. */
function submittedRun(submission: ScoreSubmission): SubmittedRun | null {
  if (!isScoreSubmission(submission) || !isAccountOwnerId(submission.playerId)) return null;
  return {
    source: 'local',
    gameMode: submission.gameMode,
    scope: scoreScopeFor(scoreSubmissionConfig(submission)) ?? 'unranked',
    playerId: submission.playerId,
    controlType: submission.controlType ?? 'unknown',
    blockGeometry: submission.blockGeometry ?? 'planar',
    playerCount: 'playerCount' in submission ? submission.playerCount : 1,
  };
}

/**
 * Owns a shard's view of the boards: a short lived cache to spare the database, and the
 * order in which a submission is doubted. The expensive step is deliberately last.
 */
export class Leaderboard {
  private readonly options: LeaderboardOptions;
  private readonly cache = new Map<string, { at: number; rows: ScoreMetadata[] }>();
  private readonly reads = new Map<string, Promise<ScoreMetadata[]>>();
  private readonly replayReads: ReplayReads;
  private readonly generations = new Map<string, number>();
  private readonly retryAt = new Map<string, number>();
  private readonly verifying = new Map<string, { playerId: string; result: Promise<SubmitResult> }>();
  private readonly placing = new Map<string, { playerId: string; result: Promise<SubmitResult> }>();
  private readonly verifiedHashes = new Map<string, string>();
  private readonly verifier: RunVerifier;

  constructor(options: LeaderboardOptions) {
    this.options = options;
    this.replayReads = options.replayReads ?? new ReplayReads();
    this.verifier = options.verifier ?? inlineVerifier({ budgetMs: options.budgetMs, now: options.now });
  }

  async page(board: BoardKey, playerId?: string): Promise<LeaderboardPage> {
    if (!isRankedGameModeId(board.gameMode) || !leaderboardSupportsMode(board.scope, board.gameMode)) throw new Error('This game mode has no leaderboard');
    const gameMode = board.gameMode;
    const rows = await this.rows(board);
    const entries = rankEntries(gameMode, rows).map((row) => publicEntry(
      row, row.rank, publicReplayVersionFor(gameMode, board.scope, row.blockGeometry), playerId,
    ));
    return { gameMode: board.gameMode, scope: board.scope, entries };
  }

  replay(board: BoardKey, replayId: string): Promise<LeaderboardReplay | 'changed' | null> {
    const { gameMode, scope } = board;
    if (!isRankedGameModeId(gameMode) || !leaderboardSupportsMode(scope, gameMode) || !isReplayId(replayId)) return Promise.resolve(null);
    const replayVersion = publicReplayVersionFor(gameMode, scope);
    return this.replayReads.run(`ordinary:${keyOf(board)}:${replayId}`, async () => {
      const leader = await this.options.store.leader(board, replayId);
      if (!leader) return null;
      if (leader.replayId !== replayId) return 'changed';
      if (leader.replayVersion !== replayVersion || !leader.replayData) return null;
      const recording = await decodeLeaderboardReplay({ replayId, replayVersion, replayData: leader.replayData }, { gameMode, scope });
      const replay = { ...recording, replayId, entry: publicEntry(leader, 1, replayVersion) };
      if (recording.gameMode !== board.gameMode || recording.scope !== board.scope ||
        recording.totalTicks !== leader.replayTicks || !isLeaderboardReplay(replay)) throw new Error('Mismatched leaderboard replay');
      return replay;
    });
  }

  /**
   * A claimed score is checked against the board first, because re-simulating a run that
   * could never place is the one piece of work worth avoiding.
   */
  submit(
    submission: ScoreSubmission,
    country: string,
    receivedAt = this.options.now(),
    account?: string,
  ): Promise<SubmitResult> {
    return trackSubmission(submittedRun(submission), this.judgeSubmission(submission, country, receivedAt, account));
  }

  private async judgeSubmission(submission: ScoreSubmission, country: string, receivedAt: number, account?: string): Promise<SubmitResult> {
    if (!isScoreSubmission(submission)) return rejected('invalid', 'SCORE_PAYLOAD_INVALID');
    if (!isAccountOwnerId(submission.playerId) || !isAccountName(submission.name)) return rejected('invalid', 'SCORE_AUTH_REQUIRED');
    const scope = scoreScopeFor(scoreSubmissionConfig(submission));
    if (scope === null) return rejected('ineligible');
    const board: BoardKey = {
      gameMode: submission.gameMode,
      scope,
    };
    if (!isEligible(board.gameMode, submission.claim)) return rejected('ineligible');
    const run: RunContext = { source: 'local', ...board, playerId: submission.playerId, name: submission.name };
    const tickets = this.options.tickets;
    let ticket: RunTicketClaims | null = null;
    if (tickets && submission.ticket === undefined && tickets.required) {
      logIntegrityRejection(run, 'ticket', 'SCORE_TICKET_REQUIRED', { reason: 'missing' });
      return rejected('invalid', 'SCORE_TICKET_REQUIRED');
    }
    if (tickets && submission.ticket !== undefined) {
      ticket = tickets.read(submission.ticket, submission.playerId);
      if (!ticket || !ticketMatchesRun(ticket, submission)) {
        logIntegrityRejection(run, 'ticket', 'SCORE_TICKET_INVALID', { reason: ticket ? 'mismatch' : 'unreadable' });
        return rejected('invalid', 'SCORE_TICKET_INVALID');
      }
    }
    const replayHash = hashReplay(submission);
    if (ticket && !tickets!.claim(ticket, replayHash)) {
      logIntegrityRejection(run, 'ticket', 'SCORE_TICKET_INVALID', { reason: 'reclaimed' });
      return rejected('invalid', 'SCORE_TICKET_INVALID');
    }
    const pending = this.verifying.get(replayHash);
    if (pending) {
      if (pending.playerId === submission.playerId) return pending.result;
      logIntegrityRejection(run, 'duplicate', undefined, { reason: 'otherOwnerVerifying' });
      return rejected('duplicate');
    }
    if (this.verifying.size >= 4 || this.options.queue.busy) return rejected('busy', 'SCORE_QUEUE_BUSY');

    const result = this.submitRun(board, submission, country, replayHash, ticket, receivedAt, account).finally(() => {
      this.verifying.delete(replayHash);
    });
    this.verifying.set(replayHash, { playerId: submission.playerId, result });
    return result;
  }

  private async submitRun(
    board: BoardKey, submission: ScoreSubmission, country: string, replayHash: string,
    ticket: RunTicketClaims | null, receivedAt: number, account?: string,
  ): Promise<SubmitResult> {
    const cached = await this.rows(board);
    const claimed: ScoreMetadata = {
      playerId: submission.playerId,
      playerCount: 'playerCount' in submission ? submission.playerCount : 1,
      controlType: submission.controlType ?? 'unknown',
      blockGeometry: submission.blockGeometry ?? 'planar',
      source: 'local',
      replayHash: this.verifiedHashes.get(replayHash) ?? replayHash,
      name: submission.name,
      country,
      score: submission.claim.score,
      lines: submission.claim.lines,
      level: 0,
      elapsedTicks: submission.claim.elapsedTicks,
      piecesPlaced: 0,
      createdAt: this.options.now(),
    };
    const saved = this.savedResult(board, cached, claimed);
    if (saved) return saved;
    const run: RunContext = { source: 'local', ...board, playerId: submission.playerId, name: submission.name };
    if (ticket && receivedAt > ticket.exp) {
      logIntegrityRejection(run, 'ticket', 'SCORE_TICKET_TIMING', { reason: 'expired', lateMs: receivedAt - ticket.exp });
      return rejected('invalid', 'SCORE_TICKET_TIMING');
    }
    const early = this.judge(board, cached, claimed);
    if (early) {
      if (early !== 'notBetter' && early !== 'belowCutoff') return rejected(early);
      const prefixHashes = new Map([[submission.totalTicks, replayHash]]);
      // A shared prefix can be an unfinished run: verify it rather than declaring it saved.
      const possibleRetry = cached.some((previous) => {
        const previousReplayTicks = previous.replayTicks ?? previous.elapsedTicks;
        if (previous.playerId !== submission.playerId || !previous.replayHash || previousReplayTicks > submission.totalTicks) return false;
        let prefixHash = prefixHashes.get(previousReplayTicks);
        if (prefixHash === undefined) {
          prefixHash = hashReplay(submission, previousReplayTicks);
          prefixHashes.set(previousReplayTicks, prefixHash);
        }
        return prefixHash === previous.replayHash;
      });
      if (!possibleRetry) {
        this.countUnreplayed(account, submission, ticket, receivedAt);
        return rejected(early);
      }
    }

    const running = this.options.queue.run(() =>
      this.verifier.verify(scoreSubmissionConfig(submission), submission, requiresFinishedReplay(submission)),
    );
    if (!running) return rejected('busy', 'SCORE_QUEUE_BUSY');

    const verified = await running;
    if (!verified.ok) {
      logVerificationFailure(run, verified, submission);
      return rejected('invalid', verified.code);
    }
    if (ticket && !this.options.tickets!.timely(ticket, verified.replayTicks, receivedAt)) {
      logIntegrityRejection(run, 'ticket', 'SCORE_TICKET_TIMING', {
        reason: 'timing', replayTicks: verified.replayTicks, sinceIssueMs: receivedAt - ticket.iat,
      });
      return rejected('invalid', 'SCORE_TICKET_TIMING');
    }
    const verifiedHash = hashReplay(submission, verified.replayTicks);
    // A ticketless legacy upload can be resent at any time, so only ticketed runs count lines.
    if (ticket) this.countLines(account, ticketKey(ticket), verified.run.ownLines, false, verifiedGame(verified.run));

    // Bounded exact-request receipts keep lost-ack retries cheap without trusting a prefix.
    this.verifiedHashes.delete(replayHash);
    this.verifiedHashes.set(replayHash, verifiedHash);
    if (this.verifiedHashes.size > RECENT_REPLAY_LIMIT) {
      const oldest = this.verifiedHashes.keys().next().value;
      if (oldest !== undefined) this.verifiedHashes.delete(oldest);
    }
    return this.place(board, {
      ...claimed,
      ...storedRun(verified.run),
      replayHash: verifiedHash,
      ...(submission.matchMode !== undefined && submission.matchMode !== 'solo' ? { replayTicks: verified.replayTicks } : {}),
      createdAt: this.options.now(),
    }, verified.finished ? {
      version: 1, config: scoreSubmissionConfig(submission), frames: submission.frames, totalTicks: verified.replayTicks,
    } : undefined);
  }

  /** An online result comes from the server that ran the match, so there is nothing to verify. */
  async record(board: BoardKey, entry: ScoreRecord): Promise<SubmitResult> {
    return this.place(board, entry);
  }

  /** Best-effort: a failed profile write never changes the score result. */
  private countLines(account: string | undefined, key: string, count: number, trusted: boolean, played: GamePlayed): void {
    const profiles = this.options.profiles;
    if (!profiles || !account) return;
    void profiles.award(account, {
      kind: 'lines', lines: { key, count, ...(trusted ? { trusted } : {}), played },
    }, this.options.now()).then(() => {
      traffic.add(trusted ? 'profile lines trusted' : 'profile lines verified');
    }, (error: unknown) => log.warn('profileLinesFailed', { source: 'local', ...errorFields(error) }));
  }

  /**
   * A run that cannot rank is never replayed for the board. An idle shard still replays it for the
   * daily lines count; a busy one believes the claim within cheap bounds, a documented limitation.
   */
  private countUnreplayed(
    account: string | undefined, submission: ScoreSubmission, ticket: RunTicketClaims | null, receivedAt: number,
  ): void {
    if (!this.options.profiles || !account) return;
    if (!ticket) {
      traffic.add('profile lines refused');
      return;
    }
    if (this.options.queue.idle && submission.totalTicks <= IDLE_REPLAY_MAX_TICKS) {
      const replay = this.options.queue.run(() =>
        this.verifier.verify(scoreSubmissionConfig(submission), submission, requiresFinishedReplay(submission)));
      if (replay) {
        void replay.then((verified) => {
          if (!verified.ok || !this.options.tickets!.timely(ticket, verified.replayTicks, receivedAt)) return;
          this.countLines(account, ticketKey(ticket), verified.run.ownLines, false, verifiedGame(verified.run));
        }, () => undefined);
        return;
      }
    }
    const believed = this.trustedLines(submission, ticket, receivedAt);
    if (believed === null) traffic.add('profile lines refused');
    else this.countLines(account, ticketKey(ticket), believed.lines, true, { games: 1, pieces: believed.pieces, ticks: believed.ticks });
  }

  private trustedLines(submission: ScoreSubmission, ticket: RunTicketClaims, receivedAt: number): { lines: number; pieces: number; ticks: number } | null {
    const { claim } = submission;
    if (!this.options.tickets!.timely(ticket, submission.totalTicks, receivedAt)) return null;
    if (claim.lines * 60 > submission.totalTicks * TRUSTED_LINES_PER_SECOND) return null;
    const shared = submission.matchMode === 'coop' || submission.matchMode === 'teamWar';
    if (claim.ownLines !== undefined && claim.ownLines > claim.lines) return null;
    const own = claim.ownLines ?? (shared ? null : claim.lines);
    if (own === null) return null;
    const ticks = Math.min(claim.elapsedTicks, submission.totalTicks);
    // Older browsers send no piece count; theirs adds none.
    const pieces = claim.ownPieces ?? 0;
    if (exceedsHumanPieceRate(pieces, ticks, 1)) return null;
    const multiplayer = (submission.matchMode ?? 'solo') !== 'solo';
    if (measureBlocking('linesPace', () => humanPaceViolation(submission.frames, submission.totalTicks, multiplayer))) return null;
    return { lines: own, pieces, ticks };
  }

  /** Removes every row the owner holds; this shard's pages are invalidated even on failure. */
  async deleteOwner(playerId: string): Promise<number> {
    try {
      return await this.options.store.deleteOwner(playerId);
    } catch (error) {
      throw new ScoreStoreUnavailable('write', error);
    } finally {
      for (const board of ACTIVE_BOARDS) this.invalidate(board);
    }
  }

  private async place(board: BoardKey, entry: ScoreRecord, replay?: MatchReplay): Promise<SubmitResult> {
    if (!isAccountOwnerId(entry.playerId) || !isAccountName(entry.name)) return rejected('invalid', 'SCORE_AUTH_REQUIRED');
    if (!isControlType(entry.controlType)) return rejected('invalid', 'SCORE_PAYLOAD_INVALID');
    if (!leaderboardSupportsMode(board.scope, board.gameMode) || !isEligible(board.gameMode, entry)) return rejected('ineligible');

    // Different input labels or request tails may still describe the same saved run.
    const hash = entry.replayHash;
    if (!hash) return this.placeRun(board, entry, replay);
    const pending = this.placing.get(hash);
    if (pending) return pending.playerId === entry.playerId ? pending.result : rejected('duplicate');
    const placing = this.placeRun(board, entry, replay).finally(() => this.placing.delete(hash));
    this.placing.set(hash, { playerId: entry.playerId, result: placing });
    return placing;
  }

  private async placeRun(board: BoardKey, entry: ScoreRecord, replay?: MatchReplay): Promise<SubmitResult> {
    const rows = await this.rows(board, true);
    const saved = this.savedResult(board, rows, entry);
    if (saved) return saved;
    const blocked = this.judge(board, rows, entry);
    if (blocked) return rejected(blocked);

    try {
      const recording = replay ? await encodeLeaderboardReplay(replay) : null;
      const result = await this.options.store.put(board, recording
        ? { ...entry, ...recording, replayTicks: replay!.totalTicks } : entry);
      this.invalidate(board);
      if (result === 'notBetter') return rejected('notBetter');
    } catch (error) {
      this.invalidate(board);
      throw new ScoreStoreUnavailable('write', error);
    }

    let placed: ScoreMetadata[];
    const accepted = { source: entry.source, ...board, playerId: entry.playerId, name: entry.name };
    const summary = {
      score: entry.score, lines: entry.lines, elapsedTicks: entry.elapsedTicks,
      playerCount: entry.playerCount, controlType: entry.controlType,
    };
    try {
      placed = await this.rows(board, true);
    } catch {
      logScoreAccepted(accepted, { rank: null, ...summary });
      return { accepted: true, rank: null };
    }
    const receipt = this.savedResult(board, placed, entry);
    const rank = receipt ? receipt.rank
      : rankEntries(board.gameMode, placed).find((row) => sameScoreSlot(row, entry))?.rank ?? null;
    logScoreAccepted(accepted, { rank, ...summary });
    return receipt ?? { accepted: true, rank };
  }

  private invalidate(board: BoardKey): void {
    const key = keyOf(board);
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    this.cache.delete(key);
    this.reads.delete(key);
  }

  private savedResult(board: BoardKey, rows: readonly ScoreEntry[], entry: ScoreEntry): SubmitResult | null {
    if (!entry.replayHash || !rows.some((row) => row.playerId === entry.playerId && row.replayHash === entry.replayHash)) return null;
    const rank = rankEntries(board.gameMode, rows)
      .find((row) => row.playerId === entry.playerId && row.replayHash === entry.replayHash)?.rank ?? null;
    return { accepted: true, rank };
  }

  private judge(
    board: BoardKey,
    rows: readonly ScoreMetadata[],
    candidate: ScoreMetadata,
  ): SubmitResult['reason'] | null {
    if (!isEligible(board.gameMode, candidate)) return 'ineligible';

    // The board holds every retained row, including the owner's other input slots.
    const existing = rows.find((row) => sameScoreSlot(row, candidate));
    if (existing && !improvesOn(board.gameMode, candidate, existing)) return 'notBetter';

    if (candidate.replayHash && rows.some((row) => row.replayHash === candidate.replayHash)) {
      // savedResult already matched this owner's own row, so the copy belongs to someone else.
      logIntegrityRejection({ source: candidate.source, ...board, playerId: candidate.playerId, name: candidate.name },
        'duplicate', undefined, { reason: 'otherOwnerSaved' });
      return 'duplicate';
    }

    const cutoff = rows.length >= BOARD_CAPACITY ? rows[BOARD_CAPACITY - 1] : null;
    if (!qualifies(board.gameMode, candidate, cutoff ?? null)) return 'belowCutoff';

    return null;
  }

  private async rows(board: BoardKey, fresh = false, retries = 3): Promise<ScoreMetadata[]> {
    const key = keyOf(board);
    const generation = this.generations.get(key) ?? 0;
    const hit = this.cache.get(key);
    if (!fresh && hit && this.options.now() - hit.at < this.options.cacheMs) return hit.rows;

    let pending = this.reads.get(key);
    if (!pending) {
      if (this.options.now() < (this.retryAt.get(key) ?? 0)) {
        if (!fresh && hit) return hit.rows;
        throw new ScoreStoreUnavailable('read');
      }

      pending = this.options.store.top(board)
        .then((rows) => {
          if ((this.generations.get(key) ?? 0) === generation) {
            this.cache.set(key, { at: this.options.now(), rows });
            this.retryAt.delete(key);
          }
          return rows;
        })
        .catch((error: unknown) => {
          if ((this.generations.get(key) ?? 0) === generation) {
            this.retryAt.set(key, this.options.now() + 5_000);
          }
          throw new ScoreStoreUnavailable('read', error);
        })
        .finally(() => {
          if (this.reads.get(key) === pending) this.reads.delete(key);
        });
      this.reads.set(key, pending);
    }

    if (!fresh && hit) {
      void pending.catch(() => undefined);
      return hit.rows;
    }
    const rows = await pending;
    if ((this.generations.get(key) ?? 0) !== generation) {
      if (retries === 0) throw new ScoreStoreUnavailable('read');
      return this.rows(board, true, retries - 1);
    }
    return rows;
  }
}

function keyOf(board: BoardKey): string {
  return `${board.gameMode}:${board.scope}`;
}

function publicEntry(row: ScoreMetadata, rank: number, replayVersion: number, playerId?: string): LeaderboardPage['entries'][number] {
  return {
    rank, isMine: row.playerId === playerId, playerCount: row.playerCount,
    controlType: row.controlType, name: row.name, country: row.country,
    blockGeometry: row.blockGeometry ?? 'planar',
    source: row.source,
    score: row.score, lines: row.lines, level: row.level, elapsedTicks: row.elapsedTicks,
    piecesPlaced: row.piecesPlaced, createdAt: row.createdAt,
    ...(rank === 1 && row.replayVersion === replayVersion && isReplayId(row.replayId) ? { replayId: row.replayId } : {}),
  };
}

function hashReplay(submission: ScoreSubmission, replayTicks = submission.totalTicks): string {
  return measureBlocking('replayHash', () => computeReplayHash(submission, replayTicks));
}

function computeReplayHash(submission: ScoreSubmission, replayTicks: number): string {
  if ('playerCount' in submission) {
    const byTick = new Map<number, Map<string, InputAction[]>>();
    for (const frame of submission.frames) {
      if (frame.tick > replayTicks || frame.actions.length === 0) continue;
      const players = byTick.get(frame.tick) ?? new Map<string, InputAction[]>();
      const actions = players.get(frame.playerId) ?? [];
      actions.push(...frame.actions);
      players.set(frame.playerId, actions);
      byTick.set(frame.tick, players);
    }
    return createHash('sha256').update(JSON.stringify({
      rulesVersion: submission.rulesVersion,
      matchMode: submission.matchMode,
      gameMode: submission.gameMode,
      seed: submission.seed,
      playerCount: submission.playerCount,
      ...(submission.matchMode === 'coop' ? { extended: submission.extended } : {}),
      ...(submission.matchMode === 'versusWar' ? { powers: submission.powers } : {}),
      playerOrder: submission.playerOrder,
      softDropMultiplier: submission.softDropMultiplier,
      ...(submission.rotationMode === 'stable' ? { rotationMode: 'stable' } : {}),
      totalTicks: replayTicks,
      frames: [...byTick].sort(([left], [right]) => left - right)
        .map(([tick, players]) => [tick, submission.matchMode === 'versus' || submission.matchMode === 'versusWar'
          ? [...players].sort(([left], [right]) => left.localeCompare(right)) : [...players]]),
    })).digest('hex');
  }
  const byTick = new Map<number, InputAction[]>();
  for (const frame of submission.frames) {
    if (frame.tick > replayTicks || frame.actions.length === 0) continue;
    const actions = byTick.get(frame.tick) ?? [];
    actions.push(...frame.actions);
    byTick.set(frame.tick, actions);
  }

  return createHash('sha256').update(JSON.stringify({
    rulesVersion: submission.rulesVersion,
    gameMode: submission.gameMode,
    seed: submission.seed,
    softDropMultiplier: submission.softDropMultiplier,
    ...(submission.rotationMode === 'stable' ? { rotationMode: 'stable' } : {}),
    totalTicks: replayTicks,
    frames: [...byTick].sort(([left], [right]) => left - right),
  })).digest('hex');
}
