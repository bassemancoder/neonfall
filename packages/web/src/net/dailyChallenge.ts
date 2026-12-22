import { STANDARD_BOARD } from '@neonfall/core/engine/constants';
import { SOFT_DROP_MULTIPLIER } from '@neonfall/core/engine/timing';
import {
  DAILY_RULES_VERSION,
  dailyDurationTicks, isDailyCatalog, isDailyChallenge, isDailyDate, isDailyLeaderboardPage,
  isDailyReplay, isDailyReplayId,
  isDailyScoreSubmission, isDailySubmitResult,
  type DailyCatalog, type DailyChallenge, type DailyLeaderboardPage, type DailyModeId,
  type ScoreSubmissionOutcome, type DailyReplay,
} from '@neonfall/core/net';
import { onlinePermission } from './connectivity';
import { fetchScoreResource, postAccountScore, type BoardOptions, type SubmitOptions } from './leaderboard';
import { fetchReplay, type ReplayOptions, type ReplayResult } from './replay';
import {
  validateDailyCatalog,
  validateDailyLeaderboardPage,
  validateDailyReplay,
} from '@neonfall/contract/validators';

export interface DailyAttempt {
  challenge: DailyChallenge;
  serverNow: number;
  measuredAt: number;
}

export type DailyReplayResult = ReplayResult<DailyReplay>;

export async function fetchDailyReplay(
  date: string, mode: DailyModeId, replayId: string,
  options: ReplayOptions = {},
): Promise<DailyReplayResult> {
  if (!isDailyDate(date) || !isDailyReplayId(replayId)) return { state: 'unavailable' };
  return fetchReplay(
    `/daily/replay?day=${date}&mode=${mode}&replayId=${replayId}`,
    (value): value is DailyReplay => validateDailyReplay(value) && isDailyReplay(value) && value.replayId === replayId &&
      value.challenge.date === date && value.challenge.mode === mode, options,
  );
}

export function fetchDailyCatalog(options: Omit<BoardOptions, 'account' | 'playerId'> = {}): Promise<DailyCatalog | null> {
  return fetchScoreResource('/daily', (value): value is DailyCatalog =>
    validateDailyCatalog(value) && isDailyCatalog(value), options);
}

export function fetchDailyLeaderboard(date: string, mode: DailyModeId, options: Omit<BoardOptions, 'playerId'> = {}): Promise<DailyLeaderboardPage | null> {
  if (!isDailyDate(date)) return Promise.resolve(null);
  return fetchScoreResource(`/daily/leaderboard?day=${date}&mode=${mode}`, (value): value is DailyLeaderboardPage =>
    validateDailyLeaderboardPage(value) && isDailyLeaderboardPage(value) && value.date === date && value.mode === mode, options);
}

export async function submitDailyScore(options: SubmitOptions & { challenge: DailyChallenge }): Promise<ScoreSubmissionOutcome> {
  const permission = options.permission ?? onlinePermission();
  if (!permission || permission.signal.aborted || options.signal?.aborted || options.account?.signal.aborted) return { state: 'cancelled' };
  if (!options.account) return { state: 'result', result: { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_AUTH_REQUIRED' } };
  try { options.account.require(); } catch {
    return { state: 'result', result: { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_AUTH_REQUIRED' } };
  }
  const invalid: ScoreSubmissionOutcome = { state: 'result', result: { accepted: false, rank: null, reason: 'invalid', code: 'SCORE_PAYLOAD_INVALID' } };
  const challenge = options.challenge;
  const config = options.replay.config;
  if (!isDailyChallenge(challenge) || config.dailyChallengeId !== challenge.id || config.matchMode !== 'solo' ||
    config.gameMode !== challenge.mode || config.seed !== challenge.seed || config.boards.length !== 1 ||
    config.maxDurationTicks !== (challenge.mode === 'marathon' ? dailyDurationTicks('marathon') : undefined)) return invalid;
  const board = config.boards[0];
  const player = board.players[0];
  const dimensions = board.dimensions ?? STANDARD_BOARD;
  if (board.players.length !== 1 || !player || player.id !== 'p1' || player.seat !== 0 || player.bot ||
    board.powers || board.clearDelayTicks !== undefined ||
    Object.keys(STANDARD_BOARD).some((key) => dimensions[key as keyof typeof STANDARD_BOARD] !== STANDARD_BOARD[key as keyof typeof STANDARD_BOARD])) return invalid;
  const submission = {
    rulesVersion: DAILY_RULES_VERSION,
    challengeId: challenge.id, softDropMultiplier: player.config?.softDropMultiplier ?? SOFT_DROP_MULTIPLIER,
    rotationMode: player.config?.rotationMode ?? 'srs', controlType: options.controlType ?? 'unknown',
    claim: options.claim, frames: options.replay.frames, totalTicks: options.replay.totalTicks,
    ...(options.ticket ? { ticket: options.ticket } : {}),
  };
  if (!isDailyScoreSubmission(submission)) return invalid;
  return postAccountScore(options, submission, '/account/daily/scores', isDailySubmitResult);
}