import { describe, expect, it } from 'vitest';
import { Match } from './Match';
import { versusMatchConfig } from './MatchFactory';

function warMatch(playerCount: number, powers: boolean): Match {
  return new Match(
    versusMatchConfig({ gameMode: 'marathon', seed: 7, playerCount, war: true, powers }),
  );
}

function advance(match: Match, ticks: number): void {
  for (let i = 0; i < ticks; i++) match.advance();
}

/** Routing is covered by real play in routing.test.ts; these are the receiving queue's own rules. */
describe('a board receiving a dump', () => {
  it('queues it over the stack rather than under it', () => {
    const match = warMatch(2, true);
    advance(match, 1);

    match.boards[0]!.receiveGarbage(0, 3);

    expect(match.boards[0]!.pendingOnTop).toBe(3);
    expect(match.boards[0]!.pendingGarbage).toBe(0);
  });

  it('ignores anything aimed at a board that is already out', () => {
    const match = warMatch(2, true);
    advance(match, 1);
    for (let i = 0; i < 800 && !match.boards[0]!.finished; i++) {
      match.enqueue('p1', ['hardDrop']);
      match.advance();
    }

    const before = match.boards[0]!.pendingOnTop;
    match.boards[0]!.receiveGarbage(0, 4);
    expect(match.boards[0]!.pendingOnTop).toBe(before);
  });
});

describe('a board receiving a reverse', () => {
  it('refreshes rather than stacking, so two cannot compound', () => {
    const match = warMatch(2, true);
    advance(match, 1);

    const target = match.boards[1]!;
    target.receiveReverse(4);
    advance(match, 1);
    target.receiveReverse(4);

    expect(target.reversedFor).toBe(4);
  });

  it('never reaches a board that is already out', () => {
    const match = warMatch(2, true);
    advance(match, 1);
    for (let i = 0; i < 800 && !match.boards[0]!.finished; i++) {
      match.enqueue('p1', ['hardDrop']);
      match.advance();
    }

    match.boards[0]!.receiveReverse(4);
    expect(match.boards[0]!.reversedFor).toBe(0);
  });
});

describe('the powers flag', () => {
  it('charges pieces only when the mode asks for it', () => {
    const on = warMatch(2, true).snapshot().boards[0]!.pilots[0]!.next;
    const off = warMatch(2, false).snapshot().boards[0]!.pilots[0]!.next;

    expect(off.every((entry) => entry.power === null)).toBe(true);
    // Same seed either way, so the pieces themselves must not have moved.
    expect(on.map((entry) => entry.type)).toEqual(off.map((entry) => entry.type));
  });

  it('deals every board the same powers, as it does the same pieces', () => {
    const boards = warMatch(3, true).snapshot().boards;
    const first = boards[0]!.pilots[0]!.next.map((entry) => entry.power);

    for (const board of boards.slice(1)) {
      expect(board.pilots[0]!.next.map((entry) => entry.power)).toEqual(first);
    }
  });
});
