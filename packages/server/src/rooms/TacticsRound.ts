import type { BotSpec } from '@neonfall/core/engine/bots';
import type { PlayerId } from '@neonfall/core/engine/types';
import {
  applyTacticsTurn, createTacticsState, isTacticsBoard, isTacticsFinished, spawnTacticsPiece, stepTacticsPiece, tacticsAnimationTimeline,
  tacticsCurrentPlayer, tacticsPieceFor, tacticsPublicView, tacticsStandings, TACTICS_BOARD, TACTICS_TURN_SECONDS,
  TACTICS_MARKET_CHOICES, TACTICS_MAX_PATH, TACTICS_MARKET_SIZE, TACTICS_MAX_PLAYERS, TACTICS_MIN_PLAYERS, TACTICS_POT_MAX,
  type TacticsConfig, type TacticsOutcome, type TacticsState, type TacticsTurn,
} from '@neonfall/core/engine/tactics';
import { PIECE_TYPES } from '@neonfall/core/engine/pieces';
import { tacticsGameStats } from '@neonfall/core/engine/tacticsStats';
import {
  encodeTacticsView, type BotSeatAssignment, type ServerMessage, type TacticsMove, type TacticsRoundState,
} from '@neonfall/core/net';
import type { RoomMember } from './RoomRound';

export interface TacticsParticipant {
  member: RoomMember;
  playerId: PlayerId;
  name: string;
  bot?: BotSpec;
}

interface TacticsRoundOptions {
  matchId: string;
  config: TacticsConfig;
  participants: readonly TacticsParticipant[];
  now: () => number;
  broadcast: (message: ServerMessage, except?: RoomMember) => void;
  onFinished: () => void;
  checkpoint?: TacticsRoundCheckpoint;
}

export interface TacticsRoundCheckpoint {
  version: 1;
  matchId: string;
  state: SerializedTacticsState;
  turns: TacticsTurn[];
  phase: 'playing' | 'results';
  turnStartedOffsetMs: number;
  draft: TacticsMove | null;
  draftAgeMs: number | null;
  resentAgeMs: number | null;
  cpuOffsetMs: number | null;
  cpuMove: TacticsMove | null;
  last: TacticsRoundState['last'] | null;
  away: Array<{ memberId: string; remainingMs: number }>;
  substitutes: string[];
  participants: Array<{ memberId: string; playerId: PlayerId; name: string; bot?: BotSpec }>;
}

type SerializedTacticsState = Omit<TacticsState, 'grid'> & {
  grid: Omit<TacticsState['grid'], 'cells'> & { cells: number[] };
};

function serializeTacticsState(state: TacticsState): SerializedTacticsState {
  return { ...structuredClone(state), grid: { ...state.grid, cells: Array.from(state.grid.cells) } };
}

function deserializeTacticsState(state: SerializedTacticsState): TacticsState {
  return { ...structuredClone(state), grid: { ...state.grid, cells: Uint8Array.from(state.grid.cells) } };
}

function validMove(value: unknown, turn: number): value is TacticsMove {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const move = value as Record<string, unknown>;
  return move.turn === turn && Number.isInteger(move.pick) && (move.pick as number) >= 0 &&
    (move.pick as number) < TACTICS_MARKET_CHOICES && typeof move.fromHold === 'boolean' && Array.isArray(move.path) &&
    move.path.length <= TACTICS_MAX_PATH && move.path.every((step) =>
      step === 'left' || step === 'right' || step === 'down' || step === 'cw' || step === 'ccw' || step === 'flip') &&
    (move.burn === undefined || typeof move.burn === 'boolean') &&
    (move.blow === undefined || typeof move.blow === 'boolean');
}

function validateCheckpoint(checkpoint: TacticsRoundCheckpoint, matchId: string): void {
  const state = checkpoint?.state;
  if (!checkpoint || checkpoint.version !== 1 || checkpoint.matchId !== matchId ||
    (checkpoint.phase !== 'playing' && checkpoint.phase !== 'results') || !state ||
    !Number.isSafeInteger(state.config?.seed) || state.config.seed < 0 || state.config.seed > 0xffffffff || !Number.isInteger(state.config?.players) ||
    state.config.players < TACTICS_MIN_PLAYERS || state.config.players > TACTICS_MAX_PLAYERS ||
    !Number.isSafeInteger(state.config.piecesPerPlayer) || state.config.piecesPerPlayer < 1 ||
    !Number.isInteger(state.config.firstPlayer) || state.config.firstPlayer < 0 || state.config.firstPlayer >= state.config.players ||
    (state.config.rotationMode !== 'srs' && state.config.rotationMode !== 'stable') ||
    !Number.isSafeInteger(state.turn) || state.turn < 0 || state.turn > state.config.players * state.config.piecesPerPlayer ||
    (checkpoint.phase === 'results') !== isTacticsFinished(state) ||
    !Array.isArray(checkpoint.turns) || checkpoint.turns.length !== state.turn || !Number.isSafeInteger(state.drawn) || state.drawn < 0 ||
    !Number.isSafeInteger(state.heat) || state.heat < 0 || state.heat > 6 ||
    !Number.isSafeInteger(state.pot) || state.pot < 0 || state.pot > TACTICS_POT_MAX ||
    !state.grid?.dimensions || !isTacticsBoard(state.grid.dimensions) ||
    !Array.isArray(state.grid.cells) || state.grid.cells.length !== state.grid.dimensions.width * state.grid.dimensions.height ||
    state.grid.cells.some((cell) => !Number.isInteger(cell) || cell < 0 || cell > 255) ||
    !state.bag || !Number.isSafeInteger(state.bag.rng?.seed) || !Array.isArray(state.bag.queue) || state.bag.queue.length > 21 ||
    state.bag.queue.some((piece) => !PIECE_TYPES.includes(piece)) ||
    !Array.isArray(state.market) || state.market.length !== TACTICS_MARKET_SIZE || state.market.some((piece) => !PIECE_TYPES.includes(piece)) ||
    !Array.isArray(state.holds) || state.holds.length !== state.config.players ||
    state.holds.some((piece) => piece !== null && !PIECE_TYPES.includes(piece)) ||
    !Array.isArray(state.scores) || state.scores.length !== state.config.players || state.scores.some((score) => !Number.isSafeInteger(score)) ||
    !Array.isArray(state.lines) || state.lines.length !== state.config.players || state.lines.some((lines) => !Number.isSafeInteger(lines) || lines < 0) ||
    !Array.isArray(checkpoint.participants) || checkpoint.participants.length !== state.config.players ||
    !Array.isArray(checkpoint.away) || !Array.isArray(checkpoint.substitutes) ||
    new Set(checkpoint.substitutes).size !== checkpoint.substitutes.length ||
    !Number.isFinite(checkpoint.turnStartedOffsetMs) ||
    (checkpoint.draft !== null && !validMove(checkpoint.draft, state.turn)) ||
    (checkpoint.cpuMove !== null && !validMove(checkpoint.cpuMove, state.turn)) ||
    (checkpoint.cpuOffsetMs !== null && !Number.isFinite(checkpoint.cpuOffsetMs)) ||
    (checkpoint.draftAgeMs !== null && (!Number.isFinite(checkpoint.draftAgeMs) || checkpoint.draftAgeMs < 0)) ||
    (checkpoint.resentAgeMs !== null && (!Number.isFinite(checkpoint.resentAgeMs) || checkpoint.resentAgeMs < 0))) {
    throw new Error('Invalid Tactics round checkpoint.');
  }
  const memberIds = new Set<string>();
  const playerIds = new Set<string>();
  for (const participant of checkpoint.participants) {
    if (!participant || typeof participant.memberId !== 'string' || memberIds.has(participant.memberId) ||
      participant.playerId !== participant.memberId || playerIds.has(participant.playerId) || typeof participant.name !== 'string' ||
      (participant.bot !== undefined && !['easy', 'normal', 'hard', 'ace'].includes(participant.bot.difficulty))) {
      throw new Error('Invalid Tactics round participant checkpoint.');
    }
    memberIds.add(participant.memberId);
    playerIds.add(participant.playerId);
  }
  for (const turn of checkpoint.turns) {
    if ((turn.seconds !== undefined && (!Number.isSafeInteger(turn.seconds) || turn.seconds < 0 || turn.seconds > TACTICS_TURN_SECONDS)) ||
      !validMove(turn, turn.turn)) {
      throw new Error('Invalid Tactics turn checkpoint.');
    }
  }
  if (checkpoint.away.some((entry) => !entry || !memberIds.has(entry.memberId) || !Number.isFinite(entry.remainingMs)) ||
    checkpoint.substitutes.some((memberId) => !memberIds.has(memberId))) throw new Error('Invalid Tactics deadlines checkpoint.');
}

const CPU_THINK_MS = 900;
/** Matches the client's step animation (at most 70ms a step, 900ms in all), then a short beat. */
function cpuPlayMs(steps: number): number {
  return Math.min(70 * steps, 900) + 250;
}
/** Covers the trip of a drop sent at the very end of the turn. */
const DEADLINE_GRACE_MS = 750;
/** Drafts fan out to the whole room, so each steering player is held to about ten a second. */
const DRAFT_INTERVAL_MS = 100;
const SUBSTITUTE: BotSpec = { difficulty: 'normal' };

/** Server-authoritative turns: only the current seat moves, and the server's clock times it. */
export class TacticsRound {
  readonly matchId: string;

  private readonly options: TacticsRoundOptions;
  private readonly participants: readonly TacticsParticipant[];
  private state: TacticsState;
  private readonly turns: TacticsTurn[] = [];
  private phase: 'playing' | 'results' | 'disposed' = 'playing';
  private turnStartedAt: number;
  private draft: TacticsMove | null = null;
  private draftAt = -Infinity;
  private resentAt = -Infinity;
  private cpuAt: number | null = null;
  /** A CPU's chosen move, shown to everyone before it lands. */
  private cpuMove: TacticsMove | null = null;
  /** A runner's move that arrived during the think time, announced when it ends. */
  private pendingCpuMove: TacticsMove | null = null;
  private last: TacticsRoundState['last'];
  private readonly away = new Map<RoomMember, number>();
  private readonly substitutes = new Set<RoomMember>();
  private suspended = false;
  private frozenAt: number | null = null;
  private readonly pendingPresence = new Map<RoomMember, boolean>();

  constructor(options: TacticsRoundOptions) {
    const checkpoint = options.checkpoint;
    const { checkpoint: _checkpoint, ...runtimeOptions } = options;
    this.options = runtimeOptions;
    this.matchId = options.matchId;
    this.participants = options.participants;
    if (checkpoint) {
      validateCheckpoint(checkpoint, options.matchId);
      this.state = deserializeTacticsState(checkpoint.state);
      this.turns.push(...structuredClone(checkpoint.turns));
      this.phase = checkpoint.phase;
      const now = options.now();
      this.turnStartedAt = now + checkpoint.turnStartedOffsetMs;
      this.draft = checkpoint.draft ? structuredClone(checkpoint.draft) : null;
      this.draftAt = checkpoint.draftAgeMs === null ? -Infinity : now - checkpoint.draftAgeMs;
      this.resentAt = checkpoint.resentAgeMs === null ? -Infinity : now - checkpoint.resentAgeMs;
      this.cpuAt = checkpoint.cpuOffsetMs === null ? null : now + checkpoint.cpuOffsetMs;
      this.cpuMove = checkpoint.cpuMove ? structuredClone(checkpoint.cpuMove) : null;
      const last = checkpoint.last ? structuredClone(checkpoint.last) : undefined;
      // A round checkpointed before blows existed has outcomes without their fields.
      if (last) {
        const legacy: Partial<TacticsOutcome> = last.outcome;
        last.outcome = {
          ...last.outcome,
          blow: legacy.blow ?? false, pushed: legacy.pushed ?? 0, knocked: legacy.knocked ?? [], blowBonus: legacy.blowBonus ?? 0,
        };
      }
      this.last = last;
      for (const entry of checkpoint.away) {
        const member = options.participants.find((participant) => participant.member.id === entry.memberId)?.member;
        if (!member) throw new Error('The Tactics checkpoint references a missing room member.');
        this.away.set(member, now + entry.remainingMs);
      }
      for (const memberId of checkpoint.substitutes) {
        const member = options.participants.find((participant) => participant.member.id === memberId)?.member;
        if (!member) throw new Error('The Tactics checkpoint references a missing substitute member.');
        this.substitutes.add(member);
      }
      this.suspended = true;
      this.frozenAt = now;
    } else {
      this.state = createTacticsState(options.config);
      this.turnStartedAt = options.now();
      this.beginTurn();
    }
  }

  get playing(): boolean {
    return this.phase === 'playing';
  }

  get results(): boolean {
    return this.phase === 'results';
  }

  get botAssisted(): boolean {
    return this.substitutes.size > 0;
  }

  /** Final placement and score of each seat, in seat order (seat index = player). */
  get finalStandings(): Array<{ rank: number; score: number }> {
    const rows = tacticsStandings(this.state);
    return this.state.scores.map((_, player) => {
      const row = rows.find((entry) => entry.player === player)!;
      return { rank: row.rank, score: row.score };
    });
  }

  get telemetry(): { humans: Array<string | undefined>; bots: number; turns: number } {
    return {
      humans: this.participants.filter(({ bot }) => !bot).map(({ member }) => member.clientId),
      bots: this.participants.filter(({ bot }) => bot).length,
      turns: this.turns.length,
    };
  }

  get nextDeadline(): number {
    if (!this.playing || this.suspended) return Infinity;
    let deadline = this.turnStartedAt + TACTICS_TURN_SECONDS * 1000 + DEADLINE_GRACE_MS;
    if (this.cpuAt !== null) deadline = Math.min(deadline, this.cpuAt);
    for (const at of this.away.values()) deadline = Math.min(deadline, at);
    return deadline;
  }

  isParticipant(member: RoomMember): boolean {
    return this.participants.some((participant) => participant.member === member);
  }

  controlState(member: RoomMember): { substituteBot?: BotSpec } {
    return this.substitutes.has(member) ? { substituteBot: { ...SUBSTITUTE } } : {};
  }

  /** Every seat a bot runner plays: configured CPUs at their tier, stand-ins at Normal. */
  cpuSeats(): BotSeatAssignment[] {
    if (!this.playing) return [];
    return this.participants.flatMap(({ member, playerId, bot }) =>
      bot ? [{ playerId, difficulty: bot.difficulty }]
        : this.substitutes.has(member) ? [{ playerId, difficulty: SUBSTITUTE.difficulty }] : []);
  }

  /**
   * A runner's move for the CPU seat whose turn it is. Held until the think time ends, then shown
   * and landed like before; without one the turn clock eventually drops the default piece.
   */
  acceptCpuTurn(playerId: PlayerId, move: TacticsMove): boolean {
    const current = this.current;
    if (!this.playing || this.suspended || current.playerId !== playerId || !this.cpuControlled(current) ||
      this.cpuMove !== null || move.turn !== this.state.turn || !applyTacticsTurn(this.state, { ...move, seconds: 0 }).ok) return false;
    const now = this.options.now();
    if (this.cpuAt !== null && now < this.cpuAt) {
      this.pendingCpuMove = move;
      return true;
    }
    this.announceCpuMove(move, now);
    return true;
  }

  private announceCpuMove(move: TacticsMove, now: number): void {
    this.pendingCpuMove = null;
    this.cpuMove = move;
    this.draft = move;
    this.cpuAt = now + cpuPlayMs(move.path.length);
    this.options.broadcast({ type: 'tacticsDraft', matchId: this.matchId, move });
  }

  private get current(): TacticsParticipant {
    return this.participants[tacticsCurrentPlayer(this.state)] as TacticsParticipant;
  }

  private cpuControlled(participant: TacticsParticipant): boolean {
    return participant.bot !== undefined || this.substitutes.has(participant.member);
  }

  private beginTurn(delay = 0): void {
    this.turnStartedAt = this.options.now() + delay;
    this.draft = null;
    this.cpuMove = null;
    this.pendingCpuMove = null;
    this.cpuAt = this.cpuControlled(this.current) ? this.turnStartedAt + CPU_THINK_MS : null;
  }

  submit(member: RoomMember, move: TacticsMove): boolean {
    const now = this.options.now();
    // Before the turn starts, the last one is still playing out on every screen.
    if (!this.playing || this.suspended || this.current.member !== member || this.cpuControlled(this.current) ||
      now < this.turnStartedAt) return false;
    const elapsed = Math.floor((now - this.turnStartedAt) / 1000);
    return this.apply(move, Math.min(TACTICS_TURN_SECONDS, elapsed), false);
  }

  /** Cosmetic, but kept: the timeout drops the last valid draft rather than an arbitrary piece. */
  relayDraft(member: RoomMember, move: TacticsMove): boolean {
    const now = this.options.now();
    if (!this.playing || this.suspended || this.current.member !== member || this.cpuControlled(this.current) || now < this.turnStartedAt ||
      move.turn !== this.state.turn || now - this.draftAt < DRAFT_INTERVAL_MS || !this.legal(move)) return false;
    this.draft = move;
    this.draftAt = now;
    this.options.broadcast({ type: 'tacticsDraft', matchId: this.matchId, move }, member);
    return true;
  }

  /** Hands the controls back after a rejected turn; bounded because each resend encodes the whole view. */
  resend(member: RoomMember): boolean {
    const now = this.options.now();
    if (!this.playing || this.suspended || this.current.member !== member || this.cpuControlled(this.current) ||
      now - this.resentAt < DRAFT_INTERVAL_MS) return false;
    this.resentAt = now;
    member.send?.({ type: 'tacticsState', state: this.snapshot() });
    return true;
  }

  private legal(move: TacticsMove): boolean {
    const type = tacticsPieceFor(this.state, move.pick, move.fromHold);
    let piece = type ? spawnTacticsPiece(this.state.grid, type, this.state.config.blockGeometry) : null;
    for (const step of move.path) {
      if (!piece) return false;
      piece = stepTacticsPiece(this.state.grid, piece, step, this.state.config.rotationMode);
    }
    return piece !== null;
  }

  private apply(move: TacticsMove, seconds: number, byCpu: boolean): boolean {
    const turn: TacticsTurn = { ...move, seconds };
    const heatBefore = this.state.heat;
    const before = this.state.grid;
    const result = applyTacticsTurn(this.state, turn);
    if (!result.ok) return false;
    this.state = result.state;
    this.turns.push(turn);
    this.last = { move, outcome: result.outcome, heatBefore, ...(byCpu ? { byCpu } : {}) };
    if (isTacticsFinished(this.state)) {
      this.phase = 'results';
      this.cpuAt = null;
      this.away.clear();
    // Clients play burns and clears out before the next turn, so its clock and any CPU start after that.
    } else this.beginTurn(tacticsAnimationTimeline(before, result.outcome)?.duration ?? 0);
    this.options.broadcast({ type: 'tacticsState', state: this.snapshot() });
    if (this.results) this.options.onFinished();
    return true;
  }

  setPresence(member: RoomMember, connected: boolean, takeoverAt = this.options.now()): void {
    if (!this.playing || !this.isParticipant(member) || member.bot) return;
    if (this.suspended) {
      this.pendingPresence.set(member, connected);
      return;
    }
    this.applyPresence(member, connected, takeoverAt);
  }

  private applyPresence(member: RoomMember, connected: boolean, takeoverAt: number): void {
    if (connected) {
      this.away.delete(member);
      if (this.substitutes.delete(member) && this.current.member === member) {
        // The returning player gets a fresh turn, not the CPU's half-played move or its clock.
        this.cpuAt = null;
        this.cpuMove = null;
        this.pendingCpuMove = null;
        this.draft = null;
        this.turnStartedAt = Math.max(this.options.now(), this.turnStartedAt);
      }
    } else if (!this.substitutes.has(member)) {
      this.away.set(member, Math.min(this.away.get(member) ?? Infinity, takeoverAt));
    }
    this.options.broadcast({ type: 'tacticsState', state: this.snapshot() });
  }

  /** Runs whatever is due; true when seat control changed and the roster needs republishing. */
  process(now: number): boolean {
    if (!this.playing || this.suspended) return false;
    let changed = false;
    for (const [member, at] of [...this.away]) {
      if (now < at) continue;
      this.away.delete(member);
      this.substitutes.add(member);
      changed = true;
      if (this.current.member === member && this.cpuAt === null) this.cpuAt = Math.max(now, this.turnStartedAt) + CPU_THINK_MS;
    }
    if (changed) this.options.broadcast({ type: 'tacticsState', state: this.snapshot() });
    if (this.cpuAt !== null && now >= this.cpuAt) {
      if (this.cpuMove) {
        const move = this.cpuMove;
        this.cpuAt = null;
        this.apply(move, 0, true);
      } else if (this.pendingCpuMove) {
        this.announceCpuMove(this.pendingCpuMove, now);
      } else {
        // The think time is over; the runner's move is announced as soon as it arrives.
        this.cpuAt = null;
      }
    } else if (now >= this.turnStartedAt + TACTICS_TURN_SECONDS * 1000 + DEADLINE_GRACE_MS) {
      const fallback: TacticsMove = { turn: this.state.turn, pick: 0, fromHold: false, path: [] };
      if (!this.apply(this.draft ?? fallback, TACTICS_TURN_SECONDS, false)) this.apply(fallback, TACTICS_TURN_SECONDS, false);
    }
    return changed;
  }

  snapshot(): TacticsRoundState {
    const now = this.suspended && this.frozenAt !== null ? this.frozenAt : this.options.now();
    return {
      matchId: this.matchId,
      view: encodeTacticsView(tacticsPublicView(this.state)),
      seats: this.participants.map((participant) => ({
        playerId: participant.playerId,
        name: participant.name,
        ...(participant.bot ? { bot: participant.bot.difficulty } : {}),
        connected: participant.bot !== undefined || participant.member.connected,
        substitute: this.substitutes.has(participant.member),
      })),
      remainingMs: this.playing
        ? Math.max(0, this.turnStartedAt + TACTICS_TURN_SECONDS * 1000 - now)
        : null,
      ...(this.last ? { last: this.last } : {}),
      ...(this.results ? this.resultsFields() : {}),
    };
  }

  private resultsFields(): Pick<TacticsRoundState, 'stats' | 'replay'> {
    const board = this.state.grid.dimensions;
    const stats = tacticsGameStats(this.options.config, this.turns, board);
    // Clients rebuild replays on the current board, so a round restored on the old 20-row well has none.
    if (board.height !== TACTICS_BOARD.height) return { stats };
    return {
      stats,
      replay: { config: { ...this.state.config }, turns: this.turns.map((turn) => ({ ...turn, path: [...turn.path] })) },
    };
  }

  catchUp(member: RoomMember): void {
    if (this.phase === 'disposed') return;
    member.send?.({ type: 'tacticsState', state: this.snapshot() });
    if (this.draft && this.playing) member.send?.({ type: 'tacticsDraft', matchId: this.matchId, move: this.draft });
  }

  checkpoint(): TacticsRoundCheckpoint {
    const now = this.options.now();
    this.suspended = true;
    this.frozenAt ??= now;
    return {
      version: 1,
      matchId: this.matchId,
      state: serializeTacticsState(this.state),
      turns: structuredClone(this.turns),
      phase: this.phase === 'disposed' ? 'results' : this.phase,
      turnStartedOffsetMs: this.turnStartedAt - now,
      draft: this.draft ? structuredClone(this.draft) : null,
      draftAgeMs: Number.isFinite(this.draftAt) ? Math.max(0, now - this.draftAt) : null,
      resentAgeMs: Number.isFinite(this.resentAt) ? Math.max(0, now - this.resentAt) : null,
      cpuOffsetMs: this.cpuAt === null ? null : this.cpuAt - now,
      cpuMove: this.cpuMove ? structuredClone(this.cpuMove) : null,
      last: this.last ? structuredClone(this.last) : null,
      away: [...this.away].map(([member, deadline]) => ({ memberId: member.id, remainingMs: deadline - now })),
      substitutes: [...this.substitutes].map((member) => member.id),
      participants: this.participants.map(({ member, playerId, name, bot }) => ({
        memberId: member.id, playerId, name, ...(bot ? { bot: structuredClone(bot) } : {}),
      })),
    };
  }

  resumeAfterHandoff(): void {
    const frozenAt = this.frozenAt;
    if (!this.suspended || frozenAt === null) return;
    const shift = this.options.now() - frozenAt;
    this.turnStartedAt += shift;
    if (this.cpuAt !== null) this.cpuAt += shift;
    for (const [member, deadline] of this.away) this.away.set(member, deadline + shift);
    this.draftAt = Number.isFinite(this.draftAt) ? this.draftAt + shift : -Infinity;
    this.resentAt = Number.isFinite(this.resentAt) ? this.resentAt + shift : -Infinity;
    this.suspended = false;
    this.frozenAt = null;
    for (const [member, connected] of this.pendingPresence) this.applyPresence(member, connected, this.options.now());
    this.pendingPresence.clear();
  }

  dispose(): void {
    this.phase = 'disposed';
    this.cpuAt = null;
    this.cpuMove = null;
    this.pendingCpuMove = null;
    this.away.clear();
    this.substitutes.clear();
  }
}
