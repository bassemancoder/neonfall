import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameEvent } from '@neonfall/core/engine/events';
import { AudioEngine, forgetMusicTrack, soundFor, type AudioSettings } from './AudioEngine';

function clear(rows: number, perfectClear = false): GameEvent {
  return {
    kind: 'lineClear',
    playerId: 'p1',
    rows: Array.from({ length: rows }, (_, i) => i),
    tSpin: 'none',
    backToBack: false,
    combo: 0,
    perfectClear,
  };
}

describe('choosing a sound for an event', () => {
  it('marks every piece landing', () => {
    expect(soundFor({ kind: 'lock', playerId: 'p1', cells: [] })).toBe('lock');
  });

  it('marks a piece going into hold', () => {
    expect(soundFor({ kind: 'hold', playerId: 'p1', piece: 'T' })).toBe('hold');
  });

  it('separates an ordinary clear from a big one', () => {
    expect(soundFor(clear(1))).toBe('clear');
    expect(soundFor(clear(3))).toBe('clear');
    expect(soundFor(clear(4))).toBe('fourLineClear');
  });

  it('treats a perfect clear as the big one, whatever its size', () => {
    expect(soundFor(clear(1, true))).toBe('fourLineClear');
  });

  it('marks the milestones', () => {
    expect(soundFor({ kind: 'levelUp', playerId: 'p1', level: 3 })).toBe('levelUp');
    expect(soundFor({ kind: 'gameOver', playerId: 'p1', reason: 'blockOut' })).toBe('gameOver');
  });

  it('separates the halfway call of a race from the final stretch', () => {
    expect(soundFor({ kind: 'milestone', playerId: null, milestone: 'half', progress: 0.5 })).toBe(
      'milestoneHalf',
    );
    expect(
      soundFor({ kind: 'milestone', playerId: null, milestone: 'final', progress: 0.75 }),
    ).toBe('milestoneFinal');
  });

  it.each(['laser', 'splash'] as const)('sounds both phases of a Cosmic %s, including an empty impact', (kind) => {
    const shot = {
      id: 1, kind, cells: [{ x: 4, y: 12 }], fromLeft: true, warningTick: 900, impactTick: 945,
    };
    expect(soundFor({ kind: 'cosmicWarning', playerId: null, shot })).toBe('cosmicWarning');
    expect(soundFor({ kind: 'cosmicImpact', playerId: null, shot, cells: shot.cells })).toBe('cosmicImpact');
    expect(soundFor({ kind: 'cosmicImpact', playerId: null, shot, cells: [] })).toBe('cosmicImpact');
  });

  it('stays quiet for the events that happen constantly', () => {
    expect(soundFor({ kind: 'move', playerId: 'p1' })).toBeNull();
    expect(soundFor({ kind: 'rotate', playerId: 'p1', kicked: false })).toBeNull();
    expect(soundFor({ kind: 'softDrop', playerId: 'p1', cells: 1 })).toBeNull();
    expect(soundFor({ kind: 'spawn', playerId: 'p1', piece: 'T' })).toBeNull();
  });
});

/** Enough of the Web Audio graph to see what a voice schedules, without a sound card. */
class FakeParam {
  readonly set: [number, number][] = [];
  readonly ramps: [number, number][] = [];
  value = 0;

  setValueAtTime(value: number, at: number): void {
    this.set.push([value, at]);
  }

  exponentialRampToValueAtTime(value: number, at: number): void {
    this.ramps.push([value, at]);
  }
}

class FakeOscillator {
  type = '';
  readonly frequency = new FakeParam();
  started: number | null = null;
  stopped: number | null = null;
  onended: (() => void) | null = null;
  readonly disconnect = vi.fn();

  connect<T>(node: T): T {
    return node;
  }

  start(at = 0): void {
    this.started = at;
  }

  stop(at = 0): void {
    this.stopped = at;
  }
}

class FakeGain {
  readonly gain = new FakeParam();
  readonly disconnect = vi.fn();
  connected: unknown = null;

  connect<T>(node: T): T {
    this.connected = node;
    return node;
  }
}

class FakeBuffer {
  readonly duration: number;
  readonly url: string;
  readonly sampleRate = 1000;
  readonly data: Float32Array;

  constructor(url: string, duration: number, data = new Float32Array(0)) {
    this.url = url;
    this.duration = duration;
    this.data = data;
  }

  getChannelData(): Float32Array {
    return this.data;
  }
}

class FakeSource {
  buffer: FakeBuffer | null = null;
  loop = false;
  output: unknown = null;
  started: { at: number; offset: number } | null = null;
  stopped = false;
  readonly disconnect = vi.fn();

  connect<T>(node: T): T {
    this.output = node;
    return node;
  }

  start(at = 0, offset = 0): void {
    this.started = { at, offset };
  }

  stop(): void {
    this.stopped = true;
  }
}

class FakeContext extends EventTarget {
  static made: FakeContext[] = [];
  readonly oscillators: FakeOscillator[] = [];
  readonly gains: FakeGain[] = [];
  readonly sources: FakeSource[] = [];
  currentTime = 5;
  state: AudioContextState = 'running';
  readonly destination = {};
  readonly resume = vi.fn(() => Promise.resolve());
  readonly close = vi.fn(() => Promise.resolve());
  readonly decodeAudioData = vi.fn((_bytes: ArrayBuffer): Promise<unknown> => Promise.reject(new Error('No sample decoder in this test')));

  constructor() {
    super();
    FakeContext.made.push(this);
  }

  createOscillator(): FakeOscillator {
    const oscillator = new FakeOscillator();
    this.oscillators.push(oscillator);
    return oscillator;
  }

  createGain(): FakeGain {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }

  createBufferSource(): FakeSource {
    const source = new FakeSource();
    this.sources.push(source);
    return source;
  }
}

describe('music while a match is interrupted', () => {
  const host = globalThis as { window?: unknown; fetch?: unknown; Audio?: unknown };
  const original = host.fetch;
  let engine: AudioEngine;
  let fetch: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;

  /** Effects are off so only the music graph is built. */
  const playing: AudioSettings = {
    effects: false, music: true, musicVersion: 'oriental', soundTheme: 'classic', soundVolume: 0.5, musicVolume: 0.5,
  };
  const alternatives = [
    { musicVersion: 'original', src: '/music/theme-original.mp3' },
    { musicVersion: 'country', src: '/music/theme-country-western.mp3' },
  ] as const;
  const TRACK_SECONDS = 100;

  const context = () => FakeContext.made.at(-1)!;
  const sources = () => context().sources;
  const playingSources = () => sources().filter((source) => source.started && !source.stopped);
  const requested = () => fetch.mock.calls.map(([url]) => url);
  /** Lets the download and decode settle; reading a Response body takes more than microtasks. */
  const settle = async () => { for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setTimeout(resolve, 0)); };

  function fakeContextClass() {
    return class extends FakeContext {
      override readonly decodeAudioData = vi.fn((bytes: ArrayBuffer): Promise<unknown> =>
        Promise.resolve(new FakeBuffer(new TextDecoder().decode(bytes), TRACK_SECONDS)));
    };
  }

  beforeEach(async () => {
    forgetMusicTrack();
    FakeContext.made = [];
    host.window = { AudioContext: fakeContextClass() };
    // An element would raise the mobile media notification, so none may ever be made.
    host.Audio = vi.fn(() => { throw new Error('music must not use an audio element'); });
    fetch = vi.fn((url: string, _init?: RequestInit) => Promise.resolve(new Response(url)));
    host.fetch = fetch;
    engine = new AudioEngine();
    engine.configure(playing);
    await settle();
  });

  afterEach(() => {
    engine.dispose();
    forgetMusicTrack();
    delete host.window;
    delete host.Audio;
    host.fetch = original;
  });

  it('decodes and loops the track through its own level once music is switched on', () => {
    expect(requested()).toEqual(['/music/theme.mp3']);
    expect(playingSources()).toHaveLength(1);
    const [source] = playingSources();
    expect(source!.loop).toBe(true);
    expect(source!.buffer!.url).toBe('/music/theme.mp3');
    expect(source!.started).toEqual({ at: 0, offset: 0 });
    const level = source!.output as FakeGain;
    expect(level.gain.value).toBe(0.5);
    expect(level.connected).toBe(context().destination);
  });

  it.each(alternatives)('stops the old version and starts $musicVersion at the chosen volume', async ({ musicVersion, src }) => {
    context().currentTime = 47;
    engine.configure({ ...playing, musicVersion, musicVolume: 0.3 });
    await settle();

    expect(sources()[0]!.stopped).toBe(true);
    expect(playingSources()).toHaveLength(1);
    expect(playingSources()[0]!.buffer!.url).toBe(src);
    expect(playingSources()[0]!.started).toEqual({ at: 0, offset: 0 });
    expect((playingSources()[0]!.output as FakeGain).gain.value).toBe(0.3);
    engine.configure(playing);
    await settle();
    expect(playingSources().map((source) => source.buffer!.url)).toEqual(['/music/theme.mp3']);
    expect(requested()).toEqual(['/music/theme.mp3', src, '/music/theme.mp3']);
  });

  it('does not restart the selected version when adjusting its volume', async () => {
    engine.configure({ ...playing, musicVolume: 0.3 });
    await settle();
    expect(sources()).toHaveLength(1);
    expect(playingSources()).toHaveLength(1);
    expect((sources()[0]!.output as FakeGain).gain.value).toBe(0.3);
  });

  it.each(alternatives)('does not load $musicVersion while music is off', async ({ musicVersion, src }) => {
    engine.configure({ ...playing, music: false });
    engine.configure({ ...playing, music: false, musicVersion });
    await settle();
    expect(playingSources()).toHaveLength(0);
    expect(requested()).toEqual(['/music/theme.mp3']);
    engine.configure({ ...playing, musicVersion });
    await settle();
    expect(requested()).toEqual(['/music/theme.mp3', src]);
    expect(playingSources()[0]!.buffer!.url).toBe(src);
  });

  it.each(alternatives)('defers $musicVersion until a suspended match resumes', async ({ musicVersion, src }) => {
    engine.setMusicSuspended(true);
    engine.configure({ ...playing, musicVersion });
    await settle();
    expect(playingSources()).toHaveLength(0);
    expect(requested()).toEqual(['/music/theme.mp3']);
    engine.setMusicSuspended(false);
    await settle();
    expect(playingSources()[0]!.buffer!.url).toBe(src);
    expect(playingSources()[0]!.started).toEqual({ at: 0, offset: 0 });
  });

  it('falls silent when suspended', () => {
    engine.setMusicSuspended(true);
    expect(sources()[0]!.stopped).toBe(true);
    expect(sources()[0]!.disconnect).toHaveBeenCalledOnce();
  });

  it('carries on from where it left off, across the loop point, rather than starting over', async () => {
    context().currentTime = 5 + TRACK_SECONDS + 42;
    engine.setMusicSuspended(true);
    context().currentTime += 60;
    engine.setMusicSuspended(false);
    await settle();

    expect(playingSources()).toHaveLength(1);
    expect(playingSources()[0]!.started!.offset).toBeCloseTo(42);
    engine.setMusicSuspended(true);
    context().currentTime += 1;
    engine.setMusicSuspended(false);
    await settle();
    expect(playingSources()[0]!.started!.offset).toBeCloseTo(42);
    // The decoded track is reused, never downloaded again for a resume.
    expect(requested()).toEqual(['/music/theme.mp3']);
  });

  it('stays silent when music is switched off and on again while suspended', async () => {
    engine.setMusicSuspended(true);
    engine.configure({ ...playing, music: false });
    engine.configure(playing);
    await settle();

    expect(playingSources()).toHaveLength(0);
  });

  it('rewinds when music is switched off outright, unlike a suspend', async () => {
    context().currentTime = 47;
    engine.configure({ ...playing, music: false });
    engine.configure(playing);
    await settle();

    expect(playingSources()).toHaveLength(1);
    expect(playingSources()[0]!.started!.offset).toBe(0);
  });

  it('ignores a download that finishes after the music was stopped or suspended', async () => {
    engine.dispose();
    forgetMusicTrack();
    let complete!: (response: Response) => void;
    fetch.mockImplementationOnce(() => new Promise<Response>((resolve) => { complete = resolve; }));
    engine = new AudioEngine();
    engine.configure(playing);
    engine.setMusicSuspended(true);
    complete(new Response('/music/theme.mp3'));
    await settle();
    expect(playingSources()).toHaveLength(0);
    engine.setMusicSuspended(false);
    await settle();
    expect(playingSources()).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('shares the decoded track with the next engine and never revives a disposed player', async () => {
    const first = context();
    engine.dispose();
    engine.dispose();
    expect(first.sources[0]!.stopped).toBe(true);
    engine.configure(playing);
    engine.setMusicSuspended(false);
    engine.startMusic();
    await settle();
    expect(first.sources).toHaveLength(1);
    const next = new AudioEngine();
    next.configure(playing);
    await settle();
    expect(requested()).toEqual(['/music/theme.mp3']);
    expect(context()).not.toBe(first);
    expect(playingSources()).toHaveLength(1);
    next.dispose();
  });

  it('forgets the decoded track once music is switched off, and retries a failed download', async () => {
    engine.configure({ ...playing, music: false });
    fetch.mockImplementationOnce(() => Promise.resolve(new Response('missing', { status: 404 })));
    engine.configure(playing);
    await settle();
    expect(playingSources()).toHaveLength(0);
    engine.setMusicSuspended(true);
    engine.setMusicSuspended(false);
    await settle();
    expect(requested()).toEqual(['/music/theme.mp3', '/music/theme.mp3', '/music/theme.mp3']);
    expect(playingSources()).toHaveLength(1);
  });

  it.each(['version', 'off'] as const)('cancels and never decodes a download made obsolete by a %s change', async (change) => {
    engine.dispose();
    forgetMusicTrack();
    const pending: { url: string; init: RequestInit | undefined; complete: (response: Response) => void }[] = [];
    fetch.mockImplementation((url, init) => new Promise<Response>((complete) => { pending.push({ url, init, complete }); }));
    engine = new AudioEngine();
    engine.configure(playing);
    const decoded = () => context().decodeAudioData.mock.calls.map(([bytes]) => new TextDecoder().decode(bytes));
    engine.configure(change === 'version' ? { ...playing, musicVersion: 'country' } : { ...playing, music: false });
    expect(pending[0]!.init?.signal?.aborted).toBe(true);
    for (const request of pending) request.complete(new Response(request.url));
    await settle();
    expect(decoded()).toEqual(change === 'version' ? ['/music/theme-country-western.mp3'] : []);
    expect(playingSources().map((source) => source.buffer!.url))
      .toEqual(change === 'version' ? ['/music/theme-country-western.mp3'] : []);
  });

  it('releases a track left by an earlier engine when a fresh engine is configured Off', async () => {
    engine.dispose();
    const muted = new AudioEngine();
    muted.configure({ ...playing, music: false });
    muted.dispose();
    engine = new AudioEngine();
    engine.configure(playing);
    await settle();
    expect(requested()).toEqual(['/music/theme.mp3', '/music/theme.mp3']);
    expect(playingSources()).toHaveLength(1);
  });
});

describe('sounding an effect', () => {
  const host = globalThis as { window?: unknown; fetch?: unknown };
  const original = host.fetch;
  let engine: AudioEngine;

  function notes(): FakeOscillator[] {
    const context = FakeContext.made[0];
    if (!context) throw new Error('no audio context was ever created');
    return context.oscillators;
  }

  beforeEach(() => {
    FakeContext.made = [];
    host.window = { AudioContext: FakeContext };
    // The recordings are not on disk here, so every kind falls back to its synthesised voice.
    host.fetch = () => Promise.reject(new Error('offline'));
    engine = new AudioEngine();
    engine.configure({ effects: true, music: false, musicVersion: 'oriental', soundTheme: 'classic', soundVolume: 0.5, musicVolume: 0.5 });
  });

  afterEach(() => {
    engine.dispose();
    vi.useRealTimers();
    delete host.window;
    host.fetch = original;
  });

  it('schedules a single note for an ordinary voice', () => {
    engine.play('lock');

    expect(notes()).toHaveLength(1);
    expect(notes()[0]?.type).toBe('square');
    expect(notes()[0]?.started).toBe(5);
  });

  it('cancels already scheduled previews and countdowns once their sounds are switched off', async () => {
    const settings = { effects: true, music: false, musicVersion: 'oriental', soundTheme: 'classic', soundVolume: 0.5, musicVolume: 0.5 } as const;
    engine.preview(['lock', 'fourLineClear']);
    await vi.waitFor(() => expect(notes().length).toBeGreaterThan(1));
    const preview = [...notes()];
    vi.useFakeTimers({ toFake: ['performance'] });
    engine.startCountdown(performance.now(), 3);
    const countdown = notes().slice(preview.length);
    expect(countdown.length).toBeGreaterThan(0);
    engine.configure(settings);
    expect([...preview, ...countdown].every((note) => note.stopped !== 0)).toBe(true);

    engine.configure({ ...settings, mutedSounds: ['countdown'] });
    expect([...preview, ...countdown].every((note) => note.stopped === 0)).toBe(true);
  });

  it('skips sounds switched off one by one, including countdowns and pulses, and plays them again when back on', () => {
    const settings = { effects: true, music: false, musicVersion: 'oriental', soundTheme: 'classic', soundVolume: 0.5, musicVolume: 0.5 } as const;
    engine.configure({ ...settings, mutedSounds: ['drop', 'countdown', 'buildUp'] });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    engine.play('lock');
    engine.startCountdown(performance.now(), 3);
    engine.setBuildUp(120, 0.5);
    expect(notes()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    engine.play('hold');
    expect(notes()).toHaveLength(1);
    engine.configure({ ...settings, mutedSounds: [] });
    expect(vi.getTimerCount()).toBe(1);
    engine.play('lock');
    expect(notes().map((note) => note.type)).toContain('square');
  });

  it.each([
    { kind: 'cosmicWarning', from: 420, to: 1260, seconds: 0.18, gain: 0.14, type: 'triangle' },
    { kind: 'cosmicImpact', from: 1680, to: 90, seconds: 0.24, gain: 0.2, type: 'sawtooth' },
  ] as const)('synthesizes and releases the distinct $kind sweep without downloading a clip', (voice) => {
    const fetch = vi.fn(() => Promise.reject(new Error('unexpected asset request')));
    host.fetch = fetch;
    engine.play(voice.kind);

    const [note] = notes();
    const envelope = FakeContext.made[0]!.gains[1]!;
    expect(notes()).toHaveLength(1);
    expect(note!.type).toBe(voice.type);
    expect(note!.frequency.set).toEqual([[voice.from, 5]]);
    expect(note!.frequency.ramps).toEqual([[voice.to, 5 + voice.seconds]]);
    expect(note!.started).toBe(5);
    expect(note!.stopped).toBeCloseTo(5 + voice.seconds);
    expect(envelope.gain.set).toEqual([[voice.gain, 5]]);
    expect(envelope.gain.ramps).toEqual([[0.0001, 5 + voice.seconds]]);
    expect(fetch).not.toHaveBeenCalled();
    note!.onended!();
    expect(note!.disconnect).toHaveBeenCalledOnce();
    expect(envelope.disconnect).toHaveBeenCalledOnce();
  });

  it.each([0, 0.2, 0.8])('uses the existing sound volume %s for both Cosmic cues', (volume) => {
    engine.configure({ effects: true, music: false, musicVersion: 'oriental', soundTheme: 'classic', soundVolume: volume, musicVolume: 0.5 });
    engine.play('cosmicWarning');
    engine.play('cosmicImpact');
    expect(FakeContext.made[0]!.gains[0]!.gain.value).toBe(volume);
    expect(notes()).toHaveLength(2);
  });

  it('does not sound Cosmic cues while muted or after disposal', () => {
    engine.configure({ effects: false, music: false, musicVersion: 'oriental', soundTheme: 'classic', soundVolume: 0.5, musicVolume: 0.5 });
    engine.play('cosmicWarning');
    engine.play('cosmicImpact');
    expect(notes()).toHaveLength(0);
    engine.configure({ effects: true, music: false, musicVersion: 'oriental', soundTheme: 'classic', soundVolume: 0.5, musicVolume: 0.5 });
    engine.dispose();
    engine.play('cosmicWarning');
    engine.play('cosmicImpact');
    expect(notes()).toHaveLength(0);
    expect(FakeContext.made[0]!.close).toHaveBeenCalledOnce();
  });

  it('keeps Cosmic cues optional when Web Audio is unavailable', () => {
    engine.dispose();
    host.window = {};
    engine = new AudioEngine();
    engine.configure({ effects: true, music: false, musicVersion: 'oriental', soundTheme: 'classic', soundVolume: 0.5, musicVolume: 0.5 });
    engine.play('cosmicWarning');
    engine.play('cosmicImpact');
    expect(FakeContext.made).toHaveLength(1);
    expect(notes()).toHaveLength(0);
  });

  it('does not queue countdown beeps on a suspended audio clock', () => {
    const context = FakeContext.made[0]!;
    const resume = vi.fn(() => new Promise<void>(() => {}));
    Object.assign(context, { state: 'suspended', resume });

    engine.play('countdownTick');
    engine.play('countdownTick');
    engine.play('countdownGo');

    expect(resume).toHaveBeenCalled();
    expect(notes()).toHaveLength(0);

    Object.assign(context, { state: 'running' });
    engine.play('countdownTick');
    expect(notes()).toHaveLength(1);
  });

  it('schedules all countdown cues one second apart without waiting for frames', () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    engine.startCountdown(performance.now(), 3);

    expect(notes().map((note) => note.started)).toEqual([5, 6, 7, 8]);
    expect(notes().map((note) => note.frequency.set[0]?.[0])).toEqual([660, 660, 660, 988]);
  });

  it('keeps the original deadline when a scheduling callback arrives late', () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const startedAt = performance.now();
    vi.advanceTimersByTime(1250);
    engine.startCountdown(startedAt, 3);

    expect(notes().map((note) => note.started)).toEqual([5.75, 6.75]);
    expect(notes().map((note) => note.frequency.set[0]?.[0])).toEqual([660, 988]);
  });

  it('warms a new audio clock silently and shares the pending preparation', async () => {
    const context = FakeContext.made[0]!;
    context.currentTime = 0;
    const ready = engine.prepareCountdown();
    expect(ready).not.toBeNull();
    expect(engine.prepareCountdown()).toBe(ready);
    expect(notes()).toHaveLength(1);
    expect(notes()[0]?.stopped).toBe(0.02);

    context.currentTime = 0.02;
    notes()[0]!.onended!();
    await ready;
    expect(engine.prepareCountdown()).toBeNull();
    expect(notes()[0]?.disconnect).toHaveBeenCalledOnce();
  });

  it('bounds unavailable audio preparation without queuing stale countdown sounds', async () => {
    vi.useFakeTimers();
    const context = FakeContext.made[0]!;
    context.state = 'suspended';
    context.currentTime = 0;
    const ready = engine.prepareCountdown();
    let resolved = false;
    void ready?.then(() => { resolved = true; });
    expect(context.resume).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(999);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await ready;
    expect(resolved).toBe(true);
    expect(notes()[0]?.stopped).toBe(0);

    engine.startCountdown(performance.now(), 3);
    expect(notes()).toHaveLength(1);
  });

  it.each(['cancel', 'mute', 'dispose', 'interrupt'] as const)('stops future countdown cues on %s', (action) => {
    engine.startCountdown(performance.now(), 3);
    expect(notes()).toHaveLength(4);
    if (action === 'cancel') engine.cancelCountdown();
    if (action === 'mute') engine.configure({ effects: false, music: false, musicVersion: 'oriental', soundTheme: 'classic', soundVolume: 0.5, musicVolume: 0.5 });
    if (action === 'dispose') engine.dispose();
    if (action === 'interrupt') {
      const context = FakeContext.made[0]!;
      context.state = 'suspended';
      context.dispatchEvent(new Event('statechange'));
    }
    expect(notes().map((note) => note.stopped)).toEqual([0, 0, 0, 0]);
    expect(notes().every((note) => note.disconnect.mock.calls.length === 1)).toBe(true);
  });

  it('cancels the previous cues before a fresh countdown and finishes warmup on disposal', async () => {
    engine.startCountdown(performance.now(), 3);
    engine.startCountdown(performance.now(), 3);
    expect(notes()).toHaveLength(8);
    expect(notes().slice(0, 4).every((note) => note.stopped === 0)).toBe(true);
    FakeContext.made[0]!.currentTime = 0;
    const ready = engine.prepareCountdown();
    engine.dispose();
    await ready;
    expect(notes().every((note) => note.stopped === 0)).toBe(true);
  });

  it('does not prepare or schedule countdown audio while muted', () => {
    engine.configure({ effects: false, music: false, musicVersion: 'oriental', soundTheme: 'classic', soundVolume: 0.5, musicVolume: 0.5 });
    expect(engine.prepareCountdown()).toBeNull();
    engine.startCountdown(performance.now(), 3);
    expect(notes()).toHaveLength(0);
  });

  it('spreads a milestone phrase out in time rather than stacking it on one instant', () => {
    engine.play('milestoneFinal');

    expect(notes()).toHaveLength(3);
    expect(notes().map((note) => note.started)).toEqual([5, 5.1, 5.2]);
    // Each note decays over its own life, not over the life of the phrase.
    expect(notes()[0]?.stopped).toBeCloseTo(5.07);
    expect(notes()[2]?.stopped).toBeCloseTo(5.38);
  });

  it('gives the halfway call two notes, rising', () => {
    engine.play('milestoneHalf');

    const rising = notes().map((note) => note.frequency.set[0]?.[0]);
    expect(rising).toEqual([784, 1046]);
    expect(notes().every((note) => note.type === 'triangle')).toBe(true);
  });

  it('stays silent when effects are switched off', () => {
    engine.configure({ effects: false, music: false, musicVersion: 'oriental', soundTheme: 'classic', soundVolume: 0.5, musicVolume: 0.5 });
    engine.play('milestoneHalf');

    expect(FakeContext.made).toHaveLength(1);
    expect(notes()).toHaveLength(0);
  });

  it('cancels sample requests and ignores their completion after disposal', async () => {
    engine.dispose();
    let complete!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => { complete = resolve; });
    const fetch = vi.fn((_url: string, _options: RequestInit) => response);
    host.fetch = fetch;
    engine = new AudioEngine();
    const settings: AudioSettings = {
      effects: true, music: false, musicVersion: 'oriental', soundTheme: 'classic', soundVolume: 0.5, musicVolume: 0.5,
    };
    engine.configure(settings);
    const context = FakeContext.made.at(-1)!;
    expect(fetch).toHaveBeenCalledTimes(4);
    engine.dispose();
    engine.dispose();
    expect(fetch.mock.calls.every(([, options]) => options.signal?.aborted)).toBe(true);
    complete(new Response(new Uint8Array([1, 2, 3])));
    await response;
    await Promise.resolve();
    await Promise.resolve();
    expect(context.decodeAudioData).not.toHaveBeenCalled();
    expect(context.close).toHaveBeenCalledOnce();
    engine.configure(settings);
    engine.play('lock');
    expect(context.oscillators).toHaveLength(0);
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});

describe('recorded effects across matches', () => {
  const host = globalThis as { window?: unknown; fetch?: unknown };
  const original = host.fetch;
  const effects: AudioSettings = { effects: true, music: false, musicVersion: 'oriental', soundTheme: 'classic', soundVolume: 0.5, musicVolume: 0.5 };
  const settle = async () => { for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setTimeout(resolve, 0)); };

  afterEach(() => {
    delete host.window;
    host.fetch = original;
    vi.resetModules();
  });

  it('decodes each recording once and plays it in the next match without another request', async () => {
    // A fresh module, so the shared decoded samples start empty and stay out of other tests.
    vi.resetModules();
    const { AudioEngine: FreshEngine } = await import('./AudioEngine');
    FakeContext.made = [];
    host.window = { AudioContext: class extends FakeContext {
      override readonly decodeAudioData = vi.fn((bytes: ArrayBuffer): Promise<unknown> =>
        Promise.resolve(new FakeBuffer(new TextDecoder().decode(bytes), 1)));
    } };
    const fetch = vi.fn((url: string) => Promise.resolve(new Response(url)));
    host.fetch = fetch;

    const first = new FreshEngine();
    first.configure(effects);
    await settle();
    first.dispose();
    expect(fetch.mock.calls.map(([url]) => url).sort()).toEqual(['/sfx/drop.mp3', '/sfx/four-line-clear.mp3', '/sfx/hold.mp3', '/sfx/line-clear.mp3']);

    const next = new FreshEngine();
    next.configure(effects);
    next.play('lock');
    const context = FakeContext.made.at(-1)!;
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(context.decodeAudioData).not.toHaveBeenCalled();
    expect(context.sources.map((source) => source.buffer?.url)).toEqual(['/sfx/drop.mp3']);
    expect(context.oscillators).toHaveLength(0);
    next.dispose();
  });
});

describe('sound themes', () => {
  const host = globalThis as { window?: unknown; fetch?: unknown };
  const original = host.fetch;
  const retro: AudioSettings = { effects: true, music: false, musicVersion: 'oriental', soundTheme: 'retro', soundVolume: 0.5, musicVolume: 0.5 };
  const settle = async () => { for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setTimeout(resolve, 0)); };
  /** Twenty silent samples at 1kHz, as MP3 encoder padding would leave. */
  const padded = () => Float32Array.from({ length: 40 }, (_, index) => (index < 20 ? 0 : 0.5));
  let fetch: ReturnType<typeof vi.fn<(url: string) => Promise<Response>>>;
  let Engine: typeof AudioEngine;
  const context = () => FakeContext.made.at(-1)!;
  const requested = () => fetch.mock.calls.map(([url]) => url).sort();

  beforeEach(async () => {
    // A fresh module keeps decoded samples from other tests out of the theme cache.
    vi.resetModules();
    ({ AudioEngine: Engine } = await import('./AudioEngine'));
    FakeContext.made = [];
    host.window = { AudioContext: class extends FakeContext {
      override readonly decodeAudioData = vi.fn((bytes: ArrayBuffer): Promise<unknown> =>
        Promise.resolve(new FakeBuffer(new TextDecoder().decode(bytes), 0.04, padded())));
    } };
    fetch = vi.fn((url: string) => Promise.resolve(new Response(url)));
    host.fetch = fetch;
  });

  afterEach(() => {
    delete host.window;
    host.fetch = original;
    vi.useRealTimers();
    vi.resetModules();
  });

  it('loads only the chosen theme, and nothing while effects are off', async () => {
    const engine = new Engine();
    engine.configure({ ...retro, effects: false });
    await settle();
    expect(fetch).not.toHaveBeenCalled();

    engine.configure(retro);
    await settle();
    expect(requested()).toHaveLength(15);
    expect(requested().every((url) => url.startsWith('/sfx/retro/'))).toBe(true);

    engine.configure({ ...retro, soundTheme: 'zen' });
    await settle();
    expect(requested().filter((url) => url.startsWith('/sfx/zen/'))).toHaveLength(15);
    engine.dispose();
  });

  it('plays the theme recording past its leading silence, and the classic voice until it decodes', async () => {
    const engine = new Engine();
    engine.configure(retro);
    engine.play('cosmicImpact');
    expect(context().oscillators).toHaveLength(1);
    expect(context().sources).toHaveLength(0);

    await settle();
    engine.play('cosmicImpact');
    expect(context().sources.map((source) => [source.buffer?.url, source.started])).toEqual([
      ['/sfx/retro/cosmic-impact.mp3', { at: 5, offset: 0.02 }],
    ]);
    engine.dispose();
  });

  it('schedules and cancels themed countdown recordings on the audio clock', async () => {
    const engine = new Engine();
    engine.configure(retro);
    await settle();
    vi.useFakeTimers({ toFake: ['performance'] });
    engine.startCountdown(performance.now(), 3);
    expect(context().sources.map((source) => [source.buffer?.url, source.started?.at])).toEqual([
      ['/sfx/retro/countdown-tick.mp3', 5],
      ['/sfx/retro/countdown-tick.mp3', 6],
      ['/sfx/retro/countdown-tick.mp3', 7],
      ['/sfx/retro/countdown-go.mp3', 8],
    ]);
    engine.cancelCountdown();
    expect(context().sources.every((source) => source.stopped && source.disconnect.mock.calls.length === 1)).toBe(true);
    engine.dispose();
  });

  it('previews once the recordings arrive, and a newer preview replaces an older one', async () => {
    const engine = new Engine();
    engine.configure(retro);
    engine.preview(['lock', 'clear', 'fourLineClear']);
    expect(context().sources).toHaveLength(0);
    await settle();
    expect(context().sources.map((source) => [source.buffer?.url, source.started?.at])).toEqual([
      ['/sfx/retro/lock.mp3', 5],
      ['/sfx/retro/clear.mp3', 5.4],
      ['/sfx/retro/four-line-clear.mp3', 5.8],
    ]);

    engine.preview(['lock']);
    expect(context().sources.every((source) => source.stopped)).toBe(true);
    engine.dispose();
  });

  it('previews the classic voices when the recordings never arrive', async () => {
    vi.useFakeTimers();
    fetch.mockImplementation(() => new Promise(() => {}));
    const engine = new Engine();
    engine.configure(retro);
    engine.preview(['lock', 'clear']);
    await vi.advanceTimersByTimeAsync(999);
    expect(context().oscillators).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(context().oscillators.map((note) => note.started)).toEqual([5, 5.4]);
    engine.dispose();
  });

  it('measures leading silence up to a 50ms cap', async () => {
    const { leadingSilence } = await import('./AudioEngine');
    const buffer = (data: Float32Array) => ({ sampleRate: 1000, getChannelData: () => data }) as unknown as AudioBuffer;
    expect(leadingSilence(buffer(padded()))).toBe(0.02);
    expect(leadingSilence(buffer(new Float32Array(200)))).toBe(0.05);
    expect(leadingSilence(buffer(Float32Array.of(0.5)))).toBe(0);
  });
});

describe('danger heartbeat and streak build-up', () => {
  const host = globalThis as { window?: unknown; fetch?: unknown };
  const original = host.fetch;
  const settings: AudioSettings = {
    effects: true, music: false, musicVersion: 'oriental', soundTheme: 'zen', soundVolume: 0.5, musicVolume: 0.5,
  };
  let engine: AudioEngine;

  const context = () => FakeContext.made[0]!;
  /** Each beat is a lub and a dub, each a body plus an overtone. */
  const beatStarts = () => context().oscillators.filter((_, index) => index % 4 === 0).map((note) => note.started);

  beforeEach(() => {
    vi.useFakeTimers();
    FakeContext.made = [];
    host.window = { AudioContext: FakeContext };
    host.fetch = () => new Promise(() => {});
    engine = new AudioEngine();
    engine.configure(settings);
  });

  afterEach(() => {
    engine.dispose();
    vi.useRealTimers();
    delete host.window;
    host.fetch = original;
  });

  it('schedules lub-dub beats ahead on the audio clock at the requested tempo', () => {
    engine.setHeartbeat(120, 0.5);
    expect(beatStarts()).toEqual([5.03]);
    const notes = context().oscillators;
    expect(notes).toHaveLength(4);
    expect(notes.map((note) => note.started)).toEqual([5.03, 5.03, 5.2, 5.2]);

    context().currentTime = 5.4;
    vi.advanceTimersByTime(100);
    expect(beatStarts()).toEqual([5.03, 5.53]);
    context().currentTime = 5.9;
    vi.advanceTimersByTime(100);
    expect(beatStarts()).toEqual([5.03, 5.53, 6.03]);
  });

  it('beats louder as heat rises, within the sound volume', () => {
    engine.setHeartbeat(60, 0);
    const quiet = context().gains[1]!.gain.set[0]![0];
    engine.dispose();
    FakeContext.made = [];
    engine = new AudioEngine();
    engine.configure(settings);
    engine.setHeartbeat(60, 1);
    const loud = context().gains[1]!.gain.set[0]![0];
    expect(loud).toBeGreaterThan(quiet);
    expect(context().gains[0]!.gain.value).toBe(0.5);
  });

  it('follows tempo changes from the next beat and stops at zero', () => {
    engine.setHeartbeat(60, 0.5);
    engine.setHeartbeat(170, 1);
    context().currentTime = 5.8;
    vi.advanceTimersByTime(100);
    context().currentTime = 6.2;
    vi.advanceTimersByTime(100);
    const starts = beatStarts();
    expect(starts[1]).toBeCloseTo(6.03);
    expect(starts[2]).toBeCloseTo(6.03 + 60 / 170);

    engine.setHeartbeat(0, 0);
    const count = context().oscillators.length;
    context().currentTime = 9;
    vi.advanceTimersByTime(1000);
    expect(context().oscillators).toHaveLength(count);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stays silent while paused or with effects off, and stops on dispose', () => {
    engine.setMusicSuspended(true);
    engine.setHeartbeat(120, 1);
    expect(context().oscillators).toHaveLength(0);
    engine.setMusicSuspended(false);
    expect(beatStarts()).toEqual([5.03]);

    engine.setMusicSuspended(true);
    expect(context().oscillators.every((note) => note.stopped !== null)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    engine.setMusicSuspended(false);

    engine.configure({ ...settings, effects: false });
    const count = context().oscillators.length;
    context().currentTime = 9;
    vi.advanceTimersByTime(1000);
    expect(context().oscillators).toHaveLength(count);

    engine.configure(settings);
    expect(vi.getTimerCount()).toBe(1);
    engine.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('runs the build-up pulse beside the heartbeat, its pitch climbing with heat', () => {
    engine.setBuildUp(120, 0);
    expect(context().oscillators.map((note) => note.frequency.set[0]![0])).toEqual([660, 1320]);
    expect(context().oscillators.map((note) => note.started)).toEqual([5.03, 5.12]);
    engine.setHeartbeat(120, 1);
    expect(vi.getTimerCount()).toBe(2);

    engine.setBuildUp(0, 0);
    expect(vi.getTimerCount()).toBe(1);
    engine.setBuildUp(170, 1);
    context().currentTime = 6;
    vi.advanceTimersByTime(100);
    const hot = context().oscillators.filter((note) => note.started! >= 6).map((note) => note.frequency.set[0]![0]);
    expect(hot).toContain(990);
    engine.setMusicSuspended(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['sound effects are switched off', (engine: AudioEngine) => engine.configure({ ...settings, effects: false })],
    ['the streak cools to zero', (engine: AudioEngine) => engine.setHeartbeat(0, 0)],
  ])('cancels already queued beats when %s', (_, stop) => {
    engine.setHeartbeat(120, 1);
    const queued = context().oscillators;
    expect(queued.length).toBeGreaterThan(0);
    expect(queued.every((note) => note.stopped !== null && note.stopped > note.started!)).toBe(true);
    const scheduledStops = queued.map((note) => note.stopped);
    stop(engine);
    // FakeOscillator.stop() with no argument records 0: an immediate stop, before the queued start.
    expect(queued.map((note) => note.stopped)).not.toEqual(scheduledStops);
    expect(queued.every((note) => note.stopped === 0)).toBe(true);
    expect(queued.every((note) => note.disconnect.mock.calls.length === 1)).toBe(true);
  });
});
