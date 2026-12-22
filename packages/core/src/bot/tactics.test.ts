import { describe, expect, it } from 'vitest';
import { cellIndex, packCell } from '../engine/board';
import { BOT_DIFFICULTIES } from '../engine/bots';
import { PIECE_CELL_VALUE } from '../engine/pieces';
import {
  applyTacticsTurn, createTacticsState, isTacticsFinished, tacticsCurrentPlayer, tacticsPlacements, tacticsPublicView,
  TACTICS_MARKET_CHOICES, TACTICS_POT_MAX, type TacticsState, type TacticsTurn,
} from '../engine/tactics';
import { chooseTacticsTurn } from './tactics';

/** A turn's points for the mover against the opponents' average, as the CPU ranks them. */
function netPoints(awards: readonly number[], seat: number): number {
  const others = awards.reduce((sum, points, index) => (index === seat ? sum : sum + points), 0);
  return (awards[seat] as number) - others / Math.max(1, awards.length - 1);
}

function playOut(state: TacticsState, pick: (state: TacticsState) => TacticsTurn): { state: TacticsState; turns: TacticsTurn[] } {
  const turns: TacticsTurn[] = [];
  while (!isTacticsFinished(state)) {
    const turn = pick(state);
    const result = applyTacticsTurn(state, turn);
    if (!result.ok) throw new Error(`rejected ${result.reason}`);
    turns.push(turn);
    state = result.state;
  }
  return { state, turns };
}

describe('chooseTacticsTurn', () => {
  it.each(BOT_DIFFICULTIES)('plays projected matches without Tilt at %s', (difficulty) => {
    const { state, turns } = playOut(createTacticsState({
      seed: 7, players: 2, piecesPerPlayer: 4, blockGeometry: 'projected3d',
    }), (current) => chooseTacticsTurn(current, difficulty));
    expect(state.turn).toBe(8);
    expect(turns.flatMap((turn) => turn.path)).not.toContain('tilt');
  });

  it.each(BOT_DIFFICULTIES.flatMap(difficulty => [4, 5, 6].map(players => ({ difficulty, players }))))('plays only legal turns at $difficulty with $players players', ({ difficulty, players }) => {
    const { state } = playOut(createTacticsState({ seed: 7, players, piecesPerPlayer: 8 }),
      (current) => chooseTacticsTurn(current, difficulty));
    expect(state.turn).toBe(players * 8);
  });

  it('clears lines and crosses the danger line only when the turn still pays over a hard two-player game', () => {
    let losingOverflows = 0;
    let state = createTacticsState({ seed: 5, players: 2, piecesPerPlayer: 20 });
    while (!isTacticsFinished(state)) {
      const result = applyTacticsTurn(state, chooseTacticsTurn(state, 'hard'));
      if (!result.ok) throw new Error(result.reason);
      // The pit is only six rows deep, so a clear that pokes into the danger rows can be worth its penalty.
      if (result.outcome.overflow && (result.outcome.awards[result.outcome.player] as number) <= 0) losingOverflows++;
      state = result.state;
    }
    expect(state.lines[0]! + state.lines[1]!).toBeGreaterThanOrEqual(4);
    expect(losingOverflows).toBe(0);
  });

  it('is deterministic for a given state', () => {
    const config = { seed: 21, players: 2, piecesPerPlayer: 12 };
    const first = playOut(createTacticsState(config), (state) => chooseTacticsTurn(state, 'normal'));
    const second = playOut(createTacticsState(config), (state) => chooseTacticsTurn(state, 'normal'));
    expect(second.turns).toEqual(first.turns);
  });

  it.each(['hard', 'ace'] as const)('never lets the hidden order of the bag decide a move at %s', (difficulty) => {
    // The lookahead plays other players forward, but only with pieces everyone can see.
    for (const seed of [2, 9, 14]) {
      let state = createTacticsState({ seed, players: 3, piecesPerPlayer: 6 });
      while (!isTacticsFinished(state)) {
        const chosen = chooseTacticsTurn(state, difficulty);
        const left = (7 - (state.drawn % 7)) % 7;
        // Reordering what is left of the current bag changes the refill but nothing a player can see.
        for (const reorder of [(hidden: string[]) => [...hidden].reverse(), (hidden: string[]) => [...hidden.slice(1), ...hidden.slice(0, 1)]]) {
          const queue = [...reorder(state.bag.queue.slice(0, left)), ...state.bag.queue.slice(left)] as TacticsState['bag']['queue'];
          const shuffled: TacticsState = { ...state, bag: { ...state.bag, queue } };
          expect(tacticsPublicView(shuffled)).toEqual(tacticsPublicView(state));
          expect(chooseTacticsTurn(shuffled, difficulty)).toEqual(chosen);
        }
        const result = applyTacticsTurn(state, chosen);
        if (!result.ok) throw new Error(result.reason);
        state = result.state;
      }
    }
  });

  it('takes a large pot even when the clear pays the opponent more cells', () => {
    const base = createTacticsState({ seed: 3, players: 2, piecesPerPlayer: 5 });
    const grid = { dimensions: base.grid.dimensions, cells: new Uint8Array(base.grid.cells) };
    for (let x = 0; x < 9; x++) grid.cells[cellIndex(grid.dimensions, x, 29)] = packCell(PIECE_CELL_VALUE.O, 2);
    const state: TacticsState = { ...base, grid, market: ['I', 'O', 'O'], holds: ['O', 'O'] };

    const cleared = (pot: number) => {
      const result = applyTacticsTurn({ ...state, pot }, chooseTacticsTurn({ ...state, pot }, 'hard'));
      return result.ok ? result.outcome.clearedRows.length : -1;
    };
    expect(cleared(0)).toBe(0);
    expect(cleared(TACTICS_POT_MAX)).toBe(1);
  });

  it.each(['hard', 'ace'] as const)('avoids covering a gap when a clean landing exists at %s', (difficulty) => {
    const base = createTacticsState({ seed: 3, players: 2, piecesPerPlayer: 5 });
    const grid = { dimensions: base.grid.dimensions, cells: new Uint8Array(base.grid.cells) };
    for (const x of [0, 2]) grid.cells[cellIndex(grid.dimensions, x, 29)] = packCell(PIECE_CELL_VALUE.O, 2);
    const state: TacticsState = { ...base, grid, market: ['I', 'I', 'I'], holds: ['I', 'I'] };

    const result = applyTacticsTurn(state, chooseTacticsTurn(state, difficulty));
    expect(result.ok && result.outcome.holeTax).toBe(0);
  });

  it('takes an available line clear', () => {
    const base = createTacticsState({ seed: 3, players: 2, piecesPerPlayer: 5 });
    const grid = { dimensions: base.grid.dimensions, cells: new Uint8Array(base.grid.cells) };
    for (let x = 0; x < 9; x++) grid.cells[cellIndex(grid.dimensions, x, 29)] = packCell(PIECE_CELL_VALUE.O, 1);
    const state: TacticsState = { ...base, grid, market: ['I', 'O', 'O'], holds: ['O', 'O'] };

    const result = applyTacticsTurn(state, chooseTacticsTurn(state, 'hard'));
    expect(result.ok && result.outcome.clearedRows).toEqual([29]);
  });

  it('burns when the fall it causes finishes a row no build can reach', () => {
    const base = createTacticsState({ seed: 3, players: 2, piecesPerPlayer: 5 });
    const grid = { dimensions: base.grid.dimensions, cells: new Uint8Array(base.grid.cells) };
    const put = (x: number, y: number, owner: number) => {
      grid.cells[cellIndex(grid.dimensions, x, y)] = packCell(PIECE_CELL_VALUE.O, owner + 1);
    };
    for (let x = 1; x < 10; x++) put(x, 29, 1);
    put(1, 28, 1);
    put(0, 27, 1);
    put(0, 26, 1);
    put(0, 25, 0);
    const state: TacticsState = { ...base, grid, market: ['O', 'O', 'O'], holds: ['O', 'O'] };

    const turn = chooseTacticsTurn(state, 'hard');
    const result = applyTacticsTurn(state, turn);
    expect(turn.burn).toBe(true);
    expect(result.ok && result.outcome.clearedRows).toEqual([29]);
  });

  it('never wastes a turn on a burn that destroys nothing', () => {
    const state = createTacticsState({ seed: 11, players: 2, piecesPerPlayer: 4 });
    expect(chooseTacticsTurn(state, 'ace').burn).toBeUndefined();
  });

  it('never blows where nothing would move, at any tier', () => {
    // An empty well: every blow would shove nothing, though the rules accept it.
    const state = createTacticsState({ seed: 11, players: 2, piecesPerPlayer: 4 });
    for (const difficulty of BOT_DIFFICULTIES) expect(chooseTacticsTurn(state, difficulty).blow).toBeUndefined();
  });

  it.each(['hard', 'ace'] as const)('beats a player who always takes the most points this turn at %s', (difficulty) => {
    // The opponent plays, every turn, the legal move worth the most net points right now, computed
    // independently of the CPU; Hard and Ace play forward instead, to finish ahead of everyone.
    const greedy = (state: TacticsState): TacticsTurn => {
      const seat = tacticsCurrentPlayer(state);
      let best: { turn: TacticsTurn; points: number } | null = null;
      for (let pick = 0; pick < TACTICS_MARKET_CHOICES; pick++) {
        for (const fromHold of [false, true]) {
          const type = fromHold ? state.holds[seat]! : state.market[pick]!;
          for (const placement of tacticsPlacements(state.grid, type, state.config.rotationMode, state.config.blockGeometry, false)) {
            for (const action of [{}, { burn: true }, { blow: true }]) {
              const turn = { turn: state.turn, pick, fromHold, path: placement.path, ...action };
              const result = applyTacticsTurn(state, turn);
              if (!result.ok) continue;
              const points = netPoints(result.outcome.awards, seat);
              if (!best || points > best.points) best = { turn, points };
            }
          }
        }
      }
      return best!.turn;
    };
    let wins = 0;
    let blows = 0;
    // Measured over 24 games: Hard won 17 and Ace 23.
    const seeds = Array.from({ length: 12 }, (_, index) => index + 1);
    for (const seed of seeds) {
      // Seats alternate so neither side always opens.
      const cpu = seed % 2;
      let state = createTacticsState({ seed, players: 2, piecesPerPlayer: 10, firstPlayer: 0 });
      while (!isTacticsFinished(state)) {
        const mine = tacticsCurrentPlayer(state) === cpu;
        const turn = mine ? chooseTacticsTurn(state, difficulty) : greedy(state);
        if (mine && turn.blow) blows++;
        const result = applyTacticsTurn(state, turn);
        if (!result.ok) throw new Error(result.reason);
        state = result.state;
      }
      if (state.scores[cpu]! > state.scores[1 - cpu]!) wins++;
    }
    expect(wins).toBeGreaterThanOrEqual(difficulty === 'ace' ? 11 : 7);
    expect(blows).toBeGreaterThan(0);
  });

  it.each(BOT_DIFFICULTIES)('burns only to open a column or finish a row, and blows only to move blocks, at %s', (difficulty) => {
    let state = createTacticsState({ seed: 6, players: 2, piecesPerPlayer: 20 });
    while (!isTacticsFinished(state)) {
      const turn = chooseTacticsTurn(state, difficulty);
      const result = applyTacticsTurn(state, turn);
      if (!result.ok) throw new Error(result.reason);
      if (turn.burn) expect(result.outcome.opened > 0 || result.outcome.clearedRows.length > 0).toBe(true);
      if (turn.blow) expect(result.outcome.pushed).toBeGreaterThan(0);
      state = result.state;
    }
  });

  it.each(['easy', 'normal'] as const)('prefers not to knock its own block out of the well at %s', (difficulty) => {
    // The same shove, once against the CPU's own wall block and once against the opponent's.
    const blowFor = (owner: number) => {
      const base = createTacticsState({ seed: 3, players: 2, piecesPerPlayer: 5 });
      const grid = { dimensions: base.grid.dimensions, cells: new Uint8Array(base.grid.cells) };
      const put = (x: number, y: number, seat: number) => {
        grid.cells[cellIndex(grid.dimensions, x, y)] = packCell(PIECE_CELL_VALUE.O, seat + 1);
      };
      for (const x of [1, 2]) put(x, 29, 1);
      put(0, 29, owner);
      const state: TacticsState = { ...base, grid, market: ['O', 'O', 'O'], holds: ['O', 'O'] };
      const result = applyTacticsTurn(state, chooseTacticsTurn(state, difficulty));
      if (!result.ok) throw new Error(result.reason);
      return result.outcome.knocked.length;
    };
    expect(blowFor(0)).toBeLessThanOrEqual(blowFor(1));
    expect(blowFor(0)).toBe(0);
  });

  it('draws weaker tiers from the match seed, so the same position can play differently in another match', () => {
    const picks = new Set<string>();
    for (let seed = 1; seed <= 12; seed++) {
      const base = createTacticsState({ seed: 3, players: 2, piecesPerPlayer: 5 });
      const state: TacticsState = { ...base, config: { ...base.config, seed } };
      picks.add(JSON.stringify(chooseTacticsTurn(state, 'easy')));
      expect(chooseTacticsTurn(state, 'easy')).toEqual(chooseTacticsTurn(state, 'easy'));
    }
    expect(picks.size).toBeGreaterThan(1);
    const hard = new Set(Array.from({ length: 6 }, (_, seed) => {
      const base = createTacticsState({ seed: 3, players: 2, piecesPerPlayer: 5 });
      return JSON.stringify(chooseTacticsTurn({ ...base, config: { ...base.config, seed } }, 'hard'));
    }));
    expect(hard.size).toBe(1);
  });

  it('falls back to a straight drop instead of throwing when nothing can be placed', () => {
    const base = createTacticsState({ seed: 3, players: 2, piecesPerPlayer: 5 });
    const state: TacticsState = { ...base, grid: { dimensions: base.grid.dimensions, cells: new Uint8Array(base.grid.cells.length).fill(packCell(PIECE_CELL_VALUE.O, 1)) } };
    for (const difficulty of BOT_DIFFICULTIES) {
      expect(chooseTacticsTurn(state, difficulty)).toEqual({ turn: 0, pick: 0, fromHold: false, path: [] });
    }
  });
});
