import { afterEach, describe, expect, it } from 'vitest';
import { Match, soloMatchConfig } from '@neonfall/core/game';
import { hudFromMatch, resetMatchHud, selectLocalBoard, useMatchStore } from './store';

afterEach(() => resetMatchHud('marathon', 'solo', null));

describe('Architect HUD snapshots', () => {
  it('copies public blueprint values and completion without deriving rewards from browser time', () => {
    const snapshot = new Match(soloMatchConfig({ gameMode: 'architect', seed: 7 })).snapshot();
    const architect = {
      ...snapshot.boards[0].architect!,
      current: 'reinforcement' as const, next: 'roofline' as const,
      progress: 1, target: 2, speedBonus: 321, completed: 1,
      lastCompletion: { blueprint: 'foundation' as const, reward: 777, tick: 1600 },
    };
    snapshot.boards[0].architect = architect;
    const board = hudFromMatch(snapshot).boards[0];
    expect(board.architect).toEqual(architect);
    expect(board.architect).not.toBe(architect);
    expect(board.architect?.lastCompletion).not.toBe(architect.lastCompletion);
    expect(board.architect).not.toHaveProperty('activatedAtTick');
  });

  it('retains final progress for review, then clears it on restart and ordinary mode changes', () => {
    const snapshot = new Match(soloMatchConfig({ gameMode: 'architect', seed: 7 })).snapshot();
    snapshot.finished = true;
    snapshot.boards[0].status = 'gameOver';
    snapshot.boards[0].architect = { ...snapshot.boards[0].architect!, progress: 4, speedBonus: 0 };
    resetMatchHud('architect', 'solo', 'p1', snapshot.matchId);
    useMatchStore.setState(hudFromMatch(snapshot));
    useMatchStore.setState({ reviewing: true });
    expect(selectLocalBoard(useMatchStore.getState())?.architect).toMatchObject({ progress: 4, speedBonus: 0 });

    resetMatchHud('architect', 'solo', 'p1', 'restart');
    expect(useMatchStore.getState()).toMatchObject({ boards: [], reviewing: false, finished: false, tick: 0 });
    const fresh = new Match(soloMatchConfig({ gameMode: 'architect', seed: 8 })).snapshot();
    useMatchStore.setState(hudFromMatch(fresh));
    expect(selectLocalBoard(useMatchStore.getState())?.architect).toMatchObject({
      current: 'cleanSlate', progress: 0, speedBonus: 500, completed: 0, lastCompletion: null,
    });
    resetMatchHud('marathon', 'solo', 'p1');
    useMatchStore.setState(hudFromMatch(new Match(soloMatchConfig({ gameMode: 'marathon', seed: 8 })).snapshot()));
    expect(selectLocalBoard(useMatchStore.getState())).not.toHaveProperty('architect');
  });
});
