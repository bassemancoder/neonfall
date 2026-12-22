import { BotDirector, type BotDirectorCheckpoint, type RemoteBotPlan, type RemotePlanBook } from '../bot';
import {
  createMatch,
  MatchReplayRecorder,
  type Match,
  type MatchConfig,
  type MatchReplay,
  type MatchSnapshot,
  type MatchTickResult,
  type PlayerId,
  type MatchCheckpoint,
} from '../game';
import type { InputAction } from '../engine/actions';
import { isRecordableGameMode } from '../engine/modes/capabilities';
import { MAX_PLAYERS, STANDARD_BOARD, EXTENDED_BOARD } from '../engine/constants';
import { GAME_MODE_IDS } from '../engine/modes';
import { isBotDifficulty } from '../engine/bots';
import { isRotationMode } from '../engine/types';
import type { MatchReplayRecorderCheckpoint } from '../game/MatchReplay';
import { MATCH_MODES, isValidTimeCap, supportsMatchGameMode } from '../game/Match';

export interface HostedMatchTick extends MatchTickResult {
  replay?: MatchReplay;
  replayUnavailable?: 'limit';
}

export interface HostedMatchCheckpoint {
  version: 1;
  /** 1 predates the lowest-row lock reset: such a round resumes, but its recording would mix rules. */
  rulesVersion: 1 | 2;
  config: MatchConfig;
  match: MatchCheckpoint;
  bots: BotDirectorCheckpoint;
  recorder: MatchReplayRecorderCheckpoint | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value: unknown, expected: readonly string[]): boolean {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value).sort();
  const shape = [...expected].sort();
  return keys.length === shape.length && keys.every((key, index) => key === shape[index]);
}

function validateCheckpointConfig(value: unknown): asserts value is MatchConfig {
  if (!isRecord(value) || typeof value.matchId !== 'string' || value.matchId.length < 1 || value.matchId.length > 128 ||
    !MATCH_MODES.includes(value.matchMode as MatchConfig['matchMode']) ||
    !GAME_MODE_IDS.includes(value.gameMode as MatchConfig['gameMode']) ||
    !supportsMatchGameMode(value.matchMode as MatchConfig['matchMode'], value.gameMode as MatchConfig['gameMode']) ||
    !Number.isSafeInteger(value.seed) || Math.abs(value.seed as number) > 0xffffffff ||
    !Array.isArray(value.boards) || value.boards.length < 1 || value.boards.length > MAX_PLAYERS ||
    (value.chillLevel !== undefined && (typeof value.chillLevel !== 'number' || !Number.isInteger(value.chillLevel) || value.chillLevel < 1 || value.chillLevel > 20)) ||
    (value.maxDurationTicks !== undefined && (typeof value.maxDurationTicks !== 'number' || !Number.isSafeInteger(value.maxDurationTicks) ||
      value.maxDurationTicks < 1 || value.maxDurationTicks > 10_000_000)) ||
    (value.dailyChallengeId !== undefined && (typeof value.dailyChallengeId !== 'string' || value.dailyChallengeId.length > 128))) {
    throw new Error('Invalid hosted checkpoint config');
  }
  const matchMode = value.matchMode as MatchConfig['matchMode'];
  const gameMode = value.gameMode as MatchConfig['gameMode'];
  let playerCount = 0;
  const ids = new Set<string>();
  const seats = new Set<number>();
  const boardIds = new Set<string>();
  for (const board of value.boards) {
    if (!isRecord(board) || typeof board.boardId !== 'string' || board.boardId.length < 1 || board.boardId.length > 32 ||
      boardIds.has(board.boardId) || !Array.isArray(board.players) || board.players.length < 1 ||
      board.players.length > MAX_PLAYERS) throw new Error('Invalid hosted checkpoint board config');
    boardIds.add(board.boardId);
    const dimensions = board.dimensions ?? STANDARD_BOARD;
    const standard = isRecord(dimensions) && dimensions.width === STANDARD_BOARD.width &&
      dimensions.height === STANDARD_BOARD.height && dimensions.visibleTop === STANDARD_BOARD.visibleTop &&
      dimensions.visibleHeight === STANDARD_BOARD.visibleHeight;
    const extended = isRecord(dimensions) && dimensions.width === EXTENDED_BOARD.width &&
      dimensions.height === EXTENDED_BOARD.height && dimensions.visibleTop === EXTENDED_BOARD.visibleTop &&
      dimensions.visibleHeight === EXTENDED_BOARD.visibleHeight;
    if (!standard && !(matchMode === 'coop' && extended) ||
      (board.powers !== undefined && typeof board.powers !== 'boolean') ||
      (board.powers === true && matchMode !== 'versusWar') ||
      ((matchMode === 'coop' || matchMode === 'teamWar') ? board.clearDelayTicks !== 0 : board.clearDelayTicks !== undefined)) {
      throw new Error('Invalid hosted checkpoint board config');
    }
    for (const player of board.players) {
      if (!isRecord(player) || typeof player.id !== 'string' || player.id.length < 1 || player.id.length > 64 ||
        ids.has(player.id) || typeof player.name !== 'string' || player.name.length > 64 ||
        typeof player.local !== 'boolean' || typeof player.seat !== 'number' || !Number.isInteger(player.seat) || player.seat < 0 || player.seat >= MAX_PLAYERS ||
        seats.has(player.seat as number) || (player.bot !== undefined && (!isRecord(player.bot) || !isBotDifficulty(player.bot.difficulty) ||
          (player.bot.kind !== undefined && typeof player.bot.kind !== 'string'))) ||
        (player.config !== undefined && (!isRecord(player.config) || typeof player.config.softDropMultiplier !== 'number' || !Number.isFinite(player.config.softDropMultiplier) ||
          player.config.softDropMultiplier < 1 || (player.config.rotationMode !== undefined && !isRotationMode(player.config.rotationMode))))) {
        throw new Error('Invalid hosted checkpoint player config');
      }
      ids.add(player.id);
      seats.add(player.seat as number);
      playerCount++;
    }
  }
  const validShape = matchMode === 'solo' ? value.boards.length === 1 && playerCount === 1
    : matchMode === 'coop' ? value.boards.length === 1 && playerCount >= 2
      : matchMode === 'teamWar' ? value.boards.length === 2 && playerCount === 4 &&
        value.boards.every((board) => isRecord(board) && Array.isArray(board.players) && board.players.length === 2 && isRecord(board.dimensions) &&
          board.dimensions.width === STANDARD_BOARD.width)
        : value.boards.length === playerCount && playerCount >= 2;
  if (!validShape || (matchMode === 'teamWar' && gameMode !== 'marathon' && gameMode !== 'cosmic' &&
    gameMode !== 'architect' && gameMode !== 'chill') ||
    (value.maxDurationTicks !== undefined && (matchMode !== 'solo' || gameMode !== 'marathon')) ||
    !isValidTimeCap(value as unknown as MatchConfig) ||
    (value.chillLevel !== undefined && gameMode !== 'chill') ||
    (gameMode === 'architect' && (value.dailyChallengeId !== undefined || value.maxDurationTicks !== undefined))) {
    throw new Error('Invalid hosted checkpoint match config');
  }
}

/**
 * Optional timing hook a host injects to attribute main-thread time; the default just runs the section,
 * so the core never reads a clock and simulation results cannot depend on it.
 */
export type MeasureSection = <T>(label: string, section: () => T) => T;

const unmeasured: MeasureSection = (_label, section) => section();

/**
 * Everything whose lifetime is one hosted match. A MatchHost can outlive many of these,
 * but a disposed instance never observes another match's clock or input.
 */
export class HostedMatch {
  private readonly config: MatchConfig;
  private match: Match | null;
  private director: BotDirector | null;
  private recorder: MatchReplayRecorder | null;
  private latest: MatchSnapshot | null;
  private readonly measure: MeasureSection;
  private readonly plans: RemotePlanBook | undefined;

  constructor(
    config: MatchConfig, recordMaxTicks?: number, recordMaxFrames?: number, measure: MeasureSection = unmeasured,
    plans?: RemotePlanBook,
  ) {
    this.measure = measure;
    this.plans = plans;
    this.config = structuredClone(config);
    const match = createMatch(this.config);
    const recorder =
      recordMaxTicks === undefined || !isRecordableGameMode(config.gameMode)
        ? null : new MatchReplayRecorder(this.config, recordMaxTicks, recordMaxFrames);
    match.setRecorder(recorder);

    const director = new BotDirector(this.config, plans);
    this.match = match;
    this.director = director;
    this.recorder = recorder;
    this.latest = match.snapshot();
  }

  get openingSnapshot(): MatchSnapshot {
    const snapshot = this.latest;
    if (!snapshot) throw new Error('A disposed hosted match has no opening snapshot');
    return snapshot;
  }

  get finished(): boolean {
    return this.match?.finished ?? true;
  }

  checkpoint(): HostedMatchCheckpoint {
    const match = this.match;
    const director = this.director;
    if (!match || !director) throw new Error('A disposed hosted match cannot be checkpointed');
    return structuredClone({
      version: 1 as const,
      rulesVersion: 2 as const,
      config: this.config,
      match: match.checkpoint(),
      bots: director.checkpoint(),
      recorder: this.recorder?.checkpoint() ?? null,
    });
  }

  static restore(checkpoint: HostedMatchCheckpoint, measure: MeasureSection = unmeasured, plans?: RemotePlanBook): HostedMatch {
    if (!hasExactKeys(checkpoint, ['version', 'rulesVersion', 'config', 'match', 'bots', 'recorder']) ||
      checkpoint.version !== 1 || (checkpoint.rulesVersion !== 1 && checkpoint.rulesVersion !== 2) ||
      !checkpoint.config || !checkpoint.match || !checkpoint.bots ||
      (checkpoint.recorder !== null && !checkpoint.recorder)) {
      throw new Error('Invalid hosted match checkpoint');
    }
    validateCheckpointConfig(checkpoint.config);
    if (!isRecord(checkpoint.match) || !Array.isArray(checkpoint.match.boards) ||
      checkpoint.match.boards.length !== checkpoint.config.boards.length ||
      !isRecord(checkpoint.bots) || !Array.isArray(checkpoint.bots.bots) ||
      checkpoint.bots.bots.length > MAX_PLAYERS || !Array.isArray(checkpoint.bots.substitutes) ||
      checkpoint.bots.substitutes.length > MAX_PLAYERS || !Array.isArray(checkpoint.bots.activations) ||
      checkpoint.bots.activations.length > MAX_PLAYERS ||
      (checkpoint.recorder !== null && (!isRecord(checkpoint.recorder) || !Array.isArray(checkpoint.recorder.frames) ||
        checkpoint.recorder.frames.length > 1_000_000))) {
      throw new Error('Invalid hosted match checkpoint bounds');
    }
    const restored = new HostedMatch(
      checkpoint.config,
      checkpoint.recorder?.maxTicks,
      checkpoint.recorder?.maxFrames,
      measure,
      plans,
    );
    const match = restored.match;
    const director = restored.director;
    if (!match || !director || (checkpoint.recorder &&
      JSON.stringify(checkpoint.recorder.config) !== JSON.stringify(checkpoint.config))) {
      restored.dispose();
      throw new Error('Inconsistent hosted match checkpoint');
    }
    try {
      match.restoreCheckpoint(checkpoint.match);
      director.restoreCheckpoint(checkpoint.bots);
      if (match.players.some((player) => Boolean(player.substituteBot) !== director.isSubstitute(player.id) ||
        Boolean(player.bot || player.substituteBot) !== director.hasBot(player.id))) {
        throw new Error('Inconsistent hosted bot checkpoint');
      }
      restored.recorder = checkpoint.recorder ? MatchReplayRecorder.restore(checkpoint.recorder) : null;
      if (checkpoint.rulesVersion === 1) restored.recorder = null;
      match.setRecorder(restored.recorder);
      restored.latest = match.snapshot();
      return restored;
    } catch (error) {
      restored.dispose();
      throw error;
    }
  }

  enqueue(playerId: PlayerId, actions: readonly InputAction[]): void {
    if (this.director?.isSubstitute(playerId)) return;
    this.match?.enqueue(playerId, actions);
  }

  /** A browser's placement for a CPU seat; ignored for humans and when this match plans for itself. */
  acceptBotPlan(playerId: PlayerId, plan: RemoteBotPlan): void {
    if (!this.plans || !this.director?.hasBot(playerId)) return;
    this.plans.accept(playerId, plan);
  }

  setSubstitute(playerId: PlayerId, active: boolean): void {
    const match = this.match;
    if (!match || (active && (match.finished || match.boardForPlayer(playerId)?.finished !== false))) return;
    this.director?.setSubstitute(playerId, active);
    match.setSubstitute(playerId, this.director?.isSubstitute(playerId) ?? false);
  }

  stopRecording(): void {
    this.match?.setRecorder(null);
    this.recorder = null;
  }

  setConnected(playerId: PlayerId, connected: boolean): void {
    this.match?.setConnected(playerId, connected);
  }

  setPing(playerId: PlayerId, ping: number): void {
    this.match?.setPing(playerId, ping);
  }

  advance(): HostedMatchTick | null {
    const match = this.match;
    const latest = this.latest;
    if (!match || !latest) return null;

    const director = this.director;
    if (director) {
      for (const input of this.measure('botPlan', () => director.observe(latest))) {
        match.enqueue(input.playerId, input.actions);
      }
    }

    const result = this.measure('simulate', () => match.advance());
    this.latest = result.snapshot;

    return match.finished ? { ...result, ...this.finishReplay(result.snapshot.tick) } : result;
  }

  private finishReplay(totalTicks: number): Pick<HostedMatchTick, 'replay' | 'replayUnavailable'> {
    const match = this.match;
    const recorder = this.recorder;
    this.recorder = null;
    match?.setRecorder(null);
    if (!recorder) return {};
    if (recorder.truncated) return { replayUnavailable: 'limit' };
    return { replay: recorder.finish(totalTicks) };
  }

  dispose(): void {
    this.match?.setRecorder(null);
    this.match = null;
    this.director = null;
    this.recorder = null;
    this.latest = null;
  }
}
