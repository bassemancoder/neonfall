import type { Cell } from '@neonfall/core/engine/pieces';
import type { GameEvent } from '@neonfall/core/engine/events';
import type { CosmicWarning } from '@neonfall/core/engine/cosmic';

export const COSMIC_COLORS = { laser: '#ff747d', splash: '#61e7ec' } as const;

/**
 * Declarative effect descriptions. A renderer decides how to draw these; nothing
 * here may imply a drawing API, or the Canvas backend stops being swappable.
 */
export type FxEvent =
  | { kind: 'cosmicImpact'; shot: CosmicWarning; cells: readonly Cell[] }
  | { kind: 'shake'; magnitude: number; durationTicks: number }
  | { kind: 'lineFlash'; rows: readonly number[]; intensity: number }
  | { kind: 'burst'; cells: readonly Cell[]; power: number }
  | { kind: 'trail'; cells: readonly Cell[]; distance: number }
  | { kind: 'pulse'; strength: number }
  | { kind: 'levelSurge'; level: number }
  /** A board reached a new streak tier (1 warm, 2 hot, 3 on fire). */
  | { kind: 'streak'; tier: number };

export function fxFromEvents(events: readonly GameEvent[]): FxEvent[] {
  const fx: FxEvent[] = [];

  for (const event of events) {
    switch (event.kind) {
      case 'cosmicImpact': {
        fx.push({ kind: 'cosmicImpact', shot: event.shot, cells: event.cells });
        break;
      }
      case 'hardDrop': {
        if (event.distance > 0) {
          fx.push({ kind: 'trail', cells: event.cells, distance: event.distance });
          fx.push({
            kind: 'shake',
            magnitude: Math.min(2 + event.distance * 0.35, 9),
            durationTicks: 8,
          });
        }
        break;
      }
      case 'lineClear': {
        const intensity = event.tSpin !== 'none' ? 1.6 : 1 + (event.rows.length - 1) * 0.25;
        fx.push({ kind: 'lineFlash', rows: event.rows, intensity });
        fx.push({
          kind: 'shake',
          magnitude: 3 + event.rows.length * 2.2 + (event.perfectClear ? 6 : 0),
          durationTicks: 14,
        });
        if (event.combo > 0 || event.backToBack) {
          fx.push({ kind: 'pulse', strength: Math.min(0.3 + event.combo * 0.15, 1) });
        }
        break;
      }
      case 'lock': {
        fx.push({ kind: 'burst', cells: event.cells, power: 0.35 });
        break;
      }
      case 'levelUp': {
        fx.push({ kind: 'levelSurge', level: event.level });
        break;
      }
      case 'garbage': {
        fx.push({
          kind: 'shake',
          magnitude: Math.min(3 + event.lines * 1.6, 10),
          durationTicks: 12,
        });
        break;
      }
      case 'gameOver': {
        fx.push({ kind: 'shake', magnitude: 10, durationTicks: 30 });
        break;
      }
      default:
        break;
    }
  }

  return fx;
}
