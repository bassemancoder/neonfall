import { describe, expect, it } from 'vitest';
import { table, solo, SIMULATION_TIMEOUT } from './botTestHelpers';

describe('a bot with only what it can see', { timeout: SIMULATION_TIMEOUT }, () => {
  it('works out that its controls have been reversed', () => {
    const control = table(solo('hard'));
    control.run(120);
    const afflicted = table(solo('hard'));
    afflicted.run(120);
    // Long enough to outlast any single piece, so it cannot simply wait the spell out.
    afflicted.match.boards[0]?.receiveReverse(10_000);

    const expected = control.run(2500).boards[0]?.stats as { lines: number };
    const actual = afflicted.run(2500).boards[0]?.stats as { lines: number };

    // Steering blind into the wall would cost it most of its clears, not a few of them.
    expect(actual.lines).toBeGreaterThanOrEqual(expected.lines * 0.6);
    expect(afflicted.match.boards[0]?.status).toBe('playing');
  });

  it('keeps playing when Blackout takes the preview away', () => {
    const { match, run } = table(solo('ace'));
    match.boards[0]?.receiveBlackout(10_000);

    const snapshot = run(2500);

    expect(snapshot.boards[0]?.pilots[0]?.next).toHaveLength(0);
    expect(snapshot.boards[0]?.stats.piecesPlaced).toBeGreaterThan(10);
    expect(snapshot.boards[0]?.status).toBe('playing');
  });

  it('digs out from under a pile of garbage', () => {
    const { match, run } = table(solo('ace'));
    run(60);
    match.boards[0]?.receiveGarbage(8);

    const snapshot = run(3000);

    expect(snapshot.boards[0]?.stats.lines).toBeGreaterThan(0);
    expect(snapshot.boards[0]?.status).toBe('playing');
  });

  it('carries on while the stack slides under Drift', () => {
    const { match, run } = table(solo('hard'));
    run(60);
    match.boards[0]?.receiveDrift(10_000);

    const snapshot = run(2000);

    expect(snapshot.boards[0]?.stats.piecesPlaced).toBeGreaterThan(10);
  });

  /** The bot reads its preview fresh each decision, so a delivery needs no bot changes. */
  it('places the squares a Cargo delivers', () => {
    const { match, run } = table(solo('ace'));
    run(60);
    const before = match.snapshot().boards[0]?.stats.piecesPlaced as number;
    match.boards[0]?.receiveCargo(4);

    expect(match.snapshot().boards[0]?.pilots[0]?.next.slice(0, 4).map((entry) => entry.type))
      .toEqual(['O', 'O', 'O', 'O']);

    const snapshot = run(2000);

    // Four squares placed and then some, rather than stalling on a queue it did not expect.
    expect(snapshot.boards[0]?.stats.piecesPlaced).toBeGreaterThan(before + 4);
    expect(snapshot.boards[0]?.status).toBe('playing');
  });
});
