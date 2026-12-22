export const POWER_IDS = [
  'purge',
  'dump',
  'reverse',
  'blackout',
  'haste',
  'drift',
  'quake',
  'cargo',
] as const;
export type PowerId = (typeof POWER_IDS)[number];

/** Placements by other pieces a charge survives before the power drains away. */
export const CHARGE_PLACEMENTS = 4;

/** Extra rows Purge takes out beneath the line it went out on. */
export const PURGE_ROWS = 4;

/** Placements the receiving player steers backwards before Reverse wears off. */
export const REVERSE_PLACEMENTS = 4;

/** Placements the receiving player spends with no preview before Blackout wears off. */
export const BLACKOUT_PLACEMENTS = 4;

/** Placements the receiving player spends at raised gravity before Haste wears off. */
export const HASTE_PLACEMENTS = 4;

/** Levels of extra gravity Haste applies while it lasts. */
export const HASTE_LEVELS = 5;

/** Placements the receiving stack slides one column left before Drift wears off. */
export const DRIFT_PLACEMENTS = 4;

/** Placements the receiving stack is shaken before Quake wears off. */
export const QUAKE_PLACEMENTS = 4;

/** Topmost occupied rows Quake knocks out of line with each other. */
export const QUAKE_ROWS = 4;

/** Lines Quake sends in its own right, in place of whatever the clear was worth. */
export const QUAKE_ATTACK_LINES = 2;

/**
 * Squares Cargo loads into the front of a receiving queue. The preview holds five, so the
 * whole delivery is visible the moment it lands: seeing it coming is the counterplay.
 */
export const CARGO_PIECES = 4;

/** Roughly one piece in seven arrives charged. */
export const POWER_CHANCE_PERCENT = 15;

export interface PowerDefinition {
  id: PowerId;
  name: string;
  blurb: string;
}

export const POWERS: Record<PowerId, PowerDefinition> = {
  purge: {
    id: 'purge',
    name: 'Purge',
    blurb: 'Clears four more rows beneath the line it goes out on.',
  },
  dump: {
    id: 'dump',
    name: 'Dump',
    blurb: 'Drops the cleared lines on top of every opponent stack.',
  },
  /** Deliberately unannounced on the receiving side: working it out is the attack. */
  reverse: {
    id: 'reverse',
    name: 'Reverse',
    blurb: 'Swaps left and right for every opponent, for four of their pieces.',
  },
  blackout: {
    id: 'blackout',
    name: 'Blackout',
    blurb: 'Takes the next queue away from every opponent, for four of their pieces.',
  },
  haste: {
    id: 'haste',
    name: 'Haste',
    blurb: 'Drives every opponent five levels faster, for four of their pieces.',
  },
  /** The only attack that goes out with its lines, since it can never finish anyone itself. */
  drift: {
    id: 'drift',
    name: 'Drift',
    blurb: 'Shunts every opponent stack a column sideways with each piece they place.',
  },
  quake: {
    id: 'quake',
    name: 'Quake',
    blurb: 'Knocks the top of every opponent stack out of line, for four of their pieces.',
  },
  /** The delivery is never charged itself, or the attack would be a gift of four more powers. */
  cargo: {
    id: 'cargo',
    name: 'Cargo',
    blurb: 'Loads four squares into the front of every opponent queue.',
  },
};
