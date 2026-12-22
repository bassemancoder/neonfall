import type { GameEvent } from '@neonfall/core/engine/events';
import type { MusicVersion, SoundTheme } from '@/input/settings';
import { THEME_SAMPLES } from './soundThemes';
import { mutedKinds, type SoundGroup } from './soundGroups';

export type SoundKind =
  | 'lock'
  | 'hold'
  | 'clear'
  | 'fourLineClear'
  | 'levelUp'
  | 'milestoneHalf'
  | 'milestoneFinal'
  | 'cosmicWarning'
  | 'cosmicImpact'
  | 'countdownTick'
  | 'countdownGo'
  | 'gameOver'
  | 'badPlacement'
  | 'heartbeat'
  | 'buildUp'
  | 'overtake'
  | 'personalBest';

/**
 * What a game event should sound like, or null for the many that should stay silent.
 * Split out from the audio itself so the choice can be tested without a sound card.
 */
export function soundFor(event: GameEvent): SoundKind | null {
  switch (event.kind) {
    case 'lock':
      return 'lock';
    case 'hold':
      return 'hold';
    case 'lineClear':
      return event.rows.length >= 4 || event.perfectClear ? 'fourLineClear' : 'clear';
    case 'levelUp':
      return 'levelUp';
    case 'milestone':
      return event.milestone === 'half' ? 'milestoneHalf' : 'milestoneFinal';
    case 'cosmicWarning':
      return 'cosmicWarning';
    case 'cosmicImpact':
      return 'cosmicImpact';
    case 'gameOver':
      return 'gameOver';
    default:
      return null;
  }
}

interface Note {
  /** Hertz, and where it slides to over the life of the note. */
  from: number;
  to: number;
  seconds: number;
  gain: number;
  type: OscillatorType;
  /** Seconds after the sound is triggered; omitted for the first note of a voice. */
  at?: number;
}

/** A voice is one note in most cases, and a short phrase where a cue needs to be told apart. */
type Voice = readonly Note[];

const VOICES: Record<SoundKind, Voice> = {
  lock: [{ from: 180, to: 110, seconds: 0.07, gain: 0.18, type: 'square' }],
  hold: [{ from: 320, to: 520, seconds: 0.12, gain: 0.2, type: 'triangle' }],
  clear: [{ from: 520, to: 880, seconds: 0.18, gain: 0.22, type: 'triangle' }],
  fourLineClear: [{ from: 440, to: 1320, seconds: 0.34, gain: 0.3, type: 'sawtooth' }],
  levelUp: [{ from: 660, to: 1180, seconds: 0.26, gain: 0.24, type: 'triangle' }],
  // Halfway through a race: a soft rising chime, encouraging rather than alarming.
  milestoneHalf: [
    { from: 784, to: 784, seconds: 0.13, gain: 0.22, type: 'triangle' },
    { from: 1046, to: 1046, seconds: 0.22, gain: 0.22, type: 'triangle', at: 0.11 },
  ],
  // Three quarters through: two clipped pulses and a higher answer, urgent and brief.
  milestoneFinal: [
    { from: 988, to: 988, seconds: 0.07, gain: 0.17, type: 'square' },
    { from: 988, to: 988, seconds: 0.07, gain: 0.17, type: 'square', at: 0.1 },
    { from: 1319, to: 1319, seconds: 0.18, gain: 0.18, type: 'square', at: 0.2 },
  ],
  cosmicWarning: [{ from: 420, to: 1260, seconds: 0.18, gain: 0.14, type: 'triangle' }],
  cosmicImpact: [{ from: 1680, to: 90, seconds: 0.24, gain: 0.2, type: 'sawtooth' }],
  gameOver: [{ from: 320, to: 70, seconds: 0.7, gain: 0.28, type: 'sawtooth' }],
  // "Wah-wahh": a short falling pair for a placement that left a hole, softer than game over.
  badPlacement: [
    { from: 392, to: 370, seconds: 0.12, gain: 0.16, type: 'triangle' },
    { from: 311, to: 220, seconds: 0.32, gain: 0.16, type: 'triangle', at: 0.13 },
  ],
  // A flat blip per number, quiet enough to count under the music rather than over it.
  countdownTick: [{ from: 660, to: 660, seconds: 0.09, gain: 0.16, type: 'triangle' }],
  // And an answer a fifth above it, so the moment play begins is heard, not inferred.
  countdownGo: [{ from: 988, to: 988, seconds: 0.2, gain: 0.2, type: 'triangle' }],
  // Lub-dub; the triangle overtones keep it audible on small speakers.
  heartbeat: [
    { from: 190, to: 70, seconds: 0.14, gain: 0.75, type: 'sine' },
    { from: 400, to: 160, seconds: 0.07, gain: 0.22, type: 'triangle' },
    { from: 160, to: 60, seconds: 0.12, gain: 0.55, type: 'sine', at: 0.17 },
    { from: 340, to: 130, seconds: 0.06, gain: 0.16, type: 'triangle', at: 0.17 },
  ],
  // A bright rising double pluck, the streak's pulse; its pitch climbs with heat.
  buildUp: [
    { from: 660, to: 990, seconds: 0.07, gain: 0.32, type: 'triangle' },
    { from: 1320, to: 1760, seconds: 0.05, gain: 0.12, type: 'square', at: 0.09 },
  ],
  // A quick whoosh up into a bright ping: one more player left behind.
  overtake: [
    { from: 330, to: 990, seconds: 0.1, gain: 0.16, type: 'sawtooth' },
    { from: 1319, to: 1319, seconds: 0.16, gain: 0.2, type: 'triangle', at: 0.08 },
  ],
  // A rising major arpeggio that lands an octave up: today's own best beaten.
  personalBest: [
    { from: 784, to: 784, seconds: 0.1, gain: 0.2, type: 'triangle' },
    { from: 988, to: 988, seconds: 0.1, gain: 0.2, type: 'triangle', at: 0.09 },
    { from: 1175, to: 1175, seconds: 0.1, gain: 0.2, type: 'triangle', at: 0.18 },
    { from: 1568, to: 1568, seconds: 0.32, gain: 0.24, type: 'triangle', at: 0.27 },
  ],
};

const PULSE_MS = 100;
const PULSE_LOOKAHEAD_SECONDS = 0.3;
const PULSE_MIN_GAIN = 0.7;
/** The build-up climbs up to a fifth as heat rises. */
const BUILD_UP_PITCH_RISE = 0.5;

/** A repeating cue scheduled ahead on the audio clock. */
interface Pulse {
  readonly kind: 'heartbeat' | 'buildUp';
  bpm: number;
  gain: number;
  pitch: number;
  next: number;
  timer: ReturnType<typeof setInterval> | null;
  readonly notes: Set<AudioScheduledSourceNode>;
}

function pulse(kind: Pulse['kind']): Pulse {
  return { kind, bpm: 0, gain: 1, pitch: 1, next: 0, timer: null, notes: new Set() };
}

export interface AudioSettings {
  effects: boolean;
  music: boolean;
  musicVersion: MusicVersion;
  soundTheme: SoundTheme;
  /** Sound groups switched off individually; omitted means all on. */
  mutedSounds?: readonly SoundGroup[];
  /** Both nought to one. */
  soundVolume: number;
  musicVolume: number;
}

/** Served as static files rather than bundled, and only fetched once sound is switched on. */
const MUSIC_URLS: Record<MusicVersion, string> = {
  original: '/music/theme-original.mp3',
  oriental: '/music/theme.mp3',
  country: '/music/theme-country-western.mp3',
};

/** MP3 encoding pads the start with silence; skipping it keeps cues on the beat. */
const SILENCE_LEVEL = 0.001;
const MAX_LEADING_SILENCE_SECONDS = 0.05;
const sampleStarts = new WeakMap<AudioBuffer, number>();

export function leadingSilence(buffer: AudioBuffer): number {
  const data = buffer.getChannelData(0);
  const limit = Math.min(data.length, Math.round(buffer.sampleRate * MAX_LEADING_SILENCE_SECONDS));
  let index = 0;
  while (index < limit && Math.abs(data[index]!) < SILENCE_LEVEL) index++;
  return index / buffer.sampleRate;
}

const PREVIEW_GAP_SECONDS = 0.4;
const PREVIEW_WAIT_MS = 1000;

function stopAll(nodes: Set<AudioScheduledSourceNode>): void {
  for (const node of nodes) {
    node.stop();
    node.disconnect();
  }
  nodes.clear();
}

const AUDIO_WARMUP_TIMEOUT_MS = 1000;

function clamp01(value: number): number {
  return Math.min(Math.max(Number.isFinite(value) ? value : 0, 0), 1);
}

/** The one decoded track kept between engines, since every match builds a fresh engine. */
interface MusicTrack { url: string; abort: AbortController; buffer: Promise<AudioBuffer | null> }
let musicTrack: MusicTrack | null = null;

function loadMusicTrack(url: string, context: AudioContext): Promise<AudioBuffer | null> {
  if (musicTrack?.url === url) return musicTrack.buffer;
  forgetMusicTrack();
  if (typeof fetch === 'undefined') return Promise.resolve(null);
  const abort = new AbortController();
  const entry: MusicTrack = {
    url,
    abort,
    buffer: fetch(url, { signal: abort.signal })
      .then((response) => {
        if (!response.ok) throw new Error(`music ${response.status}`);
        return response.arrayBuffer();
      })
      // A replaced or forgotten download is never decoded.
      .then((bytes) => (musicTrack === entry ? context.decodeAudioData(bytes) : null))
      .catch(() => {
        if (musicTrack === entry) musicTrack = null;
        return null;
      }),
  };
  musicTrack = entry;
  return entry.buffer;
}

/** Effects decoded by any engine, reused by later matches without another fetch. */
const decodedSamples = new Map<string, AudioBuffer>();

/** Releases the decoded track and cancels its download; the next start fetches it again. */
export function forgetMusicTrack(): void {
  musicTrack?.abort.abort();
  musicTrack = null;
}

/**
 * Effects are synthesised: nothing to download, nothing for the service worker to hold, and
 * no licence to chase. Music is a real track, decoded and looped through Web Audio: a media
 * element would make mobile browsers show a "site is playing media" notification with its own
 * pause button, which a game should not have. Browsers refuse audio until the page has been
 * interacted with, so everything is built on first use, which always follows a tap into a match.
 */
export class AudioEngine {
  private disposed = false;
  private readonly sampleRequests = new AbortController();
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  private musicLevel: GainNode | null = null;
  private musicSource: AudioBufferSourceNode | null = null;
  /** Context time at which the looping track was at its start. */
  private musicStartedAt = 0;
  private readonly heartbeat = pulse('heartbeat');
  private readonly buildUp = pulse('buildUp');
  /** Where in the track a suspended or not yet started player picks up. */
  private musicOffset = 0;
  /** Bumped on every stop, so a download finishing late cannot start a track nobody wants. */
  private musicRequest = 0;
  private readonly samples = new Map<string, AudioBuffer>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly countdownNotes = new Set<AudioScheduledSourceNode>();
  private readonly previewNotes = new Set<AudioScheduledSourceNode>();
  private previewRequest = 0;
  private warmup: { ready: Promise<void>; finish: () => void } | null = null;
  /** The source currently sounding for each kind, so a retrigger can cut it short. */
  private readonly playing = new Map<SoundKind, AudioBufferSourceNode>();

  private effectsOn = true;
  private muted: ReadonlySet<SoundKind> = new Set();
  private soundTheme: SoundTheme = 'classic';
  private musicOn = false;
  private musicVersion: MusicVersion = 'oriental';
  /** Set while the match is paused or the window is away; the track keeps its place. */
  private musicSuspended = false;
  private soundVolume = 0.7;
  private musicVolume = 0.35;

  configure(options: AudioSettings): void {
    if (this.disposed) return;
    this.effectsOn = options.effects;
    const muted = mutedKinds(options.mutedSounds ?? []);
    const newlyMuted = [...muted].filter((kind) => !this.muted.has(kind));
    this.muted = muted;
    // Already scheduled cues would still sound after their switch turns off.
    if (newlyMuted.length > 0) {
      this.cancelPreview();
      if (newlyMuted.includes('countdownTick') || newlyMuted.includes('countdownGo')) this.cancelCountdown();
      for (const kind of newlyMuted) this.playing.get(kind)?.stop();
    }
    this.soundTheme = options.soundTheme;
    this.soundVolume = clamp01(options.soundVolume);
    this.musicVolume = clamp01(options.musicVolume);

    if (this.master) this.master.gain.value = this.soundVolume;
    if (this.musicLevel) this.musicLevel.gain.value = this.musicVolume;
    if (options.effects) this.prepareCountdown();
    else {
      this.cancelCountdown();
      this.cancelPreview();
      this.warmup?.finish();
    }
    if (options.effects) {
      for (const sample of Object.values(THEME_SAMPLES[this.soundTheme])) void this.loadSample(sample.url);
    }

    const versionChanged = this.musicVersion !== options.musicVersion;
    if (versionChanged) {
      this.stopMusic();
      this.musicVersion = options.musicVersion;
    }

    if (this.musicOn !== options.music || versionChanged) {
      this.musicOn = options.music;
      if (options.music) this.startMusic();
      else this.stopMusic();
    }
    // Another engine may have left the decoded track behind, so Off always releases it.
    if (!options.music) forgetMusicTrack();
    this.syncPulses();
  }

  prepareCountdown(): Promise<void> | null {
    if (this.disposed || !this.effectsOn) return null;
    const context = this.ensureContext();
    if (!context || context.state === 'closed') return null;
    if (this.warmup) return this.warmup.ready;
    if (context.state === 'running' && context.currentTime > 0) return null;

    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => { resolveReady = resolve; });
    const oscillator = context.createOscillator();
    const level = context.createGain();
    level.gain.value = 0;
    oscillator.connect(level).connect(context.destination);
    const finish = () => {
      if (this.warmup?.ready !== ready) return;
      this.warmup = null;
      clearTimeout(timeout);
      oscillator.onended = null;
      oscillator.stop();
      oscillator.disconnect();
      level.disconnect();
      resolveReady();
    };
    const timeout = setTimeout(finish, AUDIO_WARMUP_TIMEOUT_MS);
    this.warmup = { ready, finish };
    oscillator.onended = finish;
    oscillator.start();
    oscillator.stop(context.currentTime + 0.02);
    return ready;
  }

  startCountdown(startedAt: number, seconds: number): void {
    this.cancelCountdown();
    if (this.disposed || !this.effectsOn) return;
    const context = this.ensureContext();
    if (!context || !this.master || context.state !== 'running' || context.currentTime === 0) return;
    const elapsed = Math.max(0, (performance.now() - startedAt) / 1000);
    const audioStart = context.currentTime - elapsed;
    for (let second = 0; second <= seconds; second++) {
      if (second < elapsed - 0.05) continue;
      const kind = second === seconds ? 'countdownGo' : 'countdownTick';
      this.schedule(kind, context, Math.max(context.currentTime, audioStart + second), this.countdownNotes);
    }
  }

  cancelCountdown(): void {
    stopAll(this.countdownNotes);
  }

  /** Plays a few cues in a row once the theme's recordings are in, so a choice can be heard. */
  preview(kinds: readonly SoundKind[]): void {
    this.cancelPreview();
    if (this.disposed || !this.effectsOn) return;
    const context = this.ensureContext();
    if (!context || !this.master) return;
    const request = this.previewRequest;
    const loads = kinds.flatMap((kind) => {
      const sample = THEME_SAMPLES[this.soundTheme][kind];
      return sample ? [this.loadSample(sample.url)] : [];
    });
    void new Promise<void>((resolve) => {
      const timeout = setTimeout(resolve, PREVIEW_WAIT_MS);
      void Promise.all(loads).then(() => {
        clearTimeout(timeout);
        resolve();
      });
    }).then(() => {
      if (request !== this.previewRequest || this.disposed || this.context !== context || !this.effectsOn) return;
      kinds.forEach((kind, index) => {
        this.schedule(kind, context, context.currentTime + index * PREVIEW_GAP_SECONDS, this.previewNotes);
      });
    });
  }

  private cancelPreview(): void {
    this.previewRequest++;
    stopAll(this.previewNotes);
  }

  play(kind: SoundKind): void {
    if (this.disposed || !this.effectsOn || this.muted.has(kind)) return;

    const context = this.ensureContext();
    if (!context || !this.master) return;
    if ((kind === 'countdownTick' || kind === 'countdownGo') && context.state !== 'running') return;

    const sample = this.sampleFor(kind);
    if (sample) {
      // Retriggering cuts the previous one: holds come in bursts, and they would pile up.
      this.playing.get(kind)?.stop();
      const source = this.startSample(context, sample, context.currentTime, () => {
        if (this.playing.get(kind) === source) this.playing.delete(kind);
      });
      this.playing.set(kind, source);
      return;
    }

    this.playVoice(kind, context, context.currentTime);
  }

  /** Recorded where the theme has a decoded recording, synthesised where it does not. */
  private sampleFor(kind: SoundKind): { buffer: AudioBuffer; gain: number } | null {
    const entry = THEME_SAMPLES[this.soundTheme][kind];
    const buffer = entry ? this.samples.get(entry.url) : undefined;
    return entry && buffer ? { buffer, gain: entry.gain } : null;
  }

  private startSample(
    context: AudioContext, sample: { buffer: AudioBuffer; gain: number }, at: number, ended: () => void,
  ): AudioBufferSourceNode {
    const source = context.createBufferSource();
    const level = context.createGain();
    source.buffer = sample.buffer;
    level.gain.value = sample.gain;
    source.connect(level).connect(this.master!);
    source.onended = () => {
      ended();
      source.disconnect();
      level.disconnect();
    };
    source.start(at, sampleStarts.get(sample.buffer) ?? 0);
    return source;
  }

  private schedule(kind: SoundKind, context: AudioContext, at: number, track: Set<AudioScheduledSourceNode>): void {
    if (this.muted.has(kind)) return;
    const sample = this.sampleFor(kind);
    if (!sample) {
      this.playVoice(kind, context, at, track);
      return;
    }
    const source = this.startSample(context, sample, at, () => track.delete(source));
    track.add(source);
  }

  private playVoice(
    kind: SoundKind, context: AudioContext, at: number, track?: Set<AudioScheduledSourceNode>, level = 1, pitch = 1,
  ): OscillatorNode[] {
    const oscillators: OscillatorNode[] = [];
    for (const note of VOICES[kind]) {
      const start = at + (note.at ?? 0);
      const oscillator = context.createOscillator();
      const envelope = context.createGain();
      oscillator.type = note.type;
      oscillator.frequency.setValueAtTime(note.from * pitch, start);
      oscillator.frequency.exponentialRampToValueAtTime(
        Math.max(note.to * pitch, 1),
        start + note.seconds,
      );

      envelope.gain.setValueAtTime(note.gain * level, start);
      envelope.gain.exponentialRampToValueAtTime(0.0001, start + note.seconds);

      oscillator.connect(envelope).connect(this.master!);
      oscillator.onended = () => {
        track?.delete(oscillator);
        oscillator.disconnect();
        envelope.disconnect();
      };
      oscillator.start(start);
      oscillator.stop(start + note.seconds);
      oscillators.push(oscillator);
      track?.add(oscillator);
    }
    return oscillators;
  }

  startMusic(): void {
    if (this.disposed || !this.musicOn || this.musicSuspended || this.musicSource) return;
    const context = this.ensureContext();
    if (!context) return;

    const request = ++this.musicRequest;
    void loadMusicTrack(MUSIC_URLS[this.musicVersion], context).then((buffer) => {
      if (!buffer || request !== this.musicRequest || this.disposed || this.context !== context) return;
      if (!this.musicOn || this.musicSuspended || this.musicSource) return;
      this.playMusic(context, buffer);
    });
  }

  private playMusic(context: AudioContext, buffer: AudioBuffer): void {
    if (!this.musicLevel) {
      this.musicLevel = context.createGain();
      this.musicLevel.connect(context.destination);
    }
    this.musicLevel.gain.value = this.musicVolume;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.connect(this.musicLevel);
    const offset = buffer.duration > 0 ? this.musicOffset % buffer.duration : 0;
    source.start(0, offset);
    this.musicSource = source;
    this.musicStartedAt = context.currentTime - offset;
  }

  /** Beats per minute of the danger heartbeat, 0 to stop; `intensity` (0..1) sets its loudness. */
  setHeartbeat(bpm: number, intensity: number): void {
    this.setPulse(this.heartbeat, bpm, intensity, 1);
  }

  /** Beats per minute of the streak build-up, 0 to stop; `intensity` (0..1) raises its loudness and pitch. */
  setBuildUp(bpm: number, intensity: number): void {
    this.setPulse(this.buildUp, bpm, intensity, 1 + BUILD_UP_PITCH_RISE * clamp01(intensity));
  }

  private setPulse(pulse: Pulse, bpm: number, intensity: number, pitch: number): void {
    if (this.disposed) return;
    pulse.bpm = bpm;
    pulse.gain = PULSE_MIN_GAIN + (1 - PULSE_MIN_GAIN) * clamp01(intensity);
    pulse.pitch = pitch;
    this.syncPulse(pulse);
  }

  private syncPulses(): void {
    this.syncPulse(this.heartbeat);
    this.syncPulse(this.buildUp);
  }

  private syncPulse(pulse: Pulse): void {
    const active = !this.disposed && this.effectsOn && !this.musicSuspended && pulse.bpm > 0 && !this.muted.has(pulse.kind);
    if (!active) {
      if (pulse.timer !== null) clearInterval(pulse.timer);
      pulse.timer = null;
      // Beats are queued up to the lookahead ahead; stopping must silence those too.
      stopAll(pulse.notes);
      pulse.next = 0;
      return;
    }
    if (pulse.timer !== null) return;
    if (!this.ensureContext() || !this.master) return;
    pulse.timer = setInterval(() => this.pump(pulse), PULSE_MS);
    this.pump(pulse);
  }

  /** Schedules beats a little ahead on the audio clock, so timer jitter never reaches the rhythm. */
  private pump(pulse: Pulse): void {
    const context = this.context;
    if (!context || !this.master || context.state !== 'running' || pulse.bpm <= 0) return;
    if (pulse.next < context.currentTime) pulse.next = context.currentTime + 0.03;
    while (pulse.next < context.currentTime + PULSE_LOOKAHEAD_SECONDS) {
      this.playVoice(pulse.kind, context, pulse.next, pulse.notes, pulse.gain, pulse.pitch);
      pulse.next += 60 / pulse.bpm;
    }
  }

  /** Stops the track, remembering its place unless it should start over next time. */
  private haltMusic(rewind: boolean): void {
    this.musicRequest++;
    const source = this.musicSource;
    const duration = source?.buffer?.duration ?? 0;
    if (rewind) this.musicOffset = 0;
    else if (source && this.context && duration > 0) {
      this.musicOffset = (this.context.currentTime - this.musicStartedAt) % duration;
    }
    if (!source) return;
    this.musicSource = null;
    source.stop();
    source.disconnect();
  }

  stopMusic(): void {
    this.haltMusic(true);
  }

  /** Silences the track where it stands, so resuming carries on rather than starting over. */
  setMusicSuspended(suspended: boolean): void {
    if (this.disposed || this.musicSuspended === suspended) return;
    this.musicSuspended = suspended;

    if (suspended) this.haltMusic(false);
    else this.startMusic();
    this.syncPulses();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.syncPulses();
    this.cancelCountdown();
    this.cancelPreview();
    this.warmup?.finish();
    this.sampleRequests.abort();
    this.stopMusic();
    this.musicLevel?.disconnect();
    this.musicLevel = null;
    for (const source of this.playing.values()) source.stop();
    this.playing.clear();
    this.samples.clear();
    this.loading.clear();
    this.context?.removeEventListener('statechange', this.onAudioStateChange);
    void this.context?.close().catch(() => undefined);
    this.context = null;
    this.master = null;
  }

  /**
   * Decoded once and held, so a sound fires with no fetch in the way. Any failure leaves the
   * synthesised voice in place rather than silence.
   */
  private loadSample(url: string): Promise<void> {
    if (this.samples.has(url)) return Promise.resolve();
    const pending = this.loading.get(url);
    if (pending) return pending;
    const decoded = decodedSamples.get(url);
    if (decoded) {
      this.samples.set(url, decoded);
      return Promise.resolve();
    }
    if (typeof fetch === 'undefined') return Promise.resolve();

    const context = this.ensureContext();
    if (!context) return Promise.resolve();

    const request = fetch(url, { signal: this.sampleRequests.signal })
      .then((response) => response.arrayBuffer())
      .then((bytes) => this.disposed ? null : context.decodeAudioData(bytes))
      .then((buffer) => {
        if (this.disposed || !buffer) return;
        sampleStarts.set(buffer, leadingSilence(buffer));
        this.samples.set(url, buffer);
        decodedSamples.set(url, buffer);
      })
      .catch(() => undefined)
      .finally(() => {
        this.loading.delete(url);
      });
    this.loading.set(url, request);
    return request;
  }

  private onAudioStateChange = (): void => {
    if (this.context?.state !== 'running') this.cancelCountdown();
  };

  private ensureContext(): AudioContext | null {
    if (this.context) {
      if (this.context.state === 'suspended') void this.context.resume().catch(() => undefined);
      return this.context;
    }

    const Ctor = typeof window === 'undefined' ? undefined : window.AudioContext;
    if (!Ctor) return null;

    try {
      this.context = new Ctor();
      this.master = this.context.createGain();
      this.master.gain.value = this.soundVolume;
      this.master.connect(this.context.destination);
      this.context.addEventListener('statechange', this.onAudioStateChange);
      if (this.context.state === 'suspended') void this.context.resume().catch(() => undefined);
    } catch {
      return null;
    }

    return this.context;
  }
}
