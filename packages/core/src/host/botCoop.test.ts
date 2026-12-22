import { describe, expect, it } from 'vitest';
import { boardFeatures } from '../bot';
import { coopMatchConfig } from '../game';
import { bot, play, SIMULATION_TIMEOUT } from './botTestHelpers';

describe('a bot at the controls', { timeout: SIMULATION_TIMEOUT }, () => {

  it.each([3, 4])('starts standard co-op with %s bots without an immediate block-out', (playerCount) => {
    const snapshot = play(coopMatchConfig({
      gameMode: 'marathon',
      seed: 4242,
      playerCount,
      bots: Array.from({ length: playerCount }, () => bot('normal')),
    }), 600);

    expect(snapshot.finished).toBe(false);
    expect(snapshot.boards[0]?.status).toBe('playing');
    for (const pilot of snapshot.boards[0]!.pilots) {
      expect(pilot.stats.piecesPlaced).toBeGreaterThan(0);
    }
  });

  it('shares a coop well with another bot', () => {
    const snapshot = play(
      coopMatchConfig({
        gameMode: 'marathon',
        seed: 11,
        playerCount: 2,
        bots: [bot('hard'), bot('hard')],
      }),
      2000,
    );

    const pilots = snapshot.boards[0]?.pilots ?? [];
    expect(pilots).toHaveLength(2);
    for (const pilot of pilots) expect(pilot.stats.piecesPlaced).toBeGreaterThan(3);
  });

  it('keeps a shared well tidy rather than folding two pieces together', () => {
    const snapshot = play(
      coopMatchConfig({
        gameMode: 'marathon',
        seed: 11,
        playerCount: 2,
        bots: [bot('hard'), bot('hard')],
      }),
      2000,
    );
    const board = snapshot.boards[0] as NonNullable<(typeof snapshot.boards)[0]>;
    const placed = board.pilots.reduce((total, pilot) => total + pilot.stats.piecesPlaced, 0);
    const { holes } = boardFeatures(board.cells, board.dimensions);

    // Two pieces settling into the same cells is what punches holes in a shared board. One
    // bot alone leaves none at all, and two working around each other sit near 0.02 a piece.
    expect(placed).toBeGreaterThan(100);
    expect(holes / placed).toBeLessThan(0.05);
  });

  it('handles the wide coop board', () => {
    const snapshot = play(
      coopMatchConfig({
        gameMode: 'marathon',
        seed: 11,
        playerCount: 2,
        extended: true,
        bots: [bot('hard'), bot('hard')],
      }),
      2000,
    );

    expect(snapshot.boards[0]?.dimensions.width).toBe(20);
    for (const pilot of snapshot.boards[0]?.pilots ?? []) {
      expect(pilot.stats.piecesPlaced).toBeGreaterThan(3);
    }
  });

  it.each([false, true].flatMap((extended) => [11, 31, 4242].map((seed) => ({ extended, seed }))))(
    'normal bots keep a shared stack playable (wide: $extended, seed: $seed)', ({ extended, seed }) => {
      const snapshot = play(coopMatchConfig({
        gameMode: 'marathon', seed, playerCount: 2, extended,
        bots: [bot('normal'), bot('normal')],
      }), 6000);
      const board = snapshot.boards[0];
      const placed = board.pilots.reduce((total, pilot) => total + pilot.stats.piecesPlaced, 0);

      expect(board.status).toBe('playing');
      expect(board.stats.lines).toBeGreaterThanOrEqual(10);
      for (const pilot of board.pilots) expect(pilot.stats.piecesPlaced).toBeGreaterThan(20);
      expect(boardFeatures(board.cells, board.dimensions).holes / placed).toBeLessThan(0.05);
    },
  );

  it('normal follows a faster teammate on the wide board without leaving holes', () => {
    const snapshot = play(coopMatchConfig({
      gameMode: 'marathon', seed: 11, playerCount: 2, extended: true,
      bots: [bot('normal'), bot('hard')],
    }), 9000);
    const board = snapshot.boards[0];

    expect(board.status).toBe('playing');
    expect(board.stats.lines).toBeGreaterThan(40);
    expect(board.pilots[0].stats.piecesPlaced).toBeGreaterThan(20);
    expect(boardFeatures(board.cells, board.dimensions).holes).toBe(0);
  });
});
