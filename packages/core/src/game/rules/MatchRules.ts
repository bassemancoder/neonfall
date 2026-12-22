import type { GameMode } from '../../engine/modes';
import { isEliminationReason, type ClearCounts, type EndReason, type GameStatus, type PlayerId, type Stats } from '../../engine/types';
import type { BoardSimulation, BoardSnapshotView } from '../BoardSimulation';
import type { MatchMode } from '../Match';

export interface PlayerResult {
  playerId: PlayerId;
  name: string;
  boardId: string;
  rank: number;
  score: number;
  lines: number;
  level: number;
  piecesPlaced: number;
  attackSent: number;
  garbageSent: number;
  garbageReceived: number;
  elapsedTicks: number;
  status: GameStatus;
  endReason: EndReason | null;
  /**
   * How the run was made up. Board-level, like the level and the clock above it: in coop
   * the well is shared, so these describe what happened in it rather than one seat's part.
   */
  clears: ClearCounts;
  /** Still playing. */
  survived: boolean;
  /** Topped out, as opposed to having finished a run. */
  eliminated: boolean;
}

export interface TeamResult {
  boardId: string;
  name: string;
  rank: number;
  stats: Stats;
  survived: boolean;
}

export interface MatchOutcome {
  finished: boolean;
  /** Null for coop, and for any match without a single clear winner. */
  winnerId: PlayerId | null;
  results: PlayerResult[];
  winnerTeamId?: string | null;
  teams?: TeamResult[];
}

/** Everything the rules need to judge a match, including the shared clock. */
export interface MatchContext {
  boards: readonly BoardSimulation[];
  mode: GameMode;
  tick: number;
  /** Frame copies from this same resolution, never a cache across state changes. */
  snapshots?: readonly BoardSnapshotView[];
}

/**
 * How a match decides it is over and who won. Versus and coop differ enough that
 * branching inside Match would spread mode knowledge across the aggregate.
 */
export interface MatchRules {
  readonly matchMode: MatchMode;
  isFinished(context: MatchContext): boolean;
  resolve(context: MatchContext): MatchOutcome;
}

/** Lifts just the counters off a board's stats, leaving the live score behind. */
function clearCountsOf(stats: ClearCounts): ClearCounts {
  return {
    singles: stats.singles,
    doubles: stats.doubles,
    triples: stats.triples,
    fourLineClears: stats.fourLineClears,
    tSpins: stats.tSpins,
    tSpinSingles: stats.tSpinSingles,
    tSpinDoubles: stats.tSpinDoubles,
    tSpinTriples: stats.tSpinTriples,
    perfectClears: stats.perfectClears,
    maxCombo: stats.maxCombo,
    backToBackChain: stats.backToBackChain,
    maxBackToBack: stats.maxBackToBack,
    holds: stats.holds,
    powersFired: stats.powersFired,
  };
}

/** One entry per pilot, before ranking. */
export function collectResults(
  boards: readonly BoardSimulation[],
  snapshots: readonly BoardSnapshotView[] = boards.map((board) => board.snapshot()),
): PlayerResult[] {
  return snapshots.flatMap((snapshot) => {
    return snapshot.pilots.map((pilot, index) => ({
      playerId: pilot.playerId,
      name: snapshot.players[index]?.name ?? pilot.playerId,
      boardId: snapshot.boardId,
      rank: 0,
      score: pilot.stats.score,
      lines: pilot.stats.lines,
      // Level belongs to the board, since every pilot on it shares the same gravity.
      level: snapshot.stats.level,
      piecesPlaced: pilot.stats.piecesPlaced,
      attackSent: pilot.stats.attackSent,
      garbageSent: snapshot.stats.garbageSent,
      garbageReceived: snapshot.stats.garbageReceived,
      elapsedTicks: snapshot.stats.elapsedTicks,
      status: snapshot.status,
      endReason: snapshot.endReason,
      clears: clearCountsOf(snapshot.stats),
      survived: snapshot.status === 'playing',
      eliminated: snapshot.status !== 'playing' && isEliminationReason(snapshot.endReason),
    }));
  });
}

/**
 * Ranking follows the game mode, so versus reuses the same goals as single player:
 * a race is decided on time, a timed run on score, and an endless run on survival.
 */
export function rankByMode(results: PlayerResult[], mode: GameMode): PlayerResult[] {
  const sorted = [...results].sort((a, b) => {
    if (mode.lineGoal !== null) {
      const aDone = a.lines >= (mode.lineGoal as number);
      const bDone = b.lines >= (mode.lineGoal as number);
      if (aDone !== bDone) return aDone ? -1 : 1;
      if (aDone && bDone) return a.elapsedTicks - b.elapsedTicks;
      return b.lines - a.lines;
    }

    if (mode.timeLimitTicks !== null) return b.score - a.score;

    // Endless: outlasting the others wins, and score breaks the tie.
    if (a.survived !== b.survived) return a.survived ? -1 : 1;
    if (a.elapsedTicks !== b.elapsedTicks) return b.elapsedTicks - a.elapsedTicks;
    return b.score - a.score;
  });

  return sorted.map((result, index) => ({ ...result, rank: index + 1 }));
}
