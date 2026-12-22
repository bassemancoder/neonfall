import { STANDARD_BOARD } from '@neonfall/core/engine/constants';
import type { MatchConfig } from '@neonfall/core/game';
import { parseDailyChallengeId, type RunTicketRequest, type SubmitRejection, type SubmitResult } from '@neonfall/core/net';
import { log } from './log';

export type MatchType = 'solo' | 'coop' | 'coopWide' | 'versus' | 'war' | 'powers' | 'teamWar' | 'tactics';

export function matchTypeOf(config: Pick<MatchConfig, 'matchMode' | 'boards'>): Exclude<MatchType, 'tactics'> {
  const board = config.boards[0];
  switch (config.matchMode) {
    case 'coop': return (board?.dimensions?.width ?? STANDARD_BOARD.width) > STANDARD_BOARD.width ? 'coopWide' : 'coop';
    case 'versusWar': return board?.powers ? 'powers' : 'war';
    default: return config.matchMode;
  }
}

/** Distinct pseudonyms for the human participants; raw client ids never reach the log. */
export function playerTags(clientIds: Iterable<string | undefined>): string[] {
  const tags = new Set<string>();
  for (const id of clientIds) {
    const tag = log.tag(id);
    if (tag) tags.add(tag);
  }
  return [...tags].sort();
}

export interface FinishedGame {
  kind: 'realtime' | 'tactics';
  matchType: MatchType;
  gameMode: string;
  room: string;
  humans: number;
  bots: number;
  spectators: number;
  /** Simulation ticks for real-time games, turns for Tactics. */
  length: number;
  botAssisted: boolean;
  ranked: boolean;
  tournament: boolean;
  players: string[];
  wire: RoundWireStats;
}

/** Bytes a round's room broadcasts put on the wire, counted once per recipient. */
export interface RoundWireStats {
  fullSnapshots: number;
  deltas: number;
  snapshotBytes: number;
  maxSnapshotBytes: number;
  maxDeltaBytes: number;
  bytesOut: number;
  /** Most members one snapshot broadcast reached. */
  maxRecipients: number;
  /** Counting restarted at a handover restore, so earlier traffic is missing. */
  restored: boolean;
}

export class RoundWire {
  readonly stats: RoundWireStats;

  constructor(restored = false) {
    this.stats = {
      fullSnapshots: 0, deltas: 0, snapshotBytes: 0, maxSnapshotBytes: 0, maxDeltaBytes: 0, bytesOut: 0, maxRecipients: 0, restored,
    };
  }

  snapshotBroadcast(recipients: number): void {
    this.stats.maxRecipients = Math.max(this.stats.maxRecipients, recipients);
  }

  sent(type: string, bytes: number): void {
    const stats = this.stats;
    stats.bytesOut += bytes;
    if (type === 'snapshot') {
      stats.fullSnapshots++;
      stats.snapshotBytes += bytes;
      stats.maxSnapshotBytes = Math.max(stats.maxSnapshotBytes, bytes);
    } else if (type === 'snapshotDelta') {
      stats.deltas++;
      stats.snapshotBytes += bytes;
      stats.maxDeltaBytes = Math.max(stats.maxDeltaBytes, bytes);
    }
  }
}

export function logGameFinished(game: FinishedGame): void {
  log.info('gameFinished', { ...game, wire: { ...game.wire } });
}

export type SubmissionOutcome = 'accepted' | SubmitRejection | 'unavailable';

export function submissionOutcome(result: SubmitResult): SubmissionOutcome {
  return result.accepted ? 'accepted' : result.reason ?? 'invalid';
}

export interface SubmittedRun {
  source: 'local' | 'daily';
  gameMode: string;
  scope: string;
  playerId: string;
  controlType: string;
  blockGeometry: string;
  playerCount: number;
}

/** Every received ranked upload, including the ones never verified because they could not place. */
export function logScoreSubmitted(run: SubmittedRun, outcome: SubmissionOutcome, code?: string): void {
  const { playerId, ...rest } = run;
  log.info('scoreSubmitted', { ...rest, tag: log.tag(playerId), outcome, ...(code ? { code } : {}) });
}

/** Logs the settled outcome of a submission, or `unavailable` when it rejects; returns the same promise, so retries still coalesce. */
export function trackSubmission(run: SubmittedRun | null, work: Promise<SubmitResult>): Promise<SubmitResult> {
  if (run) {
    work.then(
      (result) => logScoreSubmitted(run, submissionOutcome(result), result.code),
      () => logScoreSubmitted(run, 'unavailable'),
    );
  }
  return work;
}

/** A ranked local start: the only sign the server gets that a browser game began. */
export function logRunTicketIssued(request: RunTicketRequest, playerId: string): void {
  const fields = request.kind === 'daily'
    ? { kind: 'daily', matchType: 'solo', gameMode: parseDailyChallengeId(request.challengeId)?.mode ?? 'unknown' }
    : {
      kind: 'ordinary', gameMode: request.gameMode,
      matchType: request.matchMode === 'coop' && request.extended ? 'coopWide'
        : request.matchMode === 'versusWar' ? (request.powers ? 'powers' : 'war') : request.matchMode,
    };
  log.info('runTicketIssued', { ...fields, tag: log.tag(playerId) });
}
