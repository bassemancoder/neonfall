import type { PieceType } from '@neonfall/core/engine/pieces';

/** Palette as plain data so any rendering backend can consume it unchanged. */
export interface Theme {
  background: string;
  backgroundDeep: string;
  horizon: string;
  gridLine: string;
  wellBorder: string;
  wellFill: string;
  ghostAlpha: number;
  glowRadius: number;
  pieceColors: Record<PieceType, string>;
  /** Indexed by board cell value; index 0 is unused. */
  cellColors: readonly string[];
  /** Incoming garbage: building, then deep enough to bury a piece. */
  warning: string;
  danger: string;
  text: string;
  textDim: string;
}

/** Identity colours for pilots sharing a board, in seat order. */
export const PILOT_COLORS: readonly string[] = [
  '#22f0ff',
  '#ff2fb9',
  '#b6ff3a',
  '#ffb03a',
  '#a07bff',
  '#ff665d',
];

/** One colour per power, kept clear of the piece palette so a mark never reads as a block. */
export const POWER_COLORS: Record<string, string> = {
  purge: '#00ff6a',
  dump: '#ff5a3c',
  reverse: '#c9a0ff',
  blackout: '#e6ecff',
  haste: '#a6ff00',
  drift: '#00ffc8',
  quake: '#ff2fd0',
  // A sky blue: the last clear gap between the cyan I and the indigo J.
  cargo: '#3fa9ff',
};

const PIECE_COLORS: Record<PieceType, string> = {
  I: '#22f0ff',
  J: '#4b6bff',
  L: '#ffb03a',
  O: '#ffe94b',
  S: '#47ff8f',
  T: '#c04bff',
  Z: '#ff3b6b',
};

export const NEON_THEME: Theme = {
  background: '#05010f',
  backgroundDeep: '#0a0420',
  horizon: '#ff2fb9',
  gridLine: 'rgba(157, 75, 255, 0.14)',
  wellBorder: 'rgba(34, 240, 255, 0.65)',
  wellFill: 'rgba(6, 2, 20, 0.96)',
  ghostAlpha: 0.28,
  glowRadius: 14,
  pieceColors: PIECE_COLORS,
  cellColors: [
    '#000000',
    PIECE_COLORS.I,
    PIECE_COLORS.J,
    PIECE_COLORS.L,
    PIECE_COLORS.O,
    PIECE_COLORS.S,
    PIECE_COLORS.T,
    PIECE_COLORS.Z,
    // Index 8 is garbage sent by an opponent.
    '#6b6480',
  ],
  warning: '#ffb03a',
  danger: '#ff2fb9',
  text: '#eae4ff',
  textDim: '#8b7fb8',
};
