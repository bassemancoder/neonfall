import { log, type LogFields } from '../log';
import type { VerifyResult } from './verify';

export interface RunContext {
  source: 'local' | 'online' | 'daily';
  gameMode: string;
  scope: string;
  /** Private owner ID: only its keyed tag is ever written. */
  playerId: string;
  name: string;
}

function describe(run: RunContext): LogFields {
  return { source: run.source, gameMode: run.gameMode, scope: run.scope, tag: log.tag(run.playerId), name: run.name };
}

export type IntegrityCheck = 'ticket' | 'pace' | 'pieceRate' | 'replay' | 'duplicate';

/** A rejection that suggests fabricated or copied input rather than an ordinary failure. */
export function logIntegrityRejection(run: RunContext, check: IntegrityCheck, code: string | undefined, detail: LogFields = {}): void {
  log.warn('scoreIntegrityRejection', { check, code, ...describe(run), ...detail });
}

export function logVerificationFailure(
  run: RunContext,
  failure: Extract<VerifyResult, { ok: false }>,
  replay: { totalTicks: number; frames: readonly unknown[] },
): void {
  const detail = { totalTicks: replay.totalTicks, frames: replay.frames.length };
  if (failure.code === 'SCORE_REPLAY_IMPLAUSIBLE') {
    logIntegrityRejection(run, 'pace', failure.code, { ...detail, ...failure.pace });
  } else if (failure.code === 'SCORE_REPLAY_INVALID' || failure.code === 'SCORE_REPLAY_UNFINISHED') {
    logIntegrityRejection(run, 'replay', failure.code, detail);
  } else {
    log.info('scoreVerificationFailed', { code: failure.code, ...describe(run), ...detail });
  }
}

export function logScoreAccepted(run: RunContext, fields: {
  rank: number | null; score: number; lines: number; elapsedTicks: number; playerCount: number; controlType: string;
}): void {
  log.info('scoreAccepted', { ...describe(run), ...fields });
}
