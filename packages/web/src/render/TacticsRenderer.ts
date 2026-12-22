import type { Grid } from '@neonfall/core/engine/board';
import type { Cell, PieceType } from '@neonfall/core/engine/pieces';

export interface TacticsPieceFrame {
  cells: readonly Cell[];
  type: PieceType;
  /** Seat index of the player steering it, drawn as their number. */
  seat: number;
}

/** One block as drawn at a moment of an animation; `y` may be fractional while it falls. */
export interface TacticsAnimatedCell {
  x: number;
  y: number;
  packed: number;
  alpha: number;
  scale: number;
  glow: 'burn' | 'blow' | 'flash' | null;
  /** The way the block is moving (or about to fall) at this moment, drawn as an arrow on it. */
  arrow?: 'left' | 'right' | 'down';
}

/** What a blowing piece would do where its ghost lands, with every block where it stands now. */
export interface TacticsBlowFrame {
  left: readonly Cell[];
  right: readonly Cell[];
  knocked: readonly Cell[];
  falling: readonly Cell[];
}

/** Hidden rows drawn above the well: an I rotated at spawn reaches one row above the visible top. */
export const TACTICS_HEADROOM_ROWS = 1;

/** Everything a Tactics board shows. It changes only when a player acts, so there is no loop. */
export interface TacticsFrame {
  grid: Grid;
  dangerRows: number;
  piece: TacticsPieceFrame | null;
  ghost: readonly Cell[] | null;
  /** Blocks a burning piece would destroy where its ghost lands, or null when it builds. */
  burnTargets: readonly Cell[] | null;
  /** Blocks that would fall once those burn, where they stand now. */
  burnFalling?: readonly Cell[] | null;
  /** Set while the piece would blow instead of building. */
  blow?: TacticsBlowFrame | null;
  /** While a burn or clear plays out, these blocks are drawn instead of the grid. */
  animated?: readonly TacticsAnimatedCell[] | null;
}

export interface TacticsRenderer {
  init(surface: HTMLCanvasElement): void;
  resize(width: number, height: number, devicePixelRatio: number): void;
  render(frame: TacticsFrame): void;
  dispose(): void;
}

export interface BackdropOptions {
  reducedMotion: boolean;
  /** Draw the floating pieces; without them the backdrop never animates. */
  pieces: boolean;
  /** Let the floating pieces rebound off each other. */
  collisions: boolean;
}

/** The animated scene behind the well; it runs its own frame loop until disposed. */
export interface Backdrop {
  init(surface: HTMLCanvasElement, options: BackdropOptions): void;
  resize(width: number, height: number, devicePixelRatio: number): void;
  /** Switches collisions in place, keeping the scene's current motion. */
  setCollisions(enabled: boolean): void;
  dispose(): void;
}
