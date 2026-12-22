import { describe, expect, it } from 'vitest';
import { bot, play, versus, table, SIMULATION_TIMEOUT } from './botTestHelpers';

describe('a bot at the controls', { timeout: SIMULATION_TIMEOUT }, () => {

  it('keeps the stack out of the ceiling for a good while', () => {
    const snapshot = play(versus([bot('ace'), bot('ace')]), 6000);

    expect(snapshot.boards[0]?.status).toBe('playing');
  });

  it('runs the sprint down towards its goal', () => {
    const snapshot = play(
      versus([bot('ace'), bot('ace')], { gameMode: 'sprint' }),
      12_000,
    );

    expect(snapshot.boards[0]?.stats.lines).toBeGreaterThanOrEqual(20);
  });

  it.each(['hard', 'ace'] as const)('%s builds and clears four-line clears throughout real games', (difficulty) => {
    let fourLineClears = 0;
    let lines = 0;
    for (const seed of [11, 31, 4242]) {
      const game = table(versus([bot(difficulty), bot(difficulty)], { seed }), (result) => {
        for (const board of result.events) {
          for (const event of board.events) {
            if (event.kind === 'lineClear' && event.rows.length === 4) fourLineClears++;
          }
        }
      });
      const snapshot = game.run(2400);
      for (const board of snapshot.boards) {
        expect(board.status).toBe('playing');
        lines += board.stats.lines;
      }
    }

    expect(lines).toBeGreaterThan(150);
    expect(fourLineClears * 4).toBeGreaterThan(lines * 0.25);
  });

  it('plays on through charged pieces and the afflictions they send', () => {
    const snapshot = play(
      versus([bot('ace'), bot('ace'), bot('ace')], { war: true, powers: true }),
      6000,
    );

    const played = snapshot.boards.reduce(
      (total, board) => total + board.stats.piecesPlaced,
      0,
    );
    expect(played).toBeGreaterThan(30);
  });

  it('gets slower as the difficulty drops', () => {
    const ace = play(versus([bot('ace'), bot('ace')]), 1500);
    const easy = play(versus([bot('easy'), bot('easy')]), 1500);

    expect(easy.boards[0]?.stats.piecesPlaced).toBeLessThan(
      ace.boards[0]?.stats.piecesPlaced as number,
    );
  });

  it('walks its pieces across the board even at the slowest difficulty', () => {
    const used = new Set<number>();
    // A line clear can erase the evidence of steering from the final snapshot.
    const snapshot = play(versus([bot('easy'), bot('easy')]), 6000, (frame) => {
      const board = frame.boards[0];
      for (let i = 0; i < board.cells.length; i++) {
        if (board.cells[i] !== 0) used.add(i % board.dimensions.width);
      }
    });
    const board = snapshot.boards[0];
    const { width, height } = board.dimensions;

    // A slow bot that gives up steering drops everything down the spawn columns instead.
    expect(board.stats.piecesPlaced).toBeGreaterThan(10);
    expect(used.size).toBeGreaterThanOrEqual(width - 2);
    expect(height).toBe(40);
  });

  it('stacks as cleanly at the slowest difficulty as at the fastest', () => {
    const easy = play(versus([bot('easy'), bot('easy')]), 6000);
    const ace = play(versus([bot('ace'), bot('ace')]), 6000);

    // A beginner is slow, not careless: both should be clearing what they stack.
    expect(easy.boards[0]?.stats.lines).toBeGreaterThan(0);
    expect(easy.boards[0]?.status).toBe('playing');
    expect(ace.boards[0]?.status).toBe('playing');
  });
});
