import { describe, expect, it } from 'vitest';
import { Match } from './Match';
import {
  coopMatchConfig,
  localMatchConfig,
  normalizeSeatOrder,
  versusMatchConfig,
} from './MatchFactory';

describe('normalizeSeatOrder', () => {
  it('defaults to seat order', () => {
    expect(normalizeSeatOrder(4)).toEqual([0, 1, 2, 3]);
  });

  it('keeps a full permutation intact', () => {
    expect(normalizeSeatOrder(4, [3, 0, 2, 1])).toEqual([3, 0, 2, 1]);
  });

  it('appends seats the order left out', () => {
    expect(normalizeSeatOrder(4, [2])).toEqual([2, 0, 1, 3]);
  });

  it('drops duplicates and out-of-range seats so nobody is lost', () => {
    expect(normalizeSeatOrder(3, [1, 1, 9, -1, 0])).toEqual([1, 0, 2]);
  });
});

describe('chosen positions', () => {
  it('orders versus boards left to right', () => {
    const match = new Match(
      versusMatchConfig({
        gameMode: 'marathon',
        seed: 7,
        playerCount: 3,
        playerOrder: [2, 0, 1],
      }),
    );

    expect(match.boards.map((board) => board.players[0]!.id)).toEqual(['p3', 'p1', 'p2']);
  });

  it('orders coop lanes on the shared board', () => {
    const match = new Match(
      coopMatchConfig({
        gameMode: 'marathon',
        seed: 7,
        playerCount: 3,
        playerOrder: [1, 2, 0],
      }),
    );

    expect(match.boards[0]!.players.map((player) => player.id)).toEqual(['p2', 'p3', 'p1']);
  });

  it('keeps each player on their own control layout wherever they sit', () => {
    const match = new Match(
      localMatchConfig({
        gameMode: 'marathon',
        seed: 7,
        matchMode: 'versus',
        playerCount: 4,
        playerOrder: [3, 1, 0, 2],
      }),
    );

    for (const player of match.players) {
      expect(player.seat).toBe(Number(player.id.slice(1)) - 1);
    }
  });

  it('gives each pilot its own lane after reordering', () => {
    const match = new Match(
      coopMatchConfig({
        gameMode: 'marathon',
        seed: 7,
        playerCount: 2,
        extended: true,
        playerOrder: [1, 0],
      }),
    );

    const pilots = match.snapshot().boards[0]!.pilots;
    expect(pilots.map((pilot) => pilot.playerId)).toEqual(['p2', 'p1']);
    expect(pilots[0]!.lane).toBe(0);
    expect(pilots[1]!.lane).toBe(1);
  });
});
