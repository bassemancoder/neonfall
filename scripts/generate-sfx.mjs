// Renders the Retro and Zen sound themes to MP3. Run with: npm run generate:sfx (needs ffmpeg).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderVoice } from './neonfall-voice.mjs';

export const RATE = 44100;

export const SOUND_KINDS = [
  'lock', 'hold', 'clear', 'fourLineClear', 'levelUp', 'milestoneHalf', 'milestoneFinal',
  'cosmicWarning', 'cosmicImpact', 'gameOver', 'countdownTick', 'countdownGo', 'badPlacement',
  'overtake', 'personalBest',
];

const OUT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'web', 'public', 'sfx');

/** Matches `soundThemeUrl` in packages/web/src/audio/soundThemes.ts. */
export function fileName(kind) {
  return `${kind.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}.mp3`;
}

const NOTE = { C4: 262, E4: 330, G4: 392, B4: 494, C5: 523, D5: 587, E5: 659, F5: 698, G5: 784, A5: 880, B5: 988,
  C6: 1047, D6: 1175, E6: 1319, G6: 1568, A6: 1760, C7: 2093 };

const BELL = [[1, 1, 1], [2.76, 0.3, 2.2], [5.4, 0.12, 3.5]];
const MARIMBA = [[1, 1, 1], [4, 0.35, 4]];
const WOOD = [[1, 1, 1], [2.3, 0.5, 2]];
// Pitched at A3 with bright partials: a gong much lower is inaudible on laptop and phone speakers.
const GONG = [[0.5, 0.3, 1], [1, 1, 1], [1.48, 0.6, 1.3], [2.03, 0.5, 1.6], [2.7, 0.4, 2.2], [3.9, 0.25, 3], [5.2, 0.15, 4]];

function arpeggio(notes, step, base) {
  return notes.map((frequency, index) => ({ ...base, from: frequency, at: (base.at ?? 0) + index * step }));
}

// Chiptune: hard pulse waves, flat envelopes and quick arpeggios.
const chip = { envelope: 'hold', release: 0.012 };
const retro = {
  lock: { level: 0.6, notes: [
    { ...chip, wave: 'noise', from: 5000, to: 1500, seconds: 0.045, gain: 0.5, release: 0.03 },
    { ...chip, wave: 'square', from: 220, to: 110, seconds: 0.07, gain: 0.6, release: 0.03 },
  ] },
  hold: { level: 0.5, notes: arpeggio([NOTE.E5, NOTE.A5], 0.045, { ...chip, wave: 'pulse', duty: 0.25, seconds: 0.045, gain: 1 }) },
  clear: { level: 0.65, notes: [
    ...arpeggio([NOTE.C6, NOTE.E6], 0.05, { ...chip, wave: 'square', seconds: 0.05, gain: 1 }),
    { ...chip, wave: 'square', from: NOTE.G6, at: 0.1, seconds: 0.1, gain: 1, release: 0.04 },
  ] },
  // A choir calling "ka-lu-MEI-aa!" in the invented Neonfall language (scripts/neonfall-voice.mjs).
  fourLineClear: { level: 0.89, voice: 'kalumeia' },
  // A sighed "oh-muu..." when a placement leaves a hole, shared with Zen.
  badPlacement: { level: 0.85, voice: 'ohmuu' },
  // The Daily Marathon race: "zii-VAA!" passing a player, "o-la-VII-ra!" beating today's own best.
  overtake: { level: 0.8, voice: 'zivaa' },
  personalBest: { level: 0.89, voice: 'olavira' },
  levelUp: { level: 0.65, notes: [
    ...arpeggio([NOTE.G5, NOTE.B5, NOTE.D6], 0.06, { ...chip, wave: 'square', seconds: 0.06, gain: 1 }),
    { ...chip, wave: 'square', from: NOTE.G6, at: 0.18, seconds: 0.14, gain: 1, release: 0.05 },
  ] },
  milestoneHalf: { level: 0.55, notes: [
    { ...chip, wave: 'pulse', duty: 0.25, from: NOTE.E6, seconds: 0.08, gain: 1 },
    { ...chip, wave: 'pulse', duty: 0.25, from: NOTE.A6, at: 0.09, seconds: 0.16, gain: 1, release: 0.05 },
  ] },
  milestoneFinal: { level: 0.55, notes: [
    { ...chip, wave: 'square', from: NOTE.E6, seconds: 0.06, gain: 1 },
    { ...chip, wave: 'square', from: NOTE.E6, at: 0.1, seconds: 0.06, gain: 1 },
    { ...chip, wave: 'square', from: NOTE.A6, at: 0.2, seconds: 0.14, gain: 1, release: 0.05 },
  ] },
  cosmicWarning: { level: 0.5, notes: [
    { ...chip, wave: 'pulse', duty: 0.25, from: 300, to: 1200, seconds: 0.25, gain: 1, release: 0.03,
      tremolo: { rate: 30, depth: 0.6 } },
  ] },
  cosmicImpact: { level: 0.8, notes: [
    { wave: 'noise', from: 6000, to: 400, seconds: 0.3, gain: 0.7, envelope: 'exp' },
    { ...chip, wave: 'square', from: 880, to: 55, seconds: 0.28, gain: 0.6, release: 0.08 },
  ] },
  gameOver: { level: 0.7, notes: [
    ...arpeggio([NOTE.G5, 740, NOTE.F5, NOTE.E5, 622], 0.1, { ...chip, wave: 'square', seconds: 0.1, gain: 1 }),
    { ...chip, wave: 'square', from: NOTE.D5, at: 0.5, seconds: 0.4, gain: 1, release: 0.15,
      vibrato: { rate: 7, depth: 0.02 } },
    { ...chip, wave: 'triangle', from: NOTE.G4 / 2, to: NOTE.C4 / 4, seconds: 0.9, gain: 1, release: 0.2 },
  ] },
  countdownTick: { level: 0.45, notes: [{ ...chip, wave: 'pulse', duty: 0.25, from: NOTE.A5, seconds: 0.06, gain: 1 }] },
  countdownGo: { level: 0.55, notes: [
    { ...chip, wave: 'square', from: NOTE.A5, seconds: 0.06, gain: 1 },
    { ...chip, wave: 'square', from: NOTE.A6, at: 0.07, seconds: 0.16, gain: 1, release: 0.05 },
  ] },
};

// Calm: struck bells, marimba and gongs, each decaying naturally.
const bell = { wave: 'sine', envelope: 'exp', attack: 0.003, partials: BELL };
const zen = {
  lock: { level: 0.6, notes: [{ ...bell, from: NOTE.E4, seconds: 0.12, gain: 1, attack: 0.001, partials: MARIMBA }] },
  hold: { level: 0.45, notes: [{ ...bell, from: NOTE.D6, seconds: 0.5, gain: 1 }] },
  clear: { level: 0.6, notes: arpeggio([NOTE.G5, NOTE.D6], 0.1, { ...bell, seconds: 0.7, gain: 1 }) },
  // A raspy "o-RRAA-thii!" battle cry in the invented Neonfall language (scripts/neonfall-voice.mjs).
  fourLineClear: { level: 0.89, voice: 'orrathi' },
  // A sighed "oh-muu..." when a placement leaves a hole.
  badPlacement: { level: 0.85, voice: 'ohmuu' },
  // The Daily Marathon race: "za-ROO!" passing a player, "o-la-VII-ra!" beating today's own best.
  overtake: { level: 0.8, voice: 'zaroo' },
  personalBest: { level: 0.89, voice: 'olaviraShout' },
  levelUp: { level: 0.6, notes: arpeggio([NOTE.C6, NOTE.D6, NOTE.E6, NOTE.G6, NOTE.A6], 0.07, { ...bell, seconds: 0.6, gain: 1 }) },
  milestoneHalf: { level: 0.55, notes: arpeggio([NOTE.E5, NOTE.A5], 0.15, { ...bell, seconds: 0.8, gain: 1 }) },
  milestoneFinal: { level: 0.55, notes: [
    ...arpeggio([NOTE.B5, NOTE.B5], 0.14, { ...bell, seconds: 0.35, gain: 1 }),
    { ...bell, from: NOTE.E6, at: 0.28, seconds: 0.6, gain: 1 },
  ] },
  cosmicWarning: { level: 0.5, notes: [
    { wave: 'sine', envelope: 'hold', attack: 0.25, release: 0.25, from: NOTE.G4, seconds: 0.55, gain: 1,
      partials: [[1, 1, 1], [2, 0.3, 1]], tremolo: { rate: 6, depth: 0.3 } },
  ] },
  cosmicImpact: { level: 0.8, notes: [
    { ...bell, from: 220, seconds: 1.4, gain: 1, partials: GONG },
    { wave: 'noise', envelope: 'exp', from: 3000, seconds: 0.06, gain: 0.25 },
  ] },
  gameOver: { level: 0.65, notes: arpeggio([NOTE.A5, NOTE.G5, NOTE.E5, NOTE.D5, NOTE.C5], 0.22, { ...bell, seconds: 1, gain: 1 }) },
  countdownTick: { level: 0.5, notes: [{ ...bell, from: NOTE.A5, seconds: 0.08, gain: 1, attack: 0.001, partials: WOOD }] },
  countdownGo: { level: 0.55, notes: [{ ...bell, from: NOTE.A5, seconds: 0.6, gain: 1 }] },
};

export const THEMES = { retro, zen };

/** A fixed seed, so regenerating the files changes nothing unless a recipe does. */
function noiseSource(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x80000000 - 1;
  };
}

function oscillator(wave, phase, duty) {
  switch (wave) {
    case 'square': return phase < 0.5 ? 0.5 : -0.5;
    case 'pulse': return phase < duty ? 0.5 : -0.5;
    case 'triangle': return 4 * Math.abs(phase - 0.5) - 1;
    default: return Math.sin(2 * Math.PI * phase);
  }
}

function envelopeAt(note, t) {
  const attack = note.attack ?? 0.002;
  const rise = attack > 0 ? Math.min(1, t / attack) : 1;
  if (note.envelope === 'exp') return rise * Math.exp(-Math.log(1000) * t / note.seconds);
  const release = note.release ?? 0.01;
  return rise * Math.min(1, Math.max(0, (note.seconds - t) / release));
}

function renderNote(note, out, random) {
  const start = Math.round((note.at ?? 0) * RATE);
  const length = Math.round(note.seconds * RATE);
  const partials = note.partials ?? [[1, 1, 1]];
  const phases = partials.map(() => 0);
  let held = random();
  for (let i = 0; i < length && start + i < out.length; i++) {
    const t = i / RATE;
    const progress = i / length;
    let frequency = note.to === undefined ? note.from : note.from * (note.to / note.from) ** progress;
    if (note.vibrato) frequency *= 1 + note.vibrato.depth * Math.sin(2 * Math.PI * note.vibrato.rate * t);
    let sample = 0;
    partials.forEach(([ratio, gain, decay], index) => {
      const next = phases[index] + frequency * ratio / RATE;
      if (note.wave === 'noise' && next >= 1) held = random();
      phases[index] = next % 1;
      const value = note.wave === 'noise' ? held : oscillator(note.wave, phases[index], note.duty ?? 0.5);
      const fade = decay === 1 ? 1 : Math.exp(-Math.log(1000) * (decay - 1) * t / note.seconds);
      sample += value * gain * fade;
    });
    const tremolo = note.tremolo ? 1 - note.tremolo.depth * (0.5 + 0.5 * Math.sin(2 * Math.PI * note.tremolo.rate * t)) : 1;
    out[start + i] += sample * note.gain * envelopeAt(note, t) * tremolo;
  }
}

export function renderSound(recipe, seed = 1) {
  if (recipe.voice) return renderVoice(recipe.voice, recipe.level);
  const seconds = Math.max(...recipe.notes.map((note) => (note.at ?? 0) + note.seconds));
  const out = new Float32Array(Math.ceil(seconds * RATE));
  const random = noiseSource(seed);
  for (const note of recipe.notes) renderNote(note, out, random);
  const peak = out.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
  const scale = peak > 0 ? recipe.level / peak : 0;
  const fade = Math.min(out.length, Math.round(0.003 * RATE));
  for (let i = 0; i < out.length; i++) {
    const tail = out.length - i <= fade ? (out.length - i) / fade : 1;
    out[i] *= scale * tail;
  }
  return out;
}

export function renderTheme(theme) {
  return new Map(SOUND_KINDS.map((kind, index) => [kind, renderSound(THEMES[theme][kind], index + 1)]));
}

export function encodeWav(samples) {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((value, index) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, value)) * 32767), index * 2));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function encodeMp3(wav, out) {
  const result = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', wav, '-ac', '1', '-ar', String(RATE),
    '-c:a', 'libmp3lame', '-b:a', '96k', '-map_metadata', '-1', '-id3v2_version', '0', '-write_id3v1', '0',
    '-fflags', '+bitexact', out,
  ], { stdio: ['ignore', 'inherit', 'inherit'] });
  if (result.error) throw new Error(`ffmpeg is required to encode sound themes: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`ffmpeg failed for ${out}`);
}

function main() {
  const scratch = mkdtempSync(join(tmpdir(), 'neonfall-sfx-'));
  try {
    for (const theme of Object.keys(THEMES)) {
      mkdirSync(join(OUT_DIR, theme), { recursive: true });
      for (const [kind, samples] of renderTheme(theme)) {
        const wav = join(scratch, `${theme}-${kind}.wav`);
        writeFileSync(wav, encodeWav(samples));
        encodeMp3(wav, join(OUT_DIR, theme, fileName(kind)));
      }
      console.log(`sfx/${theme}: ${SOUND_KINDS.length} files`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
