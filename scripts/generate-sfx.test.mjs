import { describe, expect, it } from 'vitest';
import { RATE, SOUND_KINDS, THEMES, encodeWav, fileName, renderTheme } from './generate-sfx.mjs';
import { VOICE_NAMES, VOICE_RATE } from './neonfall-voice.mjs';

describe('sound theme generator', () => {
  it.each(Object.keys(THEMES))('%s defines every sound kind', (theme) => {
    expect(Object.keys(THEMES[theme]).sort()).toEqual([...SOUND_KINDS].sort());
  });

  it.each(Object.keys(THEMES))('%s renders bounded, audible, repeatable sounds', (theme) => {
    const first = renderTheme(theme);
    const again = renderTheme(theme);
    for (const kind of SOUND_KINDS) {
      const samples = first.get(kind);
      expect(samples.every(Number.isFinite), kind).toBe(true);
      const peak = samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
      expect(peak, kind).toBeGreaterThan(0.3);
      expect(peak, kind).toBeLessThanOrEqual(0.9);
      // The four-line clear is a celebration voice with its room tail; everything else stays short.
      expect(samples.length / RATE, kind).toBeLessThanOrEqual(kind === 'lock' ? 0.15 : kind === 'fourLineClear' ? 3 : 2);
      expect(Array.from(samples), kind).toEqual(Array.from(again.get(kind)));
    }
  });

  it('voices the Retro and Zen four-line clears in the Neonfall language at the generator rate', () => {
    expect(VOICE_RATE).toBe(RATE);
    expect(THEMES.retro.fourLineClear.voice).toBe('kalumeia');
    expect(THEMES.zen.fourLineClear.voice).toBe('orrathi');
    expect(THEMES.retro.badPlacement.voice).toBe('ohmuu');
    expect(THEMES.zen.badPlacement.voice).toBe('ohmuu');
    expect([THEMES.retro.overtake.voice, THEMES.zen.overtake.voice]).toEqual(['zivaa', 'zaroo']);
    expect([THEMES.retro.personalBest.voice, THEMES.zen.personalBest.voice]).toEqual(['olavira', 'olaviraShout']);
    expect([...VOICE_NAMES].sort()).toEqual(['kalumeia', 'ohmuu', 'olavira', 'olaviraShout', 'orrathi', 'zaroo', 'zivaa']);
  });

  it('writes a mono 16-bit PCM WAV header', () => {
    const wav = encodeWav(new Float32Array([0, 0.5, -1]));
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.toString('ascii', 8, 16)).toBe('WAVEfmt ');
    expect([wav.readUInt16LE(20), wav.readUInt16LE(22), wav.readUInt32LE(24), wav.readUInt16LE(34)]).toEqual([1, 1, RATE, 16]);
    expect(wav.readUInt32LE(40)).toBe(6);
    expect([wav.readInt16LE(44), wav.readInt16LE(46), wav.readInt16LE(48)]).toEqual([0, 16384, -32767]);
  });

  it('names files in kebab case', () => {
    expect(fileName('lock')).toBe('lock.mp3');
    expect(fileName('countdownGo')).toBe('countdown-go.mp3');
  });
});
