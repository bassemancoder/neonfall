import { describe, expect, it } from 'vitest';
import { boardDimensions } from '../engine/constants';
import { Match, type MatchConfig } from './Match';

/**
 * Routing was entirely uncovered: gutting it so nothing was delivered at all still passed
 * every test, because the suite only ever called receiveGarbage by hand. These play a real
 * match, so the hand-off itself is under test.
 *
 * The well is four wide, where a flat I fills a row on its own. That turns the opening
 * piece into a perfect clear, which is worth ten lines of attack with no setup at all.
 */
function narrow(
  seed: number,
  options: { war: boolean; powers?: boolean; boards?: number },
): Match {
  const board = (index: number) => ({
    boardId: `b${index + 1}`,
    players: [{ id: `p${index + 1}`, name: `P${index + 1}`, local: false, seat: index }],
    dimensions: boardDimensions(4),
    ...(options.powers ? { powers: true } : {}),
  });

  const config: MatchConfig = {
    matchId: 'routing',
    matchMode: options.war ? 'versusWar' : 'versus',
    gameMode: 'marathon',
    seed,
    boards: Array.from({ length: options.boards ?? 2 }, (_, index) => board(index)),
  };
  return new Match(config);
}

/** Drops the opening piece and lets the clear resolve and route. */
function openWith(match: Match, playerId = 'p1'): void {
  match.enqueue(playerId, ['hardDrop']);
  for (let tick = 0; tick < 40; tick++) match.advance();
}

/** Seed whose opening piece is a plain I, so the first drop is a perfect clear. */
const PERFECT = 14;
/**
 * Seeds whose opening piece is an I carrying each power in turn. They are found by scanning,
 * so adding a power to POWER_IDS reshuffles which power a seed rolls and these must be
 * rescanned with it. Whether a piece is charged at all does not move, only which power it gets.
 */
const REVERSING = 171;
const DUMPING = 563;
const BLINDING = 121;
const HASTING = 467;
const DRIFTING = 377;
const QUAKING = 1806;
const CARGOING = 1041;

/** What that opening perfect clear sends with no power on it. */
const PERFECT_ATTACK = 10;

describe.each([
  { kind: 'standard', seed: PERFECT, powers: false, pending: 'pendingGarbage' },
  { kind: 'Dump', seed: DUMPING, powers: true, pending: 'pendingOnTop' },
] as const)('$kind leftovers follow the sender', ({ seed, powers, pending }) => {
  it.each([
    ['p1', [0, 4, 3, 3]],
    ['p2', [3, 0, 4, 3]],
    ['p3', [3, 3, 0, 4]],
    ['p4', [4, 3, 3, 0]],
  ] as const)('starts with the next opponent after %s, wrapping at the end', (playerId, expected) => {
    const match = narrow(seed, { war: true, powers, boards: 4 });
    openWith(match, playerId);

    expect(match.boards.map((board) => board[pending])).toEqual(expected);
  });
});

describe('war routing, driven by real play', () => {
  it('carries what one board produces to the other', () => {
    const match = narrow(PERFECT, { war: true });
    openWith(match);

    expect(match.snapshot().boards[0]?.stats.lines).toBe(1);
    expect(match.boards[1]!.pendingGarbage).toBe(10);
  });

  it('sends nothing at all in classic versus', () => {
    const match = narrow(PERFECT, { war: false });
    openWith(match);

    expect(match.snapshot().boards[0]?.stats.lines).toBe(1);
    expect(match.boards[1]!.pendingGarbage).toBe(0);
  });
});

describe('a dump reaching its target', () => {
  it('sends the weight of the clear, not merely the row count', () => {
    const match = narrow(DUMPING, { war: true, powers: true });
    openWith(match);

    // One row went out, but it was a perfect clear: Dump must not throw that away.
    expect(match.snapshot().boards[0]?.stats.lines).toBe(1);
    expect(match.boards[1]!.pendingOnTop).toBe(PERFECT_ATTACK);
  });

  it('arrives over the top rather than underneath', () => {
    const match = narrow(DUMPING, { war: true, powers: true });
    openWith(match);

    expect(match.boards[1]!.pendingGarbage).toBe(0);
  });

  it('splits evenly across every surviving opponent', () => {
    const match = narrow(DUMPING, { war: true, powers: true, boards: 3 });
    openWith(match);

    expect(match.boards[1]!.pendingOnTop).toBe(PERFECT_ATTACK / 2);
    expect(match.boards[2]!.pendingOnTop).toBe(PERFECT_ATTACK / 2);
  });

  it('leaves the sender own well alone', () => {
    const match = narrow(DUMPING, { war: true, powers: true });
    openWith(match);

    expect(match.boards[0]!.pendingOnTop).toBe(0);
  });
});

describe('a reverse reaching its target', () => {

  it('scrambles the opponent, and sends no lines with it', () => {
    const match = narrow(REVERSING, { war: true, powers: true });
    openWith(match);

    expect(match.boards[1]!.reversedFor).toBe(4);
    // It replaces the attack, so even a perfect clear puts nothing in their well.
    expect(match.boards[1]!.pendingGarbage).toBe(0);
    expect(match.boards[1]!.pendingOnTop).toBe(0);
  });

  it('leaves the player who sent it alone', () => {
    const match = narrow(REVERSING, { war: true, powers: true });
    openWith(match);

    expect(match.boards[0]!.reversedFor).toBe(0);
  });

  it('goes out whole to each opponent, since a control swap cannot be divided', () => {
    const match = narrow(REVERSING, { war: true, powers: true, boards: 3 });
    openWith(match);

    expect(match.boards[1]!.reversedFor).toBe(4);
    expect(match.boards[2]!.reversedFor).toBe(4);
  });
});
describe('a blackout reaching its target', () => {
  it('blinds the opponent, and sends no lines with it', () => {
    const match = narrow(BLINDING, { war: true, powers: true });
    openWith(match);

    expect(match.boards[1]!.blindFor).toBe(4);
    expect(match.boards[1]!.pendingGarbage).toBe(0);
    expect(match.boards[1]!.pendingOnTop).toBe(0);
  });

  it('empties the preview the opponent is sent, not merely the one they are shown', () => {
    const match = narrow(BLINDING, { war: true, powers: true });
    openWith(match);

    expect(match.snapshot().boards[1]?.pilots[0]?.next).toEqual([]);
    expect(match.snapshot().boards[0]?.pilots[0]?.next.length).toBeGreaterThan(0);
  });

  it('leaves the player who sent it alone', () => {
    const match = narrow(BLINDING, { war: true, powers: true });
    openWith(match);

    expect(match.boards[0]!.blindFor).toBe(0);
  });
});

describe('a haste reaching its target', () => {
  it('drives the opponent on, and sends no lines with it', () => {
    const match = narrow(HASTING, { war: true, powers: true });
    openWith(match);

    expect(match.boards[1]!.hastedFor).toBe(4);
    expect(match.boards[1]!.pendingGarbage).toBe(0);
    expect(match.boards[1]!.pendingOnTop).toBe(0);
  });

  it('leaves the player who sent it alone', () => {
    const match = narrow(HASTING, { war: true, powers: true });
    openWith(match);

    expect(match.boards[0]!.hastedFor).toBe(0);
  });
});

describe('a drift reaching its target', () => {
  it('sends its lines as well, unlike every other affliction', () => {
    const match = narrow(DRIFTING, { war: true, powers: true });
    openWith(match);

    expect(match.boards[1]!.driftingFor).toBe(4);
    expect(match.boards[1]!.pendingGarbage).toBe(PERFECT_ATTACK);
  });

  it('leaves the player who sent it alone', () => {
    const match = narrow(DRIFTING, { war: true, powers: true });
    openWith(match);

    expect(match.boards[0]!.driftingFor).toBe(0);
  });

  it('goes out whole to each opponent, since a shove cannot be divided', () => {
    const match = narrow(DRIFTING, { war: true, powers: true, boards: 3 });
    openWith(match);

    expect(match.boards[1]!.driftingFor).toBe(4);
    expect(match.boards[2]!.driftingFor).toBe(4);
  });
});

describe('a quake reaching its target', () => {
  it('sends a flat two lines, whatever the clear was worth', () => {
    const match = narrow(QUAKING, { war: true, powers: true });
    openWith(match);

    expect(match.boards[1]!.quakingFor).toBe(4);
    // The same opening clear is worth ten without a power on it.
    expect(match.boards[1]!.pendingGarbage).toBe(2);
  });

  it('leaves the player who sent it alone', () => {
    const match = narrow(QUAKING, { war: true, powers: true });
    openWith(match);

    expect(match.boards[0]!.quakingFor).toBe(0);
  });

  it('goes out whole to each opponent, since a shake cannot be divided', () => {
    const match = narrow(QUAKING, { war: true, powers: true, boards: 3 });
    openWith(match);

    expect(match.boards[1]!.quakingFor).toBe(4);
    expect(match.boards[2]!.quakingFor).toBe(4);
  });
});

/** The queue as the receiving player sees it, which is what Cargo rewrites. */
function previewOf(match: Match, board: number): { type: string; power: string | null }[] {
  const pilot = match.snapshot().boards[board]?.pilots[0];
  return (pilot?.next ?? []).map((entry) => ({ type: entry.type, power: entry.power }));
}

describe('a cargo reaching its target', () => {
  it('loads four squares into the front of the queue', () => {
    const match = narrow(CARGOING, { war: true, powers: true });
    openWith(match);

    expect(previewOf(match, 1).slice(0, 4).map((entry) => entry.type)).toEqual([
      'O',
      'O',
      'O',
      'O',
    ]);
  });

  it('never delivers a charge of its own', () => {
    const match = narrow(CARGOING, { war: true, powers: true });
    openWith(match);

    expect(previewOf(match, 1).slice(0, 4).every((entry) => entry.power === null)).toBe(true);
  });

  it('leaves the rest of the preview standing', () => {
    const match = narrow(CARGOING, { war: true, powers: true });
    // Classic versus routes nothing, so this board evolves identically but takes no delivery.
    const untouched = narrow(CARGOING, { war: false, powers: true });

    openWith(match);
    openWith(untouched);

    // The preview holds five, so exactly one piece survives in front of the delivery.
    expect(previewOf(match, 1).slice(4)).toEqual(previewOf(untouched, 1).slice(4));
  });

  it('stands in for the attack, since four squares can finish someone', () => {
    const match = narrow(CARGOING, { war: true, powers: true });
    openWith(match);

    expect(match.boards[1]!.pendingGarbage).toBe(0);
  });

  it('leaves the player who sent it alone', () => {
    const match = narrow(CARGOING, { war: true, powers: true });
    openWith(match);

    expect(previewOf(match, 0).slice(0, 4).map((entry) => entry.type)).not.toEqual([
      'O',
      'O',
      'O',
      'O',
    ]);
  });

  it('goes out whole to each opponent, since a delivery cannot be divided', () => {
    const match = narrow(CARGOING, { war: true, powers: true, boards: 3 });
    openWith(match);

    for (const board of [1, 2]) {
      expect(previewOf(match, board).slice(0, 4).map((entry) => entry.type)).toEqual([
        'O',
        'O',
        'O',
        'O',
      ]);
    }
  });

  /**
   * The delivery overwrites pieces that were already dealt rather than drawing new ones, so
   * the shared bag never moves and nothing is merely postponed behind the squares.
   */
  it('replaces the pieces it lands on rather than pushing them back', () => {
    const match = narrow(CARGOING, { war: true, powers: true });
    const untouched = narrow(CARGOING, { war: false, powers: true });

    openWith(match);
    openWith(untouched);

    const delivered = previewOf(match, 1);
    const normal = previewOf(untouched, 1);

    // Same depth of preview: nothing was inserted, so nothing was pushed off the end.
    expect(delivered).toHaveLength(normal.length);
    // And the tail is the same draw, which is only true if the bag never moved.
    expect(delivered.slice(4)).toEqual(normal.slice(4));
  });
});