import { cellIndex, packCell, type Grid } from '@neonfall/core/engine/board';
import { PIECES } from '@neonfall/core/engine/pieces';
import {
  burnFalls, settleBlow, settleBurn, tacticsAnimationTimeline, tacticsBlow, type TacticsAnimationPhase as Phase, type TacticsOutcome,
} from '@neonfall/core/engine/tactics';

import type { TacticsAnimatedCell as AnimatedCell } from '@/render/TacticsRenderer';

export interface TacticsAnimation {
  duration: number;
  frame(elapsed: number): AnimatedCell[];
}

/** An animation and the `performance.now()` it started at, so every redraw lands on the same timeline. */
export interface PlayingAnimation {
  run: TacticsAnimation;
  startedAt: number;
}

const clamp = (value: number) => Math.min(1, Math.max(0, value));
const progress = (phase: Phase, elapsed: number) => clamp((elapsed - phase.start) / (phase.end - phase.start));
const easeIn = (t: number) => t * t;
const easeOut = (t: number) => 1 - (1 - t) ** 3;

function cellsOf(grid: Grid, skip: (x: number, y: number) => boolean = () => false): AnimatedCell[] {
  const { width, height, visibleTop } = grid.dimensions;
  const cells: AnimatedCell[] = [];
  for (let y = visibleTop; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const packed = grid.cells[cellIndex(grid.dimensions, x, y)] as number;
      if (packed !== 0 && !skip(x, y)) cells.push({ x, y, packed, alpha: 1, scale: 1, glow: null });
    }
  }
  return cells;
}

/** Cleared rows flash, dissolve, then everything above (if anything) settles into their place. */
function clearFrames(grid: Grid, rows: readonly number[], flash: Phase, dissolve: Phase, collapse: Phase | null) {
  const cleared = new Set(rows);
  const drop = (y: number) => rows.filter((row) => row > y).length;
  return (elapsed: number): AnimatedCell[] => {
    if (elapsed < dissolve.start) {
      const pulse = 0.55 + 0.45 * Math.abs(Math.sin((elapsed - flash.start) / 140));
      return cellsOf(grid).map((cell) => (cleared.has(cell.y) ? { ...cell, glow: 'flash', alpha: pulse } : cell));
    }
    if (elapsed < dissolve.end) {
      const t = progress(dissolve, elapsed);
      return cellsOf(grid).map((cell) =>
        cleared.has(cell.y) ? { ...cell, glow: 'flash', alpha: 1 - t, scale: 1 - 0.8 * t } : cell);
    }
    const t = collapse ? easeOut(progress(collapse, elapsed)) : 1;
    const settling = collapse !== null && elapsed < collapse.end;
    return cellsOf(grid, (_x, y) => cleared.has(y)).map((cell) => {
      const rows = drop(cell.y);
      const moved = { ...cell, y: cell.y + rows * t };
      return settling && rows > 0 ? { ...moved, arrow: 'down' as const } : moved;
    });
  };
}

/**
 * The burn, blow or clear a turn caused, played from the board before it along the core timeline, which
 * leaves out stages where nothing moves. Null for turns that only lock a piece.
 */
export function tacticsAnimation(before: Grid, outcome: TacticsOutcome): TacticsAnimation | null {
  const timeline = tacticsAnimationTimeline(before, outcome);
  if (!timeline) return null;
  const { duration, flame, push, fall, flash, dissolve, collapse } = timeline;
  const { width } = before.dimensions;
  const rows = outcome.clearedRows;
  const pieceCell = packCell(PIECES[outcome.piece].value, outcome.player + 1);
  const key = (x: number, y: number) => y * width + x;

  if (outcome.blow) {
    const blow = tacticsBlow(before, outcome);
    const shifted = new Map(blow.shifts.map((shift) => [key(shift.from, shift.y), shift]));
    const knocked = new Set(blow.knocked.map(({ x, y }) => key(x, y)));
    const moving = new Map(blow.falls.map((drop) => [key(drop.x, drop.from), drop]));
    const clears = flash && dissolve ? clearFrames(settleBlow(before, outcome), rows, flash, dissolve, collapse) : null;
    return {
      duration,
      frame(elapsed) {
        if (push && elapsed < push.end) {
          const t = easeOut(progress(push, elapsed));
          const glow = t < 0.6 ? 'blow' as const : null;
          return [
            ...cellsOf(before).map((cell) => {
              const shift = shifted.get(key(cell.x, cell.y));
              if (shift) {
                return { ...cell, x: shift.from + (shift.to - shift.from) * t, arrow: shift.to < shift.from ? 'left' as const : 'right' as const };
              }
              if (knocked.has(key(cell.x, cell.y))) {
                return { ...cell, x: cell.x + (cell.x === 0 ? -t : t), alpha: 1 - t, glow: 'blow' as const, arrow: cell.x === 0 ? 'left' as const : 'right' as const };
              }
              // A block that stays put now but loses its support falls next, as the preview marks it.
              return moving.has(key(cell.x, cell.y)) ? { ...cell, arrow: 'down' as const } : cell;
            }),
            ...outcome.cells.map(({ x, y }) => ({ x, y, packed: pieceCell, alpha: 1, scale: 1, glow })),
          ];
        }
        if (clears && flash && elapsed >= flash.start) return clears(elapsed);
        const t = fall ? easeIn(progress(fall, elapsed)) : 1;
        const falling = fall !== null && elapsed < fall.end;
        return cellsOf(blow.pushed).map((cell) => {
          const drop = moving.get(key(cell.x, cell.y));
          if (!drop) return cell;
          const moved = { ...cell, y: drop.from + (drop.to - drop.from) * t };
          return falling ? { ...moved, arrow: 'down' as const } : moved;
        });
      },
    };
  }

  if (!outcome.burn) {
    const locked = { dimensions: before.dimensions, cells: new Uint8Array(before.cells) };
    for (const { x, y } of outcome.cells) locked.cells[cellIndex(before.dimensions, x, y)] = pieceCell;
    return { duration, frame: clearFrames(locked, rows, flash!, dissolve!, collapse) };
  }

  const burned = new Set(outcome.burned.map(({ x, y }) => key(x, y)));
  const moving = new Map(burnFalls(before, outcome.burned).map((drop) => [key(drop.x, drop.from), drop]));
  const clears = flash && dissolve ? clearFrames(settleBurn(before, outcome.burned), rows, flash, dissolve, collapse) : null;
  const burning = (x: number, y: number) => burned.has(key(x, y));
  const flames = [
    ...outcome.burned.map(({ x, y }) => ({ x, y, packed: before.cells[cellIndex(before.dimensions, x, y)] as number })),
    ...outcome.cells.map(({ x, y }) => ({ x, y, packed: pieceCell })),
  ];

  return {
    duration,
    frame(elapsed) {
      if (flame && elapsed < flame.end) {
        const t = progress(flame, elapsed);
        const flicker = 0.8 + 0.2 * Math.sin(elapsed / 45);
        const alpha = (1 - easeIn(t)) * flicker;
        return [
          ...cellsOf(before, burning).map((cell) => (moving.has(key(cell.x, cell.y)) ? { ...cell, arrow: 'down' as const } : cell)),
          ...flames.map((cell) => ({ ...cell, alpha, scale: 1 - 0.45 * t, glow: 'burn' as const })),
        ];
      }
      if (clears && flash && elapsed >= flash.start) return clears(elapsed);
      const t = fall ? easeIn(progress(fall, elapsed)) : 1;
      const falling = fall !== null && elapsed < fall.end;
      return cellsOf(before, burning).map((cell) => {
        const drop = moving.get(key(cell.x, cell.y));
        if (!drop) return cell;
        const moved = { ...cell, y: drop.from + (drop.to - drop.from) * t };
        return falling ? { ...moved, arrow: 'down' as const } : moved;
      });
    },
  };
}
