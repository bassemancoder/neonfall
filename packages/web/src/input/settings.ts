import {
  DEFAULT_ARR_TICKS,
  DEFAULT_DAS_TICKS,
  SOFT_DROP_MULTIPLIER,
} from '@neonfall/core/engine/timing';
import type { GameConfig } from '@neonfall/core/engine/state';
import type { RotationMode } from '@neonfall/core/engine/types';
import { cloneBindings, DEFAULT_PLAYER_BINDINGS, type KeyBindings } from './bindings';
import { DEFAULT_PAD_LAYOUT } from './gamepad/padBindings';
import type { SoundGroup } from '@/audio/soundGroups';

export type RotationDirectionSetting = 'cw' | 'ccw';
export type MusicVersion = 'original' | 'oriental' | 'country';
export type SoundTheme = 'classic' | 'retro' | 'zen';
export type ReduceMotion = 'system' | 'on' | 'off';

export interface InputSettings {
  rotationMode: RotationMode;
  /** Which way a single touch tap rotates. Keyboard rotation comes from the bindings. */
  tapRotation: RotationDirectionSetting;
  /** When false, holding a move key never slides the piece; one press moves one cell. */
  autoShift: boolean;
  /** How much faster than gravity a soft drop falls. */
  softDropMultiplier: number;
  /** Delayed auto shift: ticks held before a move starts repeating. */
  dasTicks: number;
  /** Auto repeat rate: ticks between repeats. Zero means move to the wall instantly. */
  arrTicks: number;
  /** Pixels of drag that equal one cell of movement, sideways or down. */
  dragCellPixels: number;
  /** Upward flick distance that triggers a hard drop. */
  hardDropPixels: number;
  /** Upward flick speed, in pixels per millisecond, that triggers a hard drop. */
  hardDropVelocity: number;
  /** Movement below this counts as a tap, absorbing finger jitter. */
  tapMaxPixels: number;
  /** Distance at which axis selection begins; it stays provisional until deliberate travel. */
  axisLockPixels: number;
  /** Give my board the screen and shrink everyone else into a rail beside it. */
  focusLocalBoard: boolean;
  /** Follow the device into landscape; off keeps portrait where the browser allows a lock. */
  allowRotation: boolean;
  /** Floating pieces behind the wells; off leaves the plain dark backdrop. */
  backgroundAnimation: boolean;
  /** Floating pieces rebound off each other; off lets them pass through. */
  backgroundCollisions: boolean;
  /** Cosmetic flashes, sparks, shake and glow inside the wells. */
  wellEffects: boolean;
  /** Glow, embers, fireworks, the build-up pulse and the flame chip while a board is on a streak. */
  streakEffects: boolean;
  /** The live rank ladder, falling names and overtake sounds in a ranked Daily Marathon. */
  leaderboardRace: boolean;
  /** Still the canvas motion; `system` follows the OS reduced-motion preference. */
  reduceMotion: ReduceMotion;
  sound: boolean;
  soundTheme: SoundTheme;
  /** Sounds switched off one by one; anything not listed plays, so new sounds start on. */
  mutedSounds: SoundGroup[];
  music: boolean;
  musicVersion: MusicVersion;
  /** Both nought to one. */
  soundVolume: number;
  musicVolume: number;
  /** Key layout per seat, so local players never share a key. */
  playerBindings: KeyBindings[];
  /** Which controller drives each seat. Defaults to connection order. */
  padForSeat: number[];
  /** Pad layout per seat, in raw codes that name no particular controller. */
  padBindings: KeyBindings[];
}

export const DEFAULT_INPUT_SETTINGS: InputSettings = {
  rotationMode: 'srs',
  tapRotation: 'cw',
  autoShift: true,
  softDropMultiplier: SOFT_DROP_MULTIPLIER,
  dasTicks: DEFAULT_DAS_TICKS,
  arrTicks: DEFAULT_ARR_TICKS,
  dragCellPixels: 26,
  hardDropPixels: 60,
  hardDropVelocity: 0.55,
  tapMaxPixels: 14,
  axisLockPixels: 12,
  focusLocalBoard: false,
  allowRotation: true,
  backgroundAnimation: true,
  backgroundCollisions: true,
  wellEffects: true,
  streakEffects: true,
  leaderboardRace: true,
  reduceMotion: 'system',
  sound: true,
  soundTheme: 'zen',
  mutedSounds: [],
  music: true,
  musicVersion: 'country',
  soundVolume: 0.7,
  musicVolume: 0.25,
  playerBindings: DEFAULT_PLAYER_BINDINGS.map(cloneBindings),
  padForSeat: DEFAULT_PLAYER_BINDINGS.map((_, seat) => seat),
  padBindings: DEFAULT_PLAYER_BINDINGS.map(() => cloneBindings(DEFAULT_PAD_LAYOUT)),
};

/** Only the values that change gameplay cross into the engine. */
export function gameConfigFrom(settings: InputSettings): GameConfig {
  return { softDropMultiplier: settings.softDropMultiplier, rotationMode: settings.rotationMode };
}
