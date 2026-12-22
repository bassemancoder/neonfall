import type { ScoreFailureCode } from '@neonfall/core/net';
import { log } from '../log';

export interface ScoreDiagnostic {
  code: ScoreFailureCode;
  stage: string;
  version?: string;
  elapsedMs?: number;
  attempt?: number;
  gameMode?: string;
  scope?: string;
  /** Keyed account pseudonym from log.tag, never the owner ID. */
  tag?: string;
  /** Public leaderboard name, already shown on the boards. */
  name?: string;
}

export function logScoreFailure({ code, stage, version, elapsedMs, attempt, gameMode, scope, tag, name }: ScoreDiagnostic): void {
  log.warn('scoreSubmissionFailure', { code, stage, version, elapsedMs, attempt, gameMode, scope, tag, name });
}