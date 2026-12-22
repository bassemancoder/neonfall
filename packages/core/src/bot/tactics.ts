import { cellIndex, collides, dropDistance, findFullRows, lockCells, type Grid } from '../engine/board';
import type { BotDifficulty } from '../engine/bots';
import { PIECES, type PieceType, type Rotation } from '../engine/pieces';
import { createRng, nextInt } from '../engine/rng';
import {
  applyTacticsTurn, scoreTacticsPlacement, tacticsCoveredHoles, tacticsCurrentPlayer, tacticsHeatMultiplier,
  tacticsOwnerAt, tacticsPlacements, TACTICS_DANGER_ROWS, TACTICS_FINISHER_BONUS, TACTICS_MARKET_CHOICES, TACTICS_MAX_HEAT,
  TACTICS_POT_MAX, TACTICS_POT_PER_TURN,
  type TacticsAction, type TacticsPlacementScore, type TacticsState, type TacticsTurn,
} from '../engine/tactics';

interface TacticsProfile {
  /**
   * Hard and Ace play to finish ahead of every other player: their best moves are played forward through
   * the replies that can be foreseen and their own next turn (see `lookaheadValue`).
   */
  search: boolean;
  /** How strongly the next player's best reply counts against a candidate (Normal). */
  giftWeight: number;
  /** Candidates re-scored with the reply lookahead; for the search, the moves played forward. */
  lookahead: number;
  /** The move is drawn from this many of the best candidates. */
  choices: number;
}

// Measured head to head over 24 seeded games: Ace beat Hard 20-4 with two players and 18-6 with four,
// and Hard beat Normal 20-4 and 15-9.
const PROFILES: Record<BotDifficulty, TacticsProfile> = {
  easy: { search: false, giftWeight: 0, lookahead: 0, choices: 6 },
  normal: { search: false, giftWeight: 0.5, lookahead: 6, choices: 3 },
  hard: { search: true, giftWeight: 1, lookahead: 4, choices: 1 },
  ace: { search: true, giftWeight: 1, lookahead: 8, choices: 1 },
};

/** One landing played one way, scored by the rules' own calculator before any next state is built. */
interface Candidate {
  turn: TacticsTurn;
  scored: TacticsPlacementScore;
  /** This turn's points for the CPU against the opponents' average, as the rules award them. */
  points: number;
  score: number;
}

function columnHeights(grid: Grid): number[] {
  const { width, height } = grid.dimensions;
  return Array.from({ length: width }, (_, x) => {
    for (let y = 0; y < height; y++) {
      if (grid.cells[cellIndex(grid.dimensions, x, y)] !== 0) return height - y;
    }
    return 0;
  });
}

/** Shared-board health: holes, ragged tops and nearing the danger rows hurt whoever plays next. */
function boardPenalty(grid: Grid): number {
  const { width, visibleHeight } = grid.dimensions;
  const heights = columnHeights(grid);
  let bumpiness = 0;
  for (let x = 1; x < width; x++) bumpiness += Math.abs((heights[x] as number) - (heights[x - 1] as number));
  const tallest = Math.max(...heights);
  const headroom = visibleHeight - TACTICS_DANGER_ROWS - tallest;
  // The hole tax already charges the placer; this weight is only the harm holes do to later turns.
  return tacticsCoveredHoles(grid) * 0.3 + bumpiness * 0.08 + (headroom < 4 ? (4 - headroom) * 3 : 0);
}

/** Net points for `seat` from a turn: its own gain against the opponents' average gain. */
function netAward(awards: readonly number[], seat: number): number {
  let others = 0;
  for (let i = 0; i < awards.length; i++) if (i !== seat) others += awards[i] as number;
  return (awards[seat] as number) - others / Math.max(1, awards.length - 1);
}

/** Cheap estimate of a player's best straight drop, used to price what a move leaves behind. */
function bestReply(
  grid: Grid, types: readonly PieceType[], seat: number, players: number, heat: number, pot: number,
): number {
  const { width } = grid.dimensions;
  let best = 0;
  for (const type of new Set(types)) {
    const rotations: Rotation[] = type === 'O' ? [0] : [0, 1, 2, 3];
    for (const rotation of rotations) {
      for (let x = -3; x < width; x++) {
        const top = grid.dimensions.visibleTop - PIECES[type].size;
        if (collides(grid, type, rotation, x, top)) continue;
        const y = top + dropDistance(grid, type, rotation, x, top);
        const locked = lockCells(grid, type, rotation, x, y, seat + 1);
        const rows = findFullRows(locked);
        if (rows.length === 0) continue;
        const awards = new Array<number>(players).fill(0);
        for (const row of rows) {
          for (let cx = 0; cx < width; cx++) {
            const owner = tacticsOwnerAt(locked, cx, row);
            if (owner >= 0) awards[owner] = (awards[owner] as number) + 1;
          }
        }
        const bonus = (TACTICS_FINISHER_BONUS[Math.min(rows.length, 4)] as number) * tacticsHeatMultiplier(heat);
        awards[seat] = (awards[seat] as number) + Math.floor(bonus) + pot;
        best = Math.max(best, netAward(awards, seat));
      }
    }
  }
  return best;
}

/** The four cells a burn discards, at a point each and doubled like `netAward`; the engine's awards hold the burn's own cost or bonus. */
const BURN_COST = 4 * 2;
/** Each of its own blocks a blow knocks out of the well, a cell point it can never cash, doubled like `netAward`. */
const OWN_KNOCK_COST = 1 * 2;
const ACTIONS: readonly TacticsAction[] = ['build', 'burn', 'blow'];

function turnFor(state: TacticsState, pick: number, fromHold: boolean, path: TacticsTurn['path'], action: TacticsAction): TacticsTurn {
  const turn = { turn: state.turn, pick, fromHold, path };
  return action === 'burn' ? { ...turn, burn: true } : action === 'blow' ? { ...turn, blow: true } : turn;
}

/**
 * Every reachable landing of every playable piece, built, burned and blown. A burn counts only when it
 * opens a column or its fall finishes a row, and a blow only when it moves something: anything else
 * just throws the piece away, or collects the blow bonus without blowing.
 */
function candidates(state: TacticsState): Candidate[] {
  const seat = tacticsCurrentPlayer(state);
  const byType = new Map<PieceType, ReturnType<typeof tacticsPlacements>>();
  const found: Candidate[] = [];
  const choices = Math.min(TACTICS_MARKET_CHOICES, state.market.length);
  for (let pick = 0; pick < choices; pick++) {
    for (const fromHold of [false, true]) {
      const type = fromHold ? (state.holds[seat] as PieceType) : (state.market[pick] as PieceType);
      let placements = byType.get(type);
      if (!placements) {
        placements = tacticsPlacements(
          state.grid, type, state.config.rotationMode, state.config.blockGeometry, false,
        );
        byType.set(type, placements);
      }
      for (const placement of placements) {
        for (const action of ACTIONS) {
          const scored = scoreTacticsPlacement(state, placement.piece, action);
          if (!usefulAction(action, scored)) continue;
          const points = netAward(scored.awards, seat);
          const ownKnocked = scored.knocked.filter(({ x, y }) => tacticsOwnerAt(state.grid, x, y) === seat).length;
          const score = points * 2 - boardPenalty(scored.grid) -
            (action === 'burn' ? BURN_COST : 0) - ownKnocked * OWN_KNOCK_COST;
          found.push({ turn: turnFor(state, pick, fromHold, placement.path, action), scored, points, score });
        }
      }
    }
  }
  return found;
}

/** The next player's best straight-drop reply after a candidate, from the pieces they can see now. */
function replyAfter(state: TacticsState, candidate: Candidate): number {
  const result = applyTacticsTurn(state, candidate.turn);
  if (!result.ok) return Infinity;
  const after = result.state;
  const next = tacticsCurrentPlayer(after);
  // The next player can play either of the first two market pieces or their hold, all visible now.
  const replies = new Set<PieceType>([...after.market.slice(0, TACTICS_MARKET_CHOICES), after.holds[next] as PieceType]);
  return bestReply(after.grid, [...replies], next, state.config.players, after.heat, after.pot);
}

/**
 * The public part of a game the lookahead plays forward. It holds no bag: refills are unseen, so a
 * simulated player only ever uses pieces everyone can see now.
 */
interface Sim {
  config: TacticsState['config'];
  grid: Grid;
  heat: number;
  pot: number;
  turn: number;
}

/** How much the CPU's own next turn counts against what happens before it: its board may still change. */
const FOLLOW_UP_WEIGHT = 0.5;

function usefulAction(action: TacticsAction, scored: TacticsPlacementScore): boolean {
  if (action === 'burn') return scored.burned.length > 0 && (scored.opened > 0 || scored.clearedRows.length > 0);
  return action !== 'blow' || scored.pushed > 0;
}

/** The game after one placement, with heat and pot moved on as `applyTacticsTurn` does. */
function advance(sim: Sim, scored: TacticsPlacementScore): Sim {
  const cleared = scored.clearedRows.length > 0;
  return {
    config: sim.config, grid: scored.grid, turn: sim.turn + 1,
    heat: cleared ? Math.min(sim.heat + 1, TACTICS_MAX_HEAT) : 0,
    pot: cleared ? 0 : Math.min(sim.pot + TACTICS_POT_PER_TURN, TACTICS_POT_MAX),
  };
}

/** The best build, burn or blow for whoever plays at `sim.turn`, among `types`, by `value` of its awards. */
function bestMove(
  sim: Sim, types: readonly PieceType[], value: (awards: readonly number[]) => number,
): { scored: TacticsPlacementScore; type: PieceType } | null {
  let best: { scored: TacticsPlacementScore; type: PieceType; value: number } | null = null;
  for (const type of new Set(types)) {
    for (const placement of tacticsPlacements(sim.grid, type, sim.config.rotationMode, sim.config.blockGeometry, false)) {
      for (const action of ACTIONS) {
        const scored = scoreTacticsPlacement(sim, placement.piece, action);
        if (!usefulAction(action, scored)) continue;
        const points = value(scored.awards);
        if (!best || points > best.value) best = { scored, type, value: points };
      }
    }
  }
  return best;
}

/** How far `seat` leads the strongest other player; negative while anyone is ahead. */
function lead(totals: readonly number[], seat: number): number {
  let strongest = -Infinity;
  for (let i = 0; i < totals.length; i++) if (i !== seat) strongest = Math.max(strongest, totals[i] as number);
  return (totals[seat] as number) - strongest;
}

/**
 * Hard and Ace aim to finish ahead of every other player. A candidate is worth the CPU's lead over the
 * strongest opponent after the players whose next pieces are all visible have answered with their best
 * move (from the two market pieces and their hold), and, when the CPU's own turn comes straight after
 * (two players), its best next turn from its hold and the market piece left, counted at `FOLLOW_UP_WEIGHT`.
 * Later players depend on unseen refills, so the search stops there: guessing at them (or at every piece
 * the bag can still deal) measured weaker than not.
 */
function lookaheadValue(state: TacticsState, candidate: Candidate): number {
  const me = tacticsCurrentPlayer(state);
  const { players, piecesPerPlayer } = state.config;
  const lastTurn = players * piecesPerPlayer;
  const totals = state.scores.map((score, seat) => score + (candidate.scored.awards[seat] as number));
  // After this turn the market keeps the two pieces not played; the refill behind them is unseen.
  const known = state.market.filter((_, index) => index !== candidate.turn.pick);
  const holds = [...state.holds];
  if (candidate.turn.fromHold) holds[me] = state.market[candidate.turn.pick] as PieceType;
  let sim = advance({ config: state.config, grid: state.grid, heat: state.heat, pot: state.pot, turn: state.turn }, candidate.scored);

  while (sim.turn < lastTurn && tacticsCurrentPlayer(sim) !== me && known.length >= TACTICS_MARKET_CHOICES) {
    const seat = tacticsCurrentPlayer(sim);
    const playable = known.slice(0, TACTICS_MARKET_CHOICES);
    const move = bestMove(sim, [...playable, holds[seat] as PieceType], (awards) => netAward(awards, seat));
    if (!move) break;
    for (let i = 0; i < players; i++) totals[i] = (totals[i] as number) + (move.scored.awards[i] as number);
    // Whichever market piece they play leaves the market; playing their hold keeps the first one instead.
    const index = playable.indexOf(move.type);
    if (index >= 0) known.splice(index, 1);
    else holds[seat] = known.shift() as PieceType;
    sim = advance(sim, move.scored);
  }

  if (sim.turn < lastTurn && tacticsCurrentPlayer(sim) === me) {
    const follow = bestMove(sim, [...known.slice(0, TACTICS_MARKET_CHOICES), holds[me] as PieceType],
      (awards) => lead(totals.map((total, seat) => total + (awards[seat] as number)), me));
    if (follow) {
      for (let i = 0; i < players; i++) totals[i] = (totals[i] as number) + FOLLOW_UP_WEIGHT * (follow.scored.awards[i] as number);
    }
  }
  return lead(totals, me);
}

/**
 * Hard and Ace: the strongest few moves this turn, by the lead they give right away, are played forward
 * (see `lookaheadValue`); the best lead wins. Equal leads go to the better immediate lead, then the
 * healthier well, then the first found. Reviewing more moves than Ace does measured weaker, not stronger:
 * the forward play is only an estimate, and a wider search exploits its errors.
 */
function lookaheadTurn(state: TacticsState, found: readonly Candidate[], profile: TacticsProfile): Candidate {
  const me = tacticsCurrentPlayer(state);
  const immediate = (candidate: Candidate) => lead(state.scores.map((score, seat) => score + (candidate.scored.awards[seat] as number)), me);
  const ranked = found.map((candidate) => ({ candidate, now: immediate(candidate), health: boardPenalty(candidate.scored.grid) }))
    .sort((a, b) => b.now - a.now || a.health - b.health);
  let best = ranked[0]!;
  let bestValue = lookaheadValue(state, best.candidate);
  for (const entry of ranked.slice(1, profile.lookahead)) {
    const value = lookaheadValue(state, entry.candidate);
    if (value > bestValue) {
      best = entry;
      bestValue = value;
    }
  }
  return best.candidate;
}

/** Easy and Normal: points weighed with board health and the reply, then a seeded draw among the best few. */
function weightedTurn(state: TacticsState, found: Candidate[], profile: TacticsProfile): Candidate {
  const ranked = found.sort((a, b) => b.score - a.score);
  if (profile.giftWeight > 0 && ranked.length > 1) {
    const reviewed = ranked.slice(0, profile.lookahead);
    for (const candidate of reviewed) candidate.score -= profile.giftWeight * 2 * replyAfter(state, candidate);
    reviewed.sort((a, b) => b.score - a.score);
    ranked.splice(0, reviewed.length, ...reviewed);
  }
  const rng = createRng((state.config.seed ^ Math.imul(state.turn + 1, 0x9e3779b1)) >>> 0);
  return ranked[nextInt(rng, Math.min(profile.choices, ranked.length))] as Candidate;
}

/** Deterministic for a given state and tier, so replays and CPU seats agree everywhere. */
export function chooseTacticsTurn(state: TacticsState, difficulty: BotDifficulty): TacticsTurn {
  const profile = PROFILES[difficulty];
  const fallback = { turn: state.turn, pick: 0, fromHold: false, path: [] };
  const found = candidates(state);
  // Unreachable while the overflow wipe keeps spawn clear; a straight drop never strands a CPU seat.
  if (found.length === 0) return fallback;
  const chosen = profile.search ? lookaheadTurn(state, found, profile) : weightedTurn(state, found, profile);
  return applyTacticsTurn(state, chosen.turn).ok ? chosen.turn : fallback;
}
