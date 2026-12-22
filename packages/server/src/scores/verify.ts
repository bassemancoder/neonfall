import { setImmediate as yieldToLoop } from 'node:timers/promises';
import type { InputAction } from '@neonfall/core/engine/actions';
import type { GameEvent } from '@neonfall/core/engine/events';
import { localMatchConfig, LOCAL_PLAYER_ID, Match, type MatchConfig, type MatchReplayFrame } from '@neonfall/core/game';
import { humanPaceViolation, isScoreSubmission, type HumanPaceViolation, type ScoreSubmission } from '@neonfall/core/net';
import type { VerificationObserver } from '../performance';

/** How many ticks run between yields. Small enough that a live match keeps its 60Hz slot. */
const CHUNK_TICKS = 500;

export interface VerifiedRun {
  playerCount: number;
  score: number;
  lines: number;
  level: number;
  elapsedTicks: number;
  piecesPlaced: number;
  /** Lines the scoring pilot cleared itself; on a shared well this is its part of `lines`. */
  ownLines: number;
  /** Pieces the scoring pilot placed itself. */
  ownPieces: number;
  /** Full T-spins by the scoring pilot that cleared at least one line. */
  tSpinClears: number;
  /** Longest run of consecutive line clears that were all the scoring pilot's full T-spins. */
  tSpinChain: number;
  /** Most lines the scoring well cleared with consecutive clearing pieces, before one cleared nothing. */
  clearStreakLines: number;
}

export interface VerifyOptions {
  /** Wall clock ceiling. Bounds the real cost whatever the tick count claims. */
  budgetMs: number;
  now: () => number;
}

/** The verified totals a score row keeps; the profile-only counts stay out of it. */
export function storedRun({ ownLines: _ownLines, ownPieces: _ownPieces, tSpinClears: _tSpins, tSpinChain: _chain, clearStreakLines: _streak, ...run }: VerifiedRun):
  Omit<VerifiedRun, 'ownLines' | 'ownPieces' | 'tSpinClears' | 'tSpinChain' | 'clearStreakLines'> {
  return run;
}

export type VerifyResult =
  | { ok: true; run: VerifiedRun; replayTicks: number; finished: boolean }
  | { ok: false; code: 'SCORE_PAYLOAD_INVALID' | 'SCORE_VERIFY_TIMEOUT' | 'SCORE_REPLAY_UNFINISHED' | 'SCORE_REPLAY_INVALID' | 'SCORE_REPLAY_IMPLAUSIBLE'; pace?: HumanPaceViolation };

/**
 * Replays a submitted run and reports what it actually scored. The config is rebuilt here
 * rather than taken from the payload, so the only things a submitter controls are the seed,
 * their validated soft drop/rotation preferences and the inputs they claim to have pressed.
 */
export async function verifyRun(
  submission: ScoreSubmission,
  options: VerifyOptions,
): Promise<VerifyResult> {
  if (!isScoreSubmission(submission)) return { ok: false, code: 'SCORE_PAYLOAD_INVALID' };
  return verifyCanonicalRun(scoreSubmissionConfig(submission), submission, options, requiresFinishedReplay(submission));
}

export function scoreSubmissionConfig(submission: ScoreSubmission): MatchConfig {
  return localMatchConfig({
    matchMode: submission.matchMode ?? 'solo',
    gameMode: submission.gameMode,
    ...(submission.blockGeometry === 'projected3d' ? { blockGeometry: submission.blockGeometry } : {}),
    seed: submission.seed,
    playerCount: 'playerCount' in submission ? submission.playerCount : 1,
    ...('playerOrder' in submission ? { playerOrder: submission.playerOrder } : {}),
    ...(submission.matchMode === 'coop' ? { extended: submission.extended } : {}),
    ...(submission.matchMode === 'versusWar' ? { powers: submission.powers } : {}),
    gameConfig: {
      softDropMultiplier: submission.softDropMultiplier,
      rotationMode: submission.rotationMode ?? 'srs',
    },
  });
}

export async function verifyCanonicalRun(
  config: MatchConfig,
  submission: VerifiedInput,
  options: VerifyOptions,
  requireFinished = true,
): Promise<VerifyResult> {
  const multiplayer = config.matchMode !== 'solo';
  const pace = humanPaceViolation(submission.frames, submission.totalTicks, multiplayer);
  if (pace) return { ok: false, code: 'SCORE_REPLAY_IMPLAUSIBLE', pace };
  const byTick = new Map<number, ScoreSubmission['frames']>();
  for (const frame of submission.frames) {
    const existing = byTick.get(frame.tick);
    if (existing) existing.push(frame);
    else byTick.set(frame.tick, [frame]);
  }

  const scoringBoard = config.boards.find((board) => board.players.some((player) => player.id === LOCAL_PLAYER_ID))?.boardId;
  if (scoringBoard === undefined) return { ok: false, code: 'SCORE_REPLAY_INVALID' };
  const match = new Match(config);
  const deadline = options.now() + options.budgetMs;
  const clears = clearTracker();

  for (let tick = 1; tick <= submission.totalTicks; tick++) {
    for (const frame of byTick.get(tick) ?? []) {
      match.enqueue(multiplayer ? frame.playerId : LOCAL_PLAYER_ID, frame.actions);
    }
    for (const entry of match.step()) {
      if (entry.boardId === scoringBoard) for (const event of entry.events) clears.add(event);
    }
    // Recorders may retain a harmless tail; nothing after the terminal tick affects this run.
    if (match.finished) break;

    if (tick % CHUNK_TICKS === 0) {
      if (options.now() > deadline) return { ok: false, code: 'SCORE_VERIFY_TIMEOUT' };
      await yieldToLoop();
    }
  }

  if (options.now() > deadline) return { ok: false, code: 'SCORE_VERIFY_TIMEOUT' };
  const snapshot = match.snapshot();
  if (requireFinished && !snapshot.finished) return { ok: false, code: 'SCORE_REPLAY_UNFINISHED' };
  const board = snapshot.boards.find((entry) => entry.players.some((player) => player.id === LOCAL_PLAYER_ID));
  const result = board?.stats;
  if (!board || !result) return { ok: false, code: 'SCORE_REPLAY_INVALID' };
  const ownLines = board.pilots.find((pilot) => pilot.playerId === LOCAL_PLAYER_ID)?.stats.lines ?? result.lines;
  const ownPieces = board.pilots.find((pilot) => pilot.playerId === LOCAL_PLAYER_ID)?.stats.piecesPlaced ?? result.piecesPlaced;

  return {
    ok: true,
    finished: snapshot.finished,
    replayTicks: snapshot.tick,
    run: {
      playerCount: config.boards.reduce((count, board) => count + board.players.length, 0),
      score: result.score,
      lines: result.lines,
      level: result.level,
      elapsedTicks: result.elapsedTicks,
      piecesPlaced: result.piecesPlaced,
      ownLines,
      ownPieces,
      ...clears.result(),
    },
  };
}

/** Folds the scoring board's events into the profile-only clear counts. */
export function clearTracker(playerId = LOCAL_PLAYER_ID) {
  let tSpinClears = 0;
  let chain = 0;
  let tSpinChain = 0;
  let streak = 0;
  let clearStreakLines = 0;
  return {
    add(event: GameEvent): void {
      if (event.kind !== 'lineClear' || event.rows.length === 0) return;
      // The combo counter restarts at zero after any piece that cleared nothing.
      streak = (event.combo === 0 ? 0 : streak) + event.rows.length;
      clearStreakLines = Math.max(clearStreakLines, streak);
      // A teammate's clear on a shared well neither extends nor breaks this pilot's chain.
      if (event.playerId !== playerId) return;
      const fullTSpin = event.tSpin === 'full';
      if (fullTSpin) tSpinClears++;
      chain = fullTSpin ? chain + 1 : 0;
      tSpinChain = Math.max(tSpinChain, chain);
    },
    result: () => ({ tSpinClears, tSpinChain, clearStreakLines }),
  };
}

/** Wall-clock allowance for one replay: a floor for short runs, growing with the run's length. */
export const VERIFY_BUDGET_FLOOR_MS = 2_000;
export const VERIFY_BUDGET_PER_TICK_MS = 0.25;
export const VERIFY_BUDGET_CEILING_MS = 60_000;

/** A one-core B1 shard replays human runs far slower than a desktop, so a flat budget failed long runs. */
export function verificationBudgetMs(totalTicks: number): number {
  const scaled = Math.ceil(Math.max(0, totalTicks) * VERIFY_BUDGET_PER_TICK_MS);
  return Math.min(VERIFY_BUDGET_CEILING_MS, Math.max(VERIFY_BUDGET_FLOOR_MS, scaled));
}

export type VerifiedInput = Pick<ScoreSubmission, 'frames' | 'totalTicks'>;

/** Replays a canonical run somewhere: inline in tests, or in a worker thread on a shard. */
export interface RunVerifier {
  verify(config: MatchConfig, submission: VerifiedInput, requireFinished: boolean): Promise<VerifyResult>;
}

export function inlineVerifier(options: VerifyOptions): RunVerifier {
  return {
    verify: (config, submission, requireFinished) => verifyCanonicalRun(config, submission, options, requireFinished),
  };
}

/** Whether a submitted run must reach its terminal state; solo replays may stop at any finish. */
export function requiresFinishedReplay(submission: ScoreSubmission): boolean {
  return submission.matchMode !== undefined && submission.matchMode !== 'solo';
}

/**
 * A short scripted solo Marathon the verification worker replays at boot and while idle, so its
 * code stays compiled and its pages resident. Fixed inputs: no RNG, no bots, a few milliseconds.
 */
export function verifierWarmUpRun(totalTicks = 1_200): { config: MatchConfig; frames: MatchReplayFrame[]; totalTicks: number } {
  const config = localMatchConfig({ matchMode: 'solo', gameMode: 'marathon', seed: 1, playerCount: 1 });
  const script: InputAction[][] = [['moveLeft'], ['rotateCw'], ['moveRight', 'moveRight'], ['softDropStart'], ['softDropStop'], ['hold'], ['hardDrop']];
  const frames: MatchReplayFrame[] = [];
  for (let tick = 6, step = 0; tick <= totalTicks; tick += 6, step++) {
    frames.push({ tick, playerId: LOCAL_PLAYER_ID, actions: script[step % script.length]! });
  }
  return { config, frames, totalTicks };
}

/**
 * Runs verifications one at a time. Several at once would multiply the very cost the
 * budget exists to bound, and the shard still has live matches to serve.
 */
export class VerificationQueue {
  private readonly maxDepth: number;
  private depth = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly observe: VerificationObserver | undefined;

  constructor(maxDepth: number, observe?: VerificationObserver) {
    this.maxDepth = maxDepth;
    this.observe = observe;
  }

  get busy(): boolean {
    return this.depth >= this.maxDepth;
  }

  /** Nothing waiting or running, so optional work cannot delay a ranking replay already queued. */
  get idle(): boolean {
    return this.depth === 0;
  }

  /** Returns null when the queue is already full, so the caller can answer "busy". */
  run<T>(task: () => Promise<T>): Promise<T> | null {
    if (this.busy) {
      this.observe?.('rejected', this.depth, 0);
      return null;
    }

    const queuedAt = this.observe ? performance.now() : 0;
    let startedAt = queuedAt;
    this.depth++;
    this.observe?.('queued', this.depth, 0);
    const execute = () => {
      startedAt = this.observe ? performance.now() : 0;
      this.observe?.('started', this.depth, startedAt - queuedAt);
      return task();
    };
    const started = this.tail.then(execute, execute);
    this.tail = started.catch(() => undefined);

    return started.finally(() => {
      this.depth--;
      this.observe?.('finished', this.depth, performance.now() - startedAt);
    });
  }
}
