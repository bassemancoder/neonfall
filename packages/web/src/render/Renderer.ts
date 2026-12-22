import type { BoardSnapshotView } from '@neonfall/core/game';
import type { FxEvent } from './fx';
import type { RaceFrame } from './race';
import type { Theme } from './theme';

export interface BoardFrame {
  snapshot: BoardSnapshotView;
  fx: readonly FxEvent[];
  /** Current standing, shown on the board once it is out. Null while unranked. */
  rank: number | null;
  /** Streak heat, 0 to 1; omitted means cold. */
  heat?: number;
  /** Another player's board online: heat shows as the outline only, without wash, embers or fireworks. */
  subtleHeat?: boolean;
}

export interface RendererLabels {
  knockout: string;
  done: string;
}

export interface RenderFrame {
  labels?: RendererLabels;
  discontinuity?: boolean;
  /** One entry per board; the renderer lays them out side by side. */
  boards: readonly BoardFrame[];
  /** Fraction of a tick elapsed since the snapshot, for smooth motion above 60Hz. */
  alpha: number;
  /** Seconds since the previous render, used to advance effect decay. */
  delta: number;
  /** Unclamped seconds since the previous render, for frame-rate judgement; `delta` is capped for animation. */
  frameInterval?: number;
  reducedMotion: boolean;
  /** Draw the floating pieces behind the wells. */
  backgroundPieces: boolean;
  /** Let the floating pieces rebound off each other instead of passing through. */
  backgroundCollisions: boolean;
  /** Hottest shown streak, 0 to 1, quickening and tinting the floating pieces. */
  backgroundHeat?: number;
  /** Draw cosmetic flashes, particles, shake and glow inside the wells. */
  wellEffects: boolean;
  /** Draw the local player's board large, with everyone else shrunk into a rail. */
  focusLocal: boolean;
  /** Reserve room for the incoming garbage meter; only some modes send lines. */
  attackMode: boolean;
  /** Studying the wreckage after the match: no board wears its KO veil. */
  review: boolean;
  /**
   * Who this device is playing as, or null when it drives several seats and so has no
   * single owner. Snapshots cannot answer this: online they arrive from the server, which
   * marks every seat remote because it serves all of them.
   */
  localPlayerId: string | null;
  /** Players holding identify: their piece drops the pilot colour and shakes. */
  identifying: readonly string[];
  /** The live Daily race beside the first well; omitted outside a ranked Daily Marathon. */
  race?: RaceFrame;
}

export interface RendererOptions {
  theme: Theme;
  /** Effect quality to start the match at (0.25-1), as learned on this device; full when omitted. */
  effectQuality?: number;
}

/** How a match's effect quality went, so the next one can start where this device settles. */
export interface EffectReport {
  start: number;
  quality: number;
  /** Frames with streak effects that were timed; few means the match proved nothing. */
  judgedFrames: number;
  /** No timed window missed 60 Hz, at any level; only smooth matches earn a step up. */
  smooth: boolean;
}

/**
 * The rendering contract. Deliberately free of any backend-specific type so a
 * WebGL implementation can be dropped in without touching the rest of the app.
 */
export interface Renderer {
  readonly name: string;
  init(surface: HTMLCanvasElement, options: RendererOptions): void;
  resize(width: number, height: number, devicePixelRatio: number): void;
  render(frame: RenderFrame): void;
  /** Backends that adapt their effects to frame timing report how it went; called before dispose. */
  effectReport?(): EffectReport;
  dispose(): void;
}

export type RendererKind = 'canvas2d' | 'null';
