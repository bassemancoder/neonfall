import type { Cell, PieceType } from './pieces';
import type { ModeMilestone } from './modes/GameMode';
import type { PowerId } from './powers';
import type { TSpin } from './scoring';
import type { PlayerId } from './types';
import type { CosmicWarning } from './cosmic';
import type { BlueprintId } from './architect';

/** Board-wide events carry a null playerId; everything else names the pilot involved. */
interface EventBase {
  playerId: PlayerId | null;
}

/**
 * Emitted by the reducer so the renderer can drive effects without inspecting
 * engine internals. Purely descriptive — never a draw instruction.
 */
export type GameEvent =
  | (EventBase & { kind: 'spawn'; piece: PieceType })
  | (EventBase & { kind: 'move' })
  | (EventBase & { kind: 'rotate'; kicked: boolean })
  | (EventBase & { kind: 'hold'; piece: PieceType })
  | (EventBase & { kind: 'softDrop'; cells: number })
  | (EventBase & { kind: 'hardDrop'; distance: number; cells: readonly Cell[] })
  | (EventBase & { kind: 'lock'; cells: readonly Cell[] })
  | (EventBase & {
      kind: 'lineClear';
      rows: readonly number[];
      tSpin: TSpin;
      backToBack: boolean;
      combo: number;
      perfectClear: boolean;
    })
  | (EventBase & { kind: 'levelUp'; level: number })
  | (EventBase & { kind: 'milestone'; milestone: ModeMilestone; progress: number })
  | (EventBase & { kind: 'garbage'; lines: number })
  | (EventBase & { kind: 'cosmicWarning'; shot: CosmicWarning })
  | (EventBase & { kind: 'cosmicImpact'; shot: CosmicWarning; cells: readonly Cell[] })
  | (EventBase & { kind: 'blueprintComplete'; blueprint: BlueprintId; reward: number })
  | (EventBase & { kind: 'blueprintExpired'; blueprint: BlueprintId; penalty: number })
  | (EventBase & { kind: 'powerFired'; power: PowerId })
  | (EventBase & { kind: 'powerFaded'; power: PowerId })
  | (EventBase & {
      kind: 'gameOver';
      reason: 'blockOut' | 'lockOut' | 'goalReached' | 'timeUp';
    });
