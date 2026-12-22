import { randomUUID } from 'node:crypto';
import type { InputAction } from '@neonfall/core/engine/actions';
import type { BotSpec } from '@neonfall/core/engine/bots';
import { DEFAULT_CHILL_LEVEL, isChillLevel } from '@neonfall/core/engine/modes';
import { isRoomGameMode } from '@neonfall/core/engine/modes/capabilities';
import {
  DEFAULT_GAME_CONFIG, isBlockGeometry, type PlayerId, type RotationMode,
} from '@neonfall/core/engine/types';
import {
  localMatchConfig,
  localPlayerId,
  MATCH_MODES,
  supportsMatchGameMode,
  type BoardEvents,
  type MatchConfig,
  type MatchReplay,
  type MatchSnapshot,
} from '@neonfall/core/game';
import type { MatchHost } from '@neonfall/core/host';
import {
  canStartRoomRound,
  isLobbyFeedbackPreset,
  LOBBY_FEEDBACK_COOLDOWN_MS,
  LOBBY_HOST_GRACE_MS,
  roomPlayerCapacity,
  MAX_ROOM_PLAYERS,
  MAX_ROOM_SPECTATORS,
  NETWORK_PROTOCOL_VERSION,
  MAX_NICKNAME_LENGTH,
  PLAYER_ABSENCE_MS,
  TOURNAMENT_BEST_OF,
  TOURNAMENT_PREVIEW_PIECES,
  TOURNAMENT_MAX_SPECTATORS,
  ACCOUNT_OWNER_PREFIX,
  isAccountMarker,
  isAccountName,
  isAccountOwnerId,
  isCountryCode,
  isGuestPlayerId,
  uniqueNickname,
  isValidNickname,
  type ControlType,
  type LobbyFeedbackPreset,
  type PublicRoomSummary,
  type RoomErrorCode,
  type RoomLeaderboardEligibility,
  type RoomPhase,
  type RoomSettings,
  type RoomState,
  type RoomVisibility,
  type ServerMessage,
} from '@neonfall/core/net';
import {
  BLOCK_GEOMETRY_PROTOCOL, isRoomPlayerLimit, MIN_NETWORK_PROTOCOL_VERSION, SNAPSHOT_DELTA_PROTOCOL,
  TACTICS_BLOW_PROTOCOL, TACTICS_CASCADE_PROTOCOL, TACTICS_SHALLOW_PIT_PROTOCOL,
} from '@neonfall/core/net/protocol';
import { diffSnapshot, SNAPSHOT_KEYFRAME_EVERY } from '@neonfall/core/net/snapshotDelta';
import { encodeServerMessage, type SendServerMessage } from '../net/transport';
import { tacticsPiecesFor } from '@neonfall/core/engine/tactics';
import { isTacticsLength, type BotSeatAssignment, type TacticsMove } from '@neonfall/core/net';
import type { RemoteBotPlan } from '@neonfall/core/bot';
import { TacticsRound, type TacticsRoundCheckpoint } from './TacticsRound';
import { downgradeServerMessage, type ServerMessageDowngrade } from '../net/downgrade';
import { logGameFinished, matchTypeOf, playerTags, RoundWire } from '../telemetry';
import { measureBlocking } from '../blocking';
import {
  RoomRound,
  roomLeaderboardEligibility,
  scoreOwnerFor,
  type CompletedRoomRound,
  type RoomMember,
  type RoomRoundCheckpoint,
} from './RoomRound';

export type { CompletedRoomRound, RoomMember, RoundParticipant } from './RoomRound';

export interface RoomDeps {
  code: string;
  playerLimit?: number;
  visibility?: RoomVisibility;
  name?: string;
  randomInt: (bound: number) => number;
  token: () => string;
  now: () => number;
  networkProtocolVersion?: number;
  minNetworkProtocolVersion?: number;
  downgradeServerMessage?: ServerMessageDowngrade;
  maintenance?: () => boolean;
  onClosed?: (reason: 'hostLeft' | 'abandoned' | 'tournamentEnded' | 'partyEnded') => void;
  tournament?: RoomTournamentPolicy;
  party?: RoomPartyPolicy;
}

/** A seat in a party game: a party member claimed by identity, or a CPU filling the game. */
export type RoomPartySeat =
  | { kind: 'human'; name: string; identity: string; account?: { accountSessionId: string; profileAccount?: string; leaderboardName: string } }
  | { kind: 'cpu'; bot: BotSpec };

/** A room the party coordinator owns: fixed seats claimed by identity, no host, party members watch. */
export interface RoomPartyPolicy {
  partyCode: string;
  settings: RoomSettings;
  seats: readonly RoomPartySeat[];
  spectators: number;
  /** The party's live list of removed identities: they can neither claim a seat nor watch. */
  blocked?: ReadonlySet<string>;
}

/** A room the tournament coordinator owns: two fixed accounts, no host, and watchers only in late rounds. */
export interface RoomTournamentPolicy {
  tournamentId: string;
  matchId: string;
  round: number;
  rounds: number;
  watchable: boolean;
  /** Private account owner ids in seat order; never sent to clients. */
  owners: readonly [string, string];
  gameTicks: number;
  /** Records every game's inputs so the finished match can be replayed publicly. */
  record?: boolean;
}

export interface RoomTournamentProgress {
  wins: [number, number];
  games: number;
  finished: boolean;
  nextGameAt?: number;
  /** The current game's countdown end; the clock and input wait until then. */
  gameStartsAt?: number;
}

export type TournamentAdmission =
  | { kind: 'resume'; member: RoomMember }
  | { kind: 'player' }
  | { kind: 'spectator' }
  | { kind: 'reject'; code: RoomErrorCode; message: string };

export interface RoomMemberCheckpoint extends Omit<RoomMember, 'send' | 'closeConnection'> {
  wasConnected: boolean;
  heartbeatRemainingMs: number;
  rejoinRemainingMs: number | null;
  feedbackRemainingMs: number;
}

export interface RoomCheckpoint {
  version: 1;
  code: string;
  visibility: RoomVisibility;
  name: string | null;
  settings: RoomSettings;
  phase: RoomPhase;
  revision: number;
  hasAdmittedHuman: boolean;
  spectatorCounter: number;
  lastFreeplaySeed: number | null;
  lastActivityAgeMs: number;
  members: RoomMemberCheckpoint[];
  blockedIdentities: string[];
  blockedTokens: string[];
  roundHostId: string | null;
  round: RoomRoundCheckpoint | null;
  tacticsRound: TacticsRoundCheckpoint | null;
}

export interface RoomResumeProof {
  resumeToken?: string;
  resumeMatchId?: string;
  resumeGeneration?: number;
  rejoin?: boolean;
  role?: 'player' | 'spectator';
}

export const ROOM_HANDOFF_RETURN_BARRIER_MS = 5000;

const DEFAULT_SETTINGS: RoomSettings = {
  matchMode: 'versus',
  gameMode: 'marathon',
  extended: false,
  powers: false,
};

const MAX_ROOM_KICKS = 256;
const REJOIN_WINDOW_MS = 10 * 60_000;
const PROFILE_ACCOUNT = /^[A-Za-z0-9_-]{22}$/;
const FORBIDDEN_ROOM_SETTING_KEYS = [
  'seed', 'dailyChallengeId', 'maxDurationTicks', 'softDropMultiplier', 'clearDelayTicks', 'bots', 'rotationMode',
  'visibility', 'name', 'code',
  'architect', 'objectiveSeed', 'cosmic', 'hazardSeed', 'hazardInterval',
] as const;

/** Projected geometry and Tilt entered the wire contract in protocol 32; never demand more than that capability needs. */
function geometryMinimumProtocol(settings: RoomSettings): number {
  return settings.blockGeometry === 'projected3d'
    ? Math.max(BLOCK_GEOMETRY_PROTOCOL, MIN_NETWORK_PROTOCOL_VERSION) : MIN_NETWORK_PROTOCOL_VERSION;
}

/** New admissions and new rounds; Tactics rooms also need a page with the current burn falls and blows. */
export function roomMinimumProtocol(settings: RoomSettings): number {
  const geometry = geometryMinimumProtocol(settings);
  return settings.tactics
    ? Math.max(TACTICS_SHALLOW_PIT_PROTOCOL, TACTICS_CASCADE_PROTOCOL, TACTICS_BLOW_PROTOCOL, geometry) : geometry;
}

/**
 * Members a restored room or a resumed seat may keep. A member admitted before the shallow pit keeps
 * its seat (its round keeps the board it started on), but no new Tactics round starts until it refreshes.
 */
export function retainedMemberMinimumProtocol(settings: RoomSettings): number {
  return geometryMinimumProtocol(settings);
}

export function hasForbiddenRoomSettings(value: unknown): boolean {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const settings = value as Record<string, unknown>;
    if (FORBIDDEN_ROOM_SETTING_KEYS.some((key) => key in settings)) return true;
    const tactics = settings.tactics;
    return typeof tactics === 'object' && tactics !== null && !Array.isArray(tactics) &&
      FORBIDDEN_ROOM_SETTING_KEYS.some((key) => key in tactics);
  } catch {
    return true;
  }
}

/** Only these fields may enter room state. */
export function parseRoomSettings(value: unknown): RoomSettings | null {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const settings = value as Record<string, unknown>;
    if (hasForbiddenRoomSettings(settings)) return null;
    if (settings.playerLimit !== undefined && !isRoomPlayerLimit(settings.playerLimit)) return null;
    const capacity = settings.playerLimit === undefined ? {} : { playerLimit: settings.playerLimit as number };
    const blockGeometry = settings.blockGeometry ?? 'planar';
    if (!isBlockGeometry(blockGeometry)) return null;
    if (settings.tactics !== undefined) {
      const tactics = settings.tactics as Record<string, unknown> | null;
      if (typeof tactics !== 'object' || tactics === null || Array.isArray(tactics) || !isTacticsLength(tactics.length)) return null;
      if (tactics.advanced !== undefined && typeof tactics.advanced !== 'boolean') return null;
      // The real-time fields are placeholders in a Tactics room and never reach a match.
      return {
        ...DEFAULT_SETTINGS, ...capacity,
        ...(blockGeometry === 'projected3d' ? { blockGeometry } : {}),
        tactics: { length: tactics.length, ...(tactics.advanced === true ? { advanced: true } : {}) },
      };
    }
    if (!MATCH_MODES.some((mode) => mode === settings.matchMode) ||
      !isRoomGameMode(settings.gameMode) ||
      typeof settings.extended !== 'boolean' || typeof settings.powers !== 'boolean') return null;
    const chillLevel = settings.chillLevel === undefined ? DEFAULT_CHILL_LEVEL : settings.chillLevel;
    if (settings.gameMode === 'chill' ? !isChillLevel(chillLevel) : settings.chillLevel !== undefined) return null;
    const teamWar = settings.matchMode === 'teamWar';
    if (teamWar && (capacity.playerLimit ?? MAX_ROOM_PLAYERS) < 4) return null;
    if (teamWar && (!supportsMatchGameMode('teamWar', settings.gameMode) || settings.extended || settings.powers)) return null;
    const order = settings.teamOrder;
    if (order !== undefined && (!teamWar || !Array.isArray(order) || order.length !== 4 ||
      order.some((seat) => !Number.isInteger(seat) || seat < 0 || seat > 3) || new Set(order).size !== 4)) return null;
    return {
      matchMode: settings.matchMode as RoomSettings['matchMode'],
      ...capacity,
      gameMode: settings.gameMode,
      ...(blockGeometry === 'projected3d' ? { blockGeometry } : {}),
      ...(settings.gameMode === 'chill' ? { chillLevel: chillLevel as number } : {}),
      extended: settings.extended,
      powers: settings.powers,
      ...(teamWar ? { teamOrder: [...(order as number[] | undefined ?? [0, 1, 2, 3])] } : {}),
    };
  } catch {
    return null;
  }
}

/** Free-play seeds are private, even when a watcher arrives after the final tick. */
export function withoutSeed(config: MatchConfig): MatchConfig {
  return { ...config, seed: 0 };
}

export class Room {
  readonly code: string;
  readonly visibility: RoomVisibility;
  readonly name: string | null;

  private readonly deps: RoomDeps;
  private readonly members: RoomMember[] = [];
  private readonly blockedIdentities = new Set<string>();
  private readonly blockedTokens = new Set<string>();
  private readonly feedbackCooldowns = new WeakMap<RoomMember, number>();
  private settings: RoomSettings = { ...DEFAULT_SETTINGS };
  private round: RoomRound | null = null;
  private tacticsRound: TacticsRound | null = null;
  /** The last live snapshot broadcast, which the next delta is computed from. */
  private snapshotBase: MatchSnapshot | null = null;
  private deltasSinceFull = 0;
  private wire = new RoundWire();
  private currentPhase: RoomPhase = 'lobby';
  private revision = 0;
  private disposed = false;
  private hasAdmittedHuman = false;
  private spectatorCounter = 0;
  private lastFreeplaySeed: number | null = null;
  private readonly heartbeatAt = new WeakMap<RoomMember, number>();
  private readonly rejoinUntil = new WeakMap<RoomMember, number>();
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private deadlineAt = Infinity;
  /** The member who started the current round; they reclaim host whenever they return before the lobby. */
  private roundHost: RoomMember | null = null;
  /** A lobby host whose connection dropped; the room waits for them instead of closing. */
  private awayHost: RoomMember | null = null;
  /** The browser currently planning CPU seats, with the socket and round it was assigned on. */
  private botRunnerMember: RoomMember | null = null;
  private botRunnerSend: SendServerMessage | null = null;
  private botRunnerMatchId: string | null = null;
  private botAssignmentKey = '';
  private handoffState: 'active' | 'frozen' | 'restored' | 'retired' = 'active';
  private handoffFrozenAt: number | null = null;
  private handoffRoundResumeOnly = false;
  private handoffAwaitingMembers = new Set<string>();
  private handoffBarrierTimer: ReturnType<typeof setTimeout> | null = null;
  private handoffBarrierStarted = false;
  private restoredRejoinRemaining = new Map<RoomMember, number>();
  private restoredHeartbeatDeadlines = new Map<RoomMember, number>();
  private readonly tournament: RoomTournamentPolicy | null;
  private tournamentProgress: RoomTournamentProgress = { wins: [0, 0], games: 0, finished: false };
  private readonly party: RoomPartyPolicy | null;

  lastActivityAt: number;

  constructor(deps: RoomDeps) {
    this.deps = deps;
    this.code = deps.code;
    this.visibility = deps.tournament || deps.party ? 'private' : deps.visibility ?? 'private';
    this.name = this.visibility === 'public' ? deps.name ?? 'Neon Arcade' : null;
    this.lastActivityAt = deps.now();
    this.tournament = deps.tournament ? { ...deps.tournament, owners: [...deps.tournament.owners] } : null;
    this.party = deps.party ? { ...deps.party, seats: deps.party.seats.map((seat) => ({ ...seat })) } : null;
    if (deps.playerLimit !== undefined) {
      if (!isRoomPlayerLimit(deps.playerLimit)) throw new Error('Invalid room player limit.');
      this.settings.playerLimit = deps.playerLimit;
    }
    if (this.tournament) this.settings = { matchMode: 'versusWar', gameMode: 'marathon', extended: false, powers: false };
    if (this.party) this.seedPartySeats(this.party);
  }

  /** Every seat exists before anyone arrives, so an absent member still has a seat a CPU can cover. */
  private seedPartySeats(party: RoomPartyPolicy): void {
    const settings = parseRoomSettings(party.settings);
    if (!settings || party.seats.length < 2 || party.seats.length > MAX_ROOM_PLAYERS) throw new Error('Invalid party room.');
    this.settings = settings;
    party.seats.forEach((seat, index) => {
      const base = {
        id: localPlayerId(index), ready: seat.kind === 'cpu', connected: seat.kind === 'cpu', host: false, spectator: false,
        ping: null, resumeToken: this.deps.token(), send: null, rotationMode: 'srs' as RotationMode,
        protocolVersion: this.deps.networkProtocolVersion ?? NETWORK_PROTOCOL_VERSION,
      };
      if (seat.kind === 'cpu') {
        this.members.push({ ...base, name: uniqueNickname('CPU', this.members.map((member) => member.name)), bot: { ...seat.bot } });
        return;
      }
      this.members.push({
        ...base,
        name: uniqueNickname(seat.name, this.members.map((member) => member.name)),
        clientId: seat.identity,
        ...(seat.account ? {
          accountSessionId: seat.account.accountSessionId,
          leaderboardName: seat.account.leaderboardName,
          ...(seat.account.profileAccount ? { profileAccount: seat.account.profileAccount } : {}),
        } : {}),
      });
    });
    this.hasAdmittedHuman = true;
  }

  freezeForHandoff(frozenAt = this.deps.now()): RoomCheckpoint {
    if (this.handoffState !== 'active' || this.disposed) throw new Error('Room is not available for handoff.');
    if (this.tournament) throw new Error('Tournament rooms cannot be handed over.');
    if (this.party) throw new Error('Party rooms close before a handover.');
    this.handoffState = 'frozen';
    this.handoffFrozenAt = frozenAt;
    if (this.deadlineTimer !== null) clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
    this.deadlineAt = Infinity;
    try {
      return {
        version: 1,
        code: this.code,
        visibility: this.visibility,
        name: this.name,
        settings: structuredClone(this.settings),
        phase: this.currentPhase,
        revision: this.revision,
        hasAdmittedHuman: this.hasAdmittedHuman,
        spectatorCounter: this.spectatorCounter,
        lastFreeplaySeed: this.lastFreeplaySeed,
        lastActivityAgeMs: Math.max(0, frozenAt - this.lastActivityAt),
        members: this.members.map((member) => ({
          id: member.id,
          name: member.name,
          ready: member.ready,
          connected: false,
          host: member.host,
          spectator: member.spectator,
          ...(member.bot ? { bot: { ...member.bot } } : {}),
          ...(member.substituteBot ? { substituteBot: { ...member.substituteBot } } : {}),
          ...(member.botAssisted ? { botAssisted: true } : {}),
          ping: member.ping,
          rotationMode: member.rotationMode,
          protocolVersion: member.protocolVersion,
          resumeToken: member.resumeToken,
          ...(member.resumeGeneration === undefined ? {} : { resumeGeneration: member.resumeGeneration }),
          ...(member.clientId === undefined ? {} : { clientId: member.clientId }),
          ...(member.accountSessionId === undefined ? {} : { accountSessionId: member.accountSessionId }),
          ...(member.profileAccount === undefined ? {} : { profileAccount: member.profileAccount }),
          ...(member.leaderboardName === undefined ? {} : { leaderboardName: member.leaderboardName }),
          ...(member.country === undefined ? {} : { country: member.country }),
          wasConnected: member.connected,
          heartbeatRemainingMs: Math.max(0, (this.heartbeatAt.get(member) ?? frozenAt) + PLAYER_ABSENCE_MS - frozenAt),
          rejoinRemainingMs: member.connected ? null : Math.max(0, (this.rejoinUntil.get(member) ?? frozenAt) - frozenAt),
          feedbackRemainingMs: Math.max(0, (this.feedbackCooldowns.get(member) ?? frozenAt) - frozenAt),
        })),
        blockedIdentities: [...this.blockedIdentities],
        blockedTokens: [...this.blockedTokens],
        roundHostId: this.roundHost?.id ?? null,
        round: this.round?.checkpoint() ?? null,
        tacticsRound: this.tacticsRound?.checkpoint() ?? null,
      };
    } catch (error) {
      this.handoffState = 'active';
      this.handoffFrozenAt = null;
      this.round?.resumeAfterHandoff();
      this.tacticsRound?.resumeAfterHandoff();
      this.scheduleDeadline();
      throw error;
    }
  }

  static restore(checkpoint: RoomCheckpoint, deps: RoomDeps): Room {
    if (!checkpoint || typeof checkpoint !== 'object' || checkpoint.version !== 1 || checkpoint.code !== deps.code ||
      !['private', 'public'].includes(checkpoint.visibility) ||
      (checkpoint.visibility === 'public' ? typeof checkpoint.name !== 'string' || checkpoint.name.length > 128 : checkpoint.name !== null) ||
      !parseRoomSettings(checkpoint.settings) || !Array.isArray(checkpoint.members) ||
      !['lobby', 'playing', 'results'].includes(checkpoint.phase) ||
      typeof checkpoint.hasAdmittedHuman !== 'boolean' ||
      checkpoint.members.length > roomPlayerCapacity(checkpoint.settings) + MAX_ROOM_SPECTATORS ||
      !Number.isSafeInteger(checkpoint.revision) || checkpoint.revision < 0 ||
      !Number.isSafeInteger(checkpoint.spectatorCounter) || checkpoint.spectatorCounter < 0 ||
      (checkpoint.lastFreeplaySeed !== null && (!Number.isSafeInteger(checkpoint.lastFreeplaySeed) ||
        checkpoint.lastFreeplaySeed < 0 || checkpoint.lastFreeplaySeed > 0x7fffffff)) ||
      !Number.isFinite(checkpoint.lastActivityAgeMs) || checkpoint.lastActivityAgeMs < 0 ||
      !Array.isArray(checkpoint.blockedIdentities) || checkpoint.blockedIdentities.length > MAX_ROOM_KICKS ||
      checkpoint.blockedIdentities.some((identity) => !isGuestPlayerId(identity) && !isAccountOwnerId(identity)) ||
      new Set(checkpoint.blockedIdentities).size !== checkpoint.blockedIdentities.length ||
      !Array.isArray(checkpoint.blockedTokens) || checkpoint.blockedTokens.length > MAX_ROOM_KICKS ||
      checkpoint.blockedTokens.some((token) => typeof token !== 'string' || token.length === 0 || token.length > 256) ||
      new Set(checkpoint.blockedTokens).size !== checkpoint.blockedTokens.length ||
      (checkpoint.round !== null && checkpoint.tacticsRound !== null) ||
      (checkpoint.phase === 'lobby' && (checkpoint.round !== null || checkpoint.tacticsRound !== null)) ||
      (checkpoint.phase !== 'lobby' && checkpoint.round === null && checkpoint.tacticsRound === null) ||
      (checkpoint.phase === 'playing' && checkpoint.round !== null && checkpoint.round.state !== 'playing') ||
      (checkpoint.phase === 'playing' && checkpoint.tacticsRound !== null && checkpoint.tacticsRound.phase !== 'playing') ||
      (checkpoint.phase === 'results' && checkpoint.round !== null && checkpoint.round.state !== 'results') ||
      (checkpoint.phase === 'results' && checkpoint.tacticsRound !== null && checkpoint.tacticsRound.phase !== 'results')) {
      throw new Error('Invalid room checkpoint.');
    }
    const room = new Room({ ...deps, visibility: checkpoint.visibility, ...(checkpoint.name === null ? {} : { name: checkpoint.name }) });
    const settings = parseRoomSettings(checkpoint.settings);
    if (!settings) throw new Error('Invalid room settings in checkpoint.');
    room.settings = settings;
    room.currentPhase = checkpoint.phase;
    room.revision = checkpoint.revision;
    room.hasAdmittedHuman = checkpoint.hasAdmittedHuman;
    room.spectatorCounter = checkpoint.spectatorCounter;
    room.lastFreeplaySeed = checkpoint.lastFreeplaySeed;
    room.lastActivityAt = deps.now() - checkpoint.lastActivityAgeMs;
    const memberIds = new Set<string>();
    const tokens = new Set<string>();
    const returningParticipants = new Set([
      ...(checkpoint.round?.state === 'playing' ? checkpoint.round.participants.map((participant) => participant.memberId) : []),
      ...(checkpoint.tacticsRound?.phase === 'playing' ? checkpoint.tacticsRound.participants.map((participant) => participant.memberId) : []),
    ]);
    for (const saved of checkpoint.members) {
      const { wasConnected, heartbeatRemainingMs, rejoinRemainingMs, feedbackRemainingMs, ...data } = saved;
      if (typeof data.id !== 'string' || !/^(?:p[1-6]|s[1-9][0-9]*)$/.test(data.id) || memberIds.has(data.id) ||
        (data.spectator !== data.id.startsWith('s')) ||
        (data.spectator ? Number(data.id.slice(1)) > MAX_ROOM_SPECTATORS :
          Number(data.id.slice(1)) > (!settings.tactics && settings.matchMode === 'teamWar' ? 4 : MAX_ROOM_PLAYERS)) ||
        typeof data.name !== 'string' || data.name.length === 0 || data.name.length > MAX_NICKNAME_LENGTH || !isValidNickname(data.name) ||
        typeof data.resumeToken !== 'string' || data.resumeToken.length === 0 || data.resumeToken.length > 256 || tokens.has(data.resumeToken) ||
        typeof data.spectator !== 'boolean' || typeof data.host !== 'boolean' || typeof data.ready !== 'boolean' ||
        typeof wasConnected !== 'boolean' || !Number.isFinite(heartbeatRemainingMs) || heartbeatRemainingMs < 0 || heartbeatRemainingMs > PLAYER_ABSENCE_MS ||
        (rejoinRemainingMs !== null && (!Number.isFinite(rejoinRemainingMs) || rejoinRemainingMs < 0 || rejoinRemainingMs > REJOIN_WINDOW_MS)) ||
        !Number.isFinite(feedbackRemainingMs) || feedbackRemainingMs < 0 || feedbackRemainingMs > LOBBY_FEEDBACK_COOLDOWN_MS ||
        (data.bot !== undefined && (!data.bot || !['easy', 'normal', 'hard', 'ace'].includes(data.bot.difficulty) || data.spectator || data.host)) ||
        (data.substituteBot !== undefined && (!data.substituteBot || data.substituteBot.difficulty !== 'normal')) ||
        (data.botAssisted !== undefined && data.botAssisted !== true) ||
        (data.ping !== null && (!Number.isFinite(data.ping) || data.ping < 0)) ||
        (data.rotationMode !== 'srs' && data.rotationMode !== 'stable') ||
        !Number.isSafeInteger(data.protocolVersion) || data.protocolVersion < MIN_NETWORK_PROTOCOL_VERSION ||
        data.protocolVersion > NETWORK_PROTOCOL_VERSION ||
        (data.resumeGeneration !== undefined && (!Number.isSafeInteger(data.resumeGeneration) || data.resumeGeneration < 0)) ||
        (data.clientId !== undefined && !isGuestPlayerId(data.clientId) && !isAccountOwnerId(data.clientId)) ||
        (data.accountSessionId !== undefined && !isAccountMarker(data.accountSessionId)) ||
        (data.accountSessionId !== undefined && !isAccountOwnerId(data.clientId)) ||
        (data.profileAccount !== undefined && (data.accountSessionId === undefined || !PROFILE_ACCOUNT.test(data.profileAccount))) ||
        (data.leaderboardName !== undefined && !isAccountName(data.leaderboardName)) ||
        (data.country !== undefined && !isCountryCode(data.country))) {
        throw new Error('Invalid member in room checkpoint.');
      }
      memberIds.add(data.id);
      tokens.add(data.resumeToken);
      const member: RoomMember = {
        id: data.id as PlayerId,
        name: data.name,
        ready: data.ready,
        connected: data.bot !== undefined,
        host: data.host,
        spectator: data.spectator,
        ...(data.bot ? { bot: { difficulty: data.bot.difficulty } } : {}),
        ...(data.substituteBot ? { substituteBot: { difficulty: 'normal' } } : {}),
        ...(data.botAssisted ? { botAssisted: true } : {}),
        ping: data.ping,
        rotationMode: data.rotationMode,
        protocolVersion: data.protocolVersion,
        resumeToken: data.resumeToken,
        ...(data.resumeGeneration === undefined ? {} : { resumeGeneration: data.resumeGeneration }),
        send: null,
        ...(data.clientId === undefined ? {} : { clientId: data.clientId }),
        ...(data.accountSessionId === undefined ? {} : { accountSessionId: data.accountSessionId }),
        ...(data.profileAccount === undefined ? {} : { profileAccount: data.profileAccount }),
        ...(data.leaderboardName === undefined ? {} : { leaderboardName: data.leaderboardName }),
        ...(data.country === undefined ? {} : { country: data.country }),
      };
      room.members.push(member);
      room.heartbeatAt.set(member, deps.now());
      if (!member.bot && rejoinRemainingMs !== null) room.restoredRejoinRemaining.set(member, rejoinRemainingMs);
      else if (!member.bot && wasConnected) room.restoredRejoinRemaining.set(member, REJOIN_WINDOW_MS);
      if (!member.bot && wasConnected) room.restoredHeartbeatDeadlines.set(member, deps.now() + heartbeatRemainingMs);
      if (checkpoint.phase === 'lobby' && member.host && !member.bot && !wasConnected && rejoinRemainingMs !== null) {
        room.awayHost = member;
      }
      room.feedbackCooldowns.set(member, deps.now() + feedbackRemainingMs);
      if (wasConnected && !member.bot && returningParticipants.has(member.id)) room.handoffAwaitingMembers.add(member.id);
    }
    if (room.seated.length > roomPlayerCapacity(settings) ||
      room.members.some((member) => !member.bot && member.protocolVersion < retainedMemberMinimumProtocol(settings)) ||
      room.members.filter((member) => member.host).length > 1 ||
      (checkpoint.roundHostId !== null && !room.members.some((member) => member.id === checkpoint.roundHostId))) {
      throw new Error('Invalid room host in checkpoint.');
    }
    room.blockedIdentities.clear();
    checkpoint.blockedIdentities.forEach((identity) => room.blockedIdentities.add(identity));
    room.blockedTokens.clear();
    checkpoint.blockedTokens.forEach((token) => room.blockedTokens.add(token));
    room.roundHost = checkpoint.roundHostId === null ? null : room.members.find((member) => member.id === checkpoint.roundHostId) ?? null;
    room.handoffState = 'restored';
    room.handoffFrozenAt = deps.now();
    room.handoffRoundResumeOnly = checkpoint.round !== null || checkpoint.tacticsRound !== null;
    return room;
  }

  restoreRounds(
    checkpoint: RoomCheckpoint,
    host: MatchHost | null,
    disposePort?: () => void,
    checkpointPort?: () => BoardEvents[][],
  ): void {
    if (this.handoffState !== 'restored' || this.round || this.tacticsRound) throw new Error('Room is not an empty restored checkpoint.');
    const members = new Map(this.members.map((member) => [member.id, member]));
    if (checkpoint.round) {
      this.round = RoomRound.restore(checkpoint.round, members, host, this.deps.now, disposePort, checkpointPort);
      this.wire = new RoundWire(true);
    } else if (checkpoint.tacticsRound) {
      const saved = checkpoint.tacticsRound;
      const participants = saved.participants.map(({ memberId, ...participant }) => {
        const member = members.get(memberId);
        if (!member) throw new Error('The Tactics checkpoint references a missing room member.');
        return { member, ...participant };
      });
      this.tacticsRound = new TacticsRound({
        matchId: saved.matchId,
        config: saved.state.config,
        participants,
        now: this.deps.now,
        broadcast: (message, except) => this.broadcast(message, except),
        onFinished: () => {
          if (this.tacticsRound?.matchId === saved.matchId) this.onTacticsFinished();
        },
        checkpoint: saved,
      });
      this.wire = new RoundWire(true);
    }
  }

  private onTacticsFinished(): void {
    if (!this.tacticsRound) return;
    const tactics = this.tacticsRound.telemetry;
    logGameFinished({
      kind: 'tactics', matchType: 'tactics', gameMode: 'tactics', room: this.code,
      humans: tactics.humans.length, bots: tactics.bots, spectators: this.watchingSpectators(), length: tactics.turns,
      botAssisted: this.tacticsRound.botAssisted, ranked: false, tournament: false, players: playerTags(tactics.humans),
      wire: this.wire.stats,
    });
    this.currentPhase = 'results';
    this.ensureHost();
    this.invalidateReadiness();
    this.broadcast({ type: 'room', room: this.state() });
    this.scheduleDeadline();
  }

  private watchingSpectators(): number {
    return this.members.filter((member) => member.spectator && member.connected && !member.bot).length;
  }

  resumeAfterHandoff(): void {
    if (this.handoffState === 'frozen') {
      this.handoffState = 'active';
      this.handoffFrozenAt = null;
      this.round?.resumeAfterHandoff();
      this.tacticsRound?.resumeAfterHandoff();
      this.scheduleDeadline();
      return;
    }
    if (this.handoffState !== 'restored' || this.handoffBarrierStarted) return;
    this.handoffBarrierStarted = true;
    if (this.handoffAwaitingMembers.size === 0) return this.finishHandoffBarrier();
    const timer = setTimeout(() => {
      if (this.handoffBarrierTimer !== timer) return;
      this.handoffBarrierTimer = null;
      this.finishHandoffBarrier();
    }, ROOM_HANDOFF_RETURN_BARRIER_MS);
    timer.unref();
    this.handoffBarrierTimer = timer;
  }

  private finishHandoffBarrier(): void {
    if ((this.deps.maintenance?.() ?? false) || this.handoffState !== 'restored') return;
    if (this.handoffBarrierTimer !== null) clearTimeout(this.handoffBarrierTimer);
    this.handoffBarrierTimer = null;
    const now = this.deps.now();
    for (const member of this.members) {
      const remaining = this.restoredRejoinRemaining.get(member);
      if (remaining !== undefined) this.rejoinUntil.set(member, now + remaining);
    }
    for (const [member, deadline] of this.restoredHeartbeatDeadlines) {
      this.restoredHeartbeatDeadlines.set(member, now + Math.max(0, deadline - (this.handoffFrozenAt ?? now)));
    }
    this.restoredRejoinRemaining.clear();
    this.handoffAwaitingMembers.clear();
    this.handoffState = 'active';
    this.round?.resumeAfterHandoff();
    this.tacticsRound?.resumeAfterHandoff();
    this.handoffFrozenAt = null;
    this.scheduleDeadline();
  }

  resumeStatus(proof: RoomResumeProof, principal: { ownerId: string; sessionId: string } | null): boolean {
    const member = proof.resumeToken ? this.memberByToken(proof.resumeToken) : undefined;
    if (!member || this.disposed || this.handoffState === 'frozen' || this.handoffState === 'retired' ||
      this.isBlocked(principal?.ownerId, proof.resumeToken) ||
      this.deps.now() >= (this.rejoinUntil.get(member) ?? Infinity) ||
      // Restored seats keep their frozen rejoin window until the barrier converts it to a deadline.
      (this.handoffState === 'restored' && (this.restoredRejoinRemaining.get(member) ?? Infinity) <= 0) ||
      (this.handoffRoundResumeOnly && proof.role === 'player' && member.spectator)) return false;
    const accountMember = member.clientId?.startsWith(ACCOUNT_OWNER_PREFIX) === true;
    if ((accountMember && (!principal || principal.ownerId !== member.clientId || principal.sessionId !== member.accountSessionId)) ||
      (!accountMember && principal !== null)) return false;
    if (this.handoffRoundResumeOnly && this.roundId !== null &&
      (proof.resumeMatchId !== this.roundId || proof.resumeGeneration === undefined ||
        proof.resumeGeneration !== (member.resumeGeneration ?? 0))) return false;
    if (this.handoffRoundResumeOnly && proof.role !== undefined && (proof.role === 'spectator') !== member.spectator) return false;
    if (proof.resumeMatchId !== undefined && this.roundId !== proof.resumeMatchId) return false;
    if (!proof.rejoin && proof.resumeGeneration !== undefined &&
      proof.resumeGeneration !== (member.resumeGeneration ?? 0)) return false;
    return true;
  }

  retireAfterHandoff(): void {
    if (this.handoffState === 'retired') return;
    this.handoffState = 'retired';
    const closers = this.members.map((member) => member.closeConnection).filter((close): close is () => void => close !== undefined);
    this.dispose();
    closers.forEach((close) => close());
  }

  get phase(): RoomPhase {
    return this.currentPhase;
  }

  get maintenance(): boolean {
    return (this.deps.maintenance?.() ?? false) || this.handoffState !== 'active';
  }

  get retiredAfterHandoff(): boolean {
    return this.handoffState === 'retired';
  }

  get resumeOnlyAfterHandoff(): boolean {
    return this.handoffState === 'restored' && this.handoffRoundResumeOnly;
  }

  get lobbyRevision(): number {
    return this.revision;
  }

  get roundId(): string | null {
    return this.round?.config.matchId ?? this.tacticsRound?.matchId ?? null;
  }

  get started(): boolean {
    return this.phase === 'playing';
  }

  get isEmpty(): boolean {
    return !this.members.some((member) => !member.bot);
  }

  get awaitingFirstJoin(): boolean {
    return !this.hasAdmittedHuman;
  }

  get hasConnection(): boolean {
    return this.members.some((member) => member.send !== null);
  }

  get playerCount(): number {
    return this.seated.length;
  }

  private get seated(): RoomMember[] {
    return this.members.filter((member) => !member.spectator);
  }

  private get eligible(): RoomMember[] {
    return this.seated.filter((member) => member.bot || member.connected)
      .sort((left, right) => Number(left.id.slice(1)) - Number(right.id.slice(1)));
  }

  member(playerId: PlayerId): RoomMember | undefined {
    return this.members.find((member) => member.id === playerId);
  }

  memberByToken(token: string): RoomMember | undefined {
    return this.members.find((member) => !member.bot && member.resumeToken === token);
  }

  private retained(member: RoomMember): boolean {
    return !this.disposed && this.members.includes(member);
  }

  get minimumProtocolVersion(): number {
    return roomMinimumProtocol(this.settings);
  }

  get isFull(): boolean {
    return this.seated.length >= this.playerCapacity;
  }

  get spectatorsFull(): boolean {
    return this.members.filter((member) => member.spectator).length >= this.spectatorCapacity;
  }

  private get playerCapacity(): number {
    if (this.party) return this.party.seats.length;
    return this.tournament ? 2 : roomPlayerCapacity(this.settings);
  }

  private get spectatorCapacity(): number {
    if (this.party) return this.party.spectators;
    if (!this.tournament) return MAX_ROOM_SPECTATORS;
    return this.tournament.watchable ? TOURNAMENT_MAX_SPECTATORS : 0;
  }

  get isTournament(): boolean {
    return this.tournament !== null;
  }

  get isParty(): boolean {
    return this.party !== null;
  }

  /** Coordinator-owned rooms: no host, never swept or closed for being empty. */
  get isManaged(): boolean {
    return this.tournament !== null || this.party !== null;
  }

  /** A party seat is reclaimed by its resume token or the identity it was reserved for; anyone else watches. */
  partyAdmission(identity: string | undefined, resumeToken: string | undefined): TournamentAdmission {
    if (!this.party) return { kind: 'reject', code: 'badRequest', message: 'Not a party game.' };
    const removed = { kind: 'reject', code: 'kicked', message: 'The host removed you from this party.' } as const;
    if ((identity !== undefined && this.party.blocked?.has(identity)) || this.isBlocked(undefined, resumeToken)) return removed;
    const seat = this.members.find((member) => !member.bot && !member.spectator &&
      ((resumeToken !== undefined && member.resumeToken === resumeToken) || (identity !== undefined && member.clientId === identity)));
    if (seat?.clientId !== undefined && this.party.blocked?.has(seat.clientId)) return removed;
    if (seat) return { kind: 'resume', member: seat };
    if (this.spectatorsFull) return { kind: 'reject', code: 'spectatorsFull', message: 'This game has no room for another watcher.' };
    return { kind: 'spectator' };
  }

  /**
   * Party removal reaches the game: the removed identity's sockets lose their authority and cannot come
   * back. A watcher leaves; a player's seat stays, so a CPU stand-in plays it out.
   */
  revokePartyIdentity(identity: string): void {
    if (!this.party || this.maintenance) return;
    for (const member of [...this.members]) {
      if (member.bot || member.clientId !== identity) continue;
      const send = member.send;
      this.blockedTokens.add(member.resumeToken);
      if (member.spectator) this.remove(member.id);
      else this.disconnect(member.id, 0, true);
      send?.({ type: 'error', code: 'kicked', message: 'The host removed you from this party.' });
    }
  }

  /** Seats whose human is connected, in seat order; CPUs count as present. */
  get partySeatsPresent(): boolean[] {
    return this.members.filter((member) => !member.spectator)
      .sort((left, right) => Number(left.id.slice(1)) - Number(right.id.slice(1)))
      .map((member) => member.bot !== undefined || member.connected);
  }

  /** Players are matched by account; anyone else may only watch a semifinal or final. */
  tournamentAdmission(ownerId: string | undefined): TournamentAdmission {
    const tournament = this.tournament;
    if (!tournament) return { kind: 'reject', code: 'badRequest', message: 'Not a tournament room.' };
    if (ownerId !== undefined && tournament.owners.includes(ownerId)) {
      const member = this.members.find((entry) => !entry.bot && !entry.spectator && entry.clientId === ownerId);
      if (member) return { kind: 'resume', member };
      if (this.phase !== 'lobby' || this.tournamentProgress.finished) {
        return { kind: 'reject', code: 'roomStarted', message: 'This tournament game has already started.' };
      }
      return { kind: 'player' };
    }
    if (!tournament.watchable) {
      return { kind: 'reject', code: 'roomFull', message: 'Only the scheduled players can join this tournament match.' };
    }
    if (this.spectatorsFull) return { kind: 'reject', code: 'spectatorsFull', message: 'This match has no room for another watcher.' };
    return { kind: 'spectator' };
  }

  join(
    nickname: string,
    send: SendServerMessage,
    spectator = false,
    identity: {
      clientId?: string; country?: string; accountSessionId?: string; profileAccount?: string; leaderboardName?: string; protocolVersion?: number;
    } = {},
    rotationMode: RotationMode = 'srs',
  ): RoomMember {
    const handoffBlocksAdmission = this.handoffState === 'frozen' || this.handoffState === 'retired' ||
      (this.handoffRoundResumeOnly && this.handoffState === 'restored' && !spectator);
    if (this.disposed || handoffBlocksAdmission || (this.deps.maintenance?.() ?? false) || this.isBlocked(identity.clientId) ||
      (identity.protocolVersion ?? this.deps.networkProtocolVersion ?? NETWORK_PROTOCOL_VERSION) < roomMinimumProtocol(this.settings) ||
      (spectator ? this.spectatorsFull : this.isFull || this.phase !== 'lobby')) {
      throw new Error('That room cannot accept this membership.');
    }
    // A signed-in tag is never renamed because a guest already uses it: the guest marker tells them apart.
    const verified = identity.leaderboardName !== undefined;
    const taken = this.members.filter((member) => (member.leaderboardName !== undefined) === verified).map((member) => member.name);
    let defaultNumber = 1;
    while (this.members.some((member) => member.name === `P${defaultNumber}`)) defaultNumber++;
    const member: RoomMember = {
      id: spectator ? `s${++this.spectatorCounter}` : this.freeSeatId(),
      name: nickname.trim() ? uniqueNickname(nickname, taken) : `P${defaultNumber}`,
      ready: false,
      connected: true,
      host: false,
      spectator,
      ping: null,
      resumeToken: this.deps.token(),
      send,
      rotationMode,
      protocolVersion: identity.protocolVersion ?? this.deps.networkProtocolVersion ?? NETWORK_PROTOCOL_VERSION,
      ...(identity.clientId === undefined ? {} : { clientId: identity.clientId }),
      ...(identity.accountSessionId === undefined ? {} : { accountSessionId: identity.accountSessionId }),
      ...(identity.profileAccount === undefined ? {} : { profileAccount: identity.profileAccount }),
      ...(identity.leaderboardName === undefined ? {} : { leaderboardName: identity.leaderboardName }),
      ...(identity.country === undefined ? {} : { country: identity.country }),
    };
    this.members.push(member);
    this.heartbeatAt.set(member, this.deps.now());
    this.hasAdmittedHuman = true;
    this.ensureHost();
    this.invalidateReadiness();
    this.scheduleDeadline();
    return member;
  }

  private freeSeatId(): PlayerId {
    const taken = new Set(this.seated.map((member) => member.id));
    for (let index = 0; index < this.playerCapacity; index++) {
      const id = localPlayerId(index);
      if (!taken.has(id)) return id;
    }
    throw new Error('No free playing seat.');
  }

  private lobbyCommand(playerId: PlayerId, lobbyRevision: number, hostOnly = true): boolean {
    const member = this.member(playerId);
    return !this.disposed && !this.tournament && !this.party && this.handoffState === 'active' && !(this.deps.maintenance?.() ?? false) &&
      this.phase === 'lobby' && lobbyRevision === this.revision &&
      !!member?.connected && !member.bot && (!hostOnly || member.host);
  }

  addBot(playerId: PlayerId, spec: BotSpec, lobbyRevision: number): boolean {
    if (!this.lobbyCommand(playerId, lobbyRevision) || this.isFull) return false;
    this.members.push({
      id: this.freeSeatId(),
      name: uniqueNickname('CPU', this.members.map((member) => member.name)),
      ready: true,
      connected: true,
      host: false,
      spectator: false,
      bot: { ...spec },
      ping: null,
      resumeToken: this.deps.token(),
      send: null,
      rotationMode: 'srs',
      protocolVersion: this.deps.networkProtocolVersion ?? NETWORK_PROTOCOL_VERSION,
    });
    this.invalidateReadiness();
    return true;
  }

  removeBot(playerId: PlayerId, target: PlayerId, lobbyRevision: number): boolean {
    if (!this.lobbyCommand(playerId, lobbyRevision) || !this.member(target)?.bot) return false;
    this.remove(target);
    return true;
  }

  isBlocked(clientId?: string, resumeToken?: string): boolean {
    return (clientId !== undefined && this.blockedIdentities.has(clientId)) ||
      (resumeToken !== undefined && this.blockedTokens.has(resumeToken));
  }

  kick(playerId: PlayerId, target: PlayerId, lobbyRevision: number): boolean {
    if (!this.lobbyCommand(playerId, lobbyRevision) || target === playerId ||
      this.blockedTokens.size >= MAX_ROOM_KICKS) return false;
    const member = this.member(target);
    if (!member || member.bot) return false;
    const send = member.send;
    this.blockedTokens.add(member.resumeToken);
    if (member.clientId) this.blockedIdentities.add(member.clientId);
    this.remove(target);
    send?.({ type: 'error', code: 'kicked', message: 'The host removed you from this room. You cannot rejoin it.' });
    return true;
  }

  resume(
    member: RoomMember,
    send: SendServerMessage,
    rejoin = false,
    protocolVersion = member.protocolVersion,
    proof?: RoomResumeProof,
    principal: { ownerId: string; sessionId: string } | null = null,
  ): boolean {
    const now = this.deps.now();
    if (!this.retained(member) || member.bot || this.handoffState === 'frozen' || this.handoffState === 'retired' ||
      (this.handoffRoundResumeOnly && !proof) || (proof !== undefined && !this.resumeStatus(proof, principal)) ||
      (this.handoffState !== 'restored' && now >= (this.rejoinUntil.get(member) ?? Infinity))) return false;
    const replaced = rejoin ? member.send : null;
    if (rejoin) member.resumeGeneration = (member.resumeGeneration ?? 0) + 1;
    const connectedAtHandoff = this.handoffState === 'restored' && this.handoffAwaitingMembers.has(member.id);
    const changed = !member.connected && !connectedAtHandoff;
    // Revoke the old sender before transport backpressure can close it reentrantly.
    member.send = send;
    // A new socket has to offer again: its page may be hidden or still loading.
    member.botRunner = false;
    member.protocolVersion = protocolVersion;
    member.connected = true;
    this.heartbeatAt.set(member, now);
    this.rejoinUntil.delete(member);
    this.restoredHeartbeatDeadlines.delete(member);
    if (this.isRoundParticipant(member)) {
      this.round?.setPresence(member, true);
      this.tacticsRound?.setPresence(member, true);
    }
    this.restoredRejoinRemaining.delete(member);
    this.handoffAwaitingMembers.delete(member.id);
    if (this.awayHost === member) this.awayHost = null;
    this.ensureHost();
    if (changed) this.invalidateReadiness();
    else this.touch();
    this.scheduleDeadline();
    replaced?.({ type: 'error', code: 'membershipReplaced', message: 'This seat was rejoined in another tab.' });
    if (this.handoffBarrierStarted && this.handoffAwaitingMembers.size === 0) this.finishHandoffBarrier();
    return true;
  }

  disconnect(playerId: PlayerId, takeoverDelayMs = PLAYER_ABSENCE_MS, left = false): void {
    if (this.maintenance) return;
    const member = this.member(playerId);
    if (!member || member.bot || !member.connected) return;
    member.send = null;
    member.connected = false;
    member.botRunner = false;
    if (this.phase === 'lobby' && member.host && !left) {
      this.awayHost = member;
      this.rejoinUntil.set(member, this.deps.now() + LOBBY_HOST_GRACE_MS);
      this.invalidateReadiness();
      this.scheduleDeadline();
      return;
    }
    if (this.phase === 'lobby' || !this.isRoundParticipant(member)) {
      // A party seat stays reserved between games, so its member (or a CPU) keeps it.
      if (this.party && !member.spectator) {
        this.invalidateReadiness();
        return;
      }
      this.remove(playerId);
      return;
    }
    const now = this.deps.now();
    if (!this.party) this.rejoinUntil.set(member, now + REJOIN_WINDOW_MS);
    this.round?.setPresence(member, false, now + takeoverDelayMs);
    this.tacticsRound?.setPresence(member, false, now + takeoverDelayMs);
    this.ensureHost();
    this.invalidateReadiness();
    if (this.closeIfAbandoned()) return;
    this.scheduleDeadline();
  }

  remove(playerId: PlayerId): void {
    if (this.maintenance) return;
    const index = this.members.findIndex((member) => member.id === playerId);
    if (index < 0) return;
    if (this.phase === 'lobby' && this.members[index]!.host) {
      this.close('hostLeft', { type: 'error', code: 'roomNotFound', message: 'The host left the lobby. This room is closed.' });
      return;
    }
    const removed = this.members.splice(index, 1)[0]!;
    if (this.isRoundParticipant(removed)) {
      this.round?.setPresence(removed, false);
      this.tacticsRound?.setPresence(removed, false);
    }
    removed.send = null;
    removed.connected = false;
    removed.host = false;
    removed.botRunner = false;
    this.ensureHost();
    this.invalidateReadiness();
    if (!this.closeIfAbandoned()) this.scheduleDeadline();
  }

  private ensureHost(): void {
    if (this.tournament || this.party) {
      for (const member of this.members) member.host = false;
      return;
    }
    if (this.awayHost && this.retained(this.awayHost)) {
      for (const member of this.members) member.host = member === this.awayHost;
      return;
    }
    const humans = this.members.filter((member) => member.connected && !member.bot);
    const original = humans.find((member) => member === this.roundHost);
    const next = (original && !original.spectator ? original : undefined) ??
      humans.find((member) => member.host && !member.spectator) ??
      humans.find((member) => !member.spectator) ??
      original ?? humans.find((member) => member.host) ?? humans[0];
    for (const member of this.members) member.host = member === next;
  }

  /** Members choose their own role; nobody, including the host, can move someone else. */
  setSpectator(playerId: PlayerId, target: PlayerId, spectator: boolean, lobbyRevision: number): boolean {
    if (target !== playerId || !this.lobbyCommand(playerId, lobbyRevision, false)) return false;
    const member = this.member(target);
    if (!member || member.bot || (member.host && spectator && this.settings.matchMode !== 'teamWar')) return false;
    if (member.spectator === spectator) return true;
    if (spectator ? this.spectatorsFull : this.isFull) return false;

    member.id = spectator ? `s${++this.spectatorCounter}` : this.freeSeatId();
    member.spectator = spectator;
    this.ensureHost();
    this.invalidateReadiness();
    this.sendJoined(member);
    return true;
  }

  setReady(playerId: PlayerId, ready: boolean, lobbyRevision: number): boolean {
    if (!this.lobbyCommand(playerId, lobbyRevision, false)) return false;
    const member = this.member(playerId)!;
    if (member.spectator) return false;
    member.ready = ready;
    this.touch();
    return true;
  }

  /** Say presets: the lobby, and an online Tactics round while it plays or shows results. */
  get acceptsFeedback(): boolean {
    return this.phase === 'lobby' || this.tacticsRound !== null;
  }

  private feedbackCommand(playerId: PlayerId, lobbyRevision: number): boolean {
    if (this.phase === 'lobby') return this.lobbyCommand(playerId, lobbyRevision, false);
    const member = this.member(playerId);
    return this.tacticsRound !== null && !this.disposed && !this.tournament && !this.maintenance &&
      lobbyRevision === this.revision && !!member?.connected && !member.bot;
  }

  sendLobbyFeedback(playerId: PlayerId, preset: LobbyFeedbackPreset, lobbyRevision: number): RoomErrorCode | null {
    if (!isLobbyFeedbackPreset(preset) || !this.feedbackCommand(playerId, lobbyRevision)) return 'badRequest';
    const member = this.member(playerId)!;
    const now = this.deps.now();
    if (now < (this.feedbackCooldowns.get(member) ?? -Infinity)) return 'tooManyRequests';
    this.feedbackCooldowns.set(member, now + LOBBY_FEEDBACK_COOLDOWN_MS);
    this.touch();
    this.broadcast({ type: 'lobbyFeedback', playerId: member.id, preset, lobbyRevision });
    return null;
  }

  setPing(playerId: PlayerId, ping: number): void {
    if (this.maintenance) return;
    const member = this.member(playerId);
    if (!member) return;
    member.ping = ping;
    this.heartbeatAt.set(member, this.deps.now());
    this.round?.setPing(member, ping);
    this.scheduleDeadline();
  }

  checkDeadlines(): void {
    if (this.handoffState !== 'active' || this.maintenance) return;
    const now = this.deps.now();
    const away = this.awayHost;
    if (away && now >= (this.rejoinUntil.get(away) ?? Infinity)) {
      this.remove(away.id);
      return;
    }
    if (!this.activeMultiplayer) return;
    for (const [member, deadline] of this.restoredHeartbeatDeadlines) {
      if (now < deadline) continue;
      this.restoredHeartbeatDeadlines.delete(member);
      if (!this.retained(member) || member.connected || member.bot) continue;
      this.rejoinUntil.set(member, now + REJOIN_WINDOW_MS);
      this.round?.setPresence(member, false, now);
      this.tacticsRound?.setPresence(member, false, now);
      this.ensureHost();
      this.invalidateReadiness();
      if (this.closeIfAbandoned()) return;
    }
    for (const member of [...this.members]) {
      if (!member.bot && member.connected &&
        now >= (this.heartbeatAt.get(member) ?? now) + PLAYER_ABSENCE_MS) {
        if (member.closeConnection) member.closeConnection();
        else this.disconnect(member.id, 0);
      }
      if (this.disposed) return;
    }
    if (this.round?.processTakeovers(now)) this.broadcast({ type: 'room', room: this.state() });
    if (this.tacticsRound?.process(now)) this.broadcast({ type: 'room', room: this.state() });
    this.scheduleDeadline();
  }

  private get activeMultiplayer(): boolean {
    if (this.disposed) return false;
    if (this.tacticsRound?.playing) return true;
    return this.round?.playing === true && this.round.config.matchMode !== 'solo';
  }

  private closeIfAbandoned(): boolean {
    // A tournament game plays on under gravity; the coordinator decides walkovers and closure.
    if (this.tournament || this.party || this.handoffState !== 'active' || !this.activeMultiplayer || this.hasConnection) return false;
    this.close('abandoned');
    return true;
  }

  private close(reason: 'hostLeft' | 'abandoned' | 'tournamentEnded' | 'partyEnded', notification?: ServerMessage): void {
    if (this.disposed) return;
    const recipients = notification ? this.members.flatMap((member) => member.send ? [{
      send: member.send, version: member.protocolVersion,
    }] : []) : [];
    this.dispose();
    this.deps.onClosed?.(reason);
    if (notification && recipients.length > 0) {
      const payloads = new Map<number, { message: ServerMessage; encoded: Buffer }>();
      const downgrade = this.deps.downgradeServerMessage ?? downgradeServerMessage;
      for (const recipient of recipients) {
        let payload = payloads.get(recipient.version);
        if (!payload) {
          const message = downgrade(notification, recipient.version);
          payload = { message, encoded: encodeServerMessage(message) };
          payloads.set(recipient.version, payload);
        }
        recipient.send(payload.message, payload.encoded);
      }
    }
  }

  private scheduleDeadline(): void {
    const round = this.round;
    const tactics = this.tacticsRound;
    let deadline = Infinity;
    if (this.handoffState === 'active' && !this.maintenance && this.awayHost) {
      deadline = this.rejoinUntil.get(this.awayHost) ?? Infinity;
    }
    if (this.handoffState === 'active' && !this.maintenance && this.activeMultiplayer) {
      deadline = Math.min(deadline, round?.nextTakeoverAt ?? Infinity, tactics?.nextDeadline ?? Infinity);
      for (const at of this.restoredHeartbeatDeadlines.values()) deadline = Math.min(deadline, at);
      for (const member of this.members) {
        if (!member.bot && member.connected) {
          deadline = Math.min(deadline, (this.heartbeatAt.get(member) ?? this.deps.now()) + PLAYER_ABSENCE_MS);
        }
      }
    }
    if (this.deadlineTimer !== null && this.deadlineAt === deadline) return;
    if (this.deadlineTimer !== null) clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
    this.deadlineAt = deadline;
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => {
      if (this.deadlineTimer !== timer || this.round !== round || this.tacticsRound !== tactics) return;
      this.deadlineTimer = null;
      this.deadlineAt = Infinity;
      measureBlocking('roomDeadline', () => this.checkDeadlines());
    }, Math.max(0, deadline - this.deps.now()));
    timer.unref();
    this.deadlineTimer = timer;
  }

  configure(playerId: PlayerId, settings: RoomSettings, lobbyRevision: number): boolean {
    if (!this.lobbyCommand(playerId, lobbyRevision)) return false;
    const next = parseRoomSettings({ ...settings, playerLimit: settings.playerLimit ?? this.settings.playerLimit });
    if (!next || this.seated.length > roomPlayerCapacity(next)) return false;
    if (this.members.some((member) => !member.bot && member.protocolVersion < roomMinimumProtocol(next))) return false;
    const previous = this.settings;
    const changed = previous.matchMode !== next.matchMode || previous.gameMode !== next.gameMode ||
      (previous.playerLimit ?? MAX_ROOM_PLAYERS) !== (next.playerLimit ?? MAX_ROOM_PLAYERS) ||
      previous.extended !== next.extended || previous.powers !== next.powers ||
      previous.blockGeometry !== next.blockGeometry ||
      previous.chillLevel !== next.chillLevel || previous.tactics?.length !== next.tactics?.length ||
      (previous.tactics?.advanced ?? false) !== (next.tactics?.advanced ?? false) ||
      (previous.teamOrder ?? [0, 1, 2, 3]).some((seat, index) => seat !== (next.teamOrder ?? [0, 1, 2, 3])[index]);
    const players = this.seated.sort((left, right) => Number(left.id.slice(1)) - Number(right.id.slice(1)));
    const enteringTeams = next.matchMode === 'teamWar' && previous.matchMode !== 'teamWar';
    const reassigned = enteringTeams ? players.filter((member, index) => member.id !== localPlayerId(index)) : [];
    if (enteringTeams) players.forEach((member, index) => { member.id = localPlayerId(index); });
    this.settings = next;
    if (changed) this.invalidateReadiness();
    else this.touch();
    for (const member of reassigned) if (this.retained(member)) this.sendJoined(member);
    return true;
  }

  publicSummary(): PublicRoomSummary | null {
    if (this.disposed || this.maintenance || this.visibility !== 'public' || !this.hasConnection) return null;
    if ((this.phase !== 'lobby' || this.isFull) && this.spectatorsFull) return null;
    return {
      matchMode: this.settings.matchMode,
      gameMode: this.settings.gameMode,
      ...(this.settings.blockGeometry ? { blockGeometry: this.settings.blockGeometry } : {}),
      ...(this.settings.chillLevel !== undefined ? { chillLevel: this.settings.chillLevel } : {}),
      extended: this.settings.extended,
      powers: this.settings.powers,
      ...(this.settings.tactics ? { tactics: { ...this.settings.tactics } } : {}),
      code: this.code,
      phase: this.phase,
      name: this.name!,
      playerCount: this.playerCount,
      spectatorCount: this.members.filter((member) => member.spectator).length,
      maxPlayers: roomPlayerCapacity(this.settings),
      maxSpectators: MAX_ROOM_SPECTATORS,
    };
  }

  state(): RoomState {
    return {
      ...this.settings,
      ...(this.settings.teamOrder ? { teamOrder: [...this.settings.teamOrder] } : {}),
      ...(this.settings.tactics ? { tactics: { ...this.settings.tactics } } : {}),
      code: this.code,
      visibility: this.visibility,
      name: this.name,
      players: this.members.map((member) => ({
        id: member.id,
        name: member.name,
        ...(member.leaderboardName !== undefined && !member.bot ? { verified: true } : {}),
        ready: member.ready,
        connected: member.connected,
        host: member.host,
        spectator: member.spectator,
        ...(member.bot ? { bot: { ...member.bot } } : {}),
        ...this.round?.controlState(member),
        ...this.tacticsRound?.controlState(member),
        ping: member.ping,
      })),
      started: this.started,
      phase: this.phase,
      roundId: this.roundId,
      lobbyRevision: this.revision,
      maxPlayers: this.playerCapacity,
      maxSpectators: this.spectatorCapacity,
      ...(this.round?.botAssisted || this.tacticsRound?.botAssisted ? { botAssisted: true } : {}),
      leaderboardEligibility: this.leaderboardEligibility,
      ...(this.maintenance ? { maintenance: true } : {}),
      ...(this.tournament ? {
        tournament: {
          tournamentId: this.tournament.tournamentId,
          matchId: this.tournament.matchId,
          round: this.tournament.round,
          rounds: this.tournament.rounds,
          bestOf: TOURNAMENT_BEST_OF,
          wins: [...this.tournamentProgress.wins],
          games: this.tournamentProgress.games,
          watchable: this.tournament.watchable,
          finished: this.tournamentProgress.finished,
          ...(this.tournamentProgress.nextGameAt === undefined ? {} : { nextGameAt: this.tournamentProgress.nextGameAt }),
          ...(this.tournamentProgress.gameStartsAt === undefined ? {} : { gameStartsAt: this.tournamentProgress.gameStartsAt }),
        },
      } : {}),
    };
  }

  get leaderboardEligibility(): RoomLeaderboardEligibility {
    if (this.settings.tactics) return { state: 'unranked', reason: 'configuration' };
    if (this.round) return this.round.leaderboardEligibility;
    const players = this.eligible;
    if (players.length === 0 || (this.settings.matchMode === 'teamWar' && players.length !== 4)) {
      return { state: 'unranked', reason: 'configuration' };
    }
    const owner = this.members.find((member) => member.host);
    const ownerSeat = players.findIndex((member) => member === owner);
    const eligibility = roomLeaderboardEligibility(this.configFor(players, 1, 'lobby'), scoreOwnerFor(owner),
      ownerSeat >= 0 ? localPlayerId(ownerSeat) : owner?.id ?? null);
    return eligibility.state === 'eligible' && owner ? { ...eligibility, recipientId: owner.id } : eligibility;
  }

  broadcast(message: ServerMessage, except?: RoomMember): void {
    this.broadcastBy(() => message, except);
    // Every roster, presence, host or round change republishes the room, so the runner follows it here.
    if (message.type === 'room') this.syncBotRunner();
  }

  /**
   * A live snapshot as the change from the previous broadcast, encoded once for every member that
   * reads deltas. A full snapshot goes instead once a second, after a catch-up, and to older pages.
   */
  broadcastSnapshot(snapshot: MatchSnapshot, events: BoardEvents[]): void {
    const base = this.snapshotBase;
    const delta = base && this.deltasSinceFull + 1 < SNAPSHOT_KEYFRAME_EVERY ? diffSnapshot(base, snapshot) : null;
    this.snapshotBase = snapshot;
    this.deltasSinceFull = delta ? this.deltasSinceFull + 1 : 0;
    const full: ServerMessage = { type: 'snapshot', snapshot, events };
    if (!delta) {
      this.wire.snapshotBroadcast(this.broadcastBy(() => full));
      return;
    }
    const changes: ServerMessage = { type: 'snapshotDelta', delta, events };
    this.wire.snapshotBroadcast(this.broadcastBy((version) => version >= SNAPSHOT_DELTA_PROTOCOL ? changes : full));
  }

  /** Returns how many members it reached. */
  private broadcastBy(messageFor: (protocolVersion: number) => ServerMessage, except?: RoomMember): number {
    const payloads = new Map<number, { message: ServerMessage; encoded: Buffer }>();
    const downgrade = this.deps.downgradeServerMessage ?? downgradeServerMessage;
    let recipients = 0;
    for (const member of this.members) {
      if (member.send === null || member === except) continue;
      let payload = payloads.get(member.protocolVersion);
      if (!payload) {
        const adapted = downgrade(messageFor(member.protocolVersion), member.protocolVersion);
        payload = { message: adapted, encoded: encodeServerMessage(adapted) };
        payloads.set(member.protocolVersion, payload);
      }
      member.send(payload.message, payload.encoded);
      this.wire.sent(payload.message.type, payload.encoded.byteLength);
      recipients++;
    }
    return recipients;
  }

  /** A member's page offering (or withdrawing) to plan the room's CPU seats, e.g. while it is hidden. */
  setBotRunner(playerId: PlayerId, available: boolean): void {
    const member = this.member(playerId);
    if (!member || member.bot || !member.connected || member.botRunner === available) return;
    member.botRunner = available;
    this.syncBotRunner();
  }

  /** The browser planning CPU seats: the host when it can, else the first available human, players first. */
  private chooseBotRunner(): RoomMember | null {
    const available = this.members.filter((member) => !member.bot && member.connected && member.send !== null && member.botRunner);
    return available.find((member) => member.host) ?? available.find((member) => !member.spectator) ?? available[0] ?? null;
  }

  private botSeats(): BotSeatAssignment[] {
    if (this.disposed) return [];
    return this.round?.cpuSeats() ?? this.tacticsRound?.cpuSeats() ?? [];
  }

  /** Assigns the CPU seats to one browser, releasing the previous one; the shard never plans for them. */
  syncBotRunner(): void {
    const seats = this.botSeats();
    const runner = seats.length > 0 ? this.chooseBotRunner() : null;
    const matchId = this.roundId;
    const key = runner && matchId ? `${runner.id}|${matchId}|${JSON.stringify(seats)}` : '';
    const previous = this.botRunnerMember;
    if (runner === previous && runner?.send === this.botRunnerSend && key === this.botAssignmentKey) return;
    if (previous && this.botRunnerMatchId && (previous !== runner || previous.send !== this.botRunnerSend)) {
      this.botRunnerSend?.({ type: 'botAssignment', matchId: this.botRunnerMatchId, seats: [] });
    }
    this.botRunnerMember = runner && matchId ? runner : null;
    this.botRunnerSend = this.botRunnerMember?.send ?? null;
    this.botRunnerMatchId = this.botRunnerMember ? matchId : null;
    this.botAssignmentKey = key;
    if (this.botRunnerMember && matchId) this.botRunnerSend?.({ type: 'botAssignment', matchId, seats });
  }

  private currentBotRunner(playerId: PlayerId, matchId: string): boolean {
    const runner = this.botRunnerMember;
    return this.handoffState === 'active' && !this.maintenance && runner !== null && runner.id === playerId &&
      runner.connected && runner.send === this.botRunnerSend && this.botRunnerMatchId === matchId;
  }

  /** A placement from the assigned runner; anyone else, or a seat the round no longer runs, is refused. */
  acceptBotPlan(runnerId: PlayerId, matchId: string, seat: PlayerId, plan: RemoteBotPlan): boolean {
    if (!this.currentBotRunner(runnerId, matchId) || !this.round || !this.isActiveRound(matchId)) return false;
    return this.round.acceptBotPlan(seat, plan);
  }

  /** A Tactics CPU turn from the assigned runner, played after the usual think time. */
  acceptBotTacticsTurn(runnerId: PlayerId, matchId: string, seat: PlayerId, move: TacticsMove): boolean {
    const round = this.tacticsRound;
    if (!this.currentBotRunner(runnerId, matchId) || !round || round.matchId !== matchId) return false;
    if (!round.acceptCpuTurn(seat, move)) return false;
    this.scheduleDeadline();
    return true;
  }

  canStart(playerId: PlayerId, lobbyRevision: number): boolean {
    return !this.maintenance && this.lobbyCommand(playerId, lobbyRevision) && canStartRoomRound(this.state());
  }

  buildConfig(): MatchConfig {
    if (this.disposed || this.maintenance || this.phase !== 'lobby') throw new Error('Only a lobby can build a round.');
    const players = this.eligible;
    if (players.length === 0 || (!players.some((member) => !member.bot) &&
      (this.settings.matchMode !== 'teamWar' || !this.hasConnection))) {
      throw new Error('A round needs a connected human player.');
    }
    let seed = Math.max(1, this.deps.randomInt(0x7fffffff));
    if (seed === this.lastFreeplaySeed) seed = seed % 0x7ffffffe + 1;
    return this.configFor(players, seed, randomUUID());
  }

  private configFor(players: readonly RoomMember[], seed: number, matchId: string, timeCapTicks?: number): MatchConfig {
    const config = localMatchConfig({
      matchId,
      matchMode: this.settings.matchMode,
      gameMode: this.settings.gameMode,
      ...(this.settings.blockGeometry ? { blockGeometry: this.settings.blockGeometry } : {}),
      ...(this.settings.chillLevel !== undefined ? { chillLevel: this.settings.chillLevel } : {}),
      ...(timeCapTicks !== undefined ? { timeCapTicks } : {}),
      seed,
      playerCount: players.length,
      bots: players.map((member) => member.bot ?? null),
      gameConfig: DEFAULT_GAME_CONFIG,
      extended: this.settings.extended,
      powers: this.settings.matchMode === 'versusWar' && this.settings.powers,
      ...(this.settings.teamOrder ? { playerOrder: this.settings.teamOrder } : {}),
    });
    return {
      ...config,
      boards: config.boards.map((board) => ({
        ...board,
        players: board.players.map((player) => ({
          ...player,
          name: players[player.seat]!.name,
          local: false,
          config: { ...DEFAULT_GAME_CONFIG, rotationMode: players[player.seat]!.rotationMode },
        })),
      })),
    };
  }

  start(
    playerId: PlayerId,
    host: MatchHost,
    config: MatchConfig,
    lobbyRevision: number,
    disposePort?: () => void,
    checkpointPort?: () => BoardEvents[][],
  ): boolean {
    if (!isRoomGameMode(config.gameMode) || !this.canStart(playerId, lobbyRevision)) return false;
    if ((config.blockGeometry ?? 'planar') !== (this.settings.blockGeometry ?? 'planar')) return false;
    const owner = this.member(playerId)!;
    const players = this.eligible;
    const configured = config.boards.flatMap((board) => board.players).sort((first, second) => first.seat - second.seat);
    if (configured.length !== players.length ||
      configured.some((player, index) => player.id !== localPlayerId(index) || player.seat !== index)) return false;

    // Canonical round seats preserve leaderboard/replay invariants after lobby departures.
    // Membership objects, not the reusable seat strings, retain connection authority.
    const reassigned = players.filter((member, index) => member.id !== localPlayerId(index));
    players.forEach((member, index) => { member.id = localPlayerId(index); });
    this.wire = new RoundWire();
    this.round = new RoomRound({
      config,
      participants: players.map((member, index) => ({
        member,
        playerId: localPlayerId(index),
        name: member.name,
        ...(member.bot ? { bot: member.bot } : {}),
      })),
      scoreRecipient: owner,
      scoreOwner: scoreOwnerFor(owner),
      host,
      now: this.deps.now,
      ...(disposePort ? { disposePort } : {}),
      ...(checkpointPort ? { checkpointPort } : {}),
    });
    this.roundHost = owner;
    this.lastFreeplaySeed = config.seed;
    this.currentPhase = 'playing';
    for (const member of this.members) this.heartbeatAt.set(member, this.deps.now());
    this.invalidateReadiness();
    for (const member of reassigned) this.sendJoined(member);
    this.scheduleDeadline();
    return true;
  }

  isActiveRound(matchId: string): boolean {
    return !this.disposed && this.round?.playing === true && this.roundId === matchId;
  }

  /** Both scheduled accounts, in seat order, when each is connected in the lobby. */
  get tournamentPlayersPresent(): [boolean, boolean] {
    const owners = this.tournament?.owners;
    if (!owners) return [false, false];
    return owners.map((owner) => this.members.some((member) =>
      !member.spectator && !member.bot && member.connected && member.clientId === owner)) as [boolean, boolean];
  }

  buildTournamentConfig(): MatchConfig {
    const tournament = this.tournament;
    if (!tournament || this.disposed || this.maintenance || this.phase !== 'lobby') throw new Error('Only a tournament lobby can build a game.');
    const players = this.tournamentPlayers();
    if (!players) throw new Error('Both tournament players must be present.');
    let seed = Math.max(1, this.deps.randomInt(0x7fffffff));
    if (seed === this.lastFreeplaySeed) seed = seed % 0x7ffffffe + 1;
    return this.configFor(players, seed, randomUUID(), tournament.gameTicks);
  }

  private tournamentPlayers(): [RoomMember, RoomMember] | null {
    const owners = this.tournament?.owners;
    if (!owners) return null;
    const players = owners.map((owner) => this.members.find((member) =>
      !member.spectator && !member.bot && member.connected && member.clientId === owner));
    return players.every(Boolean) ? players as [RoomMember, RoomMember] : null;
  }

  /** Starts the next game of a tournament series without a host or readiness. */
  startTournamentGame(
    host: MatchHost,
    config: MatchConfig,
    disposePort?: () => void,
    checkpointPort?: () => BoardEvents[][],
    holdMs = 0,
  ): boolean {
    if (!this.tournament || this.disposed || this.maintenance || this.phase !== 'lobby' || this.tournamentProgress.finished) return false;
    const players = this.tournamentPlayers();
    if (!players || config.timeCapTicks !== this.tournament.gameTicks || config.boards.length !== 2) return false;
    const reassigned = players.filter((member, index) => member.id !== localPlayerId(index));
    players.forEach((member, index) => { member.id = localPlayerId(index); });
    this.wire = new RoundWire();
    this.round = new RoomRound({
      config,
      participants: players.map((member, index) => ({ member, playerId: localPlayerId(index), name: member.name })),
      scoreRecipient: players[0],
      scoreOwner: null,
      host,
      now: this.deps.now,
      ...(this.tournament.record ? { record: true } : {}),
      ...(disposePort ? { disposePort } : {}),
      ...(checkpointPort ? { checkpointPort } : {}),
    });
    this.lastFreeplaySeed = config.seed;
    this.currentPhase = 'playing';
    this.tournamentProgress = { ...this.tournamentProgress, wins: [...this.tournamentProgress.wins] };
    delete this.tournamentProgress.nextGameAt;
    delete this.tournamentProgress.gameStartsAt;
    if (holdMs > 0) this.tournamentProgress.gameStartsAt = this.deps.now() + holdMs;
    for (const member of this.members) this.heartbeatAt.set(member, this.deps.now());
    this.invalidateReadiness();
    for (const member of reassigned) this.sendJoined(member);
    this.scheduleDeadline();
    return true;
  }

  setTournamentProgress(progress: RoomTournamentProgress): void {
    if (!this.tournament || this.disposed) return;
    this.tournamentProgress = { ...progress, wins: [...progress.wins] };
    this.touch();
    this.broadcast({ type: 'room', room: this.state() });
  }

  /** True during a tournament game's start countdown, while the simulation and input wait. */
  get startHeld(): boolean {
    const startsAt = this.tournamentProgress.gameStartsAt;
    return startsAt !== undefined && this.phase === 'playing' && this.deps.now() < startsAt;
  }

  /** How many next pieces clients may see, or null for the full preview. */
  get previewLimit(): number | null {
    return this.tournament ? TOURNAMENT_PREVIEW_PIECES : null;
  }

  /** Clears a finished game so the next one can start once both players are back. */
  resetTournamentGame(): boolean {
    if (!this.tournament || this.disposed || this.maintenance || this.phase !== 'results') return false;
    this.resetToLobby();
    this.broadcast({ type: 'room', room: this.state() });
    return true;
  }

  closeTournament(): void {
    if (!this.tournament) return;
    this.close('tournamentEnded', { type: 'error', code: 'roomNotFound', message: 'This tournament match is over.' });
  }

  /** The fixed party roster in seat order, present or not. */
  private partyRoster(): RoomMember[] {
    return this.members.filter((member) => !member.spectator)
      .sort((left, right) => Number(left.id.slice(1)) - Number(right.id.slice(1)));
  }

  private get partyReady(): boolean {
    return this.party !== null && !this.disposed && !this.maintenance && this.phase === 'lobby';
  }

  /** A shared seed gives every co-op team of one party match the same deal. */
  buildPartyConfig(seed?: number): MatchConfig {
    if (!this.partyReady || this.settings.tactics) throw new Error('Only a real-time party lobby can build a game.');
    if (seed === undefined) {
      seed = Math.max(1, this.deps.randomInt(0x7fffffff));
      if (seed === this.lastFreeplaySeed) seed = seed % 0x7ffffffe + 1;
    }
    return this.configFor(this.partyRoster(), seed, randomUUID());
  }

  /** Starts a party game with every seat, absent ones included: a CPU covers them until they arrive. */
  startPartyGame(
    host: MatchHost,
    config: MatchConfig,
    disposePort?: () => void,
    checkpointPort?: () => BoardEvents[][],
  ): boolean {
    if (!this.partyReady || this.settings.tactics) return false;
    const players = this.partyRoster();
    if (config.boards.flatMap((board) => board.players).length !== players.length) return false;
    this.wire = new RoundWire();
    const round = new RoomRound({
      config,
      participants: players.map((member, index) => ({
        member, playerId: localPlayerId(index), name: member.name, ...(member.bot ? { bot: member.bot } : {}),
      })),
      scoreRecipient: players[0]!,
      scoreOwner: null,
      host,
      now: this.deps.now,
      substitutes: true,
      ...(disposePort ? { disposePort } : {}),
      ...(checkpointPort ? { checkpointPort } : {}),
    });
    this.round = round;
    this.lastFreeplaySeed = config.seed;
    this.currentPhase = 'playing';
    const now = this.deps.now();
    for (const member of this.members) this.heartbeatAt.set(member, now);
    this.invalidateReadiness();
    this.scheduleDeadline();
    return true;
  }

  /** After the host starts: absent seats show as away and a CPU covers each after the delay. */
  markAbsentPartySeats(absentTakeoverMs: number): void {
    const round = this.round;
    if (!this.party || !round?.playing) return;
    const now = this.deps.now();
    for (const member of this.members) {
      if (!member.bot && !member.spectator && !member.connected) round.setPresence(member, false, now + absentTakeoverMs);
    }
    this.scheduleDeadline();
  }

  /** A turn-based party game; absent seats are covered by a CPU after the usual delay. */
  startPartyTactics(onFinished: () => void): boolean {
    const tactics = this.settings.tactics;
    if (!this.partyReady || !tactics) return false;
    const players = this.partyRoster();
    let seed = this.deps.randomInt(0x7fffffff);
    if (seed === this.lastFreeplaySeed) seed = seed % 0x7ffffffe + 1;
    this.wire = new RoundWire();
    const round: TacticsRound = new TacticsRound({
      matchId: randomUUID(),
      config: {
        seed,
        players: players.length,
        piecesPerPlayer: tacticsPiecesFor(players.length, tactics.length),
        firstPlayer: this.deps.randomInt(players.length) % players.length,
        rotationMode: 'srs',
        blockGeometry: this.settings.blockGeometry ?? 'planar',
      },
      participants: players.map((member, index) => ({
        member, playerId: localPlayerId(index), name: member.name, ...(member.bot ? { bot: member.bot } : {}),
      })),
      now: this.deps.now,
      broadcast: (message, except) => this.broadcast(message, except),
      onFinished: () => {
        if (this.tacticsRound !== round) return;
        this.onTacticsFinished();
        onFinished();
      },
    });
    this.tacticsRound = round;
    this.lastFreeplaySeed = seed;
    this.currentPhase = 'playing';
    const now = this.deps.now();
    for (const member of this.members) {
      this.heartbeatAt.set(member, now);
      if (!member.bot && !member.spectator && !member.connected) round.setPresence(member, false, now);
    }
    this.invalidateReadiness();
    this.broadcast({ type: 'tacticsState', state: round.snapshot() });
    this.syncBotRunner();
    this.scheduleDeadline();
    return true;
  }

  /** The finished Tactics game's placement and score per seat. */
  get partyTacticsStandings(): Array<{ rank: number; score: number }> | null {
    return this.tacticsRound?.results ? this.tacticsRound.finalStandings : null;
  }

  closeParty(message = 'This party game is over.'): void {
    if (!this.party) return;
    this.close('partyEnded', { type: 'error', code: 'roomNotFound', message });
  }

  get isTactics(): boolean {
    return this.settings.tactics !== undefined;
  }

  /** Starts a turn-based round; seats are frozen exactly as a real-time round freezes them. */
  startTactics(playerId: PlayerId, lobbyRevision: number): boolean {
    const tactics = this.settings.tactics;
    if (!tactics || !this.canStart(playerId, lobbyRevision)) return false;
    // A page kept from before the shallow pit could not decode the new round's board.
    if (this.members.some((member) => !member.bot && member.protocolVersion < roomMinimumProtocol(this.settings))) return false;
    const starter = this.member(playerId)!;
    const players = this.eligible;
    const reassigned = players.filter((member, index) => member.id !== localPlayerId(index));
    players.forEach((member, index) => { member.id = localPlayerId(index); });
    let seed = this.deps.randomInt(0x7fffffff);
    if (seed === this.lastFreeplaySeed) seed = seed % 0x7ffffffe + 1;
    this.wire = new RoundWire();
    const round: TacticsRound = new TacticsRound({
      matchId: randomUUID(),
      config: {
        seed,
        players: players.length,
        piecesPerPlayer: tacticsPiecesFor(players.length, tactics.length),
        // Seat order stays the lobby order; only who opens is drawn, so the host has no first-move edge.
        firstPlayer: this.deps.randomInt(players.length) % players.length,
        rotationMode: players.find((member) => member.host)?.rotationMode ?? 'srs',
        blockGeometry: this.settings.blockGeometry ?? 'planar',
      },
      participants: players.map((member, index) => ({
        member,
        playerId: localPlayerId(index),
        name: member.name,
        ...(member.bot ? { bot: member.bot } : {}),
      })),
      now: this.deps.now,
      broadcast: (message, except) => this.broadcast(message, except),
      onFinished: () => {
        if (this.tacticsRound !== round) return;
        this.onTacticsFinished();
      },
    });
    this.tacticsRound = round;
    this.roundHost = starter;
    this.lastFreeplaySeed = seed;
    this.currentPhase = 'playing';
    for (const member of this.members) this.heartbeatAt.set(member, this.deps.now());
    this.invalidateReadiness();
    for (const member of reassigned) this.sendJoined(member);
    this.broadcast({ type: 'tacticsState', state: round.snapshot() });
    this.syncBotRunner();
    this.scheduleDeadline();
    return true;
  }

  private tacticsMember(playerId: PlayerId, matchId: string): RoomMember | null {
    const member = this.member(playerId);
    const round = this.tacticsRound;
    if (this.disposed || !round?.playing || round.matchId !== matchId || !member?.connected ||
      member.spectator || member.bot || !round.isParticipant(member)) return null;
    return member;
  }

  tacticsTurn(playerId: PlayerId, matchId: string, move: TacticsMove): boolean {
    if (this.handoffState !== 'active' || this.maintenance) return false;
    this.checkDeadlines();
    const member = this.tacticsMember(playerId, matchId);
    if (!member || !this.tacticsRound!.submit(member, move)) return false;
    this.touch();
    this.scheduleDeadline();
    return true;
  }

  tacticsDraft(playerId: PlayerId, matchId: string, move: TacticsMove): boolean {
    if (this.handoffState !== 'active' || this.maintenance) return false;
    const member = this.tacticsMember(playerId, matchId);
    return !!member && this.tacticsRound!.relayDraft(member, move);
  }

  resendTactics(playerId: PlayerId, matchId: string): boolean {
    if (this.handoffState !== 'active' || this.maintenance) return false;
    const member = this.tacticsMember(playerId, matchId);
    return !!member && this.tacticsRound!.resend(member);
  }

  private isRoundParticipant(member: RoomMember): boolean {
    return this.round?.isParticipant(member) ?? this.tacticsRound?.isParticipant(member) ?? false;
  }

  enqueue(playerId: PlayerId, actions: readonly InputAction[], matchId: string, controlTypes?: readonly ControlType[]): boolean {
    if (this.handoffState !== 'active' || this.maintenance || this.startHeld) return false;
    const round = this.round;
    const member = this.member(playerId);
    if (!round || !this.isActiveRound(matchId) || !member?.connected || member.spectator ||
      member.bot || !this.isRoundParticipant(member)) return false;
    if (!round.enqueue(member, actions, controlTypes)) return false;
    this.touch();
    return true;
  }

  acceptSnapshot(matchId: string, snapshot: MatchSnapshot): boolean {
    const restoringPausedHost = this.handoffState === 'restored' && (this.deps.maintenance?.() ?? false);
    if ((!restoringPausedHost && this.handoffState !== 'active') || (!restoringPausedHost && this.maintenance)) return false;
    const round = this.round;
    return !!round && this.isActiveRound(matchId) && round.acceptSnapshot(snapshot);
  }

  acceptReplay(matchId: string, replay: MatchReplay): boolean {
    if (this.handoffState !== 'active' || this.maintenance) return false;
    return this.isActiveRound(matchId) && (this.round?.acceptReplay(replay) ?? false);
  }

  finishRound(matchId: string, snapshot: MatchSnapshot): CompletedRoomRound | null {
    if (this.handoffState !== 'active' || this.maintenance) return null;
    const round = this.round;
    if (!round || !this.isActiveRound(matchId)) return null;
    const ranked = round.leaderboardEligibility.state === 'eligible';
    const completed = round.finish(
      snapshot,
      () => !this.disposed && this.round === round && this.phase === 'results',
      (member) => this.retained(member),
    );
    if (!completed) return null;
    const humans = round.humanClientIds;
    logGameFinished({
      kind: 'realtime', matchType: matchTypeOf(round.config), gameMode: round.config.gameMode, room: this.code,
      humans: humans.length, bots: round.botCount, spectators: this.watchingSpectators(), length: snapshot.tick,
      botAssisted: round.botAssisted, ranked: ranked && !round.botAssisted, tournament: this.tournament !== null,
      players: playerTags(humans), wire: this.wire.stats,
    });
    this.currentPhase = 'results';
    this.scheduleDeadline();
    this.ensureHost();
    this.invalidateReadiness();
    return completed;
  }

  returnToLobby(playerId: PlayerId, matchId: string): boolean {
    const member = this.member(playerId);
    if (this.disposed || this.tournament || this.party || this.handoffState !== 'active' || this.maintenance || !member?.host || !member.connected || this.phase !== 'results' ||
      this.roundId !== matchId) return false;
    return this.resetToLobby();
  }

  private resetToLobby(): boolean {
    this.roundHost = null;
    this.handoffRoundResumeOnly = false;
    for (let index = this.members.length - 1; index >= 0; index--) {
      const absent = this.members[index]!;
      if (absent.bot || absent.connected || (this.party && !absent.spectator)) continue;
      this.members.splice(index, 1);
    }
    const tactics = this.tacticsRound;
    if (tactics) {
      tactics.dispose();
      this.tacticsRound = null;
      this.currentPhase = 'lobby';
      this.ensureHost();
      this.invalidateReadiness();
      return true;
    }
    const round = this.round;
    if (!round) return false;
    round.dispose();
    this.round = null;
    this.currentPhase = 'lobby';
    this.ensureHost();
    this.invalidateReadiness();
    return true;
  }

  get matchConfig(): MatchConfig | null {
    return this.round?.config ?? null;
  }

  get recordMaxTicks(): number | undefined {
    return this.round?.recordMaxTicks;
  }

  get matchSnapshot(): MatchSnapshot | null {
    return this.round?.snapshot ?? null;
  }

  runningMatch(): ServerMessage | null {
    return this.round?.runningMatch() ?? null;
  }

  sendJoined(member: RoomMember): void {
    if (!this.retained(member)) return;
    member.send?.({
      type: 'joined',
      protocolVersion: member.protocolVersion,
      serverProtocolVersion: this.deps.networkProtocolVersion ?? NETWORK_PROTOCOL_VERSION,
      minProtocolVersion: this.deps.minNetworkProtocolVersion ?? MIN_NETWORK_PROTOCOL_VERSION,
      playerId: member.id,
      resumeToken: member.resumeToken,
      resumeGeneration: member.resumeGeneration ?? 0,
      room: this.state(),
    });
  }

  catchUp(member: RoomMember): void {
    if (!this.retained(member)) return;
    this.round?.catchUp(member);
    this.tacticsRound?.catchUp(member);
    // The catch-up snapshot is not the delta base, so the next broadcast is full for everyone.
    if (this.round) this.snapshotBase = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.handoffBarrierTimer !== null) clearTimeout(this.handoffBarrierTimer);
    this.handoffBarrierTimer = null;
    if (this.deadlineTimer !== null) clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
    this.deadlineAt = Infinity;
    const round = this.round;
    this.round = null;
    this.currentPhase = 'lobby';
    round?.dispose();
    this.tacticsRound?.dispose();
    this.tacticsRound = null;
    this.roundHost = null;
    this.awayHost = null;
    this.botRunnerMember = null;
    this.botRunnerSend = null;
    this.botRunnerMatchId = null;
    this.botAssignmentKey = '';
    for (const member of this.members) {
      member.send = null;
      member.connected = false;
      member.host = false;
      member.botRunner = false;
    }
    this.members.length = 0;
    this.blockedIdentities.clear();
    this.blockedTokens.clear();
    this.revision++;
  }

  private invalidateReadiness(): void {
    this.revision++;
    for (const member of this.members) member.ready = member.bot !== undefined;
    this.touch();
  }

  touch(): void {
    if (this.handoffState === 'active') this.lastActivityAt = this.deps.now();
  }
}
