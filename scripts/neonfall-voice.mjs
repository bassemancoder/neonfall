// Four-line-clear voices in the invented Neonfall language, used by the Retro and Zen sound themes.
// A source-filter voice: Rosenberg glottal pulses with jitter, shimmer and pulsed breath drive a cascade of
// vocal-tract resonators; prosody drifts, vibrato fades in, and words end on an airy release.
// No samples and no real words. Rendered by scripts/generate-sfx.mjs; deterministic for a given seed.

/** Must equal RATE in scripts/generate-sfx.mjs; the generator's test checks it. */
export const VOICE_RATE = 44100;
const RATE = VOICE_RATE;
const CONTROL = 16;

// Five formants (Hz) and bandwidths; adult male reference, scaled per voice.
const B5 = [70, 90, 140, 220, 300];
const PHONEMES = {
  aa: { voice: 1, F: [780, 1180, 2520, 3500, 4500], B: [95, 110, 150, 220, 300] },
  e: { voice: 1, F: [540, 1800, 2500, 3500, 4500], B: B5 },
  ii: { voice: 1, F: [290, 2250, 3000, 3700, 4500], B: [60, 100, 160, 220, 300] },
  o: { voice: 1, F: [560, 880, 2450, 3400, 4500], B: B5 },
  oo: { voice: 1, F: [330, 900, 2300, 3300, 4500], B: [70, 100, 140, 220, 300] },
  uh: { voice: 1, F: [520, 1400, 2500, 3500, 4500], B: B5 },
  m: { voice: 0.5, F: [270, 1100, 2400, 3300, 4500], B: [70, 300, 400, 400, 400] },
  l: { voice: 0.75, F: [380, 1200, 2700, 3500, 4500], B: [70, 140, 200, 250, 300] },
  r: { voice: 0.85, F: [480, 1250, 1700, 3200, 4500], B: [80, 120, 160, 250, 300], trill: 26 },
  v: { voice: 0.45, F: [320, 1300, 2300, 3300, 4500], B: [90, 140, 200, 250, 300], frication: { fc: 1700, q: 0.8, amp: 0.08 } },
  z: { voice: 0.35, F: [320, 1700, 2600, 3400, 4500], B: [90, 140, 200, 250, 300], frication: { fc: 5200, q: 2, amp: 0.16 } },
  zh: { voice: 0.35, F: [320, 1800, 2500, 3300, 4500], B: [90, 140, 200, 250, 300], frication: { fc: 2700, q: 1.8, amp: 0.2 } },
  sh: { voice: 0, frication: { fc: 2900, q: 1.6, amp: 0.26 } },
  th: { voice: 0, frication: { fc: 5000, q: 0.7, amp: 0.05 } },
  k: { voice: 0, stop: { fc: 1900, q: 1.4 } },
  kSoft: { voice: 0, stop: { fc: 1700, q: 1.2, amp: 0.18, soft: true } },
  rest: { voice: 0 },
};

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
}

/** Klatt resonator: unity gain at DC, a peak at the formant. */
function resonator() {
  let y1 = 0, y2 = 0, a = 0, b = 0, c = 0;
  return {
    set(f, bw) {
      c = -Math.exp((-2 * Math.PI * bw) / RATE);
      b = 2 * Math.exp((-Math.PI * bw) / RATE) * Math.cos((2 * Math.PI * Math.min(f, RATE * 0.45)) / RATE);
      a = 1 - b - c;
    },
    run(x) { const y = a * x + b * y1 + c * y2; y2 = y1; y1 = y; return y; },
  };
}

function bandpass(fc, q) {
  const w0 = (2 * Math.PI * Math.min(fc, RATE * 0.45)) / RATE;
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  const b0 = alpha / a0, b2 = -alpha / a0, a1 = (-2 * Math.cos(w0)) / a0, a2 = (1 - alpha) / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  return (x) => { const y = b0 * x + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x; y2 = y1; y1 = y; return y; };
}

/**
 * One human-ish voice saying `word`: [phoneme, ms, f0 target at segment end?, loudness?].
 * voice: { start, formants, openQuotient, brightness, breath, jitter, shimmer, vibrato, vibratoRate, fry, shout }
 */
function speak(word, voice, seed) {
  const noise = random(seed);
  const segments = [];
  let cursor = 0;
  let pitch = voice.start;
  for (const [name, ms, target = pitch, loud = 1] of word) {
    segments.push({ ph: PHONEMES[name], start: cursor, end: cursor + ms / 1000, from: pitch, to: target, loud });
    cursor += ms / 1000;
    pitch = target;
  }
  const release = 0.16;
  const length = Math.ceil((cursor + release + 0.05) * RATE);
  const out = new Float32Array(length);
  const tract = [0, 1, 2, 3, 4].map(() => resonator());
  const formants = new Float64Array(5).fill(500);
  const widths = new Float64Array(5).fill(100);
  formants.set(PHONEMES.uh.F); widths.set(PHONEMES.uh.B);
  let frication = 0, voicing = 0;
  let fricFilter = bandpass(3000, 1);
  let fricSegment = null;
  let phase = 1;           // position within the glottal period, 0..1
  let periodPitch = voice.start;
  let periodGain = 1;
  let periodIndex = 0;
  let previousFlow = 0;
  let previousOut = 0;
  let tilt = 0;
  let drift = 0, driftTarget = 0;
  const aspirationHP = { x: 0, y: 0 };
  const last = segments[segments.length - 1];
  const glide = 1 - Math.exp(-1 / (RATE * 0.028));
  const ease = 1 - Math.exp(-1 / (RATE * 0.014));

  for (let n = 0; n < length; n++) {
    const t = n / RATE;
    const segment = segments.find((s) => t < s.end) ?? last;
    const ph = segment.ph;
    const inSegment = Math.min(1, Math.max(0, (t - segment.start) / (segment.end - segment.start)));

    if (n % CONTROL === 0) {
      if (ph.F) {
        for (let k = 0; k < 5; k++) {
          const target = ph.F[k] * voice.formants * (k === 0 && voice.shout ? 1.08 : 1);
          formants[k] += (target - formants[k]) * (1 - (1 - glide) ** CONTROL);
          widths[k] += (ph.B[k] - widths[k]) * (1 - (1 - glide) ** CONTROL);
        }
      }
      tract.forEach((r, k) => r.set(formants[k], widths[k]));
      if (Math.abs(n % (RATE / 8)) < CONTROL) driftTarget = noise() * 0.018;
      drift += (driftTarget - drift) * 0.004 * CONTROL;
    }

    // Loudness: voicing per phoneme, a stop closure, and an airy fade after the last vowel.
    let targetVoicing = ph.voice * segment.loud;
    let targetFrication = 0;
    if (ph.stop) {
      targetVoicing = 0;
      if (inSegment > 0.6 && inSegment < 0.68) targetFrication = 1;
    }
    if (ph.frication) targetFrication = segment.loud;
    if (t >= cursor) targetVoicing = 0;
    if (ph.trill) targetVoicing *= 0.35 + 0.65 * (0.5 + 0.5 * Math.cos(2 * Math.PI * ph.trill * t));
    voicing += (targetVoicing - voicing) * ease;
    frication += (targetFrication - frication) * (ph.stop ? (ph.stop.soft ? 0.006 : 0.02) : ease);
    if (segment !== fricSegment && (ph.frication || ph.stop)) {
      const spec = ph.frication ?? ph.stop;
      fricFilter = bandpass(spec.fc * (voice.formants > 1.05 ? 1.1 : 1), spec.q);
      fricSegment = segment;
    }

    // Pitch: contour, slow drift, vibrato that grows on held sounds.
    const contour = segment.from + (segment.to - segment.from) * (0.5 - 0.5 * Math.cos(Math.PI * inSegment));
    const held = Math.min(1, Math.max(0, (t - 0.32) / 0.3));
    const fall = t >= cursor ? 1 - 0.12 * Math.min(1, (t - cursor) / release) : 1;
    const f0 = contour * fall * (1 + drift + voice.vibrato * held * Math.sin(2 * Math.PI * voice.vibratoRate * t));

    // Glottal source: one Rosenberg pulse per period, each with its own small timing and loudness wobble.
    phase += periodPitch / RATE;
    if (phase >= 1) {
      phase -= 1;
      periodIndex++;
      periodPitch = f0 * (1 + voice.jitter * noise());
      periodGain = 1 + voice.shimmer * noise();
      if (voice.fry && periodIndex % 2) periodGain *= 1 - voice.fry;
    }
    const open = voice.openQuotient;
    const rise = open * 0.66;
    const flow = phase < rise ? 0.5 * (1 - Math.cos((Math.PI * phase) / rise))
      : phase < open ? Math.cos((Math.PI / 2) * ((phase - rise) / (open - rise))) : 0;
    let source = (flow - previousFlow) * (RATE / Math.max(periodPitch, 60)) * 0.02 * periodGain;
    previousFlow = flow;
    tilt += (source - tilt) * voice.brightness;
    source = tilt;

    // Breath rides on the open phase of each pulse, and takes over as a word trails off.
    const white = noise();
    const hp = 0.97 * (aspirationHP.y + white - aspirationHP.x);
    aspirationHP.x = white; aspirationHP.y = hp;
    const airy = t >= cursor ? Math.max(0, 1 - (t - cursor) / release) * 0.7 * last.loud : 0;
    const aspiration = hp * (voice.breath * (0.25 + flow) * voicing + airy * voice.breath * 2.5);

    let sample = source * voicing + aspiration * 0.5;
    for (const r of tract) sample = r.run(sample);
    const spec = ph.frication ?? ph.stop;
    if (spec) sample += fricFilter(noise()) * frication * (ph.stop ? (ph.stop.amp ?? 0.45) : spec.amp) * 0.28;
    // Presence: a shouting mouth radiates more upper-mid energy.
    out[n] = sample + voice.presence * (sample - previousOut);
    previousOut = sample;
  }
  return out;
}

function mix(length, layers) {
  const out = new Float32Array(length);
  for (const { samples, at = 0, gain = 1 } of layers) {
    const offset = Math.round(at * RATE);
    for (let i = 0; i < samples.length && offset + i < length; i++) out[offset + i] += samples[i] * gain;
  }
  return out;
}

function normalize(samples, peak = 0.89) {
  let max = 0;
  for (const v of samples) max = Math.max(max, Math.abs(v));
  const scale = max > 0 ? peak / max : 0;
  for (let i = 0; i < samples.length; i++) samples[i] *= scale;
  return samples;
}

/** Removes any DC/sub-bass offset (20 Hz high-pass) and fades in the first 10 ms, so playback never starts on a click. */
function cleanStart(samples) {
  const a = Math.exp((-2 * Math.PI * 20) / RATE);
  let x1 = 0, y1 = 0;
  for (let i = 0; i < samples.length; i++) { const y = a * (y1 + samples[i] - x1); x1 = samples[i]; y1 = y; samples[i] = y; }
  const fade = Math.round(0.01 * RATE);
  for (let i = 0; i < fade && i < samples.length; i++) samples[i] *= i / fade;
  return samples;
}

/** Gentle saturation: a shout's density without clipping. */
function warm(samples, drive = 1.4) {
  const norm = Math.tanh(drive);
  for (let i = 0; i < samples.length; i++) samples[i] = Math.tanh(samples[i] * drive) / norm;
  return samples;
}

/** Freeverb-style room with damped combs, so the tail is soft instead of metallic. */
function room(dry, wet, size = 0.82, damping = 0.35, seconds = 0.9) {
  const out = new Float32Array(dry.length + Math.round(seconds * RATE));
  const predelay = Math.round(0.018 * RATE);
  const combs = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617].map((d) => ({ line: new Float32Array(d), i: 0, store: 0 }));
  const allpasses = [556, 441, 341, 225].map((d) => ({ line: new Float32Array(d), i: 0 }));
  for (let n = 0; n < out.length; n++) {
    const x = n - predelay >= 0 && n - predelay < dry.length ? dry[n - predelay] * 0.015 : 0;
    let sum = 0;
    for (const comb of combs) {
      const y = comb.line[comb.i];
      comb.store = y * (1 - damping) + comb.store * damping;
      comb.line[comb.i] = x + comb.store * size;
      comb.i = (comb.i + 1) % comb.line.length;
      sum += y;
    }
    for (const ap of allpasses) {
      const buffered = ap.line[ap.i];
      ap.line[ap.i] = sum + buffered * 0.5;
      ap.i = (ap.i + 1) % ap.line.length;
      sum = buffered - sum;
    }
    out[n] = (n < dry.length ? dry[n] : 0) + sum * wet;
  }
  const fade = Math.round(0.12 * RATE);
  for (let i = 0; i < fade; i++) out[out.length - 1 - i] *= i / fade;
  return out;
}

const semis = (n) => 2 ** (n / 12);
const man = { formants: 1, openQuotient: 0.6, brightness: 0.55, breath: 0.07, jitter: 0.008, shimmer: 0.06, vibrato: 0.012, vibratoRate: 5.4, fry: 0, shout: false, presence: 0.4 };
const woman = { ...man, formants: 1.17, openQuotient: 0.66, brightness: 0.5, breath: 0.1, vibratoRate: 5.8 };

// The Neonfall language: invented syllables, a climb into the stressed syllable, a proud fall to finish.
const WORDS = {
  kalumeia: [['k', 80, 170], ['aa', 140, 185], ['l', 60, 195], ['oo', 120, 205], ['m', 70, 215], ['e', 190, 255, 1.15], ['ii', 70, 268], ['aa', 470, 240, 1.05]],
  orrathi: [['o', 140, 110], ['r', 150, 125], ['aa', 250, 175, 1.25], ['th', 80, 172], ['ii', 340, 135, 0.95]],
  // The let-down: no climb, just a sinking sigh.
  ohmuu: [['o', 150, 128], ['m', 70, 112], ['oo', 300, 92, 0.8]],
  // Overtaking another player: a quick upward call.
  zivaa: [['z', 60, 210], ['ii', 80, 240], ['v', 50, 250], ['aa', 260, 270, 1.1]],
  zaroo: [['z', 70, 120], ['aa', 150, 160, 1.15], ['r', 110, 168], ['oo', 220, 140, 0.95]],
  // Beating today's own best: a longer, prouder cheer.
  olavira: [['o', 110, 180], ['l', 60, 195], ['aa', 130, 210], ['v', 60, 225], ['ii', 200, 280, 1.15], ['r', 90, 265], ['aa', 300, 240, 1.05]],
};

function shifted(word, ratio) {
  return word.map(([name, ms, f0, loud]) => [name, ms, f0 === undefined ? undefined : f0 * ratio, loud]);
}

/** Six singers in a major chord, each slightly late and detuned. */
const CHOIR = [
  { ratio: semis(-12) * 1.002, kind: man, gain: 0.55, at: 0.012, vibratoRate: 5.1, formants: 0.94 },
  { ratio: 1, kind: man, gain: 0.9, at: 0, vibratoRate: 5.5, lead: true },
  { ratio: semis(4) * 0.997, kind: man, gain: 0.6, at: 0.028, vibratoRate: 5.9 },
  { ratio: semis(7) * 1.003, kind: woman, gain: 0.7, at: 0.018, vibratoRate: 5.7 },
  { ratio: semis(12) * 0.998, kind: woman, gain: 0.6, at: 0.033, vibratoRate: 6.1 },
  { ratio: semis(16) * 1.002, kind: woman, gain: 0.35, at: 0.022, vibratoRate: 5.3 },
].map((part) => ({ ...part, kind: { ...part.kind, vibrato: 0.02, breath: 0.05 } }));

function choir(lead, others, start, seed) {
  const layers = CHOIR.map((part, index) => ({
    samples: speak(shifted(part.lead ? lead : others, part.ratio), { ...part.kind, start: start * part.ratio, vibratoRate: part.vibratoRate, ...(part.formants ? { formants: part.formants } : {}) }, seed + index),
    gain: part.gain, at: part.at,
  }));
  const length = Math.max(...layers.map((l) => l.samples.length + Math.round(l.at * RATE)));
  return cleanStart(normalize(mix(length, layers)));
}

const raspy = { ...man, formants: 0.96, openQuotient: 0.45, brightness: 0.7, shout: true, breath: 0.16, jitter: 0.014, shimmer: 0.12, fry: 0.3, presence: 1.2 };

const VOICES = {
  /** "o-RRAA-thii!": a low, raspy battle cry with a rolled R (Zen). */
  orrathi() {
    const lead = speak(WORDS.orrathi, { ...man, start: 110, formants: 0.96, openQuotient: 0.45, brightness: 0.7, shout: true, breath: 0.16, jitter: 0.014, shimmer: 0.12, fry: 0.3, presence: 1.2 }, 301);
    return room(warm(normalize(lead), 1.8), 0.2, 0.78);
  },
  /** "oh-muu...": the same low, raspy voice sighing at a placement that left a hole. */
  ohmuu() {
    const sigh = speak(WORDS.ohmuu, { ...man, start: 128, formants: 0.96, openQuotient: 0.5, brightness: 0.62, breath: 0.2, jitter: 0.012, shimmer: 0.1, fry: 0.25, presence: 0.7 }, 401);
    return room(warm(normalize(sigh), 1.3), 0.16, 0.7, 0.4, 0.6);
  },
  /** "ka-lu-MEI-aa!": six singers in a major chord in a hall; only the lead articulates a soft k (Retro). */
  kalumeia() {
    const word = WORDS.kalumeia;
    const lead = [['kSoft', ...word[0].slice(1)], ...word.slice(1)];
    const others = [['rest', ...word[0].slice(1)], ...word.slice(1)];
    return room(choir(lead, others, word[0][2], 200), 0.42, 0.86, 0.4, 1.3);
  },
  /** "zii-VAA!": the choir's short call when the player passes someone (Retro). */
  zivaa() {
    return room(choir(WORDS.zivaa, WORDS.zivaa, WORDS.zivaa[0][2], 500), 0.3, 0.8, 0.4, 0.6);
  },
  /** "za-ROO!": the raspy voice's short call when the player passes someone (Zen). */
  zaroo() {
    return room(warm(normalize(speak(WORDS.zaroo, { ...raspy, start: 112 }, 601)), 1.6), 0.18, 0.75, 0.4, 0.6);
  },
  /** "o-la-VII-ra!": the choir cheering a beaten personal best (Retro). */
  olavira() {
    return room(choir(WORDS.olavira, WORDS.olavira, WORDS.olavira[0][2], 700), 0.36, 0.84, 0.4, 0.6);
  },
  /** "o-la-VII-ra!": the raspy voice cheering a beaten personal best (Zen). */
  olaviraShout() {
    const word = shifted(WORDS.olavira, 0.62);
    return room(warm(normalize(speak(word, { ...raspy, start: word[0][2] }, 801)), 1.6), 0.2, 0.78, 0.4, 0.6);
  },
};

export const VOICE_NAMES = Object.keys(VOICES);

/** Renders one Neonfall-language voice, peak-normalized to `level`. */
export function renderVoice(name, level) {
  const render = VOICES[name];
  if (!render) throw new Error(`Unknown Neonfall voice: ${name}`);
  return normalize(render(), level);
}
