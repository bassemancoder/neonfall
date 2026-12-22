import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { THEME_SAMPLES, SOUND_THEMES, isSoundTheme } from './soundThemes';

const PUBLIC = fileURLToPath(new URL('../../public', import.meta.url));

describe('sound themes', () => {
  it.each(SOUND_THEMES)('ships every %s recording', (theme) => {
    const urls = Object.values(THEME_SAMPLES[theme]).map((sample) => sample.url);
    expect(urls.length).toBe(theme === 'classic' ? 4 : 15);
    for (const url of urls) expect(existsSync(`${PUBLIC}${url}`), url).toBe(true);
  });

  it('covers every sound kind in the generated themes', () => {
    expect(Object.keys(THEME_SAMPLES.retro).sort()).toEqual(Object.keys(THEME_SAMPLES.zen).sort());
    expect(THEME_SAMPLES.retro.countdownGo?.url).toBe('/sfx/retro/countdown-go.mp3');
  });

  it('recognises only known themes', () => {
    expect(SOUND_THEMES.every(isSoundTheme)).toBe(true);
    expect([undefined, null, 'loud', 1].some(isSoundTheme)).toBe(false);
  });
});
