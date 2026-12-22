import { useCallback, useEffect, useRef, useState } from 'react';
import type { MatchReplay } from '@neonfall/core/game';
import { SCORE_MAX_ATTEMPTS, scoreFailureCode, type ControlType, type DailyChallenge, type ScoreClaim, type ScoreFailureCode, type ScoreSubmissionStatus } from '@neonfall/core/net';
import { onlinePermission, type NetworkPermission } from '@/net/connectivity';
import { submitScore, type ScoreUploadProgress } from '@/net/leaderboard';
import { submitDailyScore } from '@/net/dailyChallenge';
import { accountStore, type AccountIdentity } from '@/net/account';
import { translate } from '@/i18n';

export type ScoreStatus = ScoreSubmissionStatus | ScoreUploadProgress | { state: 'guest' } | { state: 'noTicket' };

function failureText(code: ScoreFailureCode): string {
  switch (code) {
    case 'SCORE_AUTH_REQUIRED': return translate('Sign in again before starting another account run.');
    case 'SCORE_DAILY_CLOSED': return translate('Daily challenge closed. This run was not ranked.');
    case 'SCORE_DAILY_UNAVAILABLE': return translate('This daily challenge is unavailable.');
    case 'SCORE_VERIFY_TIMEOUT': return translate('Score verification timed out.');
    case 'SCORE_RATE_LIMITED': return translate('Too many score submissions.');
    case 'SCORE_QUEUE_BUSY': return translate('Score service busy.');
    case 'SCORE_STORE_UNAVAILABLE': return translate('Score storage unavailable.');
    case 'SCORE_SERVICE_UNAVAILABLE': return translate('Score service unavailable.');
    case 'SCORE_REQUEST_TIMEOUT': return translate('Score submission timed out.');
    case 'SCORE_NETWORK': return translate('Score service could not be reached.');
    case 'SCORE_RESPONSE_INVALID': return translate('Score service returned an unreadable response.');
    case 'SCORE_PAYLOAD_TOO_LARGE': return translate('Score replay is too large.');
    case 'SCORE_FORBIDDEN': return translate('Score submission was denied.');
    case 'SCORE_REPLAY_UNAVAILABLE': return translate('Score replay unavailable.');
    case 'SCORE_REPLAY_IMPLAUSIBLE': return translate('This run was faster than human play allows.');
    case 'SCORE_TICKET_REQUIRED': return translate('Update Neonfall to submit scores.');
    case 'SCORE_TICKET_INVALID': return translate("This run's ranked start could not be verified.");
    case 'SCORE_TICKET_TIMING': return translate('This run took too long in real time to be ranked, for example after a very long pause.');
    default: return translate('Score could not be verified.');
  }
}

export function scoreStatusText(status: ScoreStatus): string | null {
  switch (status.state) {
    case 'idle': return null;
    case 'local': return translate('Offline game. No score submitted.');
    case 'guest': return translate('Guest game. No score submitted.');
    case 'noTicket': return translate('Ranked start unavailable. No score submitted.');
    case 'submitting': {
      if (status.retryInMs !== undefined) return translate('{{error}} Retrying ({{attempt}}/{{maximum}}). Code: {{code}}', { error: failureText(status.code ?? 'SCORE_NETWORK'), attempt: String(status.attempt), maximum: SCORE_MAX_ATTEMPTS, code: status.code ?? 'SCORE_NETWORK' });
      return (status.attempt ?? 1) > 1 ? translate('Submitting score ({{attempt}}/{{maximum}})...', { attempt: String(status.attempt), maximum: SCORE_MAX_ATTEMPTS }) : translate('Submitting score...');
    }
    case 'verifying': return translate('Score submitted for verification...');
    case 'unknown': return status.attempt ? translate('scoreUnknownAttempts', { count: status.attempt, code: status.code ?? 'SCORE_NETWORK' }) : translate('Could not confirm score submission. Code: {{code}}', { code: status.code ?? 'SCORE_NETWORK' });
    case 'cancelled': return translate('Submission cancelled. A score already sent may still be saved.');
    case 'unavailable': return translate('Score could not be submitted: replay unavailable. Code: SCORE_REPLAY_UNAVAILABLE');
    case 'result': {
      if (status.result.accepted) return translate('Score saved.');
      const code = scoreFailureCode(status.result);
      if (code) return status.attempt === SCORE_MAX_ATTEMPTS ? translate('scoreStoppedAttempts', { error: failureText(code), count: SCORE_MAX_ATTEMPTS, code }) : translate('{{error}} Code: {{code}}', { error: failureText(code), code });
      switch (status.result.reason) {
        case 'notBetter': return translate('Not saved: your previous score is better or equal.');
        case 'belowCutoff': return translate('Not saved: outside the leaderboard cutoff.');
        case 'ineligible': return translate('Did not qualify for the leaderboard.');
        case 'duplicate': return translate('This run has already been submitted.');
        default: return translate('Score was not accepted.');
      }
    }
  }
}

export interface ScoreRun {
  readonly id: number;
  readonly eligible: boolean;
  readonly ranked: boolean;
  readonly permission: NetworkPermission | null;
  readonly account: AccountIdentity | null;
  readonly purpose: { kind: 'ordinary' } | { kind: 'daily'; challenge: DailyChallenge };
  /** Server-signed start that the upload must carry. */
  readonly ticket?: string;
  /** Played unranked after the leaderboard server could not start a ranked run. */
  readonly startUnavailable?: boolean;
}

/** Whether a run starting now would be ranked, without starting one. */
export function rankedAccountAvailable(): boolean {
  const account = onlinePermission() ? accountStore.getSnapshot().account : null;
  try { account?.require(); } catch { return false; }
  return account !== null;
}

export function useScoreSubmission() {
  const current = useRef(0);
  const handled = useRef(new WeakSet<ScoreRun>());
  const pending = useRef(new Set<AbortController>());
  const [status, setStatus] = useState<ScoreStatus>({ state: 'idle' });

  useEffect(() => {
    const controllers = pending.current;
    return () => {
      for (const controller of controllers) controller.abort();
      controllers.clear();
    };
  }, []);

  const begin = useCallback((eligible: boolean, challenge?: DailyChallenge): ScoreRun => {
    const permission = onlinePermission();
    let account = eligible && permission ? accountStore.getSnapshot().account : null;
    try { account?.require(); } catch { account = null; }
    const run: ScoreRun = {
      id: ++current.current, eligible, permission, account, ranked: account !== null,
      purpose: challenge ? { kind: 'daily', challenge: { ...challenge } } : { kind: 'ordinary' },
    };
    setStatus({ state: 'idle' });
    return run;
  }, []);

  const finish = useCallback((run: ScoreRun, replay: MatchReplay | null, claim: ScoreClaim, controlType: ControlType = 'unknown') => {
    if (handled.current.has(run)) return;
    handled.current.add(run);
    const publish = (next: ScoreStatus) => { if (current.current === run.id) setStatus(next); };
    if (!run.eligible) return;
    const permission = run.permission;
    if (!permission) { publish({ state: 'local' }); return; }
    if (!run.ranked || !run.account) { publish(run.startUnavailable ? { state: 'noTicket' } : { state: 'guest' }); return; }
    const signal = AbortSignal.any([permission.signal, run.account.signal]);
    if (signal.aborted) { publish({ state: 'cancelled' }); return; }
    if (!replay) { publish({ state: 'unavailable' }); return; }
    const controller = new AbortController();
    pending.current.add(controller);
    publish({ state: 'submitting' });
    const cancel = () => publish({ state: 'cancelled' });
    signal.addEventListener('abort', cancel, { once: true });
    const options = {
      permission, account: run.account, claim, replay, controlType, signal: controller.signal, onProgress: publish,
      ...(run.ticket ? { ticket: run.ticket } : {}),
    };
    void (run.purpose.kind === 'daily'
      ? submitDailyScore({ ...options, challenge: run.purpose.challenge }) : submitScore(options))
      .then((result) => {
        if (!signal.aborted && !controller.signal.aborted) publish(result);
      })
      .catch(() => { if (!signal.aborted && !controller.signal.aborted) publish({ state: 'unknown', code: 'SCORE_NETWORK' }); })
      .finally(() => {
        signal.removeEventListener('abort', cancel);
        pending.current.delete(controller);
      });
  }, []);

  return { status, begin, finish };
}