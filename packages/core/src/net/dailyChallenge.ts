import type { RotationMode } from '../engine/types';
import type { LocalMatchRequest, MatchReplayFrame } from '../game';
import type { ControlType } from './controls';
import { isReplayId, PUBLIC_REPLAY_MAX_BYTES } from './publicReplay';
import {
  validateDailyCatalog, validateDailyLeaderboardPage, validateDailyReplay, validateDailyScoreSubmission,
} from '@neonfall/contract/validators';
import {
  isAccountScoreSubmission, isSubmitResultShape, scoreRulesVersionFor, scoreSlotKey,
  type ScoreClaim, type ScoreEntry, type ScoreSlot, type SubmitResult,
} from './leaderboard';

export const DAILY_MODES = ['blitz', 'ultra', 'marathon'] as const;
export type DailyModeId = (typeof DAILY_MODES)[number];
// 2: a new lowest row restarts the lock clock.
export const DAILY_RULES_VERSION = 2;
export const DAILY_DAY_MS = 86_400_000;
export const DAILY_REPLAY_VERSION = 2;
export const DAILY_REPLAY_MAX_BYTES = PUBLIC_REPLAY_MAX_BYTES;
const EST_OFFSET_MS = 5 * 60 * 60 * 1000;
const UTC_DATE = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC', calendar: 'gregory', numberingSystem: 'latn',
  year: 'numeric', month: '2-digit', day: '2-digit',
});

function calendarDate(timestamp: number): string {
  const parts = UTC_DATE.formatToParts(timestamp);
  return ['year', 'month', 'day'].map((type) => {
    const value = parts.find((part) => part.type === type)!.value;
    return value.padStart(type === 'year' ? 4 : 2, '0');
  }).join('-');
}

export interface DailyChallenge {
  id: string;
  date: string;
  mode: DailyModeId;
  seed: number;
  startsAt: number;
  endsAt: number;
  rulesVersion: typeof DAILY_RULES_VERSION;
}

export interface DailyCatalog {
  serverNow: number;
  today: string;
  yesterday: string;
  challenges: DailyChallenge[];
}

export interface DailyScoreSubmission {
  rulesVersion: typeof DAILY_RULES_VERSION;
  challengeId: string;
  softDropMultiplier: number;
  rotationMode?: RotationMode;
  controlType?: ControlType;
  claim: ScoreClaim;
  frames: MatchReplayFrame[];
  totalTicks: number;
  ticket?: string;
}

export type DailyRankedEntry = Omit<ScoreEntry, 'playerId' | 'replayHash' | 'replayTicks'> & {
  controlType: ControlType;
  rank: number;
  isMine: boolean;
  replayId?: string;
};

export interface DailyReplayRecording {
  version: typeof DAILY_REPLAY_VERSION;
  challenge: DailyChallenge;
  softDropMultiplier: number;
  rotationMode: RotationMode;
  frames: MatchReplayFrame[];
  totalTicks: number;
}

export interface DailyReplay extends DailyReplayRecording {
  replayId: string;
  entry: DailyRankedEntry;
}

export interface DailyLeaderboardPage {
  date: string;
  mode: DailyModeId;
  serverNow: number;
  endsAt: number;
  entries: DailyRankedEntry[];
  own: DailyRankedEntry[];
}

export function isDailyMode(value: unknown): value is DailyModeId {
  return value === 'blitz' || value === 'ultra' || value === 'marathon';
}

export function isDailyDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(`${value}T05:00:00.000Z`);
  return Number.isFinite(timestamp) && calendarDate(timestamp) === value;
}

export function dailyWindow(timestamp: number): { date: string; startsAt: number; endsAt: number } {
  const date = calendarDate(timestamp - EST_OFFSET_MS);
  const startsAt = Date.parse(`${date}T05:00:00.000Z`);
  return { date, startsAt, endsAt: startsAt + DAILY_DAY_MS };
}

export function dailyChallengeId(date: string, mode: DailyModeId): string {
  return `daily:${date}:${mode}`;
}

export function parseDailyChallengeId(value: unknown): { date: string; mode: DailyModeId } | null {
  if (typeof value !== 'string') return null;
  const [prefix, date, mode, extra] = value.split(':');
  return prefix === 'daily' && extra === undefined && isDailyDate(date) && isDailyMode(mode)
    ? { date, mode } : null;
}

export function dailyDurationTicks(mode: DailyModeId): number {
  return mode === 'blitz' ? 60 * 60 : mode === 'ultra' ? 120 * 60 : 60 * 60 * 60;
}

export function dailyMatchRequest(challenge: DailyChallenge): LocalMatchRequest {
  if (!isDailyChallenge(challenge)) throw new Error('Unsupported daily challenge');
  return {
    matchMode: 'solo', playerCount: 1, gameMode: challenge.mode, seed: challenge.seed,
    dailyChallengeId: challenge.id,
    ...(challenge.mode === 'marathon' ? { maxDurationTicks: dailyDurationTicks(challenge.mode) } : {}),
  };
}

export function isVisibleDailyDate(date: string, now: number): boolean {
  return isDailyDate(date) && (date === dailyWindow(now).date || date === dailyWindow(now - DAILY_DAY_MS).date);
}

export function isDailyChallenge(value: unknown): value is DailyChallenge {
  if (!isRecord(value) || !validateDailyChallengeShape(value) || !isDailyDate(value.date) || !isDailyMode(value.mode)) return false;
  const startsAt = Date.parse(`${value.date}T05:00:00.000Z`);
  return value.id === dailyChallengeId(value.date, value.mode) &&
    value.rulesVersion === DAILY_RULES_VERSION &&
    value.startsAt === startsAt && value.endsAt === startsAt + DAILY_DAY_MS;
}

export function isDailyCatalog(value: unknown): value is DailyCatalog {
  if (!validateDailyCatalog(value)) return false;
  const catalog = value as DailyCatalog;
  return catalog.today === dailyWindow(catalog.serverNow).date && catalog.yesterday === dailyWindow(catalog.serverNow - DAILY_DAY_MS).date &&
    catalog.challenges.length === DAILY_MODES.length &&
    catalog.challenges.every((challenge) => isDailyChallenge(challenge) && challenge.date === catalog.today) &&
    new Set(catalog.challenges.map((challenge) => challenge.mode)).size === DAILY_MODES.length;
}

export function isDailyScoreSubmission(value: unknown): value is DailyScoreSubmission {
  if (!isRecord(value) || [
    'playerId', 'name', 'ownerId', 'accountId', 'leaderboardName', 'seed', 'gameMode', 'matchMode', 'playerCount',
    'extended', 'playerOrder', 'powers', 'width', 'height', 'visibleHeight', 'visibleTop', 'dimensions', 'board',
    'config', 'maxDurationTicks', 'duration', 'startedAt',
  ].some((key) => key in value)) return false;
  const candidate: Record<string, unknown> = {
    ...value,
    claim: isRecord(value.claim) ? { ...value.claim } : value.claim,
    frames: Array.isArray(value.frames) ? value.frames.map((frame) => {
      if (!isRecord(frame)) return frame;
      return { ...frame, actions: Array.isArray(frame.actions) ? [...frame.actions] : frame.actions };
    }) : value.frames,
  };
  if (!validateDailyScoreSubmission(candidate)) return false;
  for (const key of Object.keys(value)) if (!(key in candidate)) delete value[key];
  Object.assign(value, candidate);
  const submission = candidate;
  const identity = parseDailyChallengeId(submission.challengeId);
  if (!identity) return false;
  const { challengeId: _challengeId, ...replay } = submission;
  return isAccountScoreSubmission({ ...replay, rulesVersion: scoreRulesVersionFor(identity.mode, 'solo'), seed: 1, gameMode: identity.mode });
}

export function compareDailyEntries(
  left: Pick<ScoreEntry, 'score' | 'createdAt'> & ScoreSlot,
  right: Pick<ScoreEntry, 'score' | 'createdAt'> & ScoreSlot,
): number {
  const leftKey = scoreSlotKey(left);
  const rightKey = scoreSlotKey(right);
  return right.score - left.score || left.createdAt - right.createdAt ||
    (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0);
}

export function isDailySubmitResult(value: unknown): value is SubmitResult {
  return isSubmitResultShape(value);
}

export function isDailyReplayId(value: unknown): value is string {
  return isReplayId(value);
}

export function isDailyReplayRecording(value: unknown): value is DailyReplayRecording {
  if (!validateDailyRecordingShape(value)) return false;
  const recording = value as unknown as Record<string, unknown>;
  if (recording.version !== DAILY_REPLAY_VERSION || !isDailyChallenge(recording.challenge) ||
    !isCount(recording.totalTicks) || recording.totalTicks === 0 || recording.totalTicks > dailyDurationTicks((recording.challenge as DailyChallenge).mode)) return false;
  const challenge = recording.challenge as DailyChallenge;
  if (!isDailyScoreSubmission({
    rulesVersion: DAILY_RULES_VERSION,
    challengeId: challenge.id, softDropMultiplier: recording.softDropMultiplier, rotationMode: recording.rotationMode,
    frames: recording.frames, totalTicks: recording.totalTicks, claim: { score: 0, lines: 0, elapsedTicks: recording.totalTicks as number },
  })) return false;
  let previousTick = 0;
  for (const frame of recording.frames as MatchReplayFrame[]) {
    if (frame.playerId !== 'p1' || frame.tick < previousTick || frame.actions.length === 0) return false;
    previousTick = frame.tick;
  }
  return true;
}

export function isDailyReplay(value: unknown): value is DailyReplay {
  if (!validateDailyReplay(value)) return false;
  const replay = value as unknown as Record<string, unknown>;
  const { replayId, entry, ...recording } = replay;
  return isDailyReplayId(replayId) && isDailyEntry(entry) && entry.rank === 1 && !entry.isMine &&
    entry.replayId === replayId && isDailyReplayRecording(recording) &&
    entry.elapsedTicks <= recording.totalTicks && entry.score > 0;
}

export function isDailyLeaderboardPage(value: unknown): value is DailyLeaderboardPage {
  if (!validateDailyLeaderboardPage(value)) return false;
  const page = value as DailyLeaderboardPage;
  if (!isDailyDate(page.date) || !isDailyMode(page.mode) || !isCount(page.serverNow)) return false;
  return page.endsAt === Date.parse(`${page.date}T05:00:00.000Z`) + DAILY_DAY_MS &&
    page.entries.every(isDailyEntry) && page.own.every((entry) => entry.isMine) &&
    new Set(page.own.map((entry) => entry.controlType)).size === page.own.length;
}

function isDailyEntry(value: unknown): value is DailyRankedEntry {
  return isRecord(value) && (value.replayId === undefined || (value.rank === 1 && isDailyReplayId(value.replayId)));
}

function validateDailyChallengeShape(value: Record<string, unknown>): boolean {
  // DailyChallenge is nested in the generated catalog validator, with no standalone export.
  const today = typeof value.date === 'string' ? value.date : '2000-01-01';
  return validateDailyCatalog({ serverNow: 0, today, yesterday: today, challenges: DAILY_MODES.map(() => ({ ...value })) });
}

function validateDailyRecordingShape(value: unknown): boolean {
  if (!isRecord(value)) return false;
  // Reuse the generated full-replay validator for its nested recording schema.
  const record = value as Record<string, unknown>;
  const hadReplayId = Object.prototype.hasOwnProperty.call(record, 'replayId');
  const replayId = record.replayId;
  const hadEntry = Object.prototype.hasOwnProperty.call(record, 'entry');
  const entry = record.entry;
  record.replayId = '00000000-0000-4000-8000-000000000001';
  record.entry = {
    controlType: 'unknown', rank: 1, isMine: false, name: 'Replay', country: 'XX', playerCount: 1,
    score: 0, lines: 0, level: 0, elapsedTicks: 0, piecesPlaced: 0, createdAt: 0,
  };
  const valid = validateDailyReplay(value);
  if (hadReplayId) record.replayId = replayId;
  else delete record.replayId;
  if (hadEntry) record.entry = entry;
  else delete record.entry;
  return valid && !hadReplayId && !hadEntry;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
}