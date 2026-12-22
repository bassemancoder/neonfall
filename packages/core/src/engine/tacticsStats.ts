import type { BoardDimensions } from './constants';
import {
  applyTacticsTurn, createTacticsState, TACTICS_BURN_COST, type TacticsConfig, type TacticsTurn,
} from './tactics';

export interface TacticsPlayerStats {
  lines: number;
  clears: number;
  bestTurn: number;
  tSpins: number;
  perfectClears: number;
  timeLost: number;
  speedBonus: number;
  overflows: number;
  burns: number;
  /** Blocks this player's burns destroyed. */
  blocksBurned: number;
  potWon: number;
  holeTax: number;
  /** Points this player paid for burns that opened no column. */
  burnLoss: number;
  /** Columns this player's burns left with fewer covered holes. */
  columnsOpened: number;
  blows: number;
  /** Blocks this player's blows moved, knocked-out ones included. */
  blocksPushed: number;
  /** Blocks this player's blows pushed out of the well. */
  blocksKnocked: number;
  /** Points this player's blows earned for leaving fewer covered holes. */
  blowBonus: number;
}

export interface TacticsGameStats {
  players: TacticsPlayerStats[];
  /** Highest heat any clear was paid at. */
  hottest: number;
}

/** Derived from the turn log, so a resumed or rejoined game reports the same figures. */
export function tacticsGameStats(
  config: TacticsConfig,
  turns: readonly TacticsTurn[],
  board?: BoardDimensions,
): TacticsGameStats {
  let state = createTacticsState(config, board);
  const players = Array.from({ length: config.players }, (): TacticsPlayerStats => ({
    lines: 0, clears: 0, bestTurn: 0, tSpins: 0, perfectClears: 0, timeLost: 0, speedBonus: 0, overflows: 0, burns: 0, blocksBurned: 0,
    potWon: 0, holeTax: 0, burnLoss: 0, columnsOpened: 0, blows: 0, blocksPushed: 0, blocksKnocked: 0, blowBonus: 0,
  }));
  let hottest = 0;
  for (const turn of turns) {
    const result = applyTacticsTurn(state, turn);
    if (!result.ok) break;
    const { outcome } = result;
    const stats = players[outcome.player] as TacticsPlayerStats;
    const cleared = outcome.clearedRows.length;
    stats.lines += cleared;
    if (cleared > 0) stats.clears++;
    if (cleared > 0 && outcome.tSpin !== 'none') stats.tSpins++;
    if (outcome.perfectClear) stats.perfectClears++;
    stats.bestTurn = Math.max(stats.bestTurn, outcome.awards[outcome.player] ?? 0);
    stats.timeLost += outcome.timePenalty;
    stats.speedBonus += outcome.speedBonus;
    if (outcome.overflow) stats.overflows++;
    if (outcome.burn) stats.burns++;
    stats.blocksBurned += outcome.burned.length;
    stats.potWon += outcome.potWon;
    stats.holeTax += outcome.holeTax;
    if (outcome.burn && outcome.opened === 0) stats.burnLoss += TACTICS_BURN_COST;
    stats.columnsOpened += outcome.opened;
    if (outcome.blow) stats.blows++;
    stats.blocksPushed += outcome.pushed;
    stats.blocksKnocked += outcome.knocked.length;
    stats.blowBonus += outcome.blowBonus;
    if (cleared > 0) hottest = Math.max(hottest, outcome.heat);
    state = result.state;
  }
  return { players, hottest };
}
