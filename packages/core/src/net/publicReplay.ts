import { isBlockGeometry, type BlockGeometry, type RotationMode } from '../engine/types';
import { MAX_PLAYERS } from '../engine/constants';
import { localMatchConfig, type MatchReplay } from '../game';
import { isControlType } from './controls';
import { validateLeaderboardReplay } from '@neonfall/contract/validators';
import {
  isEligible, isLeaderboardScope, isRankedGameModeId, isScoreSource, isScoreSubmission, leaderboardMatchMode, leaderboardSupportsMode,
  geometryVersionOffset, rulesRevision, scoreRulesVersionFor,
  type LeaderboardPage, type LeaderboardScope, type RankedGameModeId,
} from './leaderboard';

/** Shared envelope version; each board adds its `rulesRevision` via `publicReplayVersionFor`. */
// 2: a new lowest row restarts the lock clock.
export const PUBLIC_REPLAY_VERSION = 2;
export const PUBLIC_REPLAY_MAX_BYTES = 4 * 1024 * 1024 + 128 * 1024;

export function publicReplayVersionFor(
  gameMode: RankedGameModeId,
  scope: LeaderboardScope,
  blockGeometry: BlockGeometry = 'planar',
): number {
  return PUBLIC_REPLAY_VERSION + rulesRevision(gameMode, scope) + geometryVersionOffset(blockGeometry);
}

export interface ReplayPlayerSettings {
  rotationMode: RotationMode;
  softDropMultiplier: number;
}

export interface LeaderboardReplayRecording {
  /** `publicReplayVersionFor` the recording's board. */
  version: number;
  gameMode: RankedGameModeId;
  scope: LeaderboardScope;
  blockGeometry?: BlockGeometry;
  seed: number;
  extended: boolean;
  playerOrder: number[];
  players: ReplayPlayerSettings[];
  frames: MatchReplay['frames'];
  totalTicks: number;
}

export interface LeaderboardReplay extends LeaderboardReplayRecording {
  replayId: string;
  entry: LeaderboardPage['entries'][number];
}

export function isReplayId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

export function isLeaderboardReplayRecording(value: unknown): value is LeaderboardReplayRecording {
  if (!validateRecordingShape(value)) return false;
  const recording = value as unknown as Record<string, unknown>;
  if (!isRankedGameModeId(recording.gameMode) || !isLeaderboardScope(recording.scope) || !leaderboardSupportsMode(recording.scope, recording.gameMode) ||
    (recording.blockGeometry !== undefined && !isBlockGeometry(recording.blockGeometry)) ||
    recording.version !== publicReplayVersionFor(recording.gameMode, recording.scope, recording.blockGeometry ?? 'planar') ||
    recording.extended !== (recording.scope === 'coopWide') ||
    !Array.isArray(recording.players) || recording.players.length < 1 || recording.players.length > MAX_PLAYERS ||
    !Array.isArray(recording.playerOrder) || recording.playerOrder.length !== recording.players.length) return false;
  if (recording.scope === 'solo' && (recording.players.length !== 1 || recording.playerOrder[0] !== 0)) return false;
  const matchMode = leaderboardMatchMode(recording.scope);
  const blockGeometry = recording.blockGeometry ?? 'planar';
  const rulesVersion = scoreRulesVersionFor(recording.gameMode, recording.scope, blockGeometry);
  const match = matchMode === 'solo' ? {} : {
    matchMode, playerCount: recording.players.length, playerOrder: recording.playerOrder,
    ...(matchMode === 'coop' ? { extended: recording.extended } : {}),
    ...(matchMode === 'versusWar' ? { powers: recording.scope === 'powers' } : {}),
  };
  for (const player of recording.players) {
    if (!isScoreSubmission({
      rulesVersion, blockGeometry,
      ...match, ...(player as ReplayPlayerSettings), playerId: 'replay', name: 'Replay', gameMode: recording.gameMode, seed: recording.seed,
      frames: [], totalTicks: recording.totalTicks, claim: { score: 0, lines: 0, elapsedTicks: 0 },
    })) return false;
  }
  if (!isScoreSubmission({
    rulesVersion, blockGeometry,
    ...match, ...(recording.players[0] as ReplayPlayerSettings), playerId: 'replay', name: 'Replay', gameMode: recording.gameMode, seed: recording.seed,
    frames: recording.frames, totalTicks: recording.totalTicks, claim: { score: 0, lines: 0, elapsedTicks: 0 },
  })) return false;
  let previousTick = 0;
  for (const frame of recording.frames as MatchReplay['frames']) {
    if (frame.actions.length === 0 || frame.tick < previousTick ||
      (recording.scope === 'solo' && frame.playerId !== 'p1')) return false;
    previousTick = frame.tick;
  }
  return true;
}

export function leaderboardMatchReplay(recording: LeaderboardReplayRecording): MatchReplay {
  if (!isLeaderboardReplayRecording(recording) && !isLeaderboardReplay(recording)) throw new Error('Unsupported leaderboard replay');
  const config = localMatchConfig({
    matchMode: leaderboardMatchMode(recording.scope), gameMode: recording.gameMode, seed: recording.seed,
    ...(recording.blockGeometry === 'projected3d' ? { blockGeometry: recording.blockGeometry } : {}),
    playerCount: recording.players.length, playerOrder: recording.playerOrder, extended: recording.extended,
    powers: recording.scope === 'powers',
  });
  for (const board of config.boards) for (const player of board.players) {
    player.local = false;
    player.config = { ...recording.players[player.seat] };
  }
  return { version: 1, config, frames: recording.frames, totalTicks: recording.totalTicks };
}

export function isLeaderboardReplay(value: unknown): value is LeaderboardReplay {
  if (!validateLeaderboardReplay(value)) return false;
  const replay = value as unknown as Record<string, unknown>;
  const { replayId, entry, ...recording } = replay;
  if (!isReplayId(replayId) || !isLeaderboardReplayRecording(recording) || !isRecord(entry)) return false;
  return entry.rank === 1 && entry.isMine === false && entry.replayId === replayId &&
    entry.blockGeometry === (recording.blockGeometry ?? 'planar') &&
    entry.playerCount === recording.players.length && typeof entry.name === 'string' && entry.name.length > 0 && entry.name.length <= 20 &&
    typeof entry.country === 'string' && /^[A-Z]{2}$/.test(entry.country) &&
    isControlType(entry.controlType) &&
    isScoreSource(entry.source) &&
    ['score', 'lines', 'level', 'elapsedTicks', 'piecesPlaced', 'createdAt'].every((field) =>
      typeof entry[field] === 'number' && Number.isSafeInteger(entry[field]) && entry[field] >= 0) &&
    (entry.createdAt as number) <= 8_640_000_000_000_000 &&
    (entry.elapsedTicks as number) <= recording.totalTicks &&
    isEligible(recording.gameMode, entry as unknown as LeaderboardReplay['entry']);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRecordingShape(value: unknown): boolean {
  if (!isRecord(value)) return false;
  // Reuse the generated public-replay validator for its recording fields.
  const record = value as Record<string, unknown>;
  const hadReplayId = Object.prototype.hasOwnProperty.call(record, 'replayId');
  const replayId = record.replayId;
  const hadEntry = Object.prototype.hasOwnProperty.call(record, 'entry');
  const entry = record.entry;
  record.replayId = '00000000-0000-4000-8000-000000000001';
  record.entry = {
    rank: 1, isMine: false, playerCount: Array.isArray(record.players) ? record.players.length : 1,
    controlType: 'unknown', blockGeometry: record.blockGeometry ?? 'planar', name: 'Replay', country: 'XX', source: 'local', score: 0, lines: 0,
    level: 0, elapsedTicks: 0, piecesPlaced: 0, createdAt: 0,
  };
  const valid = validateLeaderboardReplay(value);
  if (hadReplayId) record.replayId = replayId;
  else delete record.replayId;
  if (hadEntry) record.entry = entry;
  else delete record.entry;
  return valid && !hadReplayId && !hadEntry;
}