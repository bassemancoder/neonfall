import { INPUT_ACTIONS, type InputAction } from '@neonfall/core/engine/actions';
import type { PlayerId } from '@neonfall/core/engine/types';
import type { Clock } from '@neonfall/core/host';
import { isRemoteBotPlan } from '@neonfall/core/bot';
import {
  ACCOUNT_OWNER_PREFIX,
  ANON_GUEST_PROTOCOL,
  GUEST_GAMER_TAG_PROTOCOL,
  isAccountMarker,
  isAnonGuestTag,
  isGuestPlayerId,
  isRoomCode,
  isValidGamerTag,
  isValidNickname,
  NETWORK_PROTOCOL_VERSION,
  PLAYER_ABSENCE_MS,
  normalizeRoomCode,
  parseTacticsMove,
  shardOf,
  type ClientMessage,
  type ControlType,
  type RoomErrorCode,
} from '@neonfall/core/net';
import { isSupportedProtocolVersion, MIN_NETWORK_PROTOCOL_VERSION } from '@neonfall/core/net/protocol';
import { validateClientMessage } from '@neonfall/contract/validators';
import {
  hasForbiddenRoomSettings, parseRoomSettings, retainedMemberMinimumProtocol, roomMinimumProtocol,
  type CompletedRoomRound, type Room, type RoomMember, type RoomResumeProof,
} from '../rooms/Room';
import type { RoomRegistry } from '../rooms/RoomRegistry';
import { startMatch } from './startMatch';
import type { SendServerMessage } from './transport';
import { AuthenticationRequired, type AccountPrincipal } from '../auth/session';
import { downgradeServerMessage, type ServerMessageDowngrade } from './downgrade';

/**
 * A human cannot out-drag this; anything faster is a script and gets dropped. Dragging
 * down emits one step per cell, so a single fast descent is worth ~20 actions on its own.
 */
const MAX_ACTIONS_PER_SECOND = 240;
/** A runner sends one placement per CPU piece plus replans; six Ace seats stay well under this. */
const MAX_BOT_MESSAGES_PER_SECOND = 120;

/** Latency changes constantly, so the roster is refreshed on a slower cadence. */
const ROOM_PUBLISH_MS = 3000;

export const HEARTBEAT_TIMEOUT_MS = 15_000;

const KNOWN_ACTIONS: ReadonlySet<string> = new Set(INPUT_ACTIONS);
const FORBIDDEN_LOBBY_FEEDBACK_KEYS = ['playerId', 'name', 'text', 'recipient', 'sentAt', 'resumeToken', 'accountSessionId'] as const;

function isInputAction(value: unknown): value is InputAction {
  return typeof value === 'string' && KNOWN_ACTIONS.has(value);
}

/**
 * Guests from `ANON_GUEST_PROTOCOL` on may only use a dealt Anon-##### tag; protocol 31 on, the gamer
 * tag format. Older tabs keep the earlier rule until MIN reaches each cutoff.
 */
function acceptableName(name: string, protocolVersion: number, account: boolean): boolean {
  if (!account && protocolVersion >= ANON_GUEST_PROTOCOL) return isAnonGuestTag(name);
  if (name.trim() === '') return true;
  if (!account && protocolVersion >= GUEST_GAMER_TAG_PROTOCOL) return isValidGamerTag(name);
  return isValidNickname(name);
}

function hasForbiddenLobbyFeedbackFields(value: unknown): boolean {
  try {
    return typeof value === 'object' && value !== null && !Array.isArray(value) &&
      FORBIDDEN_LOBBY_FEEDBACK_KEYS.some((key) => key in value);
  } catch {
    return true;
  }
}

type JoinMessage = Extract<ClientMessage, { type: 'join' }>;

function validateJoin(message: JoinMessage): JoinMessage | null {
  const { resumeToken, resumeMatchId, resumeGeneration, rejoin, clientId, accountSessionId } = message;
  if (clientId !== undefined && !isGuestPlayerId(clientId)) return null;
  if (accountSessionId !== undefined && (!isAccountMarker(accountSessionId) || clientId !== undefined)) return null;
  if (resumeMatchId !== undefined && (!resumeToken || resumeGeneration === undefined)) return null;
  if (resumeGeneration !== undefined && !resumeToken) return null;
  if (rejoin !== undefined && (!resumeToken || !resumeMatchId)) return null;
  return message;
}

function validateInput(message: Extract<ClientMessage, { type: 'input' }>): Extract<ClientMessage, { type: 'input' }> | null {
  const suppliedControlTypes = message.controlTypes;
  if (Object.prototype.hasOwnProperty.call(message, 'controlTypes') && suppliedControlTypes === undefined) return null;
  if (suppliedControlTypes !== undefined && suppliedControlTypes.length !== message.actions.length) return null;
  const actions: InputAction[] = [];
  const controlTypes: ControlType[] = [];
  message.actions.forEach((action, index) => {
    if (!isInputAction(action)) return;
    actions.push(action);
    if (suppliedControlTypes) controlTypes.push(suppliedControlTypes[index]!);
  });
  return {
    type: 'input', matchId: message.matchId, actions,
    ...(suppliedControlTypes === undefined ? {} : { controlTypes }),
  };
}

/**
 * The schema owns wire shape; the remaining checks enforce cross-field room semantics.
 */
function validate(raw: unknown): ClientMessage | null {
  try {
    if (typeof raw === 'object' && raw !== null) {
      const candidate = raw as Record<string, unknown>;
      if (candidate.type === 'configure' && hasForbiddenRoomSettings(candidate.settings)) return null;
      if (candidate.type === 'lobbyFeedback' && hasForbiddenLobbyFeedbackFields(candidate)) return null;
    }
    if (!validateClientMessage(raw)) return null;
    const message = raw as ClientMessage;

    switch (message.type) {
      case 'join':
        return validateJoin(message);
      case 'configure': {
        const settings = parseRoomSettings(message.settings);
        return settings ? { ...message, settings } : null;
      }
      case 'input':
        return validateInput(message);
      case 'tacticsTurn':
      case 'tacticsDraft':
      case 'botTacticsTurn': {
        const move = parseTacticsMove(message.move);
        return move ? { ...message, move } : null;
      }
      case 'botPlan':
        return isRemoteBotPlan(message.plan) ? message : null;
      case 'start':
        return message.accountSessionId === undefined || isAccountMarker(message.accountSessionId) ? message : null;
      default:
        return message;
    }
  } catch {
    return null;
  }
}

export interface ConnectionDeps {
  registry: RoomRegistry;
  now: () => number;
  createClock?: () => Clock;
  /** Resolved from the socket's address, never from anything the client sent. */
  country?: string;
  onMatchFinished?: (round: CompletedRoomRound) => void;
  verifyAccount?: (sessionId: string) => Promise<AccountPrincipal>;
  protocolVersionRange?: { min: number; max: number };
  downgradeServerMessage?: ServerMessageDowngrade;
  minimumRoomProtocol?: typeof roomMinimumProtocol;
  heartbeatTimeoutMs?: number;
  closeSocket?: () => void;
  /** Lets the tournament coordinator start a game as soon as both players are present. */
  onTournamentPresence?: (room: Room) => void;
  /** Lets the party coordinator start a game as soon as every seat is claimed. */
  onPartyPresence?: (room: Room) => void;
}

class InputWindow {
  readonly matchId: string;
  readonly expiresAt: number;
  private remaining: number;

  constructor(matchId: string, expiresAt: number, limit = MAX_ACTIONS_PER_SECOND) {
    this.matchId = matchId;
    this.expiresAt = expiresAt;
    this.remaining = limit;
  }

  take(count: number): boolean {
    if (count > this.remaining) return false;
    this.remaining -= count;
    return true;
  }
}

class RoomBinding {
  readonly room: Room;

  private readonly member: RoomMember;
  private readonly send: SendServerMessage;
  private inputWindow: InputWindow | null = null;
  private botWindow: InputWindow | null = null;
  private ping: { id: number; sentAt: number } | null = null;
  private lastRoomPublish = 0;
  private disposed = false;

  constructor(room: Room, member: RoomMember, send: SendServerMessage) {
    this.room = room;
    this.member = member;
    this.send = send;
  }

  get currentMember(): RoomMember | null {
    return !this.disposed && this.room.member(this.member.id) === this.member &&
      this.member.send === this.send ? this.member : null;
  }

  takeActions(matchId: string, count: number, now: number): boolean {
    if (!this.inputWindow || this.inputWindow.matchId !== matchId ||
      now >= this.inputWindow.expiresAt) {
      this.inputWindow = new InputWindow(matchId, now + 1000);
    }
    return this.inputWindow.take(count);
  }

  takeBotMessage(matchId: string, now: number): boolean {
    if (!this.botWindow || this.botWindow.matchId !== matchId || now >= this.botWindow.expiresAt) {
      this.botWindow = new InputWindow(matchId, now + 1000, MAX_BOT_MESSAGES_PER_SECOND);
    }
    return this.botWindow.take(1);
  }

  beginPing(id: number, now: number): void {
    this.ping = { id, sentAt: now };
  }

  pingAge(now: number): number | null {
    return this.ping ? Math.max(0, now - this.ping.sentAt) : null;
  }

  receivePong(id: number, now: number, timeoutMs: number): number | null {
    if (!this.ping || id !== this.ping.id) return null;
    const elapsed = this.pingAge(now)!;
    if (elapsed >= timeoutMs) return null;
    this.ping = null;
    return elapsed;
  }

  shouldPublishRoom(now: number): boolean {
    if (now - this.lastRoomPublish < ROOM_PUBLISH_MS) return false;
    this.lastRoomPublish = now;
    return true;
  }

  dispose(heartbeatExpired = false, left = false): Room | null {
    if (this.disposed) return null;
    const member = this.currentMember;
    this.disposed = true;
    this.inputWindow = null;
    this.botWindow = null;
    this.ping = null;
    if (!member) return null;
    this.room.disconnect(member.id, heartbeatExpired ? 0 : PLAYER_ABSENCE_MS, left);
    return this.room;
  }
}

/**
 * One player's socket, expressed without any socket types so it can be driven directly
 * in tests. Holds the link to a membership whose seat and role may change.
 */
export class Connection {
  private readonly deps: ConnectionDeps;
  private readonly send: SendServerMessage;
  private clientProtocolVersion: number;

  private binding: RoomBinding | null = null;
  private pingId = 0;
  private pendingAuth: object | null = null;

  constructor(deps: ConnectionDeps, send: SendServerMessage) {
    this.deps = deps;
    this.clientProtocolVersion = deps.protocolVersionRange?.max ?? NETWORK_PROTOCOL_VERSION;
    const downgrade = deps.downgradeServerMessage ?? downgradeServerMessage;
    this.send = (message, encoded) => {
      if (encoded !== undefined) return send(message, encoded);
      return send(downgrade(message, this.clientProtocolVersion));
    };
  }

  get joined(): boolean {
    return this.binding?.currentMember != null;
  }

  handle(raw: unknown): void {
    if (!this.deps.registry.runtimeAllowed) {
      this.deps.closeSocket?.();
      return;
    }
    try {
      if (typeof raw === 'object' && raw !== null && (raw as Record<string, unknown>).type === 'join') {
        const version = (raw as Record<string, unknown>).protocolVersion;
        const range = this.deps.protocolVersionRange;
        if (!isSupportedProtocolVersion(version, range?.min ?? MIN_NETWORK_PROTOCOL_VERSION,
          range?.max ?? NETWORK_PROTOCOL_VERSION)) {
          return this.fail('versionMismatch', 'This client uses an incompatible network version. Reload to update.');
        }
        this.clientProtocolVersion = version;
      }
    } catch {
      return this.fail('badRequest', 'Unrecognised message.');
    }
    const message = validate(raw);
    if (!message) return this.fail('badRequest', 'Unrecognised message.');

    switch (message.type) {
      case 'join':
        this.onJoin(message);
        break;
      case 'configure':
        this.onConfigure(message);
        break;
      case 'ready':
        this.withLobby(message.lobbyRevision, (room, playerId) => {
          if (!room.setReady(playerId, message.ready, message.lobbyRevision)) {
            return this.fail('badRequest', 'Only a connected playing human can ready up.');
          }
          this.publishRoom(room);
        });
        break;
      case 'lobbyFeedback':
        this.withSeat((room, playerId) => {
          if (room.lobbyRevision !== message.lobbyRevision) {
            return this.fail('staleRound', 'The lobby changed. Review it before trying again.');
          }
          if (!room.acceptsFeedback) return this.fail('roomStarted', 'Presets are not available during this match.');
          const error = room.sendLobbyFeedback(playerId, message.preset, message.lobbyRevision);
          if (error) this.fail(error, error === 'tooManyRequests'
            ? 'Wait a moment before sending another preset.' : 'Only connected humans in the room can send presets.');
        });
        break;
      case 'start':
        this.onStart(message);
        break;
      case 'returnToLobby':
        this.withSeat((room, playerId) => {
          if (!room.member(playerId)?.host) return this.fail('notHost', 'Only the host can return to the lobby.');
          if (!room.returnToLobby(playerId, message.matchId)) {
            return this.fail('staleRound', 'That completed round is no longer current.');
          }
          this.publishRoom(room);
        });
        break;
      case 'spectate':
        this.withLobby(message.lobbyRevision, (room, playerId) => {
          if (message.playerId !== playerId) return this.fail('badRequest', 'You can only change your own role.');
          if (!room.setSpectator(playerId, message.playerId, message.spectator, message.lobbyRevision)) {
            return this.fail('badRequest', 'That seat or spectator role is not available.');
          }
          this.publishRoom(room);
        });
        break;
      case 'addBot':
        this.withLobby(message.lobbyRevision, (room, playerId) => {
          if (!room.member(playerId)?.host) return this.fail('notHost', 'Only the host can add a CPU.');
          if (!room.addBot(playerId, { difficulty: message.difficulty }, message.lobbyRevision)) {
            return this.fail('roomFull', 'That room has no free playing seats.');
          }
          this.publishRoom(room);
        });
        break;
      case 'removeBot':
        this.withLobby(message.lobbyRevision, (room, playerId) => {
          if (!room.member(playerId)?.host) return this.fail('notHost', 'Only the host can remove a CPU.');
          if (!room.removeBot(playerId, message.playerId, message.lobbyRevision)) {
            return this.fail('badRequest', 'That playing seat is not a CPU.');
          }
          this.publishRoom(room);
        });
        break;
      case 'kick':
        this.withLobby(message.lobbyRevision, (room, playerId) => {
          if (!room.member(playerId)?.host) return this.fail('notHost', 'Only the host can kick a member.');
          if (!room.kick(playerId, message.playerId, message.lobbyRevision)) {
            return this.fail('badRequest', 'That member cannot be kicked, or this room has reached its kick limit.');
          }
          this.publishRoom(room);
        });
        break;
      case 'input':
        this.onInput(message);
        break;
      case 'tacticsTurn':
      case 'tacticsDraft':
        this.onTactics(message);
        break;
      case 'botRunner':
        this.withSeat((room, playerId) => room.setBotRunner(playerId, message.available));
        break;
      case 'botPlan':
      case 'botTacticsTurn':
        this.onBotMessage(message);
        break;
      case 'pong':
        this.onPong(message.id);
        break;
      case 'leave':
        this.close(false, true);
        break;
      default:
        this.fail('badRequest', 'Unrecognised message.');
    }
  }

  close(heartbeatExpired = false, left = false): void {
    this.pendingAuth = null;
    const binding = this.binding;
    this.binding = null;
    const room = binding?.dispose(heartbeatExpired, left);
    if (!room) return;
    this.publishRoom(room);
  }

  private bind(room: Room, member: RoomMember): void {
    const binding = new RoomBinding(room, member, this.send);
    this.binding = binding;
    member.closeConnection = () => {
      if (this.binding !== binding) return;
      if (!binding.currentMember) {
        if (!room.retiredAfterHandoff) return;
        this.close();
        this.deps.closeSocket?.();
        return;
      }
      this.close(true);
      this.deps.closeSocket?.();
    };
  }

  private onJoin(message: Extract<ClientMessage, { type: 'join' }>): void {
    if (this.binding) return this.fail('badRequest', 'Already in a room.');
    if (this.pendingAuth) return this.fail('tooManyRequests', 'Account verification is already pending.');
    if (message.accountSessionId) {
      this.authenticate(message.accountSessionId, account => this.joinVerified(message, account));
    } else this.joinVerified(message, null);
  }

  private joinVerified(message: Extract<ClientMessage, { type: 'join' }>, account: AccountPrincipal | null): void {
    if (this.binding) return this.fail('badRequest', 'Already in a room.');

    const code = normalizeRoomCode(message.code);
    if (!isRoomCode(code)) return this.fail('roomNotFound', 'That room code is not valid.');

    // Routing is derived from the code, so a stray join means the client used a stale map.
    if (shardOf(code) !== this.deps.registry.shardId) {
      return this.fail('wrongShard', 'That room lives on another server.');
    }

    const room = this.deps.registry.get(code);
    if (!room) return this.fail('roomNotFound', 'No room with that code.');
    if (this.deps.registry.maintenance) return this.fail('roomNotFound', 'This server is temporarily unavailable.');
    room.checkDeadlines();
    if (this.deps.registry.get(code) !== room) return this.fail('roomNotFound', 'That room has closed.');
    const settings = room.state();
    const resumable = message.resumeToken ? room.memberByToken(message.resumeToken) : undefined;
    const minimum = (this.deps.minimumRoomProtocol ?? roomMinimumProtocol)(settings);
    // A seat admitted before a newer room capability may come back on the same page, never an older one.
    const floor = resumable
      ? Math.max(retainedMemberMinimumProtocol(settings), Math.min(minimum, resumable.protocolVersion)) : minimum;
    if (message.protocolVersion < floor) {
      return this.fail('versionMismatch', 'Refresh your client to join this room.');
    }
    if (room.isBlocked(account?.ownerId ?? message.clientId, message.resumeToken)) {
      return this.fail('kicked', 'The host removed you from this room. You cannot rejoin it.');
    }
    if (room.isTournament) return this.joinTournament(room, message, account);
    if (room.isParty) return this.joinParty(room, message, account);

    const resuming = message.resumeToken ? room.memberByToken(message.resumeToken) : undefined;
    if (room.resumeOnlyAfterHandoff && !resuming) {
      return this.fail('resumeUnavailable', 'That saved round is no longer available. Join a new room instead.');
    }
    if (message.resumeMatchId !== undefined && (room.roundId !== message.resumeMatchId ||
      (!resuming && !room.resumeOnlyAfterHandoff))) {
      return this.fail('resumeUnavailable', 'That saved round is no longer available. Join a new room instead.');
    }
    if (resuming && message.resumeToken) {
      const owned = resuming.clientId?.startsWith(ACCOUNT_OWNER_PREFIX) === true;
      if ((owned && (!account || account.ownerId !== resuming.clientId || account.sessionId !== resuming.accountSessionId)) ||
        (!owned && account)) return this.fail('authenticationRequired', 'Sign in with the original room account.');
      if (!message.rejoin && message.resumeGeneration !== undefined &&
        message.resumeGeneration !== (resuming.resumeGeneration ?? 0)) {
        return this.fail('membershipReplaced', 'This seat was rejoined in another tab.');
      }
      const proof: RoomResumeProof = {
        resumeToken: message.resumeToken,
        ...(message.resumeMatchId === undefined ? {} : { resumeMatchId: message.resumeMatchId }),
        ...(message.resumeGeneration === undefined ? {} : { resumeGeneration: message.resumeGeneration }),
        ...(message.rejoin === undefined ? {} : { rejoin: message.rejoin }),
        ...(message.role === undefined ? {} : { role: message.role }),
      };
      if (!room.resumeStatus(proof, account)) {
        return this.fail('resumeUnavailable', 'That membership is no longer available.');
      }
      if (!room.resume(resuming, this.send, message.rejoin, message.protocolVersion, proof, account)) {
        return this.fail('resumeUnavailable', 'That membership is no longer available.');
      }
      this.bind(room, resuming);
      room.sendJoined(resuming);
      room.catchUp(resuming);
      this.publishRoom(room);
      return;
    }

    const nickname = account?.leaderboardName ?? message.nickname;
    if (!acceptableName(nickname, message.protocolVersion, account !== null)) {
      return this.fail('badNickname', 'Please choose another gamer tag.');
    }

    // A match in progress can still be watched; only a seat is out of the question.
    if (message.role === 'player') {
      if (room.phase !== 'lobby') return this.fail('roomStarted', 'That round has already started. You can choose Watch instead.');
      if (room.isFull) return this.fail('roomFull', 'That room has no free playing seats.');
    }
    const spectator = message.role === 'spectator' || room.phase !== 'lobby' || room.isFull;
    if (spectator && room.spectatorsFull) {
      return this.fail(
        message.role === 'spectator' ? 'spectatorsFull' : room.phase !== 'lobby' ? 'roomStarted' : 'roomFull',
        'That room has no room for another watcher.',
      );
    }

    const member = room.join(nickname, this.send, spectator, {
      ...(account ? {
        clientId: account.ownerId, accountSessionId: account.sessionId, profileAccount: account.account, leaderboardName: account.leaderboardName,
      } :
        message.clientId === undefined ? {} : { clientId: message.clientId }),
      ...(this.deps.country === undefined ? {} : { country: this.deps.country }),
      protocolVersion: message.protocolVersion,
    }, message.rotationMode);
    this.bind(room, member);

    room.sendJoined(member);
    room.catchUp(member);

    this.publishRoom(room);
  }

  private joinTournament(room: Room, message: Extract<ClientMessage, { type: 'join' }>, account: AccountPrincipal | null): void {
    const admission = room.tournamentAdmission(account?.ownerId);
    if (admission.kind === 'reject') return this.fail(admission.code, admission.message);
    if (admission.kind === 'resume') {
      // The seat belongs to the account, so a reload or second tab reclaims it without a resume token.
      if (!room.resume(admission.member, this.send, true, message.protocolVersion)) {
        return this.fail('resumeUnavailable', 'That tournament seat is no longer available.');
      }
      this.bind(room, admission.member);
      room.sendJoined(admission.member);
      room.catchUp(admission.member);
      this.publishRoom(room);
      this.deps.onTournamentPresence?.(room);
      return;
    }
    const nickname = account?.leaderboardName ?? message.nickname;
    if (!acceptableName(nickname, message.protocolVersion, account !== null)) return this.fail('badNickname', 'Please choose another gamer tag.');
    const member = room.join(nickname, this.send, admission.kind === 'spectator', {
      ...(account ? {
        clientId: account.ownerId, accountSessionId: account.sessionId, profileAccount: account.account, leaderboardName: account.leaderboardName,
      } :
        message.clientId === undefined ? {} : { clientId: message.clientId }),
      ...(this.deps.country === undefined ? {} : { country: this.deps.country }),
      protocolVersion: message.protocolVersion,
    }, message.rotationMode);
    this.bind(room, member);
    room.sendJoined(member);
    room.catchUp(member);
    this.publishRoom(room);
    this.deps.onTournamentPresence?.(room);
  }

  /** Party games: the seat reserved for this identity (or resume token), else a watcher's place. */
  private joinParty(room: Room, message: Extract<ClientMessage, { type: 'join' }>, account: AccountPrincipal | null): void {
    const admission = room.partyAdmission(account?.ownerId ?? message.clientId, message.resumeToken);
    if (admission.kind === 'reject') return this.fail(admission.code, admission.message);
    if (admission.kind === 'resume') {
      if (!room.resume(admission.member, this.send, true, message.protocolVersion)) {
        return this.fail('resumeUnavailable', 'That party seat is no longer available.');
      }
      this.bind(room, admission.member);
      room.sendJoined(admission.member);
      room.catchUp(admission.member);
      this.publishRoom(room);
      this.deps.onPartyPresence?.(room);
      return;
    }
    const nickname = account?.leaderboardName ?? message.nickname;
    if (!acceptableName(nickname, message.protocolVersion, account !== null)) return this.fail('badNickname', 'Please choose another gamer tag.');
    const member = room.join(nickname, this.send, true, {
      ...(account ? {
        clientId: account.ownerId, accountSessionId: account.sessionId, profileAccount: account.account, leaderboardName: account.leaderboardName,
      } :
        message.clientId === undefined ? {} : { clientId: message.clientId }),
      ...(this.deps.country === undefined ? {} : { country: this.deps.country }),
      protocolVersion: message.protocolVersion,
    }, message.rotationMode);
    this.bind(room, member);
    room.sendJoined(member);
    room.catchUp(member);
    this.publishRoom(room);
  }

  private onConfigure(message: Extract<ClientMessage, { type: 'configure' }>): void {
    this.withLobby(message.lobbyRevision, (room, playerId) => {
      if (!room.member(playerId)?.host) {
        return this.fail('notHost', 'Only the host can change the match settings.');
      }
      if (!room.configure(playerId, message.settings, message.lobbyRevision)) {
        return this.fail('badRequest', 'Those settings are not available.');
      }
      this.publishRoom(room);
    });
  }

  private onStart(message: Extract<ClientMessage, { type: 'start' }>): void {
    this.withLobby(message.lobbyRevision, (room, playerId) => {
      if (!room.member(playerId)?.host) {
        return this.fail('notHost', 'Only the host can start the match.');
      }
      const member = room.member(playerId)!;
      const binding = this.binding;
      const start = () => {
        if (this.binding !== binding || binding?.currentMember !== member) return;
        if (room.lobbyRevision !== message.lobbyRevision || room.phase !== 'lobby' || !member.host) {
          return this.fail('staleRound', 'The lobby changed. Review it before trying again.');
        }
        if (room.isTactics ? !room.startTactics(playerId, message.lobbyRevision)
          : !startMatch(room, playerId, message.lobbyRevision, this.deps.createClock?.(), this.deps.onMatchFinished)) {
          return this.fail('notReady', 'Every connected human player must be ready; missions need at least two pilots.');
        }
        this.publishRoom(room);
      };
      if (member.accountSessionId) {
        if (message.accountSessionId !== member.accountSessionId) return this.fail('authenticationRequired', 'The original account session is required.');
        this.authenticate(message.accountSessionId, account => {
          if (account.ownerId !== member.clientId) return this.fail('authenticationRequired', 'The original account is required.');
          start();
        });
      } else if (message.accountSessionId) this.fail('authenticationRequired', 'Rejoin the room to change identity.');
      else start();
    });
  }

  private authenticate(sessionId: string, accept: (account: AccountPrincipal) => void): void {
    if (!this.deps.verifyAccount) return this.fail('authenticationRequired', 'Account sign-in is required.');
    if (this.pendingAuth) return this.fail('tooManyRequests', 'Account verification is already pending.');
    const operation = {};
    this.pendingAuth = operation;
    void (async () => {
      try {
        const account = await this.deps.verifyAccount!(sessionId);
        if (this.pendingAuth !== operation) return;
        if (account.sessionId !== sessionId) throw new AuthenticationRequired();
        accept(account);
      } catch (error) {
        if (this.pendingAuth === operation) this.fail(error instanceof AuthenticationRequired ? 'authenticationRequired' : 'authenticationUnavailable',
          error instanceof AuthenticationRequired ? 'Sign in again with the original account.' : 'Account verification is temporarily unavailable.');
      } finally {
        if (this.pendingAuth === operation) this.pendingAuth = null;
      }
    })();
  }

  private onTactics(message: Extract<ClientMessage, { type: 'tacticsTurn' | 'tacticsDraft' }>): void {
    const binding = this.binding;
    const member = binding?.currentMember;
    if (!binding || !member) return this.fail('badRequest', 'Join a room first.');
    if (member.spectator) return this.fail('badRequest', 'Spectators cannot send game input.');
    const room = binding.room;
    // Checked before charging the window, which a changed match ID would otherwise reset.
    if (room.roundId !== message.matchId) {
      return message.type === 'tacticsTurn' ? this.fail('staleRound', 'That playing round is no longer current.') : undefined;
    }
    if (!binding.takeActions(message.matchId, 1, this.deps.now())) {
      return this.fail('tooManyRequests', 'Input is arriving too quickly.');
    }
    const accepted = message.type === 'tacticsTurn'
      ? room.tacticsTurn(member.id, message.matchId, message.move)
      : room.tacticsDraft(member.id, message.matchId, message.move);
    // A rejected turn resends the current state, which hands the controls back to its sender.
    if (!accepted && message.type === 'tacticsTurn' && !room.resendTactics(member.id, message.matchId)) {
      this.fail('staleRound', 'That turn is no longer current.');
    }
  }

  /** Only the assigned runner's page may steer CPU seats; a stale plan after a hand-off is simply dropped. */
  private onBotMessage(message: Extract<ClientMessage, { type: 'botPlan' | 'botTacticsTurn' }>): void {
    const binding = this.binding;
    const member = binding?.currentMember;
    if (!binding || !member) return this.fail('badRequest', 'Join a room first.');
    if (!binding.takeBotMessage(message.matchId, this.deps.now())) {
      return this.fail('tooManyRequests', 'CPU plans are arriving too quickly.');
    }
    if (message.type === 'botPlan') binding.room.acceptBotPlan(member.id, message.matchId, message.playerId, message.plan);
    else binding.room.acceptBotTacticsTurn(member.id, message.matchId, message.playerId, message.move);
  }

  private onInput(message: Extract<ClientMessage, { type: 'input' }>): void {
    const binding = this.binding;
    binding?.room.checkDeadlines();
    const member = binding?.currentMember;
    if (!binding || !member) return this.fail('badRequest', 'Join a room first.');
    const room = binding.room;
    if (member.spectator) return this.fail('badRequest', 'Spectators cannot send game input.');
    if (!room.isActiveRound(message.matchId)) {
      return this.fail('staleRound', 'That playing round is no longer current.');
    }

    const now = this.deps.now();
    const actions = message.actions;
    if (!binding.takeActions(message.matchId, actions.length, now)) {
      return this.fail('tooManyRequests', 'Input is arriving too quickly.');
    }

    // A connection may only ever move its own piece.
    if (!room.enqueue(member.id, actions, message.matchId, message.controlTypes)) {
      // A handover pause or a tournament start countdown is expected: the round resumes without these inputs.
      if (room.maintenance || room.startHeld) return;
      this.fail('badRequest', 'This membership is not a participant in that round.');
    }
  }

  /** Called on a timer by the server; one outstanding ping at a time. */
  heartbeat(): boolean {
    const binding = this.binding;
    binding?.room.checkDeadlines();
    if (!binding?.currentMember) return false;

    const now = this.deps.now();
    const age = binding.pingAge(now);
    if (age !== null) return age < (this.deps.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS);

    const id = ++this.pingId;
    binding.beginPing(id, now);
    this.send({ type: 'ping', id });
    return true;
  }

  private onPong(id: number): void {
    const binding = this.binding;
    binding?.room.checkDeadlines();
    const member = binding?.currentMember;
    if (!binding || !member) return this.fail('badRequest', 'Join a room first.');

    const now = this.deps.now();
    const ping = binding.receivePong(id, now, this.deps.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS);
    if (ping === null) return;
    binding.room.setPing(member.id, ping);

    // The roster carries latency, but resending it every exchange would be wasteful.
    if (binding.shouldPublishRoom(now)) this.publishRoom(binding.room);
  }

  private withSeat(run: (room: Room, playerId: PlayerId) => void): void {
    const binding = this.binding;
    const member = binding?.currentMember;
    if (!binding || !member) return this.fail('badRequest', 'Join a room first.');
    run(binding.room, member.id);
  }

  private withLobby(lobbyRevision: number, run: (room: Room, playerId: PlayerId) => void): void {
    this.withSeat((room, playerId) => {
      if (room.lobbyRevision !== lobbyRevision) {
        return this.fail('staleRound', 'The lobby changed. Review it before trying again.');
      }
      if (room.phase !== 'lobby') return this.fail('roomStarted', 'Return to the lobby before changing the next round.');
      run(room, playerId);
    });
  }

  private publishRoom(room: Room): void {
    room.broadcast({ type: 'room', room: room.state() });
  }

  private fail(code: RoomErrorCode, message: string): void {
    this.send({ type: 'error', code, message });
  }
}
