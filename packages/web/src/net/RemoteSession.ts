import type { InputAction } from '@neonfall/core/engine/actions';
import type { BotDifficulty } from '@neonfall/core/engine/bots';
import type { RotationMode } from '@neonfall/core/engine/types';
import type { BoardEvents, MatchConfig, MatchSnapshot, PlayerId } from '@neonfall/core/game';
import {
  isLobbyFeedbackPreset,
  parseRoomLeaderboardEligibility,
  LOBBY_FEEDBACK_COOLDOWN_MS,
  LOBBY_FEEDBACK_DURATION_MS,
  MAX_ROOM_PLAYERS,
  MAX_ROOM_SPECTATORS,
  NETWORK_PROTOCOL_VERSION,
  normalizeRoomCode,
  parseTacticsMove,
  type ClientMessage,
  type ControlType,
  type LobbyFeedback,
  type LobbyFeedbackPreset,
  type RoomErrorCode,
  type RoomJoinRole,
  type RoomLeaderboardEligibility,
  type RoomSettings,
  type RoomState,
  type ServerMessage,
  type ScoreSubmissionStatus,
  type TacticsMove,
  type TacticsRoundState,
} from '@neonfall/core/net';
import { isRoomGameMode } from '@neonfall/core/engine/modes/capabilities';
import { decodeWireFrame, encodeWireText } from '@neonfall/core/net/wireCodec';
import { SnapshotFollower } from '@neonfall/core/net/snapshotDelta';
import { validateServerMessage } from '@neonfall/contract/validators';
import type { ServerSnapshot as ContractServerSnapshot } from '@neonfall/contract/types';
import { loadPlayerId, loadSettings } from '@/app/persistence';
import { resolveRoomEndpoint, RoomResolutionConflictError } from './shards';
import { onlinePermission, subscribeConnectivity, type NetworkPermission } from './connectivity';
import { accountStore, type AccountIdentity } from './account';
import { RoomResumeLease, type RoomResumeTicket } from './roomResume';
import { BrowserBotRunner, type BotRunnerReply } from './botRunner';
import { toRuntimeSnapshot } from './runtimeSnapshot';
import { RoundRecorder, type RoundRecordingResult } from './roundRecording';

/** A snapshot message's frame as it arrived, kept so the finished round can be watched again. */
interface ReceivedFrame {
  data: unknown;
  full: boolean;
}

export interface LobbyFeedbackDisplay extends LobbyFeedback {
  sequence: number;
  expiresAt: number;
}

export interface LobbyFeedbackView {
  messages: readonly LobbyFeedbackDisplay[];
  canSend: boolean;
}

export type RemoteRoomState = RoomState & { maintenance?: boolean };

export interface RemoteSessionHandlers {
  onRoom: (room: RemoteRoomState) => void;
  onStarted: (config: MatchConfig, localPlayerId: PlayerId, snapshotHz: number, leaderboardEligibility?: RoomLeaderboardEligibility) => void;
  onSnapshot: (snapshot: MatchSnapshot, events: readonly BoardEvents[]) => void;
  onEnded: (matchId: string) => void;
  onError: (message: string) => void;
  onConnectionChange: (connected: boolean) => void;
  onTerminated?: (message: string, code?: RoomErrorCode) => void;
  onScoreStatus?: (matchId: string, status: ScoreSubmissionStatus) => void;
  onLobbyFeedback?: (view: LobbyFeedbackView) => void;
  onTacticsState?: (state: TacticsRoundState) => void;
  onTacticsDraft?: (matchId: string, move: TacticsMove) => void;
}

const RECONNECT_DELAYS_MS = [500, 1000, 2000, 4000, 8000];

/** Before the first successful join there is nothing to wait for, so fail fast instead. */
const INITIAL_ATTEMPT_LIMIT = 3;

/** A socket that is neither admitted nor closed by then is treated as dropped. */
const JOIN_DEADLINE_MS = 10_000;

/** How often a connected seat refreshes its saved ticket's last-seen time, well inside its expiry. */
const RECOVERY_REFRESH_MS = 30_000;

/** The server pings about every second, so a socket silent this long after the page returns is dead. */
const RESUME_PROBE_MS = 3_000;
const SERVER_MESSAGE_TYPES = new Set([
  'joined', 'room', 'lobbyFeedback', 'started', 'snapshot', 'snapshotDelta', 'tacticsState', 'tacticsDraft',
  'ping', 'ended', 'scoreStatus', 'error', 'botAssignment',
]);

function socketUrl(httpUrl: string): string {
  return httpUrl.replace(/^http/, 'ws');
}

function remember<T>(map: Map<string, T>, id: string, value: T): void {
  map.delete(id);
  map.set(id, value);
  if (map.size > 4) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function stripInvalidRoomEligibility(value: unknown): void {
  if (typeof value === 'object' && value !== null && 'leaderboardEligibility' in value &&
    parseRoomLeaderboardEligibility(value.leaderboardEligibility) === undefined) {
    Reflect.deleteProperty(value, 'leaderboardEligibility');
  }
}

/** Delta values are only shape-checked on arrival, so the rebuilt snapshot gets the full snapshot validation. */
function isRebuiltSnapshotValid(snapshot: MatchSnapshot, events: ContractServerSnapshot['events']): boolean {
  return validateServerMessage({ type: 'snapshot', events, snapshot: {
    ...snapshot, boards: snapshot.boards.map((board) => ({ ...board, cells: 'AAAA' })),
  } });
}

interface ConnectionAttemptHandlers {
  onOpen: (connection: RoomConnectionAttempt) => void;
  onMessage: (connection: RoomConnectionAttempt, message: unknown, data: unknown) => void;
  onClose: (connection: RoomConnectionAttempt) => void;
  onLookupFailure: (connection: RoomConnectionAttempt, message: string, retry: boolean) => void;
  onInvalidMessage: (connection: RoomConnectionAttempt) => void;
}

/** One shard lookup and WebSocket lifetime. Reconnects always get a fresh instance. */
class RoomConnectionAttempt {
  private socket: WebSocket | null = null;
  private disposed = false;
  private received = 0;
  private readonly lookup = new AbortController();
  private joinTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly handlers: ConnectionAttemptHandlers;
  private readonly resolve: (signal: AbortSignal) => Promise<string | null>;

  constructor(handlers: ConnectionAttemptHandlers, resolve: (signal: AbortSignal) => Promise<string | null>) {
    this.handlers = handlers;
    this.resolve = resolve;
  }

  async open(): Promise<void> {
    let base: string | null;
    try {
      base = await this.resolve(this.lookup.signal);
    } catch (error) {
      if (!this.disposed) {
        this.handlers.onLookupFailure(
          this,
          error instanceof Error ? error.message : 'Could not find the room server.',
          !(error instanceof RoomResolutionConflictError),
        );
      }
      return;
    }
    if (this.disposed) return;
    if (!base) {
      this.handlers.onLookupFailure(this, 'Could not reach the room server yet.', true);
      return;
    }

    const socket = new WebSocket(socketUrl(base));
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    this.joinTimer = setTimeout(() => {
      this.joinTimer = null;
      if (this.disposed || this.socket !== socket) return;
      this.socket = null;
      socket.close();
      this.handlers.onClose(this);
    }, JOIN_DEADLINE_MS);
    socket.addEventListener('open', () => {
      if (this.disposed || this.socket !== socket) {
        socket.close();
        return;
      }
      this.handlers.onOpen(this);
    });
    socket.addEventListener('message', (event) => {
      if (this.disposed || this.socket !== socket) return;
      this.received++;
      let message: unknown;
      try {
        message = JSON.parse(decodeWireFrame(event.data)) as unknown;
      } catch {
        this.handlers.onInvalidMessage(this);
        return;
      }
      this.handlers.onMessage(this, message, event.data);
    });
    socket.addEventListener('close', () => {
      if (this.disposed || this.socket !== socket) return;
      this.socket = null;
      this.admitted();
      this.handlers.onClose(this);
    });
    socket.addEventListener('error', () => {
      if (!this.disposed && this.socket === socket) socket.close();
    });
  }

  get messages(): number {
    return this.received;
  }

  post(message: ClientMessage): boolean {
    if (!this.disposed && this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(encodeWireText(JSON.stringify(message)));
      return true;
    }
    return false;
  }

  /** The server accepted this socket's membership, so it no longer needs a join deadline. */
  admitted(): void {
    if (this.joinTimer) clearTimeout(this.joinTimer);
    this.joinTimer = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.lookup.abort(new DOMException('Connection attempt ended', 'AbortError'));
    this.admitted();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }
}

/** Buffered protocol state and snapshot subscription for exactly one match. */
class RemoteRound {
  private started: Extract<ServerMessage, { type: 'started' }> | null = null;
  private snapshot: Extract<ServerMessage, { type: 'snapshot' }> | null = null;
  private ended = false;
  private notifiedEnd = false;
  private active = false;
  private suppressNextSnapshotEvents = false;
  private disposed = false;
  private snapshotSubscription: {
    handle: RemoteSessionHandlers['onSnapshot'];
  } | null = null;
  private recorder: RoundRecorder | null = new RoundRecorder();
  private readonly handlers: RemoteSessionHandlers;

  readonly matchId: string;

  constructor(matchId: string, handlers: RemoteSessionHandlers) {
    this.matchId = matchId;
    this.handlers = handlers;
  }

  acceptStarted(message: Extract<ServerMessage, { type: 'started' }>): void {
    if (this.disposed) return;
    const leaderboardEligibility = parseRoomLeaderboardEligibility(message.leaderboardEligibility);
    this.started = { type: 'started', config: message.config, snapshotHz: message.snapshotHz,
      ...(leaderboardEligibility ? { leaderboardEligibility } : {}) };
  }

  acceptSnapshot(
    message: Extract<ServerMessage, { type: 'snapshot' }>,
    roomIsResults: boolean,
    frame?: ReceivedFrame,
  ): void {
    if (this.disposed) return;
    const quiet = this.suppressNextSnapshotEvents;
    const accepted = quiet
      ? { ...message, events: [] }
      : message;
    this.suppressNextSnapshotEvents = false;
    // Catch-up after the end repeats the final boards; the recording is already complete.
    if (frame && this.snapshot?.snapshot.finished !== true) {
      this.recorder?.add({ tick: message.snapshot.tick, full: frame.full, quiet, data: frame.data });
    }
    this.snapshot = accepted;
    if (this.active) {
      this.deliverSnapshot(accepted);
      this.notifyEnded(roomIsResults);
    }
  }

  /** The finished round as this page received it; null while it is still playing or nothing was kept. */
  recording(): RoundRecordingResult {
    if (this.disposed || !this.started || !this.recorder || this.snapshot?.snapshot.finished !== true) return null;
    return this.recorder.recording(this.started.config);
  }

  /** A newer round started, so this one's frames are no longer needed. */
  dropRecording(): void {
    this.recorder = null;
  }

  prepareRestore(): void {
    if (!this.disposed) this.suppressNextSnapshotEvents = true;
  }

  markEnded(roomIsResults: boolean): void {
    if (this.disposed) return;
    this.ended = true;
    this.notifyEnded(roomIsResults);
  }

  activate(localPlayerId: PlayerId, roomIsResults: boolean): boolean {
    if (this.disposed || this.active || !this.started) return false;
    this.active = true;
    if (this.started.leaderboardEligibility) {
      this.handlers.onStarted(this.started.config, localPlayerId, this.started.snapshotHz, this.started.leaderboardEligibility);
    } else this.handlers.onStarted(this.started.config, localPlayerId, this.started.snapshotHz);
    if (this.snapshot) this.deliverSnapshot(this.snapshot);
    this.notifyEnded(roomIsResults);
    return true;
  }

  updateRoomPhase(roomIsResults: boolean): void {
    if (this.active) this.notifyEnded(roomIsResults);
  }

  setSnapshotHandler(handle: RemoteSessionHandlers['onSnapshot']): () => void {
    if (this.disposed) return () => {};
    const subscription = { handle };
    this.snapshotSubscription = subscription;
    queueMicrotask(() => {
      if (this.disposed || !this.active ||
        this.snapshotSubscription !== subscription || !this.snapshot) return;
      handle(this.snapshot.snapshot, []);
    });
    return () => {
      if (this.snapshotSubscription === subscription) this.snapshotSubscription = null;
    };
  }

  hasStarted(): boolean {
    return this.started !== null;
  }

  get multiplayer(): boolean {
    return this.started !== null && this.started.config.matchMode !== 'solo';
  }

  hasFinishedSnapshot(): boolean {
    return this.snapshot?.snapshot.finished === true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.active = false;
    this.started = null;
    this.snapshot = null;
    this.snapshotSubscription = null;
    this.recorder = null;
  }

  private deliverSnapshot(message: Extract<ServerMessage, { type: 'snapshot' }>): void {
    (this.snapshotSubscription?.handle ?? this.handlers.onSnapshot)(message.snapshot, message.events);
  }

  private notifyEnded(roomIsResults: boolean): void {
    if (this.disposed || !this.active || this.notifiedEnd ||
      !this.snapshot?.snapshot.finished || (!this.ended && !roomIsResults)) return;
    this.notifiedEnd = true;
    this.handlers.onEnded(this.matchId);
  }
}

/**
 * One room membership. It survives reconnect attempts and matches, preserving the resume token
 * while replacing connection attempts and round state at their actual lifetime boundaries.
 */
class RemoteRoomMembership {
  private connection: RoomConnectionAttempt | null = null;
  private resumeToken: string | null = null;
  private resumeGeneration = 0;
  private resumeMatchId: string | null = null;
  private rejoining = false;
  private readonly recovery: RoomResumeLease;
  private recoverySeenAt = 0;
  private warnedRecovery = false;
  private playerId: PlayerId | null = null;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private joined = false;
  private connectionJoined = false;
  private readonly feedback = new Map<PlayerId, LobbyFeedbackDisplay>();
  private feedbackTimer: ReturnType<typeof setTimeout> | null = null;
  private feedbackAvailableAt = 0;
  private feedbackSequence = 0;
  private unsubscribe: (() => void) | null = null;
  private room: RemoteRoomState | null = null;
  private activeRound: RemoteRound | null = null;
  private readonly rounds = new Map<string, RemoteRound>();
  private readonly retired = new Map<string, boolean>();
  private readonly snapshots = new SnapshotFollower();
  private readonly code: string;
  private readonly nickname: string;
  private readonly rotationMode: RotationMode;
  private readonly permission: NetworkPermission;
  private readonly handlers: RemoteSessionHandlers;
  private readonly account: AccountIdentity | null;
  private readonly guestId: string | null;
  private readonly role: RoomJoinRole | undefined;
  /** Plans CPU seats when the shard assigns them to this page; idle otherwise. */
  private readonly bots = new BrowserBotRunner((message) => this.sendBotReply(message), () => this.announceBotRunner());

  constructor(
    code: string,
    nickname: string,
    rotationMode: RotationMode,
    permission: NetworkPermission,
    handlers: RemoteSessionHandlers,
    account: AccountIdentity | null,
    role?: RoomJoinRole,
    recovery?: RoomResumeTicket,
  ) {
    this.code = code;
    this.nickname = account?.leaderboardName ?? nickname;
    this.rotationMode = rotationMode;
    this.permission = permission;
    this.handlers = handlers;
    this.account = account;
    this.guestId = account ? null : loadPlayerId();
    this.role = role;
    this.recovery = new RoomResumeLease();
    if (recovery) {
      this.resumeToken = recovery.resumeToken;
      this.resumeGeneration = recovery.generation;
      this.resumeMatchId = recovery.matchId;
      this.rejoining = true;
    }
  }

  start(): void {
    if (!this.requireAccount()) return;
    this.unsubscribe = subscribeConnectivity(() => {
      if (this.permission.signal.aborted) this.dispose();
    });
    this.account?.signal.addEventListener('abort', this.accountChanged, { once: true });
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.visibilityChanged);
    this.openConnection();
  }

  /** Mobile browsers suspend background pages, so returning must not wait for a backoff or a dead socket. */
  private readonly visibilityChanged = (): void => {
    if (this.disposed) return;
    // A hidden page hands its CPU seats to another member's page rather than leave them to stall.
    if (this.connectionJoined) this.announceBotRunner();
    if (document.visibilityState !== 'visible' || !this.joined) return;
    const connection = this.connection;
    if (!connection) {
      this.reconnectNow();
      return;
    }
    if (!this.connectionJoined) return;
    const seen = connection.messages;
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.connection === connection && this.connectionJoined && connection.messages === seen) this.reconnectNow();
    }, RESUME_PROBE_MS);
  };

  private reconnectNow(): void {
    if (this.disposed || this.permission.signal.aborted) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const stale = this.connection;
    if (stale) {
      this.connection = null;
      stale.dispose();
      this.bots.stop();
      if (this.connectionJoined) {
        this.connectionJoined = false;
        this.refreshLobbyFeedback();
        this.handlers.onConnectionChange(false);
      }
    }
    this.openConnection();
  }

  get localPlayerId(): PlayerId | null {
    return this.playerId;
  }

  setSnapshotHandler(handle: RemoteSessionHandlers['onSnapshot'], matchId: string): () => void {
    if (this.disposed || this.retired.has(matchId)) return () => {};
    return this.roundFor(matchId).setSnapshotHandler(handle);
  }

  roundRecording(matchId: string): RoundRecordingResult {
    return this.disposed ? null : this.rounds.get(matchId)?.recording() ?? null;
  }

  private openConnection(): void {
    if (this.disposed || this.permission.signal.aborted || this.connection) return;
    if (!this.requireAccount()) return;
    this.connectionJoined = false;
    this.refreshLobbyFeedback();
    const connection = new RoomConnectionAttempt({
      onOpen: (opened) => {
        if (!this.isCurrent(opened) || !this.requireAccount()) return;
        opened.post({
          type: 'join',
          protocolVersion: NETWORK_PROTOCOL_VERSION,
          code: this.code,
          nickname: this.nickname,
          rotationMode: this.rotationMode,
          ...(this.role === undefined ? {} : { role: this.role }),
          ...(this.account ? { accountSessionId: this.account.sessionId } : { clientId: this.guestId! }),
          ...(this.resumeToken ? {
            resumeToken: this.resumeToken, resumeGeneration: this.resumeGeneration,
            ...(this.resumeMatchId ? { resumeMatchId: this.resumeMatchId } : {}),
            ...(this.rejoining ? { rejoin: true } : {}),
          } : {}),
        });
      },
      onMessage: (source, message, data) => {
        if (this.isCurrent(source)) this.receive(message, data);
      },
      onClose: (closed) => {
        if (!this.isCurrent(closed)) return;
        this.connection = null;
        this.connectionJoined = false;
        this.bots.stop();
        this.refreshLobbyFeedback();
        this.handlers.onConnectionChange(false);
        this.scheduleRetry();
      },
      onLookupFailure: (source, message, retry) => {
        if (!this.isCurrent(source)) return;
        this.connection = null;
        source.dispose();
        if (retry) {
          this.handlers.onError(message);
          this.scheduleRetry();
        } else this.terminate(message);
      },
      onInvalidMessage: (source) => {
        if (this.isCurrent(source)) this.handlers.onError('The server sent an invalid message.');
      },
    }, async (signal) => {
      const recovery = this.resumeToken ? {
        resumeToken: this.resumeToken,
        ...(this.resumeMatchId ? { resumeMatchId: this.resumeMatchId } : {}),
        resumeGeneration: this.resumeGeneration,
        ...(this.rejoining ? { rejoin: true } : {}),
        ...(this.account ? { accountSessionId: this.account.sessionId } : {}),
      } : undefined;
      const endpoint = await resolveRoomEndpoint(this.code, {
        permission: this.permission,
        signal: this.account ? AbortSignal.any([signal, this.account.signal]) : signal,
        ...(recovery ? { recovery } : {}),
      });
      return endpoint?.url ?? null;
    });
    this.connection = connection;
    void connection.open();
  }

  private isCurrent(connection: RoomConnectionAttempt): boolean {
    return !this.disposed && !this.permission.signal.aborted && !this.account?.signal.aborted && this.connection === connection;
  }

  private scheduleRetry(): void {
    if (this.disposed || this.permission.signal.aborted || this.retryTimer) return;

    // A room we never reached is probably gone; one we were playing in is worth waiting for.
    if (!this.joined && this.attempt >= INITIAL_ATTEMPT_LIMIT) {
      this.terminate('Could not reach that room. It may have ended.');
      return;
    }

    const backoff =
      RECONNECT_DELAYS_MS[Math.min(this.attempt, RECONNECT_DELAYS_MS.length - 1)] ?? 8000;
    const delay = Math.round(backoff * (0.5 + Math.random() * 0.5));
    this.attempt++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.openConnection();
    }, delay);
  }

  private acceptSnapshot(message: Extract<ServerMessage, { type: 'snapshot' }>, frame?: ReceivedFrame): void {
    if (this.retired.has(message.snapshot.matchId)) return;
    this.bots.snapshot(message.snapshot);
    this.roundFor(message.snapshot.matchId).acceptSnapshot(
      message,
      this.room?.phase === 'results' && this.room.roundId === message.snapshot.matchId,
      frame,
    );
  }

  private receive(message: unknown, data?: unknown): void {
    if (typeof message !== 'object' || message === null) {
      this.handlers.onError('The server sent an invalid message.');
      return;
    }
    const type = 'type' in message ? message.type : undefined;
    const knownType = typeof type === 'string' && SERVER_MESSAGE_TYPES.has(type);
    const wireRoom = knownType && (type === 'room' || type === 'joined') && 'room' in message
      ? message.room : undefined;
    const maintenance = typeof wireRoom === 'object' && wireRoom !== null && 'maintenance' in wireRoom &&
      typeof wireRoom.maintenance === 'boolean' ? wireRoom.maintenance : undefined;
    if (knownType && type === 'started') stripInvalidRoomEligibility(message);
    if (knownType && type === 'room' && 'room' in message) stripInvalidRoomEligibility(message.room);
    if (!validateServerMessage(message)) {
      if (!knownType) return;
      switch (type) {
        case 'joined':
          this.terminate('The server sent an incompatible room. Refresh Neonfall to continue.');
          return;
        case 'room':
          if (this.joined) this.handlers.onError('The server sent an incompatible room. Refresh Neonfall to continue.');
          return;
        case 'started':
          this.handlers.onError('This match is not supported. Refresh Neonfall to continue.');
          return;
        case 'snapshot':
        case 'snapshotDelta':
          this.handlers.onError('The server sent an invalid match snapshot.');
          return;
        case 'lobbyFeedback':
        case 'tacticsState':
        case 'tacticsDraft':
        case 'ping':
        case 'ended':
        case 'scoreStatus':
        case 'botAssignment':
          return;
        default:
          this.handlers.onError('The server sent an invalid message.');
          return;
      }
    }
    switch (message.type) {
      case 'joined':
        if (message.protocolVersion !== NETWORK_PROTOCOL_VERSION) {
          this.terminate('This page and server are incompatible. Refresh Neonfall to continue.');
          return;
        }
        if (!isRoomGameMode(message.room?.gameMode)) {
          this.terminate('The server sent an incompatible room. Refresh Neonfall to continue.');
          return;
        }
        if (this.joined) this.activeRound?.prepareRestore();
        this.joined = true;
        this.attempt = 0;
        this.playerId = message.playerId;
        this.resumeToken = message.resumeToken;
        this.resumeGeneration = message.resumeGeneration ?? 0;
        this.rejoining = false;
        if (maintenance !== undefined) (message.room as RemoteRoomState).maintenance = maintenance;
        this.acceptRoom(message.room, true);
        break;
      case 'room':
        if (this.joined) {
          const room = message.room as RemoteRoomState;
          if (maintenance !== undefined) room.maintenance = maintenance;
          this.acceptRoom(room);
        }
        break;
      case 'lobbyFeedback':
        this.acceptLobbyFeedback(message);
        break;
      case 'started':
        if (!isRoomGameMode(message.config.gameMode)) {
          this.handlers.onError('This match is not supported. Refresh Neonfall to continue.');
          return;
        }
        if (this.retired.has(message.config.matchId)) return;
        this.bots.started(message.config);
        this.roundFor(message.config.matchId).acceptStarted(message);
        this.synchronizeRound();
        this.rememberRecovery();
        break;
      case 'snapshot': {
        if (!isRoomGameMode(message.snapshot.gameMode)) {
          this.handlers.onError('The server sent an invalid match snapshot.');
          return;
        }
        const runtimeMessage = toRuntimeSnapshot(message);
        if (!runtimeMessage) {
          this.handlers.onError('The server sent an invalid match snapshot.');
          return;
        }
        this.snapshots.full(runtimeMessage.snapshot);
        this.acceptSnapshot(runtimeMessage, { data, full: true });
        break;
      }
      case 'snapshotDelta': {
        if (this.retired.has(message.delta.matchId)) return;
        const snapshot = this.snapshots.delta(message.delta);
        // A delta from another base waits for the next full snapshot, at most a second away.
        if (!snapshot) return;
        if (!isRebuiltSnapshotValid(snapshot, message.events)) {
          this.snapshots.reset();
          this.handlers.onError('The server sent an invalid match snapshot.');
          return;
        }
        this.acceptSnapshot({ type: 'snapshot', snapshot, events: message.events }, { data, full: false });
        break;
      }
      case 'ping':
        this.post({ type: 'pong', id: message.id });
        if (this.room?.phase !== 'lobby' && Date.now() - this.recoverySeenAt >= RECOVERY_REFRESH_MS) this.rememberRecovery();
        break;
      case 'tacticsState':
        if (this.joined) {
          this.bots.tactics(message.state);
          this.handlers.onTacticsState?.(message.state);
        }
        break;
      case 'botAssignment':
        if (this.connectionJoined) this.bots.assign(message.matchId, message.seats);
        break;
      case 'tacticsDraft': {
        const move = parseTacticsMove(message.move);
        if (this.joined && move) this.handlers.onTacticsDraft?.(message.matchId, move);
        break;
      }
      case 'ended':
        if (this.retired.has(message.matchId)) return;
        this.roundFor(message.matchId).markEnded(
          this.room?.phase === 'results' && this.room.roundId === message.matchId,
        );
        break;
      case 'scoreStatus':
        if (message.matchId === this.activeRound?.matchId) {
          this.handlers.onScoreStatus?.(message.matchId, message.status);
        }
        break;
      case 'error':
        if (['roomNotFound', 'resumeUnavailable', 'kicked', 'authenticationRequired'].includes(message.code)) {
          this.forgetRecovery();
        }
        if (message.code === 'versionMismatch' || message.code === 'roomNotFound' ||
          message.code === 'resumeUnavailable' || message.code === 'membershipReplaced' ||
          message.code === 'kicked' || message.code === 'authenticationRequired' ||
          !this.joined) {
          this.terminate(message.message, message.code);
        } else this.handlers.onError(message.message);
        break;
    }
  }

  private acceptRoom(room: RemoteRoomState, admitted = false): void {
    if (room.code !== this.code || !isRoomGameMode(room.gameMode) || !Number.isSafeInteger(room.lobbyRevision)) {
      this.handlers.onError('The server sent an incompatible room. Refresh Neonfall to continue.');
      return;
    }
    if (this.room && room.lobbyRevision < this.room.lobbyRevision) return;
    if (this.room?.roundId === room.roundId && this.room.phase === 'results' && room.phase === 'playing') return;
    if (this.activeRound && (room.phase === 'lobby' || room.roundId !== this.activeRound.matchId)) {
      this.retireRound(this.activeRound);
    }
    const leaderboardEligibility = parseRoomLeaderboardEligibility(room.leaderboardEligibility);
    const accepted = { ...room };
    delete accepted.leaderboardEligibility;
    if (leaderboardEligibility) accepted.leaderboardEligibility = leaderboardEligibility;
    this.room = accepted;
    if (admitted) {
      this.connection?.admitted();
      this.connectionJoined = true;
      this.handlers.onConnectionChange(true);
      // Each admitted socket offers afresh; the shard assigns CPU seats only to a page that offered.
      this.announceBotRunner();
    }
    this.handlers.onRoom(accepted);
    this.refreshLobbyFeedback();
    this.synchronizeRound();
    this.rememberRecovery();
  }

  private rememberRecovery(): void {
    const room = this.room;
    if (!room || !this.connectionJoined || !this.resumeToken) return;
    const member = room.players.find((player) => player.id === this.playerId);
    if (room.phase === 'lobby') {
      this.forgetRecovery();
      this.resumeMatchId = null;
      return;
    }
    if (!this.activeRound?.multiplayer || !room.roundId || !member || member.spectator || member.bot) return;
    this.resumeMatchId = room.roundId;
    this.recoverySeenAt = Date.now();
    // A tournament seat is reclaimed from the tournament lobby, which follows the match into a reopened room.
    if (room.tournament) return;
    const ticket: RoomResumeTicket = {
      version: 1, code: this.code, matchId: room.roundId, resumeToken: this.resumeToken,
      generation: this.resumeGeneration, accountSessionId: this.account?.sessionId ?? null,
      seenAt: this.recoverySeenAt,
    };
    void this.recovery.save(ticket).then((result) => {
      if (result === 'unavailable' && !this.disposed && !this.warnedRecovery) {
        this.warnedRecovery = true;
        this.handlers.onError('Browser recovery could not be saved. Keep this tab open to reconnect.');
      }
    });
  }

  private forgetRecovery(): void {
    void this.recovery.forget(this.code, this.resumeToken);
  }

  /** The lobby, and an online Tactics round while it plays or shows results; real-time rounds have no presets. */
  private canUseLobbyFeedback(): boolean {
    return !this.disposed && this.connectionJoined && this.connection !== null &&
      !this.permission.signal.aborted && !this.account?.signal.aborted &&
      (this.room?.phase === 'lobby' || (this.room?.tactics !== undefined && !this.room.tournament)) &&
      this.room.players.some((player) => player.id === this.playerId && player.connected && !player.bot);
  }

  private acceptLobbyFeedback(message: LobbyFeedback): void {
    if (!this.canUseLobbyFeedback() || !isLobbyFeedbackPreset(message.preset) ||
      message.lobbyRevision !== this.room!.lobbyRevision ||
      !this.room!.players.some((player) => player.id === message.playerId && player.connected && !player.bot)) return;
    if (!this.feedback.has(message.playerId) && this.feedback.size >= MAX_ROOM_PLAYERS + MAX_ROOM_SPECTATORS) return;
    const now = performance.now();
    this.feedback.set(message.playerId, {
      playerId: message.playerId, preset: message.preset, lobbyRevision: message.lobbyRevision,
      sequence: ++this.feedbackSequence, expiresAt: now + LOBBY_FEEDBACK_DURATION_MS,
    });
    if (message.playerId === this.playerId) {
      this.feedbackAvailableAt = Math.max(this.feedbackAvailableAt, now + LOBBY_FEEDBACK_COOLDOWN_MS);
    }
    this.refreshLobbyFeedback();
  }

  refreshLobbyFeedback(): void {
    if (this.feedbackTimer !== null) clearTimeout(this.feedbackTimer);
    this.feedbackTimer = null;
    const active = this.canUseLobbyFeedback();
    const now = performance.now();
    let nextDeadline = active && this.feedbackAvailableAt > now ? this.feedbackAvailableAt : Infinity;
    for (const [playerId, entry] of this.feedback) {
      if (!active || entry.expiresAt <= now || entry.lobbyRevision !== this.room!.lobbyRevision ||
        !this.room!.players.some((player) => player.id === playerId && player.connected && !player.bot)) {
        this.feedback.delete(playerId);
      } else nextDeadline = Math.min(nextDeadline, entry.expiresAt);
    }
    if (nextDeadline < Infinity) {
      this.feedbackTimer = setTimeout(() => this.refreshLobbyFeedback(), Math.max(0, nextDeadline - now));
    }
    this.handlers.onLobbyFeedback?.({ messages: [...this.feedback.values()], canSend: active && now >= this.feedbackAvailableAt });
  }

  sendLobbyFeedback(preset: LobbyFeedbackPreset): boolean {
    if (!isLobbyFeedbackPreset(preset) || !this.canUseLobbyFeedback()) return false;
    const now = performance.now();
    if (now < this.feedbackAvailableAt ||
      !this.post({ type: 'lobbyFeedback', preset, lobbyRevision: this.room!.lobbyRevision })) return false;
    this.feedbackAvailableAt = Math.max(this.feedbackAvailableAt, now + LOBBY_FEEDBACK_COOLDOWN_MS);
    this.refreshLobbyFeedback();
    return true;
  }

  private synchronizeRound(): void {
    const room = this.room;
    if (!this.joined || !this.playerId || !room || room.phase === 'lobby' || !room.roundId) return;
    if (this.retired.has(room.roundId)) return;
    const round = this.roundFor(room.roundId);
    if (!round.hasStarted()) return;
    if (this.activeRound !== round) {
      this.activeRound?.dropRecording();
      this.activeRound = round;
    }
    round.activate(this.playerId, room.phase === 'results');
    round.updateRoomPhase(room.phase === 'results');
  }

  private roundFor(matchId: string): RemoteRound {
    let round = this.rounds.get(matchId);
    if (!round) {
      round = new RemoteRound(matchId, this.handlers);
      this.rounds.set(matchId, round);
    } else {
      this.rounds.delete(matchId);
      this.rounds.set(matchId, round);
    }
    while (this.rounds.size > 4) {
      const oldest = [...this.rounds.values()].find((candidate) => candidate !== this.activeRound);
      if (!oldest) break;
      this.rounds.delete(oldest.matchId);
      oldest.dispose();
    }
    return round;
  }

  private retireRound(round: RemoteRound): void {
    remember(this.retired, round.matchId, true);
    this.rounds.delete(round.matchId);
    if (this.activeRound === round) this.activeRound = null;
    round.dispose();
  }

  private withLobby(run: (lobbyRevision: number) => void): void {
    if (!this.room || this.room.phase !== 'lobby') {
      this.handlers.onError('Return to the lobby before changing the next round.');
      return;
    }
    run(this.room.lobbyRevision);
  }

  configure(settings: RoomSettings): void {
    if (!isRoomGameMode(settings.gameMode)) {
      this.handlers.onError('This match is not supported. Refresh Neonfall to continue.');
      return;
    }
    this.withLobby((lobbyRevision) => this.post({ type: 'configure', settings, lobbyRevision }));
  }

  setReady(ready: boolean): void {
    this.withLobby((lobbyRevision) => this.post({ type: 'ready', ready, lobbyRevision }));
  }

  setSpectator(playerId: PlayerId, spectator: boolean): void {
    this.withLobby((lobbyRevision) => this.post({ type: 'spectate', playerId, spectator, lobbyRevision }));
  }

  addBot(difficulty: BotDifficulty): void {
    this.withLobby((lobbyRevision) => this.post({ type: 'addBot', difficulty, lobbyRevision }));
  }

  removeBot(playerId: PlayerId): void {
    this.withLobby((lobbyRevision) => this.post({ type: 'removeBot', playerId, lobbyRevision }));
  }

  kick(playerId: PlayerId, lobbyRevision: number): void {
    this.withLobby(() => this.post({ type: 'kick', playerId, lobbyRevision }));
  }

  startMatch(): void {
    this.withLobby((lobbyRevision) => this.post({ type: 'start', lobbyRevision,
      ...(this.account ? { accountSessionId: this.account.sessionId } : {}) }));
  }

  returnToLobby(matchId: string): void {
    if (this.room?.roundId !== matchId ||
      (this.room.phase !== 'results' && !this.rounds.get(matchId)?.hasFinishedSnapshot())) {
      this.handlers.onError('Only a finished round can return to the lobby.');
      return;
    }
    this.post({ type: 'returnToLobby', matchId });
  }

  sendInput(actions: InputAction[], matchId: string, controlTypes?: ControlType[]): void {
    if (this.connectionJoined && !this.room?.maintenance && actions.length > 0 && this.room?.phase === 'playing' && matchId === this.activeRound?.matchId) {
      this.post({ type: 'input', actions, matchId, ...(controlTypes === undefined ? {} : { controlTypes }) });
    }
  }

  sendTactics(type: 'tacticsTurn' | 'tacticsDraft', matchId: string, move: TacticsMove): boolean {
    if (!this.connectionJoined || this.room?.maintenance || this.room?.phase !== 'playing' || this.room.roundId !== matchId) return false;
    return this.post({ type, matchId, move });
  }

  leave(): void {
    this.rememberRecovery();
    this.post({ type: 'leave' });
    this.dispose();
  }

  dispose(): void {
    this.stop(true);
  }

  private terminate(message: string, code?: RoomErrorCode): void {
    this.dispose();
    this.handlers.onError(message);
    this.handlers.onTerminated?.(message, code);
  }

  private stop(notifyConnectionChange: boolean): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe?.();
    this.account?.signal.removeEventListener('abort', this.accountChanged);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.visibilityChanged);
    this.unsubscribe = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
    this.connection?.dispose();
    this.connection = null;
    this.bots.dispose();
    this.joined = false;
    this.connectionJoined = false;
    this.attempt = 0;
    this.resumeToken = null;
    this.playerId = null;
    this.room = null;
    this.activeRound = null;
    for (const round of this.rounds.values()) round.dispose();
    this.rounds.clear();
    this.retired.clear();
    this.feedbackAvailableAt = 0;
    this.refreshLobbyFeedback();
    if (notifyConnectionChange) this.handlers.onConnectionChange(false);
  }

  private post(message: ClientMessage): boolean {
    return !this.disposed && !this.permission.signal.aborted && this.requireAccount() &&
      (this.connection?.post(message) ?? false);
  }

  private announceBotRunner(): void {
    const available = this.bots.usable && (typeof document === 'undefined' || document.visibilityState === 'visible');
    if (!available) this.bots.stop();
    this.post({ type: 'botRunner', available });
  }

  private sendBotReply(message: BotRunnerReply): void {
    if (this.connectionJoined && !this.room?.maintenance) this.post(message);
  }

  private accountChanged = (): void => {
    this.dispose();
    if (!this.permission.signal.aborted) this.handlers.onError('Your account session changed. Rejoin the room to continue.');
  };

  private requireAccount(): boolean {
    try { this.account?.require(); return true; } catch {
      this.accountChanged();
      return false;
    }
  }
}

/**
 * Public facade for the current room membership. Joining again replaces the entire membership;
 * reconnect attempts and matches remain internal lifetimes of that membership.
 */
export class RemoteSession {
  private membership: RemoteRoomMembership | null = null;
  private readonly handlers: RemoteSessionHandlers;

  constructor(handlers: RemoteSessionHandlers) {
    this.handlers = handlers;
  }

  /** The lobby owns the socket, but the game screen is what consumes snapshots. */
  setSnapshotHandler(handle: RemoteSessionHandlers['onSnapshot'], matchId: string): () => void {
    return this.membership?.setSnapshotHandler(handle, matchId) ?? (() => {});
  }

  /** What this page received of a finished round, for watching it again during its results. */
  roundRecording(matchId: string): RoundRecordingResult {
    return this.membership?.roundRecording(matchId) ?? null;
  }

  get localPlayerId(): PlayerId | null {
    return this.membership?.localPlayerId ?? null;
  }

  join(code: string, nickname: string, role?: RoomJoinRole): void {
    this.openMembership(code, nickname, role);
  }

  rejoin(ticket: RoomResumeTicket): void {
    const state = accountStore.getSnapshot();
    if (state.status === 'restoring' || (state.account?.sessionId ?? null) !== ticket.accountSessionId) {
      this.handlers.onError('The original account session is required to rejoin this room.');
      this.handlers.onTerminated?.('The original account session is required to rejoin this room.');
      return;
    }
    this.openMembership(ticket.code, onlinePermission()?.name ?? '', 'player', ticket);
  }

  private openMembership(code: string, nickname: string, role?: RoomJoinRole, recovery?: RoomResumeTicket): void {
    this.dispose();
    const permission = onlinePermission();
    if (!permission || !nickname.trim()) {
      this.handlers.onError('Online mode and a gamer tag are required.');
      return;
    }
    const membership = new RemoteRoomMembership(
      normalizeRoomCode(code),
      permission.name,
      loadSettings().rotationMode,
      permission,
      this.handlers,
      accountStore.getSnapshot().account,
      role,
      recovery,
    );
    this.membership = membership;
    membership.start();
  }

  configure(settings: RoomSettings): void {
    this.membership?.configure(settings);
  }

  setReady(ready: boolean): void {
    this.membership?.setReady(ready);
  }

  sendLobbyFeedback(preset: LobbyFeedbackPreset): boolean {
    return this.membership?.sendLobbyFeedback(preset) ?? false;
  }

  refreshLobbyFeedback(): void {
    this.membership?.refreshLobbyFeedback();
  }

  setSpectator(playerId: PlayerId, spectator: boolean): void {
    this.membership?.setSpectator(playerId, spectator);
  }

  addBot(difficulty: BotDifficulty): void {
    this.membership?.addBot(difficulty);
  }

  removeBot(playerId: PlayerId): void {
    this.membership?.removeBot(playerId);
  }

  kick(playerId: PlayerId, lobbyRevision: number): void {
    this.membership?.kick(playerId, lobbyRevision);
  }

  startMatch(): void {
    this.membership?.startMatch();
  }

  returnToLobby(matchId: string): void {
    this.membership?.returnToLobby(matchId);
  }

  sendInput(actions: InputAction[], matchId: string, controlTypes?: ControlType[]): void {
    this.membership?.sendInput(actions, matchId, controlTypes);
  }

  sendTactics(type: 'tacticsTurn' | 'tacticsDraft', matchId: string, move: TacticsMove): boolean {
    return this.membership?.sendTactics(type, matchId, move) ?? false;
  }

  leave(): void {
    const membership = this.membership;
    this.membership = null;
    membership?.leave();
  }

  dispose(): void {
    const membership = this.membership;
    this.membership = null;
    membership?.dispose();
  }
}
