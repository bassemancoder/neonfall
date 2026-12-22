import type { SoundTheme } from '@/input/settings';
import type { SoundKind } from './AudioEngine';

export const SOUND_THEMES: readonly SoundTheme[] = ['classic', 'retro', 'zen'];

export interface ThemeSample {
  url: string;
  gain: number;
}

const THEMED_KINDS: readonly SoundKind[] = [
  'lock', 'hold', 'clear', 'fourLineClear', 'levelUp', 'milestoneHalf', 'milestoneFinal',
  'cosmicWarning', 'cosmicImpact', 'gameOver', 'countdownTick', 'countdownGo', 'badPlacement',
  'overtake', 'personalBest',
];

/** Same naming as scripts/generate-sfx.mjs, which renders these files. */
export function soundThemeUrl(theme: SoundTheme, kind: SoundKind): string {
  return `/sfx/${theme}/${kind.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}.mp3`;
}

function generated(theme: SoundTheme): Partial<Record<SoundKind, ThemeSample>> {
  return Object.fromEntries(THEMED_KINDS.map((kind) => [kind, { url: soundThemeUrl(theme, kind), gain: 1 }]));
}

/** Kinds with a recording behind them; the rest stay synthesised. Classic levels its unmastered recordings. */
export const THEME_SAMPLES: Record<SoundTheme, Partial<Record<SoundKind, ThemeSample>>> = {
  classic: {
    lock: { url: '/sfx/drop.mp3', gain: 1 },
    hold: { url: '/sfx/hold.mp3', gain: 0.7 },
    clear: { url: '/sfx/line-clear.mp3', gain: 0.7 },
    fourLineClear: { url: '/sfx/four-line-clear.mp3', gain: 1 },
  },
  retro: generated('retro'),
  zen: generated('zen'),
};

export function isSoundTheme(value: unknown): value is SoundTheme {
  return SOUND_THEMES.includes(value as SoundTheme);
}
