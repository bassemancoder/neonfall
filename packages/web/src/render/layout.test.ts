import { describe, expect, it } from 'vitest';
import { EXTENDED_BOARD, STANDARD_BOARD } from '@neonfall/core/engine/constants';
import {
  boardChromeTop,
  computeLayout,
  computeMatchLayout,
  holdHitArea,
  MATCH_TOOLBAR_HEIGHT,
  architectHeaderLayout,
  architectHeaderLayouts,
  matchToolbarRects,
  type BoardLayout,
  type BoardSpec,
  type Rect,
} from './layout';

const standard: BoardSpec = { dimensions: STANDARD_BOARD, pilotCount: 1 };
const coop: BoardSpec = { dimensions: EXTENDED_BOARD, pilotCount: 2 };

describe('Architect protected header rectangles', () => {
  const overlaps = (a: Rect, b: Rect) => a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0 &&
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

  it('keeps every objective visible without changing reserved headers, pits, presence or preview geometry', () => {
    const team: BoardSpec = { dimensions: STANDARD_BOARD, pilotCount: 2, gutter: true };
    for (const [width, height] of [[320, 240], [320, 320], [320, 568], [320, 640], [320, 700], [375, 656], [375, 667],
      [390, 700], [390, 844], [414, 736], [480, 320], [568, 320], [1440, 900], [1920, 1080], [667, 375], [844, 390]]) {
      for (const specs of [[standard], [coop], [team, team],
        Array.from({ length: 2 }, () => standard), Array.from({ length: 4 }, () => standard),
        Array.from({ length: 4 }, () => ({ ...standard, gutter: true })),
        Array.from({ length: 5 }, () => standard), Array.from({ length: 5 }, () => ({ ...standard, gutter: true })),
        [{ dimensions: STANDARD_BOARD, pilotCount: 5 }], [{ dimensions: EXTENDED_BOARD, pilotCount: 5 }],
        Array.from({ length: 6 }, () => standard), Array.from({ length: 6 }, () => ({ ...standard, gutter: true })),
        [{ dimensions: STANDARD_BOARD, pilotCount: 6 }], [{ dimensions: EXTENDED_BOARD, pilotCount: 6 }]]) {
        for (const focus of [null, ...specs.map((_, index) => index)]) {
          const layout = computeMatchLayout(width!, height!, specs, 2, focus);
          const before = structuredClone(layout);
          const headers = architectHeaderLayouts(layout);
          const protectedRects = [
            ...Object.values(matchToolbarRects(width!)),
            ...headers.map((header) => header.stats),
            ...layout.boards.flatMap((board) => [board.well, board.garbage,
              ...board.pilots.flatMap((pilot) => [pilot.hold, pilot.next, pilot.label])]),
          ];
          const summaryRects: Rect[] = [];
          layout.boards.forEach((board, index) => {
            const header = headers[index]!;
            const rect = header.rect!;
            expect(rect, `${width}x${height}, ${specs.length} wells, focus ${focus}, board ${index}`).not.toBeNull();
            expect(rect.height).toBe(header.kind === 'inline' ? 12 : header.kind === 'full' || header.kind === 'column' ? 36 : 24);
            expect(rect.width).toBeGreaterThanOrEqual(header.kind === 'column' ? 32 : header.kind === 'stacked' ? 50 : 64);
            expect(rect.x).toBeGreaterThanOrEqual(header.sharedGap ? 0 : board.viewport.x);
            expect(rect.x + rect.width).toBeLessThanOrEqual(header.sharedGap ? layout.width : board.viewport.x + board.viewport.width);
            expect(rect.y).toBeGreaterThanOrEqual(board.viewport.y === MATCH_TOOLBAR_HEIGHT ? 0 : board.viewport.y);
            expect(rect.y + rect.height).toBeLessThanOrEqual(Math.min(layout.height, board.well.y));
            for (const protectedRect of [...protectedRects, ...summaryRects]) {
              expect(overlaps(rect, protectedRect), JSON.stringify({
                width, height, focus, board: index, rect, protectedRect,
              })).toBe(false);
            }
            summaryRects.push(rect);
            expect(header.statsInset).toBeGreaterThanOrEqual(0);
            expect(header.statsInset).toBeLessThanOrEqual(12);
            expect(header.scoreHeight).toBeGreaterThanOrEqual(10);
            expect(header.detailsHeight).toBeGreaterThanOrEqual(10);
            expect(header.stats).toEqual({ ...board.header, y: board.header.y + header.statsInset, height: 32 - header.statsInset });
            expect(header.stats.height - header.scoreHeight).toBe(header.detailsHeight);
            expect(header.stats.y + header.stats.height).toBeCloseTo(board.pilots[0]!.label.y);
          });
          expect(layout).toEqual(before);
          expect(summaryRects).toHaveLength(specs.length);
        }
      }
    }
  });

  it('borrows exactly five score-row pixels in tight portrait rails without moving their identities or pits', () => {
    const layout = computeMatchLayout(320, 640, Array.from({ length: 4 }, () => standard), 2, 0);
    expect(architectHeaderLayout(layout, 0).rect).not.toBeNull();
    for (const index of [1, 2, 3]) {
      const board = layout.boards[index]!;
      expect(board.viewport.width).toBe(83);
      expect(board.header.y - board.viewport.y).toBe(7);
      expect(board.header.width).toBe(70);
      expect(architectHeaderLayout(layout, index)).toEqual({
        kind: 'inline', rect: { x: 241, y: board.viewport.y, width: 75, height: 12 },
        statsInset: 5, scoreHeight: 15, detailsHeight: 12,
        stats: { ...board.header, y: board.header.y + 5, height: 27 },
      });
    }
  });

  it('bounds extreme portrait condensation at two ten-pixel statistics rows', () => {
    const layout = computeMatchLayout(375, 656, Array.from({ length: 4 }, () => standard), 2, 0);
    for (const index of [1, 2, 3]) {
      const board = layout.boards[index]!;
      const header = architectHeaderLayout(layout, index);
      expect(header).toMatchObject({
        kind: 'inline', statsInset: 12, scoreHeight: 10, detailsHeight: 10,
        rect: { height: 12 }, stats: { y: board.header.y + 12, height: 20 },
      });
      expect(header.stats.y + header.stats.height).toBeCloseTo(board.pilots[0]!.label.y);
    }
  });

  it('uses side pockets instead of painting over the preceding minimum-size landscape pit', () => {
    for (const gutter of [false, true]) {
      const layout = computeMatchLayout(667, 375, Array.from({ length: 4 }, () => ({ ...standard, gutter })), 2, 0);
      for (const index of [2, 3]) {
        const header = architectHeaderLayout(layout, index);
        expect(header).toMatchObject({ kind: 'stacked', rect: { height: 24 }, statsInset: 0 });
        expect(header.rect!.width).toBeGreaterThanOrEqual(50);
        expect(overlaps(header.rect!, layout.boards[index - 1]!.well)).toBe(false);
        expect(overlaps(header.rect!, layout.boards[index - 1]!.garbage)).toBe(false);
      }
    }
  });

  it('uses two stacked lines in short landscape side pockets and the existing narrow War gap', () => {
    for (const [width, height, gutter] of [[844, 390, false], [320, 700, true]] as const) {
      const layout = computeMatchLayout(width, height, Array.from({ length: 4 }, () => ({ ...standard, gutter })), 2, 0);
      for (const index of [1, 2, 3]) {
        const inToolbar = width === 844 && index === 1;
        expect(architectHeaderLayout(layout, index)).toMatchObject({
          kind: inToolbar ? 'full' : 'stacked', rect: { height: inToolbar ? 36 : 24 }, statsInset: 0, scoreHeight: 20,
        });
      }
    }
  });

  it.each([false, true])('keeps the full numeric fields in narrow landscape and shared gaps (War=%s)', (gutter) => {
    for (const [width, height, kind] of [[568, 320, 'stacked'], [480, 320, 'column'], [320, 240, 'full']] as const) {
      const layout = computeMatchLayout(width, height, Array.from({ length: 4 }, () => ({ ...standard, gutter })), 2, 0);
      const headers = architectHeaderLayouts(layout);
      for (const index of [2, 3]) {
        const header = headers[index]!;
        expect(header.kind).toBe(kind);
        expect(header.sharedGap === true).toBe(width === 320);
        expect(architectHeaderLayout(layout, index)).toEqual(header);
      }
    }
  });

  it('sweeps device sizes and integer width/height transitions without missing or overlapping status', () => {
    const sizes = new Map<string, [number, number]>();
    const add = (width: number, height: number) => sizes.set(`${width}x${height}`, [width, height]);
    for (let width = 320; width <= 900; width += 16) {
      for (let height = 80; height <= 900; height += 16) add(width, height);
    }
    for (let width = 320; width <= 600; width++) add(width, 320);
    for (const height of [240, 599, 600]) for (const width of [320, 390, 480, 568, 900]) add(width, height);
    for (let height = 80; height <= 480; height++) {
      add(320, height);
      add(480, height);
    }
    let checked = 0;
    const problems: unknown[] = [];
    for (const [width, height] of sizes.values()) {
      for (const gutter of [false, true]) for (const count of height >= 240 ? [4, 5, 6] : [4]) {
        for (const focus of Array.from({ length: count }, (_, index) => index)) {
          const layout = computeMatchLayout(width, height, Array.from({ length: count }, () => ({ ...standard, gutter })), 2, focus);
          const headers = architectHeaderLayouts(layout);
          const protectedRects = [
            ...Object.values(matchToolbarRects(width)), ...headers.map((header) => header.stats),
            ...layout.boards.flatMap((board) => [board.well, board.garbage,
              ...board.pilots.flatMap((pilot) => [pilot.label, pilot.hold, pilot.next])]),
          ];
          headers.forEach((header, index) => {
            const rect = header.rect;
            const blocked = rect && [...protectedRects, ...headers.slice(0, index).flatMap((other) => other.rect ? [other.rect] : [])]
              .some((other) => overlaps(rect, other));
            if ((!rect || blocked || rect.x < 0 || rect.y < 0 || rect.x + rect.width > width || rect.y + rect.height > height)
              && problems.length < 20) problems.push({ width, height, gutter, focus, board: index, header, blocked });
          });
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(15_000);
    expect(problems).toEqual([]);
  });
});

describe('shared gameplay header', () => {
  const team: BoardSpec = { dimensions: STANDARD_BOARD, pilotCount: 2, gutter: true };

  it('fits stats and player labels between the common toolbar and every well', () => {
    for (const [width, height] of [[1155, 768], [1440, 900], [320, 640], [390, 844], [844, 390]]) {
      for (const specs of [[standard], [coop], [team, team], [standard, standard, standard, standard]]) {
        const { boards } = computeMatchLayout(width!, height!, specs);
        for (const board of boards) {
          expect(board.header.y).toBeGreaterThanOrEqual(MATCH_TOOLBAR_HEIGHT);
          expect(board.header.height).toBeGreaterThanOrEqual(32);
          expect(board.header.x).toBe(board.well.x);
          expect(board.header.width).toBe(board.well.width);
          for (const panels of board.pilots) {
            expect(board.header.y + board.header.height).toBeLessThanOrEqual(panels.label.y);
            expect(panels.label.y + panels.label.height).toBeLessThanOrEqual(panels.hold.y);
            expect(panels.hold.y + panels.hold.height).toBeLessThanOrEqual(board.well.y);
          }
          expect(board.well.y + board.well.height + 24).toBeLessThanOrEqual(height!);
        }
      }
    }
  });

  it('publishes the actual label edge for narrow shared wells', () => {
    const specs = [team, team];
    const { boards } = computeMatchLayout(320, 640, specs);
    expect(boardChromeTop(320, 640, specs, 1)).toBe(boards[1]!.pilots[0]!.label.y);
  });

  it('retains opponent readouts without previews when focusing a team', () => {
    const { boards } = computeMatchLayout(390, 720, [team, team], 2, 1);
    for (const board of boards) {
      expect(board.header.y).toBeGreaterThanOrEqual(MATCH_TOOLBAR_HEIGHT);
      expect(board.header.y + board.header.height).toBeLessThanOrEqual(board.pilots[0]!.label.y);
      expect(board.pilots.at(-1)!.label.y + board.pilots.at(-1)!.label.height).toBeLessThanOrEqual(board.well.y);
    }
    expect(boards[0]!.pilots[0]!.hold.width).toBe(0);
    expect(boards[1]!.pilots[0]!.hold.width).toBeGreaterThan(0);
  });

  it('keeps small shared-well hold targets above playable cells', () => {
    for (const focusIndex of [null, 1]) {
      const specs = [team, team];
      const { boards } = computeMatchLayout(320, 640, specs, 2, focusIndex);
      const target = holdHitArea(320, 640, specs, 1, 1, focusIndex);
      expect(target.height).toBeGreaterThanOrEqual(44);
      expect(target.y + target.height).toBeLessThanOrEqual(boards[1]!.well.y);
    }
  });
});

describe('single board layout', () => {
  const phone = computeLayout(390, 844);
  const tablet = computeLayout(834, 1112);

  it('keeps the well at the board dimensions', () => {
    for (const layout of [phone, tablet]) {
      expect(layout.well.width).toBe(layout.cell * STANDARD_BOARD.width);
      expect(layout.well.height).toBe(layout.cell * STANDARD_BOARD.visibleHeight);
    }
  });

  it('widens the well for an extended board', () => {
    const wide = computeLayout(800, 844, EXTENDED_BOARD, 2);
    expect(wide.well.width).toBe(wide.cell * EXTENDED_BOARD.width);
  });

  it('fits the well and its chrome inside the viewport', () => {
    for (const [layout, height] of [
      [phone, 844],
      [tablet, 1112],
    ] as const) {
      expect(layout.well.y + layout.well.height).toBeLessThanOrEqual(height);
      expect(layout.well.x).toBeGreaterThanOrEqual(0);
    }
  });

  it('centres the well horizontally', () => {
    const leftGap = phone.well.x;
    const rightGap = 390 - (phone.well.x + phone.well.width);
    expect(Math.abs(leftGap - rightGap)).toBeLessThanOrEqual(1);
  });

  it('leaves room above the well for panels', () => {
    const panels = phone.pilots[0]!;
    expect(panels.hold.y + panels.hold.height).toBeLessThanOrEqual(phone.well.y);
    expect(panels.next.y + panels.next.height).toBeLessThanOrEqual(phone.well.y);
  });

  it('puts hold on the left and next on the right without overlapping', () => {
    const panels = phone.pilots[0]!;
    expect(panels.hold.x).toBeLessThan(panels.next.x);
    expect(panels.hold.x + panels.hold.width).toBeLessThanOrEqual(panels.next.x);
  });

  it('uses integer cell sizes so blits stay pixel aligned', () => {
    expect(Number.isInteger(phone.cell)).toBe(true);
    expect(Number.isInteger(tablet.cell)).toBe(true);
  });

  it('never produces a degenerate layout', () => {
    for (const [w, h] of [
      [0, 0],
      [1, 1],
      [50, 50],
      [320, 480],
    ]) {
      const layout = computeLayout(w as number, h as number);
      expect(layout.cell).toBeGreaterThan(0);
      expect(layout.previewCell).toBeGreaterThan(0);
      expect(Number.isFinite(layout.well.x)).toBe(true);
    }
  });
});

describe('per-pilot panels', () => {
  it.each([5, 6])('fits %i pilots and focused wells without overlapping previews or pits', (count) => {
    for (const [width, height] of [[320, 640], [390, 700], [480, 320], [568, 320], [1440, 900]]) {
      for (const dimensions of [STANDARD_BOARD, EXTENDED_BOARD]) {
        const board = computeLayout(width!, height!, dimensions, count);
        expect(board.pilots).toHaveLength(count);
        for (const pilot of board.pilots) {
          expect(pilot.hold.x).toBeGreaterThanOrEqual(pilot.label.x);
          expect(pilot.hold.x + pilot.hold.width).toBeLessThanOrEqual(pilot.next.x);
          expect(pilot.next.x + pilot.next.width).toBeLessThanOrEqual(pilot.label.x + pilot.label.width);
        }
      }
      for (const gutter of [false, true]) for (const focus of [null, ...Array.from({ length: count }, (_, index) => index)]) {
        const layout = computeMatchLayout(width!, height!, Array.from({ length: count }, () => ({ ...standard, gutter })), 2, focus);
        for (const board of layout.boards) {
          expect(board.well.y + board.well.height, `${width}x${height}, focus ${focus}`)
            .toBeLessThanOrEqual(board.viewport.y + board.viewport.height);
          expect(board.well.x).toBeGreaterThanOrEqual(board.viewport.x);
          expect(board.well.x + board.well.width).toBeLessThanOrEqual(board.viewport.x + board.viewport.width);
        }
      }
    }
  });

  it('gives every pilot their own hold and next', () => {
    const layout = computeLayout(900, 900, EXTENDED_BOARD, 3);
    expect(layout.pilots).toHaveLength(3);
  });

  it('keeps pilot sections from overlapping', () => {
    const layout = computeLayout(900, 900, EXTENDED_BOARD, 2);
    const [first, second] = layout.pilots;
    expect(first!.next.x + first!.next.width).toBeLessThanOrEqual(second!.hold.x);
  });

  it('keeps every panel inside the well width', () => {
    const layout = computeLayout(900, 900, EXTENDED_BOARD, 4);
    const last = layout.pilots.at(-1)!;
    expect(layout.pilots[0]!.hold.x).toBeGreaterThanOrEqual(layout.well.x - 1);
    expect(last.next.x + last.next.width).toBeLessThanOrEqual(
      layout.well.x + layout.well.width + 1,
    );
  });
});

describe('match layout', () => {
  it('produces one column per board', () => {
    for (const count of [1, 2, 3, 4]) {
      const specs = Array.from({ length: count }, () => standard);
      expect(computeMatchLayout(1200, 800, specs).boards).toHaveLength(count);
    }
  });

  it('never lets boards overlap', () => {
    const { boards } = computeMatchLayout(1200, 800, [standard, standard, standard]);
    for (let i = 1; i < boards.length; i++) {
      const previous = boards[i - 1]!;
      const current = boards[i]!;
      expect(current.well.x).toBeGreaterThanOrEqual(previous.well.x + previous.well.width);
    }
  });

  it('supports boards of different widths side by side', () => {
    const { boards } = computeMatchLayout(1600, 900, [standard, coop]);
    expect(boards[0]!.dimensions.width).toBe(10);
    expect(boards[1]!.dimensions.width).toBe(20);
    expect(boards[1]!.pilots).toHaveLength(2);
  });

  it('keeps every board inside the surface', () => {
    const { boards } = computeMatchLayout(1200, 800, [standard, standard, standard]);
    for (const board of boards) {
      expect(board.well.x).toBeGreaterThanOrEqual(0);
      expect(board.well.x + board.well.width).toBeLessThanOrEqual(1200);
      expect(board.well.y + board.well.height).toBeLessThanOrEqual(800);
    }
  });

  it('shrinks boards as more join, once width is the constraint', () => {
    const solo = computeMatchLayout(600, 1600, [standard]).boards[0]!;
    const duo = computeMatchLayout(600, 1600, [standard, standard]).boards[0]!;
    const trio = computeMatchLayout(600, 1600, [standard, standard, standard]).boards[0]!;

    expect(duo.cell).toBeLessThan(solo.cell);
    expect(trio.cell).toBeLessThan(duo.cell);
  });

  it('falls back to a single standard board when given nothing', () => {
    expect(computeMatchLayout(400, 800, []).boards).toHaveLength(1);
  });
});

describe('room for the incoming garbage meter', () => {
  const plain: BoardSpec = { dimensions: STANDARD_BOARD, pilotCount: 1 };
  const armed: BoardSpec = { ...plain, gutter: true };

  it('leaves no room at all when no lines can arrive', () => {
    expect(computeLayout(600, 900).garbage.width).toBe(0);
  });

  it('puts a cell-wide meter alongside the well', () => {
    const board = computeMatchLayout(600, 900, [armed]).boards[0]!;

    expect(board.garbage.width).toBe(board.cell);
    expect(board.garbage.height).toBe(board.well.height);
    expect(board.garbage.y).toBe(board.well.y);
    expect(board.garbage.x + board.garbage.width).toBeLessThanOrEqual(board.well.x);
  });

  it('pays for the meter out of the board, not off the edge of the screen', () => {
    // Narrow and tall, so width is what limits the cell and the gutter has to come from it.
    const board = computeMatchLayout(400, 1400, [armed]).boards[0]!;
    const without = computeMatchLayout(400, 1400, [plain]).boards[0]!;

    expect(board.cell).toBeLessThan(without.cell);
    expect(board.garbage.x).toBeGreaterThanOrEqual(0);
    expect(board.well.x + board.well.width).toBeLessThanOrEqual(400);
  });

  it('keeps the pair centred rather than shoving the well aside', () => {
    const board = computeMatchLayout(600, 900, [armed]).boards[0]!;
    const leftEdge = board.garbage.x;
    const rightEdge = board.well.x + board.well.width;

    expect(Math.abs(leftEdge - (600 - rightEdge))).toBeLessThanOrEqual(2);
  });

  it('travels with its board when several are on screen', () => {
    const { boards } = computeMatchLayout(1400, 900, [armed, armed]);

    for (const board of boards) {
      expect(board.garbage.x).toBeGreaterThanOrEqual(board.viewport.x);
      expect(board.garbage.x + board.garbage.width).toBeLessThanOrEqual(board.well.x);
    }
    expect(boards[1]!.garbage.x).toBeGreaterThan(boards[0]!.garbage.x);
  });
});

describe('focusing one board', () => {
  const standard: BoardSpec = { dimensions: STANDARD_BOARD, pilotCount: 1 };
  const phone = { width: 390, height: 720 };
  const two = [standard, standard];

  function focused(specs: BoardSpec[], index: number) {
    return computeMatchLayout(phone.width, phone.height, specs, 2, index);
  }

  it('gives the focused board a bigger cell than an even split would', () => {
    const even = computeMatchLayout(phone.width, phone.height, two).boards[0]!;
    const mine = focused(two, 0).boards[0]!;

    expect(mine.cell).toBeGreaterThan(even.cell);
  });

  it('stops wasting the height the even split left empty', () => {
    const even = computeMatchLayout(phone.width, phone.height, two).boards[0]!;
    const mine = focused(two, 0).boards[0]!;

    expect(mine.well.height).toBeGreaterThan(even.well.height);
    expect(mine.well.height / phone.height).toBeGreaterThan(0.7);
  });

  it('shrinks the others and strips their chrome', () => {
    const { boards } = focused(two, 0);
    const [mine, theirs] = boards as [BoardLayout, BoardLayout];

    expect(theirs.cell).toBeLessThan(mine.cell);
    expect(theirs.chrome).toBe(false);
    expect(mine.chrome).toBe(true);
    expect(theirs.pilots[0]?.hold.width).toBe(0);
    expect(theirs.pilots[0]?.next.width).toBe(0);
  });

  it('works whichever seat is mine', () => {
    const { boards } = focused(two, 1);
    expect(boards[1]!.cell).toBeGreaterThan(boards[0]!.cell);
    expect(boards[1]!.chrome).toBe(true);
  });

  it('stacks every opponent in the rail without overlapping', () => {
    const { boards } = focused([standard, standard, standard, standard], 0);
    const rail = boards.slice(1);

    expect(rail).toHaveLength(3);
    for (const board of rail) {
      expect(board.viewport.x).toBeGreaterThanOrEqual(boards[0]!.viewport.width);
      expect(board.well.y + board.well.height).toBeLessThanOrEqual(phone.height);
    }
    for (let i = 1; i < rail.length; i++) {
      const above = rail[i - 1]!;
      const below = rail[i]!;
      expect(below.viewport.y).toBeGreaterThanOrEqual(above.viewport.y + above.viewport.height - 1);
    }
  });

  it('keeps every board on the surface', () => {
    for (const board of focused([standard, standard, standard], 0).boards) {
      expect(board.well.x).toBeGreaterThanOrEqual(0);
      expect(board.well.x + board.well.width).toBeLessThanOrEqual(phone.width);
      expect(board.well.y).toBeGreaterThanOrEqual(0);
      expect(board.well.y + board.well.height).toBeLessThanOrEqual(phone.height);
    }
  });

  it('is ignored for a solo match, which has nothing to focus against', () => {
    const solo = computeMatchLayout(phone.width, phone.height, [standard], 2, 0);
    expect(solo.boards[0]!.chrome).toBe(true);
    expect(solo.boards[0]!.cell).toBe(
      computeMatchLayout(phone.width, phone.height, [standard]).boards[0]!.cell,
    );
  });

  it('ignores an index that names no board', () => {
    const even = computeMatchLayout(phone.width, phone.height, two).boards[0]!;
    expect(focused(two, 5).boards[0]!.cell).toBe(even.cell);
    expect(focused(two, -1).boards[0]!.cell).toBe(even.cell);
  });

  it('puts the hold button on the focused board, still finger sized', () => {
    const area = holdHitArea(phone.width, phone.height, two, 0, 0, 0);
    const mine = focused(two, 0).boards[0]!;

    expect(area.x).toBeGreaterThanOrEqual(mine.viewport.x - 1);
    expect(area.x + area.width).toBeLessThanOrEqual(mine.viewport.x + mine.viewport.width + 1);
    expect(area.width).toBeGreaterThanOrEqual(44);
    expect(area.height).toBeGreaterThanOrEqual(44);
  });
});

describe('hold hit area', () => {
  it('covers the drawn hold panel', () => {
    const layout = computeMatchLayout(390, 844, [standard]);
    const area = holdHitArea(390, 844, [standard]);
    const hold = layout.boards[0]!.pilots[0]!.hold;

    expect(area.x).toBeLessThanOrEqual(hold.x);
    expect(area.y).toBeLessThanOrEqual(hold.y);
    expect(area.x + area.width).toBeGreaterThanOrEqual(hold.x + hold.width);
    expect(area.y + area.height).toBeGreaterThanOrEqual(hold.y + hold.height);
  });

  it('is at least a finger wide on every screen size', () => {
    for (const [w, h] of [
      [320, 480],
      [390, 844],
      [834, 1112],
    ]) {
      const area = holdHitArea(w as number, h as number, [standard]);
      expect(area.width).toBeGreaterThanOrEqual(44);
      expect(area.height).toBeGreaterThanOrEqual(44);
    }
  });

  it('does not reach the well, so taps there still rotate', () => {
    const layout = computeMatchLayout(390, 844, [standard]);
    const area = holdHitArea(390, 844, [standard]);
    expect(area.y + area.height).toBeLessThanOrEqual(layout.boards[0]!.well.y);
  });

  it('resolves the hold area of a chosen board', () => {
    const specs = [standard, standard];
    expect(holdHitArea(1200, 800, specs, 1).x).toBeGreaterThan(
      holdHitArea(1200, 800, specs, 0).x,
    );
  });

  it('resolves the hold area of a chosen pilot on a shared board', () => {
    expect(holdHitArea(1200, 900, [coop], 0, 1).x).toBeGreaterThan(
      holdHitArea(1200, 900, [coop], 0, 0).x,
    );
  });
});
