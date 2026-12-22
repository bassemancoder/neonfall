import { createHash } from 'node:crypto';
import type { InputAction } from '@neonfall/core/engine/actions';
import { localMatchConfig } from '@neonfall/core/game';
import {
  DAILY_DAY_MS, DAILY_MODES, DAILY_RULES_VERSION, DAILY_REPLAY_VERSION, dailyChallengeId, dailyMatchRequest, dailyWindow,
  isAccountName, isAccountOwnerId, isDailyChallenge, isDailyScoreSubmission, isVisibleDailyDate,
  parseDailyChallengeId, type DailyCatalog, type DailyChallenge, type DailyLeaderboardPage,
  type DailyModeId, type DailyRankedEntry, type DailyScoreSubmission, type DailyReplay, type SubmitResult,
} from '@neonfall/core/net';
import type { AccountPrincipal } from '../../auth/session';
import type { ProfileStore } from '../../profiles/ProfileStore';
import { dailyOwnMetadata, type DailyScoreEntry, type DailyScoreRecord, type DailyScoreStore } from './DailyScoreStore';
import { decodeDailyReplay, encodeDailyReplay } from './DailyReplay';
import { ScoreStoreUnavailable } from '../store/ScoreStore';
import { inlineVerifier, storedRun, type RunVerifier, type VerificationQueue } from '../verify';
import { ReplayReads } from '../replay/ReplayReads';
import { ticketMatchesDaily, type RunTicketClaims, type RunTickets } from '../RunTickets';
import { logIntegrityRejection, logScoreAccepted, logVerificationFailure, type RunContext } from '../integrity';
import { trackSubmission } from '../../telemetry';
import { measureBlocking } from '../../blocking';

interface DailyOptions {
  store: DailyScoreStore;
  profiles?: ProfileStore;
  queue: VerificationQueue;
  now: () => number;
  randomInt: (maximum: number) => number;
  /** Inline replay deadline, used when no `verifier` is supplied. */
  budgetMs: number;
  verifier?: RunVerifier;
  cacheMs: number;
  replayReads?: ReplayReads;
  tickets?: RunTickets;
}

export class DailyChallenges {
  private readonly options: DailyOptions;
  private readonly descriptors = new Map<string, DailyChallenge>();
  private readonly loading = new Map<string, Promise<DailyChallenge | null>>();
  private readonly pages = new Map<string, { at: number; rows: DailyScoreEntry[] }>();
  private readonly pageReads = new Map<string, Promise<DailyScoreEntry[]>>();
  private readonly pending = new Map<string, Promise<SubmitResult>>();
  private readonly replayReads: ReplayReads;
  private readonly verifier: RunVerifier;

  constructor(options: DailyOptions) {
    this.options = options;
    this.replayReads = options.replayReads ?? new ReplayReads();
    this.verifier = options.verifier ?? inlineVerifier({ budgetMs: options.budgetMs, now: options.now });
  }

  now(): number {
    return this.options.now();
  }

  private prune(): void {
    const now = this.now();
    for (const [id, descriptor] of this.descriptors) {
      if (!isVisibleDailyDate(descriptor.date, now)) {
        this.descriptors.delete(id);
        this.pages.delete(id);
      }
    }
    for (const id of this.pages.keys()) {
      const identity = parseDailyChallengeId(id);
      if (!identity || !isVisibleDailyDate(identity.date, now)) this.pages.delete(id);
    }
  }

  private descriptor(id: string, create = false): Promise<DailyChallenge | null> {
    this.prune();
    const identity = parseDailyChallengeId(id);
    if (!identity || !isVisibleDailyDate(identity.date, this.now())) return Promise.resolve(null);
    const cached = this.descriptors.get(id);
    if (cached) return Promise.resolve({ ...cached });
    const loading = this.loading.get(id);
    if (loading) return loading;
    const work = (async () => {
      let challenge = await this.options.store.challenge(id);
      const window = dailyWindow(this.now());
      if (!challenge && create && identity.date === window.date) {
        challenge = await this.options.store.createChallenge({
          ...window, id, mode: identity.mode, seed: 1 + this.options.randomInt(0x7fffffff), rulesVersion: DAILY_RULES_VERSION,
        });
      }
      if (challenge) {
        if (!isDailyChallenge(challenge) || challenge.id !== id) throw new Error('Unsupported daily challenge');
        this.descriptors.set(id, { ...challenge });
      }
      return challenge;
    })().finally(() => this.loading.delete(id));
    this.loading.set(id, work);
    return work;
  }

  async catalog(): Promise<DailyCatalog> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const window = dailyWindow(this.now());
      const challenges = await Promise.all(DAILY_MODES.map((mode) => this.descriptor(dailyChallengeId(window.date, mode), true)));
      const now = this.now();
      if (dailyWindow(now).date !== window.date) continue;
      if (challenges.some((challenge) => challenge === null)) throw new Error('Daily challenge unavailable');
      return { serverNow: now, today: window.date, yesterday: dailyWindow(now - DAILY_DAY_MS).date, challenges: challenges as DailyChallenge[] };
    }
    throw new Error('Daily challenge changed');
  }

  async isOpen(challengeId: string): Promise<boolean> {
    const challenge = await this.descriptor(challengeId);
    const now = this.now();
    return challenge !== null && now >= challenge.startsAt && now < challenge.endsAt;
  }

  private rows(challenge: DailyChallenge): Promise<DailyScoreEntry[]> {
    const cached = this.pages.get(challenge.id);
    if (cached && this.now() - cached.at < this.options.cacheMs) return Promise.resolve(cached.rows);
    const loading = this.pageReads.get(challenge.id);
    if (loading) return loading;
    const work = this.options.store.top(challenge).then((rows) => {
      if (this.pageReads.get(challenge.id) === work) this.pages.set(challenge.id, { at: this.now(), rows });
      return rows;
    }).finally(() => {
      if (this.pageReads.get(challenge.id) === work) this.pageReads.delete(challenge.id);
    });
    this.pageReads.set(challenge.id, work);
    return work;
  }

  async page(date: string, mode: DailyModeId, playerId?: string): Promise<DailyLeaderboardPage | null> {
    if (!isVisibleDailyDate(date, this.now())) return null;
    const challenge = await this.descriptor(dailyChallengeId(date, mode), date === dailyWindow(this.now()).date);
    const entries = challenge ? (await this.rows(challenge)).map((entry, index) => publicEntry(entry, index + 1, playerId)) : [];
    const own: DailyRankedEntry[] = [];
    if (challenge && playerId) {
      const saved = dailyOwnMetadata(await this.options.store.own(challenge, playerId), playerId);
      for (const entry of saved) {
        own.push(publicEntry(entry, await this.options.store.rank(challenge, entry), playerId));
      }
    }
    if (!isVisibleDailyDate(date, this.now())) return null;
    return {
      date, mode, serverNow: this.now(), endsAt: Date.parse(`${date}T05:00:00.000Z`) + DAILY_DAY_MS,
      entries, own,
    };
  }

  submit(
    submission: DailyScoreSubmission,
    principal: Pick<AccountPrincipal, 'ownerId' | 'leaderboardName'> & Partial<Pick<AccountPrincipal, 'account'>>,
    country: string,
    receivedAt = this.now(),
  ): Promise<SubmitResult> {
    const run = isAccountOwnerId(principal.ownerId) && isDailyScoreSubmission(submission) ? dailyRun(submission, principal) : null;
    const described = run ? {
      source: 'daily' as const, gameMode: run.gameMode, scope: run.scope, playerId: run.playerId,
      controlType: submission.controlType ?? 'unknown', blockGeometry: 'planar', playerCount: 1,
    } : null;
    return trackSubmission(described, this.judgeSubmission(submission, principal, country, receivedAt));
  }

  private judgeSubmission(
    submission: DailyScoreSubmission,
    principal: Pick<AccountPrincipal, 'ownerId' | 'leaderboardName'> & Partial<Pick<AccountPrincipal, 'account'>>,
    country: string,
    receivedAt: number,
  ): Promise<SubmitResult> {
    if (!isAccountOwnerId(principal.ownerId) || !isAccountName(principal.leaderboardName)) {
      return Promise.resolve(reject('SCORE_AUTH_REQUIRED'));
    }
    if (!isDailyScoreSubmission(submission)) return Promise.resolve(reject('SCORE_PAYLOAD_INVALID'));
    const run = dailyRun(submission, principal);
    const tickets = this.options.tickets;
    let ticket: RunTicketClaims | null = null;
    if (tickets && submission.ticket === undefined && tickets.required) {
      logIntegrityRejection(run, 'ticket', 'SCORE_TICKET_REQUIRED', { reason: 'missing' });
      return Promise.resolve(reject('SCORE_TICKET_REQUIRED'));
    }
    if (tickets && submission.ticket !== undefined) {
      ticket = tickets.read(submission.ticket, principal.ownerId);
      if (!ticket || !ticketMatchesDaily(ticket, submission)) {
        logIntegrityRejection(run, 'ticket', 'SCORE_TICKET_INVALID', { reason: ticket ? 'mismatch' : 'unreadable' });
        return Promise.resolve(reject('SCORE_TICKET_INVALID'));
      }
    }
    const hash = dailyReplayHash(submission);
    if (ticket && !tickets!.claim(ticket, hash)) {
      logIntegrityRejection(run, 'ticket', 'SCORE_TICKET_INVALID', { reason: 'reclaimed' });
      return Promise.resolve(reject('SCORE_TICKET_INVALID'));
    }
    if (this.options.profiles && !principal.account) return Promise.resolve(reject('SCORE_AUTH_REQUIRED'));
    const key = `${principal.ownerId}:${principal.account ?? ''}:${hash}`;
    const pending = this.pending.get(key);
    if (pending) return pending;
    if (this.pending.size >= 4) return Promise.resolve({ accepted: false, rank: null, reason: 'busy', code: 'SCORE_QUEUE_BUSY' });
    const work = this.submitRun(submission, principal, country, receivedAt, hash, ticket).finally(() => this.pending.delete(key));
    this.pending.set(key, work);
    return work;
  }

  replay(date: string, mode: DailyModeId, replayId: string): Promise<DailyReplay | 'changed' | null> {
    return this.replayReads.run(`daily:${date}:${mode}:${replayId}`, () => this.readReplay(date, mode, replayId));
  }

  /** Only Today and Yesterday are still stored; older days have already expired. */
  async deleteOwner(playerId: string): Promise<number> {
    const now = this.now();
    const dates = [dailyWindow(now).date, dailyWindow(now - DAILY_DAY_MS).date];
    const challenges: DailyChallenge[] = [];
    // One at a time: six cold descriptor reads at once exceed the shared store's concurrency limit.
    for (const date of dates) {
      for (const mode of DAILY_MODES) {
        const challenge = await this.descriptor(dailyChallengeId(date, mode));
        if (challenge) challenges.push(challenge);
      }
    }
    try {
      return await this.options.store.deleteOwner(challenges, playerId);
    } catch (error) {
      throw new ScoreStoreUnavailable('write', error);
    } finally {
      for (const challenge of challenges) {
        this.pages.delete(challenge.id);
        this.pageReads.delete(challenge.id);
      }
    }
  }

  private async readReplay(date: string, mode: DailyModeId, replayId: string): Promise<DailyReplay | 'changed' | null> {
    if (!isVisibleDailyDate(date, this.now())) return null;
    const challenge = await this.descriptor(dailyChallengeId(date, mode));
    if (!challenge) return null;
    const leader = await this.options.store.leader(challenge, replayId);
    if (!isVisibleDailyDate(date, this.now())) return null;
    if (!leader?.replayId || leader.replayVersion !== DAILY_REPLAY_VERSION) return null;
    if (leader.replayId !== replayId) return 'changed';
    if (!leader.replayData) return null;
    const recording = await decodeDailyReplay({
      replayId: leader.replayId, replayVersion: DAILY_REPLAY_VERSION, replayData: leader.replayData,
    }, challenge);
    if (!isVisibleDailyDate(date, this.now())) return null;
    if (recording.totalTicks !== leader.replayTicks || leader.elapsedTicks > recording.totalTicks) throw new Error('Mismatched daily replay');
    return { ...recording, replayId, entry: publicEntry(leader, 1) };
  }

  private async submitRun(
    submission: DailyScoreSubmission,
    principal: Pick<AccountPrincipal, 'ownerId' | 'leaderboardName'> & Partial<Pick<AccountPrincipal, 'account'>>,
    country: string,
    receivedAt: number,
    hash: string,
    ticket: RunTicketClaims | null,
  ): Promise<SubmitResult> {
    const challenge = await this.descriptor(submission.challengeId);
    if (!challenge) return reject('SCORE_DAILY_UNAVAILABLE');
    const own = dailyOwnMetadata(await this.options.store.own(challenge, principal.ownerId), principal.ownerId);
    const previous = own.find((entry) => entry.replayHash === hash);
    if (previous?.replayHash === hash) {
      return { accepted: true, rank: await this.options.store.rank(challenge, previous) };
    }
    if (receivedAt < challenge.startsAt || receivedAt >= challenge.endsAt) return reject('SCORE_DAILY_CLOSED');
    const run = dailyRun(submission, principal);
    if (ticket && receivedAt > ticket.exp) {
      logIntegrityRejection(run, 'ticket', 'SCORE_TICKET_TIMING', { reason: 'expired', lateMs: receivedAt - ticket.exp });
      return reject('SCORE_TICKET_TIMING');
    }
    const config = localMatchConfig({
      ...dailyMatchRequest(challenge),
      gameConfig: { softDropMultiplier: submission.softDropMultiplier, rotationMode: submission.rotationMode ?? 'srs' },
    });
    const verifying = this.options.queue.run(() => this.verifier.verify(config, submission, true));
    if (!verifying) return { accepted: false, rank: null, reason: 'busy', code: 'SCORE_QUEUE_BUSY' };
    const verified = await verifying;
    if (!verified.ok) {
      logVerificationFailure(run, verified, submission);
      return reject(verified.code);
    }
    if (ticket && !this.options.tickets!.timely(ticket, verified.replayTicks, receivedAt)) {
      logIntegrityRejection(run, 'ticket', 'SCORE_TICKET_TIMING', {
        reason: 'timing', replayTicks: verified.replayTicks, sinceIssueMs: receivedAt - ticket.iat,
      });
      return reject('SCORE_TICKET_TIMING');
    }
    if (verified.run.score <= 0) return { accepted: false, rank: null, reason: 'ineligible' };
    const entry: DailyScoreRecord = {
      ...storedRun(verified.run), playerId: principal.ownerId, name: principal.leaderboardName, country,
      controlType: submission.controlType ?? 'unknown', createdAt: receivedAt,
      replayHash: hash, replayTicks: verified.replayTicks,
    };
    let saved: DailyScoreEntry;
    try {
      const recording = await encodeDailyReplay(challenge, submission, verified.replayTicks);
      const beforeSave = this.options.profiles && principal.account ? () => this.options.profiles!.award(
        principal.account!, {
          kind: 'daily', date: challenge.date, mode: challenge.mode,
          stats: {
            elapsedTicks: verified.run.elapsedTicks, piecesPlaced: verified.run.piecesPlaced, lines: verified.run.lines,
            tSpinClears: verified.run.tSpinClears, tSpinChain: verified.run.tSpinChain,
            clearStreakLines: verified.run.clearStreakLines,
          },
          lines: {
            key: `daily:${hash}`, count: verified.run.lines,
            played: { games: 1, pieces: verified.run.piecesPlaced, ticks: verified.run.elapsedTicks },
          },
          run: `daily:${hash}`,
        }, this.now(),
      ) : undefined;
      saved = await this.options.store.saveBest(challenge, { ...entry, ...recording }, beforeSave);
    }
    catch (error) { throw new ScoreStoreUnavailable('write', error); }
    finally {
      this.pages.delete(challenge.id);
      this.pageReads.delete(challenge.id);
    }
    if (saved.replayHash !== hash) return { accepted: false, rank: null, reason: 'notBetter' };
    const rank = await this.options.store.rank(challenge, saved);
    logScoreAccepted(run, {
      rank, score: saved.score, lines: saved.lines, elapsedTicks: saved.elapsedTicks, playerCount: 1, controlType: saved.controlType,
    });
    return { accepted: true, rank };
  }
}

function dailyRun(submission: DailyScoreSubmission, principal: Pick<AccountPrincipal, 'ownerId' | 'leaderboardName'>): RunContext {
  const identity = parseDailyChallengeId(submission.challengeId);
  return {
    source: 'daily', gameMode: identity?.mode ?? 'unknown', scope: identity ? `daily:${identity.date}` : 'daily',
    playerId: principal.ownerId, name: principal.leaderboardName,
  };
}

function reject(code: SubmitResult['code']): SubmitResult {
  return { accepted: false, rank: null, reason: 'invalid', ...(code ? { code } : {}) };
}

function publicEntry(entry: DailyScoreEntry, rank: number, playerId?: string): DailyRankedEntry {
  return {
    rank, isMine: entry.playerId === playerId, name: entry.name, country: entry.country,
    playerCount: 1, controlType: entry.controlType, score: entry.score, lines: entry.lines,
    level: entry.level, elapsedTicks: entry.elapsedTicks, piecesPlaced: entry.piecesPlaced, createdAt: entry.createdAt,
    ...(rank === 1 && entry.replayVersion === DAILY_REPLAY_VERSION && entry.replayId ? { replayId: entry.replayId } : {}),
  };
}

function dailyReplayHash(submission: DailyScoreSubmission): string {
  return measureBlocking('replayHash', () => computeDailyReplayHash(submission));
}

function computeDailyReplayHash(submission: DailyScoreSubmission): string {
  const byTick = new Map<number, InputAction[]>();
  for (const frame of submission.frames) {
    if (frame.actions.length === 0) continue;
    const actions = byTick.get(frame.tick) ?? [];
    actions.push(...frame.actions);
    byTick.set(frame.tick, actions);
  }
  return createHash('sha256').update(JSON.stringify({
    rulesVersion: submission.rulesVersion,
    challengeId: submission.challengeId, softDropMultiplier: submission.softDropMultiplier,
    rotationMode: submission.rotationMode ?? 'srs', totalTicks: submission.totalTicks,
    frames: [...byTick].sort(([left], [right]) => left - right),
  })).digest('hex');
}