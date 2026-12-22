import { describe, expect, it } from 'vitest';
import { chooseTacticsTurn } from '../bot/tactics';
import {
  applyTacticsTurn, createTacticsState, tacticsBagRemaining, tacticsCurrentPlayer, tacticsPublicView, tacticsStateFromView,
  type TacticsState,
} from '../engine/tactics';
import { BotRunnerSession } from './botRunner';
import { encodeTacticsView, type TacticsRoundState } from './tactics';

function played(turns: number): TacticsState {
  let state = createTacticsState({ seed: 31, players: 3, piecesPerPlayer: 6, firstPlayer: 0, rotationMode: 'srs' });
  for (let index = 0; index < turns; index++) {
    const result = applyTacticsTurn(state, { ...chooseTacticsTurn(state, 'normal'), seconds: 0 });
    if (!result.ok) throw new Error('setup turn rejected');
    state = result.state;
  }
  return state;
}

function roundState(state: TacticsState, matchId = 'tactics-1'): TacticsRoundState {
  return {
    matchId,
    view: encodeTacticsView(tacticsPublicView(state)),
    seats: ['p1', 'p2', 'p3'].map((playerId) => ({ playerId, name: playerId, connected: true, substitute: false })),
    remainingMs: 60_000,
  };
}

describe('Tactics CPU turns from public state', () => {
  it('rebuilds a state with the same public view and the same bag contents', () => {
    const state = played(5);
    const rebuilt = tacticsStateFromView(tacticsPublicView(state), 1234);
    expect(tacticsPublicView(rebuilt)).toEqual(tacticsPublicView(state));
    expect([...tacticsBagRemaining(rebuilt)].sort()).toEqual([...tacticsBagRemaining(state)].sort());
  });

  it('plans from the view a move the real state accepts with the same board and scores', () => {
    const state = played(4);
    const turn = chooseTacticsTurn(tacticsStateFromView(tacticsPublicView(state), 99), 'hard');
    const real = applyTacticsTurn(state, { ...turn, seconds: 0 });
    const guessed = applyTacticsTurn(tacticsStateFromView(tacticsPublicView(state), 99), { ...turn, seconds: 0 });
    expect(real.ok && guessed.ok).toBe(true);
    if (!real.ok || !guessed.ok) return;
    expect(guessed.state.grid.cells).toEqual(real.state.grid.cells);
    expect(guessed.state.scores).toEqual(real.state.scores);
  });

  it('answers once per assigned CPU turn, again after a new assignment, and never for a human seat', () => {
    const session = new BotRunnerSession(() => 0.5);
    const state = played(2);
    const cpu = `p${tacticsCurrentPlayer(state) + 1}`;
    expect(session.tactics(roundState(state))).toEqual([]);
    const [first] = session.assign('tactics-1', [{ playerId: cpu, difficulty: 'easy' }]);
    expect(first).toMatchObject({ type: 'botTacticsTurn', matchId: 'tactics-1', playerId: cpu, move: { turn: state.turn } });
    expect(session.tactics(roundState(state))).toEqual([]);
    expect(session.assign('tactics-1', [{ playerId: cpu, difficulty: 'easy' }])).toHaveLength(1);
    expect(session.tactics(roundState(state, 'another-round'))).toEqual([]);

    const human = played(3);
    expect(`p${tacticsCurrentPlayer(human) + 1}`).not.toBe(cpu);
    expect(session.tactics(roundState(human))).toEqual([]);
  });

  it('sends a CPU blow as a blow, exactly as the planner chose it', () => {
    // A position where the Hard planner blows: any blow it picks must reach the shard with its flag.
    let state = createTacticsState({ seed: 3, players: 3, piecesPerPlayer: 6, firstPlayer: 0, rotationMode: 'srs' });
    let found: TacticsState | null = null;
    for (let index = 0; index < 18 && !found; index++) {
      const turn = chooseTacticsTurn(tacticsStateFromView(tacticsPublicView(state), 7), 'hard');
      if (turn.blow) found = state;
      const result = applyTacticsTurn(state, { ...chooseTacticsTurn(state, 'hard'), seconds: 0 });
      if (!result.ok) throw new Error('setup turn rejected');
      state = result.state;
    }
    expect(found).not.toBeNull();
    const position = found as TacticsState;
    const session = new BotRunnerSession(() => 7 / 0x100000000);
    const cpu = `p${tacticsCurrentPlayer(position) + 1}`;
    expect(session.tactics(roundState(position))).toEqual([]);
    const [message] = session.assign('tactics-1', [{ playerId: cpu, difficulty: 'hard' }]);
    const sent = message as Extract<typeof message, { type: 'botTacticsTurn' }>;
    expect(sent.move).toMatchObject({ blow: true });
    expect(sent.move).not.toHaveProperty('burn');
    const result = applyTacticsTurn(position, { ...sent.move, seconds: 0 });
    expect(result.ok && result.outcome.blow).toBe(true);
  });
});
