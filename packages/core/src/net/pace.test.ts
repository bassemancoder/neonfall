import { describe, expect, it } from 'vitest';
import type { MatchReplayFrame } from '../game';
import { HUMAN_PACE_WINDOWS, exceedsHumanPace, exceedsHumanPieceRate, humanPaceViolation } from './pace';

function drop(tick: number, playerId = 'p1'): MatchReplayFrame {
  return { tick, playerId, actions: ['hardDrop'] };
}

function drops(count: number, spacing: number, playerId = 'p1', start = 1): MatchReplayFrame[] {
  return Array.from({ length: count }, (_, index) => drop(start + index * spacing, playerId));
}

describe('human pace', () => {
  it('uses elite pace plus about ten percent', () => {
    expect(HUMAN_PACE_WINDOWS).toEqual([
      { ticks: 300, hardDrops: 50 },
      { ticks: 1_800, hardDrops: 180 },
      { ticks: 18_000, hardDrops: 1_350 },
    ]);
  });

  it.each([
    { name: '5-second', ticks: 300, allowed: 50, spacing: 5 },
    { name: '30-second', ticks: 1_800, allowed: 180, spacing: 9 },
    { name: '5-minute', ticks: 18_000, allowed: 1_350, spacing: 13 },
  ])('allows exactly the $name limit and rejects one more drop inside the window', ({ ticks, allowed, spacing }) => {
    const frames = drops(allowed, spacing);
    expect(exceedsHumanPace(frames, ticks * 10, false)).toBe(false);
    expect(exceedsHumanPace([...frames, drop(ticks)], ticks * 10, false)).toBe(true);
  });

  it('lets the oldest drop leave the window before counting a new one', () => {
    expect(exceedsHumanPace([...drops(50, 1), drop(301)], 400, false)).toBe(false);
    expect(exceedsHumanPace([...drops(50, 1), drop(300)], 400, false)).toBe(true);
  });

  it('reports the first exceeded window and the offending player for logs', () => {
    expect(humanPaceViolation(drops(50, 1), 400, false)).toBeNull();
    expect(humanPaceViolation([...drops(50, 1), drop(300)], 400, false))
      .toEqual({ windowTicks: 300, limit: 50, observed: 51, atTick: 300, player: 0 });
    const shared = [...drops(10, 1, 'p1'), ...drops(51, 1, 'p2', 5)];
    expect(humanPaceViolation(shared, 400, true)).toMatchObject({ windowTicks: 300, observed: 51, player: 1 });
    expect(humanPaceViolation(drops(51, 1), 30, false)).toBeNull();
  });

  it('never counts moves, soft drop or holds, however many a held key produces', () => {
    const frames = Array.from({ length: 3_000 }, (_, index): MatchReplayFrame => ({
      tick: index + 1, playerId: 'p1', actions: ['moveLeft', 'moveRight', 'softDropStart', 'moveDown', 'rotateCw', 'hold'],
    }));
    expect(exceedsHumanPace(frames, 3_000, false)).toBe(false);
  });

  it('accepts mashing hard drop until the stack tops out', () => {
    expect(exceedsHumanPace(drops(25, 1), 25, false)).toBe(false);
  });

  it('rejects a bot dropping every other tick', () => {
    expect(exceedsHumanPace(drops(300, 2), 600, false)).toBe(true);
  });

  it('counts one drop per tick and ignores ticks after the end of the run', () => {
    const doubled = drops(50, 1).flatMap((frame): MatchReplayFrame[] => [frame, { ...frame, actions: ['moveLeft', 'hardDrop'] }]);
    expect(exceedsHumanPace(doubled, 300, false)).toBe(false);
    expect(exceedsHumanPace([...drops(50, 1), ...drops(20, 1, 'p1', 400)], 399, false)).toBe(false);
  });

  it('limits each player separately but treats solo frames as one player', () => {
    const shared = [...drops(40, 5, 'p1'), ...drops(40, 5, 'p2', 2)];
    expect(exceedsHumanPace(shared, 400, true)).toBe(false);
    expect(exceedsHumanPace(shared, 400, false)).toBe(true);
  });

  it('bounds piece totals from final statistics when no inputs were kept', () => {
    // One minute allows 360 hard drops plus one lock per 30-tick lock delay.
    expect(exceedsHumanPieceRate(480, 3_600, 1)).toBe(false);
    expect(exceedsHumanPieceRate(481, 3_600, 1)).toBe(true);
    expect(exceedsHumanPieceRate(960, 3_600, 2)).toBe(false);
    expect(exceedsHumanPieceRate(60, 300, 1)).toBe(false);
    expect(exceedsHumanPieceRate(61, 300, 1)).toBe(true);
  });
});
