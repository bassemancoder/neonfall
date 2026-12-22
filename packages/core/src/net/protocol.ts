import type { InputAction } from '../engine/actions';
import type { RemoteBotPlan } from '../bot/remote';
import { MAX_PLAYERS } from '../engine/constants';
import type { BotDifficulty, BotSpec } from '../engine/bots';
import type { GameModeId } from '../engine/modes';
import { isRoomGameMode } from '../engine/modes/capabilities';
import type { BlockGeometry, PlayerId, RotationMode } from '../engine/types';
import type { BoardEvents, MatchConfig, MatchMode, MatchSnapshot } from '../game';
import type { LeaderboardScope, ScoreSubmissionStatus } from './leaderboard';
import type { ControlType } from './controls';
import type { TacticsMove, TacticsRoomSettings, TacticsRoundState } from './tactics';
import type { RoomTournament } from './tournament';
import type { SnapshotDelta } from './snapshotDelta';
import { validateClientLobbyFeedback, validateServerStarted } from '@neonfall/contract/validators';

export const NETWORK_PROTOCOL_VERSION = 46;
/** 36 moved room sockets to raw-deflate binary frames: an older page sends and reads only JSON text. */
export const NETWORK_PROTOCOL_CUTOVER_VERSION = 36;
/** N-1 compatibility resumes above the explicit wire-format cutover floor. */
export const MIN_NETWORK_PROTOCOL_VERSION = 45;
/** Members joined at this protocol or later receive snapshot deltas; older ones keep full snapshots. */
export const SNAPSHOT_DELTA_PROTOCOL = 37;
/** Guests joining at this protocol or later must use the gamer tag format; remove the exemption once MIN reaches it. */
export const GUEST_GAMER_TAG_PROTOCOL = 31;
/** Guests joining at this protocol or later must use a dealt Anon-##### tag; remove the older rule once MIN reaches it. */
export const ANON_GUEST_PROTOCOL = 41;
/** Projected 3D geometry and Tilt entered the wire contract here; rooms using them need at least this protocol. */
export const BLOCK_GEOMETRY_PROTOCOL = 32;
/** Tactics moved to a shallow 10-row well here; an older page decodes only the 20-row one, so Tactics rooms need this. */
export const TACTICS_SHALLOW_PIT_PROTOCOL = 41;
/** Tactics burns settle blocks by the cascade rule here; an older page previews and replays the old falls. */
export const TACTICS_CASCADE_PROTOCOL = 44;
/** Tactics turns can blow here; an older page cannot preview, animate or replay a blow. */
export const TACTICS_BLOW_PROTOCOL = 45;
export const PLAYER_ABSENCE_MS = 5_000;
/** How long a lobby waits for a host whose connection dropped (for example while sharing from another app). */
export const LOBBY_HOST_GRACE_MS = 60_000;

export function isSupportedProtocolVersion(
  version: unknown,
  min: number = MIN_NETWORK_PROTOCOL_VERSION,
  max: number = NETWORK_PROTOCOL_VERSION,
): version is number {
  return Number.isInteger(version) && (version as number) >= min && (version as number) <= max;
}

export function allowsSubstituteBots(matchMode: MatchMode): boolean {
  return matchMode === 'coop' || matchMode === 'teamWar';
}
export const MAX_ROOM_PLAYERS = MAX_PLAYERS;
export const MAX_ROOMS_PER_SHARD = 256;
export const MAX_ROOM_SPECTATORS = 5;
export const MAX_NICKNAME_LENGTH = 20;

export const LOBBY_FEEDBACK_PRESETS = [
  'hi', 'oneMoment', 'letsGo', 'goodGame', 'playAgain', 'thanks', 'goodLuck', 'lastGame', 'niceOne',
] as const;
export type LobbyFeedbackPreset = (typeof LOBBY_FEEDBACK_PRESETS)[number];
export const LOBBY_FEEDBACK_COOLDOWN_MS = 3_000;
export const LOBBY_FEEDBACK_DURATION_MS = 10_000;

export function isLobbyFeedbackPreset(value: unknown): value is LobbyFeedbackPreset {
  return validateClientLobbyFeedback({ type: 'lobbyFeedback', preset: value, lobbyRevision: 0 });
}

export interface LobbyFeedback {
  playerId: PlayerId;
  preset: LobbyFeedbackPreset;
  lobbyRevision: number;
}

export interface RoomPlayer {
  id: PlayerId;
  name: string;
  /** Present only when the name is a signed-in account's gamer tag. */
  verified?: boolean;
  ready: boolean;
  /** False while a socket is dropped; the player keeps their seat and their board. */
  connected: boolean;
  host: boolean;
  /** Watching rather than playing: no seat, no board, no input. */
  spectator: boolean;
  /** Set when the seat is played by the shard itself rather than by a person. */
  bot?: BotSpec;
  substituteBot?: BotSpec;
  botAssisted?: boolean;
  /** Round trip time in milliseconds, or null before the first exchange. */
  ping: number | null;
}

export interface RoomSettings {
  matchMode: MatchMode;
  gameMode: GameModeId;
  blockGeometry?: BlockGeometry;
  playerLimit?: number;
  chillLevel?: number;
  /** Co-op on the double-width board. */
  extended: boolean;
  /** Charged pieces, offered only alongside versus war. */
  powers: boolean;
  teamOrder?: number[];
  /** Makes this a turn-based Tactics room; the real-time fields above are then ignored. */
  tactics?: TacticsRoomSettings;
}

export type RoomPhase = 'lobby' | 'playing' | 'results';
export type RoomVisibility = 'private' | 'public';
export type RoomJoinRole = 'player' | 'spectator';

export function isRoomPlayerLimit(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 2 && (value as number) <= MAX_ROOM_PLAYERS;
}

export function roomPlayerCapacity(settings: Pick<RoomSettings, 'matchMode' | 'tactics' | 'playerLimit'>): number {
  return !settings.tactics && settings.matchMode === 'teamWar' ? 4 : settings.playerLimit ?? MAX_ROOM_PLAYERS;
}

export type RoomLeaderboardEligibility =
  | { state: 'eligible'; scope: LeaderboardScope; recipientId: PlayerId }
  | { state: 'unranked'; reason: 'configuration' | 'hostAccount' | 'substitute' };

export function parseRoomLeaderboardEligibility(value: unknown): RoomLeaderboardEligibility | undefined {
  // Eligibility is nested in started messages and has no standalone generated validator.
  const message = {
    type: 'started',
    config: {
      matchId: 'contract-validation', matchMode: 'solo', gameMode: 'marathon', seed: 1,
      boards: [{ boardId: 'b1', players: [{ id: 'p1', name: 'Player', local: false, seat: 0, config: { softDropMultiplier: 20 } }] }],
    },
    snapshotHz: 20,
    leaderboardEligibility: value,
  };
  if (!validateServerStarted(message)) return undefined;
  value = message.leaderboardEligibility;
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  if (candidate.state === 'eligible' &&
    typeof candidate.recipientId === 'string' && (/^s[1-9]\d{0,9}$/.test(candidate.recipientId) ||
      (/^p[1-9]\d*$/.test(candidate.recipientId) && Number(candidate.recipientId.slice(1)) <= MAX_ROOM_PLAYERS))) {
    return { state: 'eligible', scope: candidate.scope as LeaderboardScope, recipientId: candidate.recipientId };
  }
  if (candidate.state === 'unranked') {
    return { state: 'unranked', reason: candidate.reason as 'configuration' | 'hostAccount' | 'substitute' };
  }
  return undefined;
}

export interface PublicRoomSummary extends RoomSettings {
  code: string;
  name: string;
  phase: RoomPhase;
  playerCount: number;
  spectatorCount: number;
  maxPlayers: number;
  maxSpectators: number;
}

export interface PublicRoomPage {
  shard: number;
  protocolVersion: number;
  minProtocolVersion: number;
  rooms: PublicRoomSummary[];
}

export interface RoomState extends RoomSettings {
  code: string;
  visibility: RoomVisibility;
  name: string | null;
  players: RoomPlayer[];
  started: boolean;
  phase: RoomPhase;
  /** Active or completed round, cleared when the room returns to the lobby. */
  roundId: string | null;
  /** Changes when configuration, roster or round transitions invalidate readiness. */
  lobbyRevision: number;
  maxPlayers: number;
  maxSpectators: number;
  botAssisted?: boolean;
  maintenance?: boolean;
  leaderboardEligibility?: RoomLeaderboardEligibility;
  tournament?: RoomTournament;
}

export type RoomErrorCode =
  | 'roomNotFound'
  | 'roomFull'
  | 'spectatorsFull'
  | 'roomStarted'
  | 'notHost'
  | 'badNickname'
  | 'badRequest'
  | 'wrongShard'
  | 'tooManyRequests'
  | 'notReady'
  | 'staleRound'
  | 'versionMismatch'
  | 'authenticationRequired'
  | 'authenticationUnavailable'
  | 'resumeUnavailable'
  | 'membershipReplaced'
  | 'kicked';

export type ClientMessage =
  | {
      type: 'join';
      protocolVersion: number;
      code: string;
      nickname: string;
      role?: RoomJoinRole;
      resumeToken?: string;
      resumeMatchId?: string;
      resumeGeneration?: number;
      rejoin?: boolean;
      rotationMode?: RotationMode;
      /** Ties a leaderboard row to a device. Country comes from the socket, not from here. */
      clientId?: string;
      accountSessionId?: string;
    }
  | { type: 'configure'; settings: RoomSettings; lobbyRevision: number }
  | { type: 'ready'; ready: boolean; lobbyRevision: number }
  | { type: 'lobbyFeedback'; preset: LobbyFeedbackPreset; lobbyRevision: number }
  | { type: 'spectate'; playerId: PlayerId; spectator: boolean; lobbyRevision: number }
  | { type: 'addBot'; difficulty: BotDifficulty; lobbyRevision: number }
  | { type: 'removeBot'; playerId: PlayerId; lobbyRevision: number }
  | { type: 'kick'; playerId: PlayerId; lobbyRevision: number }
  | { type: 'start'; lobbyRevision: number; accountSessionId?: string }
  | { type: 'returnToLobby'; matchId: string }
  | { type: 'input'; matchId: string; actions: InputAction[]; controlTypes?: ControlType[] }
  | { type: 'tacticsTurn'; matchId: string; move: TacticsMove }
  | { type: 'tacticsDraft'; matchId: string; move: TacticsMove }
  | { type: 'pong'; id: number }
  | { type: 'leave' }
  /** This connection can (or no longer can) run the room's CPU seats. */
  | { type: 'botRunner'; available: boolean }
  /** The bot runner's placement for an assigned real-time CPU seat. */
  | { type: 'botPlan'; matchId: string; playerId: PlayerId; plan: RemoteBotPlan }
  /** The bot runner's turn for the Tactics CPU seat whose turn it is. */
  | { type: 'botTacticsTurn'; matchId: string; playerId: PlayerId; move: TacticsMove };

export interface BotSeatAssignment {
  playerId: PlayerId;
  difficulty: BotDifficulty;
}

export type ServerMessage =
  | {
      type: 'joined'; protocolVersion: number; serverProtocolVersion: number; minProtocolVersion: number;
      playerId: PlayerId; resumeToken: string; resumeGeneration?: number; room: RoomState;
    }
  | { type: 'room'; room: RoomState }
  | ({ type: 'lobbyFeedback' } & LobbyFeedback)
  | { type: 'started'; config: MatchConfig; snapshotHz: number; leaderboardEligibility?: RoomLeaderboardEligibility }
  | { type: 'snapshot'; snapshot: MatchSnapshot; events: BoardEvents[] }
  | { type: 'snapshotDelta'; delta: SnapshotDelta; events: BoardEvents[] }
  | { type: 'tacticsState'; state: TacticsRoundState }
  | { type: 'tacticsDraft'; matchId: string; move: TacticsMove }
  | { type: 'ping'; id: number }
  | { type: 'ended'; matchId: string }
  | { type: 'scoreStatus'; matchId: string; status: ScoreSubmissionStatus }
  | { type: 'error'; code: RoomErrorCode; message: string }
  /** Sent only to the bot runner: the round's CPU seats it plans for, or none to release it. */
  | { type: 'botAssignment'; matchId: string; seats: BotSeatAssignment[] };

export function canStartRoomRound(room: RoomState): boolean {
  if (room.maintenance || room.phase !== 'lobby' || !isRoomGameMode(room.gameMode)) return false;
  const connectedHumans = room.players.filter((player) => !player.bot && player.connected).length;
  if (connectedHumans < 2) return false;
  const players = room.players.filter((player) =>
    !player.spectator && (player.connected || player.bot !== undefined),
  );
  if (players.length < 1 || players.length > roomPlayerCapacity(room)) return false;
  if (room.tactics && players.length < 2) return false;
  if (room.matchMode === 'teamWar' && players.length !== 4) return false;
  const humanPresent = room.matchMode === 'teamWar'
    ? room.players.some((player) => !player.bot && player.connected)
    : players.some((player) => !player.bot);
  return humanPresent &&
    players.every((player) => player.bot !== undefined || player.ready);
}

/** How often the server measures each connection's round trip. */
export const PING_INTERVAL_MS = 1000;

/**
 * Snapshots are broadcast well below the 60Hz simulation rate; the client interpolates
 * across the gap, so this is the interval its motion smoothing must use.
 */
export const SNAPSHOT_HZ = 20;
export const SNAPSHOT_EVERY_TICKS = 3;
