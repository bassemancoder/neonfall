import type { InputAction } from '@neonfall/core/engine/actions';
import { INPUT_ACTIONS } from '@neonfall/core/engine/actions';
import type { BotSpec } from '@neonfall/core/engine/bots';
import { EXTENDED_BOARD, STANDARD_BOARD } from '@neonfall/core/engine/constants';
import type { PlayerId, RotationMode } from '@neonfall/core/engine/types';
import type { BoardEvents, MatchConfig, MatchReplay, MatchSnapshot } from '@neonfall/core/game';
import type { HostedMatchCheckpoint, MatchHost } from '@neonfall/core/host';
import {
  allowsSubstituteBots,
  isAccountMarker,
  isAccountName,
  isAccountOwnerId,
  isCountryCode,
  MAX_REPLAY_FRAMES,
  PLAYER_ABSENCE_MS,
  maxTicksFor,
  scoreScopeFor,
  SNAPSHOT_EVERY_TICKS,
  SNAPSHOT_HZ,
  UNKNOWN_COUNTRY,
  type ControlType,
  type RoomLeaderboardEligibility,
  type RoomPlayer,
  type ScoreEntry,
  type ScoreSubmissionStatus,
  type ServerMessage,
  type BotSeatAssignment,
} from '@neonfall/core/net';
import type { RemoteBotPlan } from '@neonfall/core/bot';
import type { SendServerMessage } from '../net/transport';

export interface RoomMember extends RoomPlayer {
  rotationMode: RotationMode;
  protocolVersion: number;
  resumeToken: string;
  resumeGeneration?: number;
  closeConnection?: () => void;
  send: SendServerMessage | null;
  clientId?: string;
  accountSessionId?: string;
  /** Private account incarnation, the profile partition key; never sent to any client. */
  profileAccount?: string;
  leaderboardName?: string;
  country?: string;
  /** This member's page offered to plan CPU seats; cleared whenever its socket changes. */
  botRunner?: boolean;
}

export type ScoreOwner = Readonly<Pick<ScoreEntry, 'playerId' | 'name' | 'country'>>;

export function scoreOwnerFor(member: RoomMember | undefined): ScoreOwner | null {
  return member && isAccountMarker(member.accountSessionId) && isAccountOwnerId(member.clientId) && isAccountName(member.leaderboardName)
    ? { playerId: member.clientId, name: member.leaderboardName, country: member.country ?? UNKNOWN_COUNTRY }
    : null;
}

export function roomLeaderboardEligibility(
  config: MatchConfig, owner: ScoreOwner | null, recipientId: PlayerId | null, assisted = false,
): RoomLeaderboardEligibility {
  const scope = scoreScopeFor(config);
  if (scope === null) return { state: 'unranked', reason: 'configuration' };
  if (assisted) return { state: 'unranked', reason: 'substitute' };
  if (!owner || !recipientId) return { state: 'unranked', reason: 'hostAccount' };
  if (config.boards.length > 1 && !config.boards.some((board) => board.players.some((player) => player.id === recipientId))) {
    return { state: 'unranked', reason: 'configuration' };
  }
  return { state: 'eligible', scope, recipientId };
}

export interface RoundParticipant {
  readonly playerId: PlayerId;
  readonly name: string;
  readonly bot?: BotSpec;
  /** Set only on a completed round, for a signed-in human. */
  readonly profileAccount?: string;
}

/** Captured before any result callback can yield or a subsequent round can begin. */
export interface CompletedRoomRound {
  readonly config: MatchConfig;
  readonly replay?: MatchReplay;
  readonly snapshot: MatchSnapshot;
  readonly participants: readonly RoundParticipant[];
  readonly scoreOwner: ScoreOwner | null;
  readonly scorePlayerId?: PlayerId;
  readonly botAssisted?: boolean;
  readonly controlType?: ControlType;
  readonly sendScoreStatus: (status: ScoreSubmissionStatus) => void;
}

type MemberRoundParticipant = RoundParticipant & { readonly member: RoomMember };

export interface RoomRoundCheckpoint {
  version: 1;
  config: MatchConfig;
  hosted?: HostedMatchCheckpoint;
  participants: Array<{ memberId: string; playerId: PlayerId; name: string; bot?: BotSpec }>;
  scoreRecipientId: string;
  scoreOwner: ScoreOwner | null;
  latest: SerializedMatchSnapshot | null;
  replay: MatchReplay | null;
  scoreStatus: ScoreSubmissionStatus | null;
  state: 'playing' | 'results';
  controlCounts: Record<ControlType, number>;
  dominantControl: ControlType;
  away: Array<{ memberId: string; remainingMs: number }>;
  substitutes: string[];
  assisted: string[];
  pendingEvents: BoardEvents[][];
}

type SerializedMatchSnapshot = Omit<MatchSnapshot, 'boards'> & {
  boards: Array<Omit<MatchSnapshot['boards'][number], 'cells'> & { cells: number[] }>;
};

function serializeSnapshot(snapshot: MatchSnapshot | null): SerializedMatchSnapshot | null {
  if (!snapshot) return null;
  return {
    ...structuredClone(snapshot),
    boards: snapshot.boards.map((board) => ({ ...structuredClone(board), cells: Array.from(board.cells) })),
  };
}

function deserializeSnapshot(snapshot: SerializedMatchSnapshot | null): MatchSnapshot | null {
  if (!snapshot) return null;
  return {
    ...structuredClone(snapshot),
    boards: snapshot.boards.map((board) => ({ ...structuredClone(board), cells: Uint8Array.from(board.cells) })),
  };
}

function validScoreStatus(value: unknown): value is ScoreSubmissionStatus | null {
  if (value === null) return true;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const status = value as Record<string, unknown>;
  if (status.state === 'idle' || status.state === 'local' || status.state === 'unavailable' || status.state === 'cancelled') return true;
  if (!['submitting', 'unknown', 'result'].includes(String(status.state))) return false;
  if (status.attempt !== undefined && (!Number.isSafeInteger(status.attempt) || (status.attempt as number) < 1 || (status.attempt as number) > 4)) return false;
  if (status.retryInMs !== undefined && (!Number.isFinite(status.retryInMs) || (status.retryInMs as number) < 0)) return false;
  if (status.code !== undefined && typeof status.code !== 'string') return false;
  if (status.state !== 'result') return true;
  const result = status.result;
  return typeof result === 'object' && result !== null && !Array.isArray(result) &&
    typeof (result as Record<string, unknown>).accepted === 'boolean' &&
    ((result as Record<string, unknown>).rank === null || Number.isSafeInteger((result as Record<string, unknown>).rank));
}

function validSnapshot(snapshot: SerializedMatchSnapshot | null, config: MatchConfig): boolean {
  if (snapshot === null) return true;
  const validCellCounts = [STANDARD_BOARD, EXTENDED_BOARD].map(({ width, height }) => width * height);
  return snapshot.matchId === config.matchId && snapshot.matchMode === config.matchMode && snapshot.gameMode === config.gameMode &&
    Number.isSafeInteger(snapshot.tick) && snapshot.tick >= 0 && Array.isArray(snapshot.boards) &&
    snapshot.boards.length === config.boards.length && snapshot.boards.every((board) => {
      return Array.isArray(board.cells) && validCellCounts.includes(board.cells.length) &&
        board.cells.every((cell) => Number.isInteger(cell) && cell >= 0 && cell <= 255);
    });
}

function validReplay(replay: MatchReplay | null, config: MatchConfig): boolean {
  if (replay === null) return true;
  const players = new Set(config.boards.flatMap((board) => board.players.map((player) => player.id)));
  return replay.version === 1 && replay.config.matchId === config.matchId && replay.config.seed === config.seed &&
    replay.config.matchMode === config.matchMode && replay.config.gameMode === config.gameMode &&
    Number.isSafeInteger(replay.totalTicks) && replay.totalTicks > 0 && replay.totalTicks <= maxTicksFor(config.gameMode) &&
    Array.isArray(replay.frames) && replay.frames.length <= MAX_REPLAY_FRAMES && replay.frames.every((frame) =>
      Number.isSafeInteger(frame.tick) && frame.tick > 0 && frame.tick <= replay.totalTicks && players.has(frame.playerId) &&
      Array.isArray(frame.actions) && frame.actions.length > 0 && frame.actions.every((action) => INPUT_ACTIONS.includes(action)));
}

function freeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || ArrayBuffer.isView(value)) return value;
  for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
}

/** Round-scoped simulation, result, and score-delivery state owned by a persistent room. */
export class RoomRound {
  readonly config: MatchConfig;
  readonly scoreOwner: ScoreOwner | null;

  private participants: readonly MemberRoundParticipant[];
  private scoreRecipient: RoomMember | null;
  private readonly scoreRecipientId: PlayerId;
  private readonly scorePilots: ReadonlySet<PlayerId>;
  private readonly controlCounts: Record<ControlType, number> = { keyboard: 0, touch: 0, gamepad: 0, unknown: 0 };
  private dominantControl: ControlType = 'unknown';
  private host: MatchHost | null;
  private disposePort: (() => void) | null;
  private checkpointPort: (() => BoardEvents[][]) | null;
  private latest: MatchSnapshot | null = null;
  private replay: MatchReplay | null = null;
  private scoreStatus: ScoreSubmissionStatus | null = null;
  private state: 'playing' | 'results' | 'disposed' = 'playing';
  private readonly now: () => number;
  private readonly away = new Map<RoomMember, number>();
  private readonly substitutes = new Set<RoomMember>();
  private readonly assisted = new Set<RoomMember>();
  private handoffFrozenAt: number | null = null;
  private readonly record: boolean;
  private readonly allowSubstitutes: boolean;

  constructor(options: {
    config: MatchConfig;
    participants: readonly MemberRoundParticipant[];
    scoreRecipient: RoomMember;
    scoreOwner: ScoreOwner | null;
    host: MatchHost | null;
    now: () => number;
    disposePort?: () => void;
    checkpointPort?: () => BoardEvents[][];
    /** Records an unranked round anyway, for a public replay such as a tournament final. */
    record?: boolean;
    /** Lets a CPU stand in for any absent human, whatever the match type (party games). */
    substitutes?: boolean;
  }) {
    this.config = freeze(structuredClone(options.config));
    this.record = options.record ?? false;
    this.allowSubstitutes = options.substitutes ?? allowsSubstituteBots(this.config.matchMode);
    this.now = options.now;
    this.participants = Object.freeze(options.participants.map(({ member, ...participant }) =>
      Object.freeze({ member, ...freeze(structuredClone(participant)) }),
    ));
    this.scoreRecipient = options.scoreRecipient;
    this.scoreRecipientId = options.scoreRecipient.id;
    const scoreBoard = this.config.boards.find((board) => board.players.some((player) => player.id === this.scoreRecipientId)) ??
      (this.config.boards.length === 1 ? this.config.boards[0] : undefined);
    this.scorePilots = new Set(scoreBoard?.players.map((player) => player.id));
    this.scoreOwner = options.scoreOwner ? Object.freeze({ ...options.scoreOwner }) : null;
    this.host = options.host;
    this.disposePort = options.disposePort ?? null;
    this.checkpointPort = options.checkpointPort ?? null;
  }

  get playing(): boolean {
    return this.state === 'playing';
  }

  get results(): boolean {
    return this.state === 'results';
  }

  get snapshot(): MatchSnapshot | null {
    if (!this.latest) return null;
    const snapshot = structuredClone(this.latest);
    for (const board of snapshot.boards) {
      for (const player of board.players) {
        const member = this.participants.find((entry) => entry.playerId === player.id)?.member;
        if (!member) continue;
        if (player.connected !== undefined || !member.connected) player.connected = member.connected;
        delete player.substituteBot;
        Object.assign(player, this.controlState(member));
      }
    }
    return snapshot;
  }

  get recordMaxTicks(): number | undefined {
    return this.record || this.leaderboardEligibility.state === 'eligible' ? maxTicksFor(this.config.gameMode) : undefined;
  }

  get leaderboardEligibility(): RoomLeaderboardEligibility {
    return roomLeaderboardEligibility(this.config, this.scoreOwner, this.scoreRecipientId, this.botAssisted);
  }

  get botAssisted(): boolean {
    return this.assisted.size > 0;
  }

  get nextTakeoverAt(): number {
    return Math.min(...this.away.values());
  }

  get humanClientIds(): Array<string | undefined> {
    return this.participants.filter(({ bot }) => !bot).map(({ member }) => member.clientId);
  }

  get botCount(): number {
    return this.participants.filter(({ bot }) => bot).length;
  }

  checkpoint(): RoomRoundCheckpoint {
    if (this.state === 'disposed') throw new Error('A disposed round cannot be checkpointed.');
    const now = this.now();
    this.handoffFrozenAt ??= now;
    const hosted = this.state === 'playing' && this.host ? this.host.checkpoint() : undefined;
    if (hosted) {
      for (const board of hosted.match.boards) {
        for (const player of board.players) if (player.connected === true) delete player.connected;
      }
    }
    return {
      version: 1,
      config: structuredClone(this.config),
      ...(hosted ? { hosted } : {}),
      participants: this.participants.map(({ member, playerId, name, bot }) => ({
        memberId: member.id, playerId, name, ...(bot ? { bot: structuredClone(bot) } : {}),
      })),
      scoreRecipientId: this.scoreRecipient?.id ?? this.scoreRecipientId,
      scoreOwner: this.scoreOwner ? { ...this.scoreOwner } : null,
      latest: serializeSnapshot(this.latest),
      replay: this.replay ? structuredClone(this.replay) : null,
      scoreStatus: this.scoreStatus ? structuredClone(this.scoreStatus) : null,
      state: this.state,
      controlCounts: { ...this.controlCounts },
      dominantControl: this.dominantControl,
      away: [...this.away].map(([member, deadline]) => ({ memberId: member.id, remainingMs: deadline - now })),
      substitutes: [...this.substitutes].map((member) => member.id),
      assisted: [...this.assisted].map((member) => member.id),
      pendingEvents: this.checkpointPort?.() ?? [],
    };
  }

  static restore(
    checkpoint: RoomRoundCheckpoint,
    members: ReadonlyMap<string, RoomMember>,
    host: MatchHost | null,
    now: () => number,
    disposePort?: () => void,
    checkpointPort?: () => BoardEvents[][],
  ): RoomRound {
    if (!checkpoint || typeof checkpoint !== 'object' || checkpoint.version !== 1 ||
      !Array.isArray(checkpoint.participants) || !checkpoint.config) throw new Error('Invalid room round checkpoint.');
    const controls: ControlType[] = ['keyboard', 'touch', 'gamepad', 'unknown'];
    if (checkpoint.participants.some((participant) => !participant || typeof participant.memberId !== 'string' ||
      typeof participant.playerId !== 'string' || typeof participant.name !== 'string' ||
      (participant.bot !== undefined && (!participant.bot || !['easy', 'normal', 'hard', 'ace'].includes(participant.bot.difficulty))))) {
      throw new Error('Invalid room round participant checkpoint.');
    }
    const participantIds = new Set(checkpoint.participants.map((participant) => participant.memberId));
    if (checkpoint.state !== 'playing' && checkpoint.state !== 'results' ||
      checkpoint.participants.length === 0 || participantIds.size !== checkpoint.participants.length ||
      (checkpoint.state === 'playing' ? !checkpoint.hosted || !host : checkpoint.hosted !== undefined) ||
      checkpoint.latest === null || !validSnapshot(checkpoint.latest, checkpoint.config) || !validReplay(checkpoint.replay, checkpoint.config) ||
      !Array.isArray(checkpoint.away) ||
      !Array.isArray(checkpoint.substitutes) || !Array.isArray(checkpoint.assisted) || !Array.isArray(checkpoint.pendingEvents) ||
      checkpoint.pendingEvents.length >= SNAPSHOT_EVERY_TICKS ||
      checkpoint.pendingEvents.some((batch) => !Array.isArray(batch) || batch.some((entry) =>
        !entry || typeof entry.boardId !== 'string' || !checkpoint.config.boards.some((board) => board.boardId === entry.boardId) ||
        !Array.isArray(entry.events))) ||
      (checkpoint.hosted !== undefined && JSON.stringify(checkpoint.hosted.config) !== JSON.stringify(checkpoint.config)) ||
      !validScoreStatus(checkpoint.scoreStatus) ||
      !checkpoint.controlCounts || controls.some((type) => !Number.isSafeInteger(checkpoint.controlCounts[type]) || checkpoint.controlCounts[type] < 0) ||
      !controls.includes(checkpoint.dominantControl) ||
      (checkpoint.scoreOwner !== null && (!checkpoint.scoreOwner || !isAccountOwnerId(checkpoint.scoreOwner.playerId) ||
        !isAccountName(checkpoint.scoreOwner.name) || !isCountryCode(checkpoint.scoreOwner.country)))) {
      throw new Error('Invalid room round checkpoint.');
    }
    const participants = checkpoint.participants.map(({ memberId, ...participant }) => {
      const member = members.get(memberId);
      if (!member || member.id !== memberId || member.spectator || participant.playerId !== member.id ||
        !checkpoint.config.boards.some((board) => board.players.some((player) => player.id === participant.playerId))) {
        throw new Error('The round checkpoint references an invalid room participant.');
      }
      return {
        member,
        playerId: participant.playerId,
        name: participant.name,
        ...(participant.bot ? { bot: { difficulty: participant.bot.difficulty } } : {}),
      };
    });
    const scoreRecipient = members.get(checkpoint.scoreRecipientId);
    if (!scoreRecipient) throw new Error('The round checkpoint has no retained score recipient.');
    const round = new RoomRound({
      config: checkpoint.config,
      participants,
      scoreRecipient,
      scoreOwner: checkpoint.scoreOwner,
      host,
      now,
      ...(disposePort ? { disposePort } : {}),
      ...(checkpointPort ? { checkpointPort } : {}),
    });
    round.state = checkpoint.state;
    round.latest = deserializeSnapshot(checkpoint.latest);
    round.replay = checkpoint.replay ? structuredClone(checkpoint.replay) : null;
    round.scoreStatus = checkpoint.scoreStatus ? structuredClone(checkpoint.scoreStatus) : null;
    round.dominantControl = checkpoint.dominantControl;
    for (const type of controls) round.controlCounts[type] = checkpoint.controlCounts[type];
    const restoredAt = now();
    for (const { memberId, remainingMs } of checkpoint.away) {
      const member = members.get(memberId);
      if (!member || !Number.isFinite(remainingMs)) throw new Error('The round checkpoint references an invalid absent member.');
      round.away.set(member, restoredAt + remainingMs);
    }
    for (const memberId of checkpoint.substitutes) {
      const member = members.get(memberId);
      if (!member || !round.isParticipant(member)) throw new Error('The round checkpoint references an invalid substitute member.');
      round.substitutes.add(member);
    }
    for (const memberId of checkpoint.assisted) {
      const member = members.get(memberId);
      if (!member || !round.isParticipant(member)) throw new Error('The round checkpoint references an invalid assisted member.');
      round.assisted.add(member);
    }
    round.handoffFrozenAt = restoredAt;
    return round;
  }

  resumeAfterHandoff(): void {
    const frozenAt = this.handoffFrozenAt;
    if (frozenAt === null) return;
    const shift = this.now() - frozenAt;
    for (const [member, deadline] of this.away) this.away.set(member, deadline + shift);
    this.handoffFrozenAt = null;
    if (this.state === 'playing') this.host?.handle({ type: 'resume' });
  }

  controlState(member: RoomMember): Pick<RoomMember, 'substituteBot' | 'botAssisted'> {
    return {
      ...(this.substitutes.has(member) ? { substituteBot: { difficulty: 'normal' as const } } : {}),
      ...(this.assisted.has(member) ? { botAssisted: true } : {}),
    };
  }

  /** Every seat a bot runner plans for: configured CPUs at their tier, stand-ins at Normal. */
  cpuSeats(): BotSeatAssignment[] {
    if (!this.playing) return [];
    return this.participants.flatMap(({ member, playerId, bot }) =>
      bot ? [{ playerId, difficulty: bot.difficulty }]
        : this.substitutes.has(member) ? [{ playerId, difficulty: 'normal' as const }] : []);
  }

  /** A runner's placement for a CPU seat; the hosted match ignores it for any seat it does not steer. */
  acceptBotPlan(playerId: PlayerId, plan: RemoteBotPlan): boolean {
    if (!this.playing || !this.host || !this.cpuSeats().some((seat) => seat.playerId === playerId)) return false;
    this.host.handle({ type: 'botPlan', playerId, plan });
    return true;
  }

  processTakeovers(now: number): boolean {
    if (!this.playing || !this.host) return false;
    let changed = false;
    for (const [member, deadline] of this.away) {
      if (now < deadline) continue;
      this.away.delete(member);
      const board = this.latest?.boards.find((entry) => entry.players.some((player) => player.id === member.id));
      if (member.connected || board?.status !== 'playing') continue;
      this.host.handle({ type: 'stopRecording' });
      this.replay = null;
      this.host.handle({ type: 'substitute', playerId: member.id, active: true });
      this.substitutes.add(member);
      this.assisted.add(member);
      changed = true;
    }
    return changed;
  }

  acceptReplay(replay: MatchReplay): boolean {
    const limit = this.recordMaxTicks;
    if (!this.playing || this.replay || limit === undefined || replay.version !== 1 ||
      replay.config.matchId !== this.config.matchId || replay.config.seed !== this.config.seed ||
      replay.config.matchMode !== this.config.matchMode || replay.config.gameMode !== this.config.gameMode ||
      !Number.isSafeInteger(replay.totalTicks) || replay.totalTicks <= 0 || replay.totalTicks > limit ||
      replay.frames.length > MAX_REPLAY_FRAMES) return false;
    this.replay = freeze({ ...replay, config: this.config, frames: structuredClone(replay.frames) });
    return true;
  }

  isParticipant(member: RoomMember): boolean {
    return this.participants.some((participant) =>
      participant.member === member && participant.playerId === member.id,
    );
  }

  setPresence(member: RoomMember, connected: boolean, takeoverAt = this.now() + PLAYER_ABSENCE_MS): void {
    if (this.playing && this.isParticipant(member)) {
      if (connected) {
        this.away.delete(member);
        if (this.substitutes.delete(member)) {
          this.host?.handle({ type: 'substitute', playerId: member.id, active: false });
        }
      } else if (!member.bot && this.allowSubstitutes && !this.substitutes.has(member)) {
        this.away.set(member, Math.min(this.away.get(member) ?? Infinity, takeoverAt));
      }
      this.host?.handle({ type: 'presence', playerId: member.id, connected });
    }
  }

  setPing(member: RoomMember, ping: number): void {
    if (this.playing && this.isParticipant(member)) {
      this.host?.handle({ type: 'latency', playerId: member.id, ping });
    }
  }

  enqueue(
    member: RoomMember,
    actions: readonly InputAction[],
    controlTypes?: readonly ControlType[],
  ): boolean {
    if (!this.playing || !this.host || !this.isParticipant(member)) return false;
    this.host.handle({ type: 'input', playerId: member.id, actions: [...actions] });
    if (this.scorePilots.has(member.id)) actions.forEach((action, index) => {
      if (action === 'softDropStop') return;
      const type = controlTypes?.[index] ?? 'unknown';
      this.controlCounts[type] = Math.min(Number.MAX_SAFE_INTEGER, this.controlCounts[type] + 1);
      if (this.controlCounts[type] >= this.controlCounts[this.dominantControl]) this.dominantControl = type;
    });
    return true;
  }

  acceptSnapshot(snapshot: MatchSnapshot): boolean {
    if (!this.matches(snapshot) || (this.latest && snapshot.tick <= this.latest.tick)) return false;
    this.latest = snapshot;
    return true;
  }

  finish(
    snapshot: MatchSnapshot,
    isCurrent: () => boolean,
    isRetained: (member: RoomMember) => boolean,
  ): CompletedRoomRound | null {
    if (!this.matches(snapshot) || !snapshot.finished || !snapshot.outcome.finished ||
      (this.latest && snapshot.tick < this.latest.tick)) return null;

    this.latest = freeze(structuredClone(snapshot));
    const replay = this.replay?.totalTicks === snapshot.tick ? this.replay : null;
    this.replay = null;
    this.state = 'results';
    this.disposeRuntime();

    const matchId = this.config.matchId;
    return Object.freeze({
      config: this.config,
      ...(replay ? { replay } : {}),
      // Typed-array cells cannot be frozen; never expose the room's retained copy.
      snapshot: freeze(structuredClone(this.latest)),
      participants: Object.freeze(this.participants.map(
        ({ member, ...participant }) => freeze({
          ...participant,
          ...(!participant.bot && member.profileAccount ? { profileAccount: member.profileAccount } : {}),
        }),
      )),
      scoreOwner: this.scoreOwner,
      scorePlayerId: this.scoreRecipientId,
      ...(this.botAssisted ? { botAssisted: true } : {}),
      controlType: this.dominantControl,
      sendScoreStatus: (status: ScoreSubmissionStatus) => {
        if (!this.results || !isCurrent()) return;
        this.scoreStatus = freeze(structuredClone(status));
        const recipient = this.scoreRecipient;
        if (recipient && isRetained(recipient)) {
          recipient.send?.({ type: 'scoreStatus', matchId, status: this.scoreStatus });
        }
      },
    });
  }

  runningMatch(): ServerMessage {
    return {
      type: 'started',
      config: { ...this.config, seed: 0 },
      snapshotHz: SNAPSHOT_HZ,
      leaderboardEligibility: this.leaderboardEligibility,
    };
  }

  catchUp(member: RoomMember): void {
    member.send?.(this.runningMatch());
    const snapshot = this.snapshot;
    if (snapshot) member.send?.({ type: 'snapshot', snapshot, events: [] });
    if (!this.results) return;
    member.send?.({ type: 'ended', matchId: this.config.matchId });
    if (this.scoreRecipient === member && this.scoreStatus) {
      member.send?.({ type: 'scoreStatus', matchId: this.config.matchId, status: this.scoreStatus });
    }
  }

  dispose(): void {
    if (this.state === 'disposed') return;
    this.state = 'disposed';
    this.disposeRuntime();
    this.participants = [];
    this.scoreRecipient = null;
    this.latest = null;
    this.replay = null;
    this.scoreStatus = null;
    this.substitutes.clear();
    this.assisted.clear();
  }

  private matches(snapshot: MatchSnapshot): boolean {
    return this.playing && snapshot.matchId === this.config.matchId &&
      snapshot.matchMode === this.config.matchMode && snapshot.gameMode === this.config.gameMode;
  }

  private disposeRuntime(): void {
    this.away.clear();
    const host = this.host;
    const disposePort = this.disposePort;
    this.host = null;
    this.disposePort = null;
    this.checkpointPort = null;
    host?.handle({ type: 'dispose' });
    disposePort?.();
  }
}
