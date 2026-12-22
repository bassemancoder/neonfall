import { describe, expect, it } from 'vitest';
import type { InputAction } from '../engine/actions';
import { Match } from './Match';
import { localMatchConfig, soloMatchConfig, type LocalMatchRequest } from './MatchFactory';
import { MatchReplayRecorder, playMatchReplay } from './MatchReplay';

const variants = [
  { matchMode: 'solo', playerCount: 1 },
  { matchMode: 'coop', playerCount: 2 },
  { matchMode: 'coop', playerCount: 4, extended: true },
  { matchMode: 'versus', playerCount: 4 },
  { matchMode: 'versusWar', playerCount: 3 },
  { matchMode: 'versusWar', playerCount: 4, powers: true },
  { matchMode: 'teamWar', playerCount: 4, playerOrder: [2, 3, 0, 1] },
] satisfies Partial<LocalMatchRequest>[];

describe('Architect multiplayer integration', () => {
  it.each([0, 7, 42])('starts every well/width/control order with the same seed-%s objective deal', (seed) => {
    const expected = new Match(soloMatchConfig({ gameMode: 'architect', seed })).snapshot().boards[0].architect;
    for (const variant of variants) {
      const config = localMatchConfig({ ...variant, gameMode: 'architect', seed });
      for (const board of config.boards) for (const player of board.players) {
        player.id = `remote-${player.id}`;
        player.local = false;
      }
      const match = new Match(config);
      for (const board of match.snapshot().boards) expect(board.architect).toEqual(expected);
      const snapshots = match.snapshot();
      if (snapshots.boards.length > 1) {
        expect(snapshots.boards[0].architect).not.toBe(snapshots.boards[1].architect);
        snapshots.boards[0].architect = { ...snapshots.boards[0].architect!, progress: 100 };
        expect(snapshots.boards[1].architect).toEqual(expected);
      }
      expect(match.snapshot().boards[0].architect).toEqual(expected);
    }
  });

  it('advances reordered independent wells at their own completion times without reseeding their next goals', () => {
    const match = new Match(localMatchConfig({
      gameMode: 'architect', matchMode: 'versus', playerCount: 3, playerOrder: [2, 0, 1], seed: 42,
    }));
    const initial = match.snapshot();
    const firstGoal = initial.boards[0].architect!;
    expect(firstGoal.current).toBe('roofline');
    match.enqueue('p3', ['hardDrop']);
    const first = match.advance();
    expect(first.snapshot.boards[0].architect).toMatchObject({
      current: firstGoal.next, completed: 1, progress: 0, lastCompletion: { tick: 1, reward: 999 },
    });
    expect(first.snapshot.boards[1].architect).toMatchObject({ current: firstGoal.current, completed: 0 });
    for (let tick = 2; tick < 20; tick++) match.step();
    match.enqueue('p1', ['hardDrop']);
    const later = match.advance().snapshot;
    expect(later.boards[1].architect).toMatchObject({
      current: firstGoal.next, completed: 1, progress: 0, speedBonus: 500,
      lastCompletion: { tick: 20, reward: 997 },
    });
    expect(later.boards[0].architect!.current).toBe(later.boards[1].architect!.current);
    expect(later.boards[0].architect!.next).toBe(later.boards[1].architect!.next);
    expect(later.boards[0].architect!.speedBonus).toBeLessThan(later.boards[1].architect!.speedBonus);
    expect(later.boards[2].architect).toMatchObject({ current: firstGoal.current, completed: 0 });
    expect(later.finished).toBe(false);
    match.reset();
    expect(match.snapshot()).toEqual(initial);
  });

  it.each(['coop', 'teamWar'] as const)('credits the completing partner rather than the first displayed %s pilot', (matchMode) => {
    const config = localMatchConfig({
      gameMode: 'architect', matchMode, playerCount: 4, playerOrder: [2, 3, 1, 0], seed: 42,
    });
    const architect = new Match(config);
    const normal = new Match({ ...config, gameMode: 'marathon' });
    architect.enqueue('p1', ['hardDrop']);
    normal.enqueue('p1', ['hardDrop']);
    const result = architect.advance();
    const baseline = normal.advance().snapshot;
    const owned = architect.boardForPlayer('p1')!;
    const board = result.snapshot.boards.find((entry) => entry.boardId === owned.id)!;
    const ordinary = baseline.boards.find((entry) => entry.boardId === owned.id)!;
    expect(board.players.at(-1)?.id).toBe('p1');
    expect(board.stats.score - ordinary.stats.score).toBe(999);
    expect(board.stats.score).toBe(board.pilots.reduce((sum, pilot) => sum + pilot.stats.score, 0));
    for (const pilot of board.pilots) {
      expect(pilot.stats.score - ordinary.pilots.find((other) => other.playerId === pilot.playerId)!.stats.score)
        .toBe(pilot.playerId === 'p1' ? 999 : 0);
    }
    expect(result.events.flatMap((entry) => entry.events).filter((event) => event.kind === 'blueprintComplete')).toEqual([
      { kind: 'blueprintComplete', playerId: 'p1', blueprint: 'roofline', reward: 999 },
    ]);
    if (matchMode === 'teamWar') {
      expect(board.boardId).toBe('b2');
      expect(result.snapshot.boards[0].architect!.completed).toBe(0);
    }
  });

  it('does not turn incoming War/Powers effects into placements, progress or rewards', () => {
    const match = new Match(localMatchConfig({
      gameMode: 'architect', matchMode: 'versusWar', powers: true, playerCount: 2, seed: 42,
    }));
    match.advance();
    const board = match.boards[1];
    const before = board.snapshot();
    board.receiveGarbage(4, 2);
    board.receiveReverse(5);
    board.receiveBlackout(5);
    board.receiveHaste(5);
    board.receiveDrift(5);
    board.receiveQuake(5);
    board.receiveCargo(3);
    const after = board.snapshot();
    expect(after.architect).toEqual(before.architect);
    expect(after.stats.score).toBe(before.stats.score);
    expect(after.stats.piecesPlaced).toBe(0);
    expect(after.cells).toEqual(before.cells);
    expect(board.pendingGarbage).toBe(4);
    expect(board.pendingOnTop).toBe(2);
    match.advance();
    expect(board.snapshot().architect).toMatchObject({ current: 'roofline', completed: 0, progress: 0 });
    expect(board.snapshot().stats.piecesPlaced).toBe(0);
  });

  it.each(variants)('preserves normal $matchMode cells/RNG-driven pieces/attacks and replays all rewards', (variant) => {
    const config = localMatchConfig({ ...variant, gameMode: 'architect', seed: 42 });
    const original = structuredClone(config);
    const architect = new Match(config);
    const stepped = new Match(config);
    const normal = new Match({ ...config, gameMode: 'marathon' });
    const recorder = new MatchReplayRecorder(config, 500, 2000);
    architect.setRecorder(recorder);
    const rewards = new Map<string, number>();
    let completions = 0;
    for (let tick = 1; tick <= 100 && !architect.finished; tick++) {
      for (const player of architect.players) {
        const actions: InputAction[] = tick === 1 ? ['hardDrop']
          : tick % 3 === 0 ? ['moveLeft', 'rotateCw', 'hardDrop'] : tick % 5 === 0 ? ['hold'] : [];
        for (const match of [architect, stepped, normal]) match.enqueue(player.id, actions);
      }
      const result = architect.advance();
      expect(stepped.step()).toEqual(result.events);
      expect(stepped.snapshot()).toEqual(result.snapshot);
      const ordinary = normal.advance();
      for (const entry of result.events) for (const event of entry.events) {
        if (event.kind === 'blueprintComplete') {
          const playerId = event.playerId;
          if (playerId === null) throw new Error('Blueprint completion must identify the completing pilot');
          rewards.set(playerId, (rewards.get(playerId) ?? 0) + event.reward);
          completions++;
        }
      }
      expect(result.events.map((entry) => ({
        ...entry, events: entry.events.filter((event) => event.kind !== 'blueprintComplete'),
      })).filter((entry) => entry.events.length > 0)).toEqual(ordinary.events);
      const withoutRewards = {
        ...result.snapshot,
        gameMode: 'marathon',
        boards: result.snapshot.boards.map(({ architect: _architect, ...board }) => ({
          ...board,
          stats: {
            ...board.stats,
            score: board.stats.score - board.pilots.reduce((sum, pilot) => sum + (rewards.get(pilot.playerId) ?? 0), 0),
          },
          pilots: board.pilots.map((pilot) => ({
            ...pilot, stats: { ...pilot.stats, score: pilot.stats.score - (rewards.get(pilot.playerId) ?? 0) },
          })),
        })),
      };
      expect(withoutRewards.boards).toEqual(ordinary.snapshot.boards);
      expect(result.snapshot.finished).toBe(ordinary.snapshot.finished);
    }
    expect(completions).toBeGreaterThan(0);
    expect(architect.finished).toBe(true);
    const final = architect.snapshot();
    const replay = recorder.finish(final.tick);
    const before = structuredClone(replay);
    expect(playMatchReplay(replay).snapshot()).toEqual(final);
    expect(playMatchReplay(JSON.parse(JSON.stringify(replay)) as typeof replay).snapshot()).toEqual(final);
    expect(replay).toEqual(before);
    expect(config).toEqual(original);
  });
});
