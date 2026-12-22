import { MAX_INPUT_ACTIONS_PER_TICK, TickInputBudget } from '../engine/actions';
import { EXTENDED_BOARD, STANDARD_BOARD, type BoardDimensions } from '../engine/constants';
import { createGameMode, type GameModeId } from '../engine/modes';
import { MAX_SOFT_DROP_MULTIPLIER, MIN_SOFT_DROP_MULTIPLIER } from '../engine/timing';
import { isBlockGeometry, type BlockGeometry, type RotationMode } from '../engine/types';
import type { MatchConfig, MatchMode, MatchReplayFrame } from '../game';
import { supportsMatchGameMode } from '../game/Match';
import { MAX_NICKNAME_LENGTH, MAX_ROOM_PLAYERS } from './protocol';
import { isControlType, type ControlType } from './controls';
import { ACCOUNT_OWNER_PREFIX } from './account';
import { validateAccountScoreSubmission, validateScoreSubmission, validateSubmitResult } from '@neonfall/contract/validators';

export const LEADERBOARD_SCOPES = ['solo', 'coopStandard', 'coopWide', 'versus', 'war', 'powers', 'teamWar'] as const;
export type LeaderboardScope = (typeof LEADERBOARD_SCOPES)[number];

export const RANKED_GAME_MODE_IDS = ['marathon', 'sprint', 'ultra', 'blitz', 'cosmic', 'architect'] as const satisfies readonly GameModeId[];
export type RankedGameModeId = (typeof RANKED_GAME_MODE_IDS)[number];

export function isRankedGameModeId(value: unknown): value is RankedGameModeId {
  return typeof value === 'string' && (RANKED_GAME_MODE_IDS as readonly string[]).includes(value);
}

export function leaderboardSupportsMode(scope: LeaderboardScope, gameMode: GameModeId): boolean {
  return isLeaderboardScope(scope) && isRankedGameModeId(gameMode) && supportsMatchGameMode(leaderboardMatchMode(scope), gameMode);
}

export function leaderboardMatchMode(scope: LeaderboardScope): MatchMode {
  switch (scope) {
    case 'coopStandard':
    case 'coopWide': return 'coop';
    case 'versus': return 'versus';
    case 'war':
    case 'powers': return 'versusWar';
    case 'teamWar': return 'teamWar';
    case 'solo': return 'solo';
  }
}

/** Each ordinary board retains at most this many ranked rows after trimming. */
export const BOARD_CAPACITY = 200;

export const MAX_SCORES_PER_PLAYER = 4;
export const MAX_ORDINARY_SCORES_PER_PLAYER = 8;

export interface ScoreSlot {
  playerId: string;
  controlType: ControlType;
  blockGeometry?: BlockGeometry;
}

export function scoreSlotKey(slot: ScoreSlot): string {
  if (!isControlType(slot.controlType)) throw new Error('Invalid leaderboard control type');
  if (slot.blockGeometry !== undefined && !isBlockGeometry(slot.blockGeometry)) {
    throw new Error('Invalid leaderboard block geometry');
  }
  const base = `${slot.playerId}:${slot.controlType}`;
  return slot.blockGeometry === 'projected3d' ? `${base}:projected3d` : base;
}

export function sameScoreSlot(left: ScoreSlot, right: ScoreSlot): boolean {
  return left.playerId === right.playerId && left.controlType === right.controlType &&
    (left.blockGeometry ?? 'planar') === (right.blockGeometry ?? 'planar');
}

/** ISO 3166-1 alpha-2, or this when the address could not be placed. */
export const UNKNOWN_COUNTRY = 'XX';

export const MAX_PLAYER_ID_LENGTH = 64;
export const MAX_REPLAY_FRAMES = 120_000;

/** Ordinary simulation rules shared by every board, independent of the public replay envelope. */
// 2: a new lowest row restarts the lock clock.
export const SCORE_RULES_VERSION = 2 as const;
export const PROJECTED_GEOMETRY_VERSION_OFFSET = 1000;
// 1: depth transitions center on occupied cells, so Tilt no longer shifts pieces sideways.
export const PROJECTED_RULES_REVISION = 1;

export function geometryVersionOffset(blockGeometry: BlockGeometry = 'planar'): number {
  return blockGeometry === 'projected3d' ? PROJECTED_GEOMETRY_VERSION_OFFSET + PROJECTED_RULES_REVISION : 0;
}

export type LeaderboardBoardId = `${RankedGameModeId}:${LeaderboardScope}`;

/**
 * Tuning revisions added on top of the shared versions. Bump the narrowest level a rules change
 * touches and never decrease an entry: only those boards then refuse older clients and hide replays.
 */
export const RULES_REVISIONS: {
  readonly modes: Readonly<Partial<Record<RankedGameModeId, number>>>;
  readonly scopes: Readonly<Partial<Record<LeaderboardScope, number>>>;
  readonly boards: Readonly<Partial<Record<LeaderboardBoardId, number>>>;
} = {
  modes: {
    // Splash debris no longer raises the skyline later splashes measure from.
    cosmic: 1,
  },
  scopes: {},
  boards: {},
};

export function rulesRevision(gameMode: RankedGameModeId, scope: LeaderboardScope, revisions = RULES_REVISIONS): number {
  return (revisions.modes[gameMode] ?? 0) + (revisions.scopes[scope] ?? 0) + (revisions.boards[`${gameMode}:${scope}`] ?? 0);
}

export function scoreRulesVersionFor(
  gameMode: RankedGameModeId,
  scope: LeaderboardScope,
  blockGeometry: BlockGeometry = 'planar',
): number {
  return SCORE_RULES_VERSION + rulesRevision(gameMode, scope) + geometryVersionOffset(blockGeometry);
}

const MAX_TICKS: Record<RankedGameModeId, number> = {
  marathon: 216_000,
  sprint: 72_000,
  ultra: 7_800,
  blitz: 4_200,
  cosmic: 216_000,
  architect: 216_000,
};

/**
 * A replay is simulated tick by tick, so an unbounded `totalTicks` would be a denial of
 * service in a 200 byte request. Set far above any real run.
 */
export function maxTicksFor(gameMode: GameModeId): number {
  return isRankedGameModeId(gameMode) ? MAX_TICKS[gameMode] : 0;
}

export type ScoreSource = 'local' | 'online';

export function isScoreSource(value: unknown): value is ScoreSource {
  return value === 'local' || value === 'online';
}

export interface ScoreEntry {
  controlType?: ControlType;
  blockGeometry?: BlockGeometry;
  playerId: string;
  playerCount: number;
  replayHash?: string;
  replayTicks?: number;
  name: string;
  country: string;
  score: number;
  lines: number;
  level: number;
  elapsedTicks: number;
  piecesPlaced: number;
  createdAt: number;
}

export interface RankedEntry extends ScoreEntry {
  rank: number;
}

export interface LeaderboardPage {
  gameMode: RankedGameModeId;
  scope: LeaderboardScope;
  entries: (Omit<RankedEntry, 'playerId' | 'replayHash' | 'replayTicks'> & {
    source: ScoreSource; controlType: ControlType; isMine: boolean; replayId?: string;
    blockGeometry: BlockGeometry;
  })[];
}

/** What the client thinks it scored. Used only to reject early, and never stored. */
export interface ScoreClaim {
  score: number;
  lines: number;
  elapsedTicks: number;
  /** The scoring pilot's own lines, counted toward its private daily total when the run is not replayed. */
  ownLines?: number;
  /** The scoring pilot's own pieces, counted toward its private lifetime totals when the run is not replayed. */
  ownPieces?: number;
}

interface ScoreSubmissionBase {
  /** `scoreRulesVersionFor` the submission's board. */
  rulesVersion: number;
  controlType?: ControlType;
  blockGeometry?: BlockGeometry;
  playerId: string;
  name: string;
  gameMode: RankedGameModeId;
  /**
    * The server rebuilds the match config from the mode, seed and validated player
    * preferences, so no client-chosen board size or scoring rule can reach the engine.
   */
  seed: number;
  /** A player preference the whole slider range allows, so it travels with the run. */
  softDropMultiplier: number;
  rotationMode?: RotationMode;
  claim: ScoreClaim;
  frames: MatchReplayFrame[];
  totalTicks: number;
  /** Server-signed start of a ranked run; it chose the seed. */
  ticket?: string;
}

export interface SoloScoreSubmission extends ScoreSubmissionBase {
  matchMode?: 'solo';
}

export interface CoopScoreSubmission extends ScoreSubmissionBase {
  matchMode: 'coop';
  playerCount: number;
  extended: boolean;
  playerOrder: number[];
}

export interface VersusScoreSubmission extends ScoreSubmissionBase {
  matchMode: 'versus';
  playerCount: number;
  playerOrder: number[];
}

export interface WarScoreSubmission extends ScoreSubmissionBase {
  matchMode: 'versusWar';
  playerCount: number;
  playerOrder: number[];
  powers: boolean;
}

export interface TeamWarScoreSubmission extends ScoreSubmissionBase {
  matchMode: 'teamWar';
  playerCount: number;
  playerOrder: number[];
}

export type ScoreSubmission = SoloScoreSubmission | CoopScoreSubmission | VersusScoreSubmission | WarScoreSubmission | TeamWarScoreSubmission;
export type AccountScoreSubmission =
  | Omit<SoloScoreSubmission, 'playerId' | 'name'>
  | Omit<CoopScoreSubmission, 'playerId' | 'name'>
  | Omit<VersusScoreSubmission, 'playerId' | 'name'>
  | Omit<WarScoreSubmission, 'playerId' | 'name'>
  | Omit<TeamWarScoreSubmission, 'playerId' | 'name'>;

export function isGuestPlayerId(value: unknown): value is string {
  return isText(value, MAX_PLAYER_ID_LENGTH) && !value.startsWith(ACCOUNT_OWNER_PREFIX);
}

export const RUN_TICKET_MAX_LENGTH = 1024;

export function isRunTicket(value: unknown): value is string {
  return typeof value === 'string' && value.length <= RUN_TICKET_MAX_LENGTH &&
    /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(value);
}

export function isAccountScoreSubmission(value: unknown): value is AccountScoreSubmission {
  if (!isRecord(value)) return false;
  // Preserve branch-specific forbidden keys before AJV removes variant fields.
  const original = { ...value };
  if (['playerId', 'ownerId', 'accountId', 'name', 'leaderboardName'].some((key) => key in original)) return false;
  if (original.gameMode === 'architect' &&
    ['architect', 'blueprints', 'objectiveSeed', 'completedCount', 'baseReward'].some((key) => original[key] !== undefined)) return false;
  if (!validateAccountScoreSubmission(value)) return false;
  return isScoreSubmission({ ...original, playerId: 'server-owned', name: 'server-owned' });
}

export function scoreScopeFor(config: MatchConfig): LeaderboardScope | null {
  if (!isRankedGameModeId(config.gameMode) || config.chillLevel !== undefined ||
    config.dailyChallengeId !== undefined || config.maxDurationTicks !== undefined ||
    config.timeCapTicks !== undefined) return null;
  const versus = config.matchMode === 'versus' || config.matchMode === 'versusWar';
  const teamWar = config.matchMode === 'teamWar';
  if (versus || teamWar) {
    if (config.boards.length < 2 || config.boards.length > MAX_ROOM_PLAYERS) return null;
    if (config.boards.some((board) => !sameDimensions(board.dimensions, STANDARD_BOARD))) return null;
    if (teamWar) {
      if (!leaderboardSupportsMode('teamWar', config.gameMode) || config.boards.length !== 2 ||
        config.boards.some((board) => board.players.length !== 2 || board.powers)) return null;
    } else if (config.boards.some((board) => board.players.length !== 1 ||
      (config.matchMode === 'versus' && board.powers) || !!board.powers !== !!config.boards[0].powers)) return null;
  } else if (config.boards.length !== 1) return null;
  if (new Set(config.boards.map((board) => board.boardId)).size !== config.boards.length) return null;
  const players = config.boards.flatMap((board) => board.players);
  if (players.some((player) => player.bot)) return null;
  if (new Set(players.map((player) => player.seat)).size !== players.length) return null;
  if (players.some((player) =>
    !Number.isInteger(player.seat) || player.seat < 0 || player.seat >= players.length ||
    player.id !== `p${player.seat + 1}`,
  )) return null;
  if (config.matchMode === 'versus') return 'versus';
  if (config.matchMode === 'versusWar') return config.boards[0].powers ? 'powers' : 'war';
  if (teamWar) return 'teamWar';
  const board = config.boards[0];
  if (board.powers) return null;
  if (config.matchMode === 'solo' && players.length === 1 && sameDimensions(board.dimensions, STANDARD_BOARD)) return 'solo';
  if (config.matchMode === 'coop' && players.length >= 2 && players.length <= MAX_ROOM_PLAYERS) {
    if (sameDimensions(board.dimensions, EXTENDED_BOARD)) return 'coopWide';
    if (sameDimensions(board.dimensions, STANDARD_BOARD)) return 'coopStandard';
  }
  return null;
}

function sameDimensions(dimensions: BoardDimensions | undefined, expected: BoardDimensions): boolean {
  const actual = dimensions ?? STANDARD_BOARD;
  return actual.width === expected.width && actual.height === expected.height &&
    actual.visibleHeight === expected.visibleHeight && actual.visibleTop === expected.visibleTop;
}

export type SubmitRejection =
  | 'invalid'
  | 'duplicate'
  | 'ineligible'
  | 'belowCutoff'
  | 'notBetter'
  | 'busy'
  | 'tooManyRequests';

export const SCORE_FAILURE_CODES = [
  'SCORE_NETWORK', 'SCORE_REQUEST_TIMEOUT', 'SCORE_RESPONSE_INVALID',
  'SCORE_RATE_LIMITED', 'SCORE_QUEUE_BUSY', 'SCORE_SERVICE_UNAVAILABLE',
  'SCORE_STORE_UNAVAILABLE', 'SCORE_VERIFY_TIMEOUT', 'SCORE_PAYLOAD_INVALID',
  'SCORE_PAYLOAD_TOO_LARGE', 'SCORE_BAD_JSON', 'SCORE_BAD_ENCODING',
  'SCORE_BAD_CONTENT_TYPE', 'SCORE_REPLAY_INVALID', 'SCORE_REPLAY_UNFINISHED',
  'SCORE_REPLAY_UNAVAILABLE', 'SCORE_FORBIDDEN', 'SCORE_HTTP_REJECTED', 'SCORE_INVALID',
  'SCORE_AUTH_REQUIRED',
  'SCORE_DAILY_CLOSED', 'SCORE_DAILY_UNAVAILABLE',
  'SCORE_REPLAY_IMPLAUSIBLE', 'SCORE_TICKET_REQUIRED', 'SCORE_TICKET_INVALID', 'SCORE_TICKET_TIMING',
] as const;

export type ScoreFailureCode = (typeof SCORE_FAILURE_CODES)[number];

export interface ScoreVerificationPending {
  /** Opaque, owner-bound job id; poll the same shard with it. */
  id: string;
  pollAfterMs: number;
}

export const SCORE_VERIFICATION_ID = /^[A-Za-z0-9_-]{22}$/;

export interface SubmitResult {
  accepted: boolean;
  rank: number | null;
  reason?: SubmitRejection;
  code?: ScoreFailureCode;
  retryAfterMs?: number;
  /** Only while an upload that asked to continue in the background is still being verified. */
  verification?: ScoreVerificationPending;
}

export type ScoreSubmissionOutcome =
  | { state: 'result'; result: SubmitResult; attempt?: number }
  | { state: 'unknown'; code?: ScoreFailureCode; attempt?: number }
  | { state: 'cancelled' };

export type ScoreSubmissionStatus =
  | { state: 'idle' | 'local' | 'unavailable' }
  | { state: 'submitting'; attempt?: number; retryInMs?: number; code?: ScoreFailureCode }
  | ScoreSubmissionOutcome;

export const SCORE_MAX_ATTEMPTS = 4;

export function scoreFailureCode(result: SubmitResult): ScoreFailureCode | undefined {
  if (result.accepted) return undefined;
  if (result.reason === 'busy') return result.code ?? 'SCORE_QUEUE_BUSY';
  if (result.reason === 'tooManyRequests') return result.code ?? 'SCORE_RATE_LIMITED';
  if (result.reason === 'invalid') return result.code ?? 'SCORE_INVALID';
  return undefined;
}

export function isRetryableScoreCode(code: ScoreFailureCode): boolean {
  // A verification timeout is deterministic for its replay, so every shard would time out again.
  return [
    'SCORE_NETWORK', 'SCORE_REQUEST_TIMEOUT', 'SCORE_RESPONSE_INVALID',
    'SCORE_RATE_LIMITED', 'SCORE_QUEUE_BUSY', 'SCORE_SERVICE_UNAVAILABLE',
    'SCORE_STORE_UNAVAILABLE',
  ].includes(code);
}

export function scoreRetryDelay(attempt: number, random: number, retryAfterMs = 0): number | null {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt >= SCORE_MAX_ATTEMPTS) return null;
  if (!Number.isFinite(retryAfterMs) || retryAfterMs < 0 || retryAfterMs > 60_000) return null;
  const jitter = Number.isFinite(random) ? Math.min(1, Math.max(0, random)) : 0;
  return Math.max(Math.round(5_000 * 2 ** (attempt - 1) * (1 + jitter * 0.2)), retryAfterMs);
}

export function isSubmitResult(value: unknown): value is SubmitResult {
  return isSubmitResultShape(value) && (value.rank === null || value.rank <= BOARD_CAPACITY);
}

/** Shape and accepted/reason rules shared with Daily, whose personal ranks are not capped. */
export function isSubmitResultShape(value: unknown): value is SubmitResult {
  if (!validateSubmitResult(value)) return false;
  const result = value as SubmitResult;
  if (result.verification !== undefined) {
    return !result.accepted && result.rank === null && result.reason === undefined && result.code === undefined &&
      SCORE_VERIFICATION_ID.test(result.verification.id);
  }
  if (result.accepted) return result.reason === undefined && result.code === undefined;
  return result.rank === null && [
    'invalid', 'duplicate', 'ineligible', 'belowCutoff', 'notBetter', 'busy', 'tooManyRequests',
  ].includes(result.reason as string);
}

export function isLeaderboardScope(value: unknown): value is LeaderboardScope {
  return LEADERBOARD_SCOPES.some((scope) => scope === value);
}

export function isCountryCode(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z]{2}$/.test(value);
}

export function leaderboardId(gameMode: GameModeId, scope: LeaderboardScope): string {
  if (!leaderboardSupportsMode(scope, gameMode)) throw new Error('This game mode has no leaderboard');
  return `${gameMode}:${scope}`;
}

/** Line-goal modes are races, so they rank on time; the rest rank on score. */
function racesOnTime(gameMode: GameModeId): boolean {
  return createGameMode(gameMode).lineGoal !== null;
}

/** A race that never reached its line goal is not a result, however long it lasted. */
export function isEligible(gameMode: GameModeId, entry: ScoreClaim): boolean {
  if (!isRankedGameModeId(gameMode)) return false;
  const goal = createGameMode(gameMode).lineGoal;
  return goal === null ? entry.score > 0 : entry.lines >= goal;
}

/** Negative when `a` outranks `b`. A tie goes to whoever set it more recently. */
export function compareEntries(gameMode: GameModeId, a: ScoreEntry, b: ScoreEntry): number {
  if (racesOnTime(gameMode)) {
    if (a.elapsedTicks !== b.elapsedTicks) return a.elapsedTicks - b.elapsedTicks;
  } else if (a.score !== b.score) {
    return b.score - a.score;
  }
  return b.createdAt - a.createdAt;
}

export function rankEntries<Entry extends ScoreEntry>(
  gameMode: GameModeId,
  entries: readonly Entry[],
): (Entry & RankedEntry)[] {
  return [...entries]
    .sort((a, b) => compareEntries(gameMode, a, b))
    .map((entry, index) => ({ ...entry, rank: index + 1 }));
}

/** Whether a candidate deserves the slot the last-placed entry currently holds. */
export function qualifies(
  gameMode: GameModeId,
  candidate: ScoreEntry,
  cutoff: ScoreEntry | null,
): boolean {
  if (!isEligible(gameMode, candidate)) return false;
  if (!cutoff) return true;
  return compareEntries(gameMode, candidate, cutoff) <= 0;
}

/**
 * Whether a player's new run should replace their own row. Strict on the ranking key
 * alone, so an identical score does not churn the document for nothing.
 */
export function improvesOn(
  gameMode: GameModeId,
  candidate: ScoreClaim,
  existing: ScoreClaim,
): boolean {
  return racesOnTime(gameMode)
    ? candidate.elapsedTicks < existing.elapsedTicks
    : candidate.score > existing.score;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isCount(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}

function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function isFrame(value: unknown, totalTicks: number): value is MatchReplayFrame {
  if (!isRecord(value)) return false;
  if (!isCount(value.tick, totalTicks) || value.tick === 0) return false;
  if (!isText(value.playerId, 16)) return false;
  if (!Array.isArray(value.actions) || value.actions.length > MAX_INPUT_ACTIONS_PER_TICK) return false;
  return true;
}

/**
 * Nothing off the wire is believed until every field has been checked. The tick and
 * frame and aggregate input caps are enforced here, before anything reaches the simulator.
 */
export function isScoreSubmission(value: unknown): value is ScoreSubmission {
  if (!isRecord(value)) return false;
  // Preserve branch-specific forbidden keys before AJV removes variant fields.
  const original = { ...value };
  if (original.gameMode === 'architect' &&
    ['architect', 'blueprints', 'objectiveSeed', 'completedCount', 'baseReward'].some((key) => original[key] !== undefined)) return false;
  if (!validateScoreSubmission(value)) return false;
  const submission = original;
  if (!isSubmissionSettings(submission) || !isSubmissionMatch(submission)) return false;
  if (!isText(submission.playerId, MAX_PLAYER_ID_LENGTH) || !isText(submission.name, MAX_NICKNAME_LENGTH) ||
    !isRankedGameModeId(submission.gameMode) ||
    (submission.blockGeometry !== undefined && !isBlockGeometry(submission.blockGeometry))) return false;
  if (submission.rulesVersion !== scoreRulesVersionFor(
    submission.gameMode, submissionScope(submission), submission.blockGeometry ?? 'planar',
  )) return false;
  if (!isCount(submission.totalTicks, maxTicksFor(submission.gameMode)) || submission.totalTicks === 0) return false;
  const playerCount = submission.matchMode !== undefined && submission.matchMode !== 'solo' ? submission.playerCount as number : null;
  return isSubmissionReplay(submission.frames, submission.totalTicks, playerCount);
}

/** The board a submission's already validated match fields name. */
export function submissionScope(value: Record<string, unknown>): LeaderboardScope {
  switch (value.matchMode) {
    case 'coop': return value.extended === true ? 'coopWide' : 'coopStandard';
    case 'versus': return 'versus';
    case 'versusWar': return value.powers === true ? 'powers' : 'war';
    case 'teamWar': return 'teamWar';
    default: return 'solo';
  }
}

function isSubmissionSettings(value: Record<string, unknown>): boolean {
  return isCount(value.seed, 0x7fffffff) &&
    isCount(value.softDropMultiplier, MAX_SOFT_DROP_MULTIPLIER) &&
    value.softDropMultiplier >= MIN_SOFT_DROP_MULTIPLIER;
}

function isSubmissionMatch(value: Record<string, unknown>): boolean {
  if (['config', 'rules', 'clearDelayTicks', 'bots', 'replayTicks', 'dailyChallengeId', 'challengeId', 'maxDurationTicks', 'timeCapTicks', 'chillLevel',
    'cosmic', 'cosmicWarning', 'hazardSeed', 'hazardInterval', 'scoringPlayerId', 'scoringSeat', 'scope', 'source'].some((key) => value[key] !== undefined)) return false;
  switch (value.matchMode) {
    case 'coop':
    case 'versus':
    case 'versusWar':
    case 'teamWar':
      return isMultiplayerSubmission(value);
    case 'solo':
    case undefined:
      return value.playerCount === undefined && value.extended === undefined && value.playerOrder === undefined &&
        value.powers === undefined && value.war === undefined;
    default:
      return false;
  }
}

function isMultiplayerSubmission(value: Record<string, unknown>): boolean {
  if (!isCount(value.playerCount, MAX_ROOM_PLAYERS) || value.playerCount < 2) return false;
  if ('war' in value) return false;
  if (value.matchMode === 'coop') {
    if (typeof value.extended !== 'boolean' || 'powers' in value) return false;
  } else if (value.matchMode === 'versusWar') {
    if (typeof value.powers !== 'boolean' || 'extended' in value) return false;
  } else if ('extended' in value || 'powers' in value) return false;
  if (value.matchMode === 'teamWar' && (value.playerCount !== 4 || !isRankedGameModeId(value.gameMode) ||
    !leaderboardSupportsMode('teamWar', value.gameMode))) return false;
  if (!Array.isArray(value.playerOrder) || value.playerOrder.length !== value.playerCount) return false;
  if (new Set(value.playerOrder).size !== value.playerCount) return false;
  return value.playerOrder.every((seat) => isCount(seat, (value.playerCount as number) - 1));
}

function isSubmissionReplay(frames: unknown, totalTicks: number, playerCount: number | null): boolean {
  if (!Array.isArray(frames) || frames.length > MAX_REPLAY_FRAMES) return false;
  const playerIds = playerCount === null
    ? null
    : new Set(Array.from({ length: playerCount }, (_, index) => `p${index + 1}`));
  const budgets = new Map<string, TickInputBudget>();
  for (const frame of frames) {
    if (!isFrame(frame, totalTicks)) return false;
    if (playerIds !== null && !playerIds.has(frame.playerId)) return false;
    if (frame.actions.length === 0) continue;
    // Solo frame identities are ignored by the simulator, so they cannot buy extra input.
    const key = `${frame.tick}:${playerIds === null ? '' : frame.playerId}`;
    const budget = budgets.get(key) ?? new TickInputBudget();
    budgets.set(key, budget);
    if (!frame.actions.every((action) => budget.accept(action))) return false;
  }
  return true;
}
