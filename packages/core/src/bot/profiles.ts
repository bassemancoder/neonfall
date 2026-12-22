import type { GameModeId } from '../engine/modes';
import type { MatchMode } from '../game/Match';
import type { BotWeights } from './evaluate';
import type { BotDifficulty } from './types';

export interface BotProfile {
  /** Ticks of thinking time before the first key of a new piece. */
  reactionTicks: number;
  /** Ticks from one keypress to the next. 1 presses on every tick. */
  moveIntervalTicks: number;
  /** Preview pieces searched past the one in play. */
  lookahead: number;
  /** Placements carried into the next ply. Keeps the deeper search affordable. */
  beamWidth: number;
  /** Refuse to land on another pilot's ghost outright, rather than merely pricing it in. */
  avoidGhosts: boolean;
  skilledMoves: boolean;
  weights: BotWeights;
}

/** Islam El-Ashi's weights, which play a clean flat stack, with a ceiling term they never needed. */
const BASE: BotWeights = {
  landingHeight: -4.5,
  rowsCleared: 3.42,
  rowTransitions: -3.22,
  columnTransitions: -9.35,
  holes: -7.9,
  blocksAboveHoles: -2,
  wellSums: -3.39,
  fourLineWell: 0,
  fourLineClear: 0,
  ceiling: -12,
  overlap: 0,
};

/**
 * Every difficulty protects the stack. Hard and Ace also prepare four-line clears;
 * reaction time, hand speed and preview depth stay separate from that preference.
 */
const BY_DIFFICULTY: Record<BotDifficulty, Omit<BotProfile, 'weights'>> = {
  easy: { reactionTicks: 96, moveIntervalTicks: 28, lookahead: 0, beamWidth: 1, avoidGhosts: false, skilledMoves: false },
  normal: {
    reactionTicks: 36,
    moveIntervalTicks: 10,
    lookahead: 1,
    beamWidth: 6,
    avoidGhosts: true,
    skilledMoves: true,
  },
  hard: { reactionTicks: 12, moveIntervalTicks: 4, lookahead: 2, beamWidth: 4, avoidGhosts: true, skilledMoves: true },
  ace: { reactionTicks: 0, moveIntervalTicks: 1, lookahead: 2, beamWidth: 4, avoidGhosts: true, skilledMoves: true },
};

/** What the bot is actually trying to achieve, which is not the same in every mode. */
function goalWeights(matchMode: MatchMode, gameMode: GameModeId): Partial<BotWeights> {
  const war = matchMode === 'versusWar' || matchMode === 'teamWar';
  const coop = matchMode === 'coop' || matchMode === 'teamWar';

  return {
    // Sprint is a race to 40 lines, so a clear now beats a better-looking stack later.
    ...(gameMode === 'sprint' ? { rowsCleared: BASE.rowsCleared * 2.2, fourLineClear: 2 } : {}),
    ...(gameMode === 'ultra' || gameMode === 'blitz' || gameMode === 'marathon' || gameMode === 'cosmic' || gameMode === 'chill' || gameMode === 'architect' ? { fourLineClear: 14 } : {}),
    // War pays in garbage, and only four lines at once is worth the risk of holding.
    ...(war ? { fourLineClear: 26, holes: BASE.holes * 1.3 } : {}),
    // Coop pieces pass through each other in flight but fold together on lock.
    ...(coop ? { overlap: -6 } : {}),
  };
}

export function botProfile(
  difficulty: BotDifficulty,
  matchMode: MatchMode,
  gameMode: GameModeId,
): BotProfile {
  return {
    ...BY_DIFFICULTY[difficulty],
    weights: {
      ...BASE,
      ...goalWeights(matchMode, gameMode),
      // The clear bonus exceeds a complete well's setup reward (10 * 10).
      ...(difficulty === 'hard' || difficulty === 'ace' ? { fourLineClear: 120, fourLineWell: 10 } : {}),
    },
  };
}
