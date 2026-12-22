import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HISTORY_LIMIT, loadBest, loadHistory, loadNetworkPreference, loadNickname, loadPlayerId, loadSettings, recordResult, recordRun, resetLocalStats, saveNetworkPreference, saveNickname, saveSettings } from './persistence';
import { DEFAULT_INPUT_SETTINGS, gameConfigFrom } from '@/input/settings';
import { bindingsFromSettings } from '@/input/bindings';
import { GAME_MODE_IDS } from '@neonfall/core/engine/modes';
import { loadChillStats, recordChillResult } from './persistence';
import { CHILL_CATEGORIES, type ChillRecord } from './chill/chillStats';
import { loadLanguage, saveLanguage } from './persistence';
import { forgetLearnedEffects, loadLearnedEffects, recordEffectReport } from './persistence';
import { LANGUAGES } from '@/i18n/languages';

function run(score: number) {
  return { score, lines: 10, elapsedTicks: 600, piecesPlaced: 40, at: score };
}

describe('language preference', () => {
  beforeEach(() => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(LANGUAGES)('saves %s without changing older bindings, records or identity', (language) => {
    const original = {
      settingsVersion: 1, settings: { ...DEFAULT_INPUT_SETTINGS, dasTicks: 19 },
      bests: { marathon: run(200) }, history: { marathon: [run(200)] },
      nickname: 'Player', playerId: 'test-private-device', networkMode: 'offline',
      futurePreference: { keep: true },
    };
    localStorage.setItem('neonfall.v1', JSON.stringify(original));
    saveLanguage(language);
    expect(loadLanguage()).toBe(language);
    expect(JSON.parse(localStorage.getItem('neonfall.v1')!)).toEqual({ ...original, language });
  });

  it('defaults missing and invalid language values to English', () => {
    expect(loadLanguage()).toBe('en');
    for (const language of [undefined, null, 'de', 'FR', {}, 1]) {
      localStorage.setItem('neonfall.v1', JSON.stringify({ language }));
      expect(loadLanguage()).toBe('en');
    }
  });

  it.each([4, 5])('extends saved %i-seat controls without resetting bindings or sharing unbound defaults', (savedSeats) => {
    const settings = structuredClone(DEFAULT_INPUT_SETTINGS);
    settings.playerBindings = settings.playerBindings.slice(0, savedSeats);
    settings.playerBindings[1].tap = { KeyB: 'hardDrop' };
    if (savedSeats === 5) settings.playerBindings[4].tap.KeyV = 'hardDrop';
    settings.padBindings = settings.padBindings.slice(0, savedSeats);
    settings.padForSeat = [3, 2, 1, 0, 4].slice(0, savedSeats);
    const saved = { settingsVersion: 2, settings, bests: { marathon: run(200) }, nickname: 'Anon-10101', playerId: 'device' };
    localStorage.setItem('neonfall.v1', JSON.stringify(saved));
    const loaded = loadSettings();
    expect(loaded.playerBindings[1].tap).toEqual({ KeyB: 'hardDrop', KeyR: 'tilt' });
    expect(loaded.playerBindings.filter((_, seat) => seat !== 1).slice(0, savedSeats - 1))
      .toEqual(settings.playerBindings.filter((_, seat) => seat !== 1).slice(0, savedSeats - 1));
    expect(loaded.padBindings.slice(0, savedSeats)).toEqual(settings.padBindings);
    expect(loaded.padForSeat).toEqual([3, 2, 1, 0, 4, 5]);
    expect(loaded.playerBindings[5]).toEqual({ held: {}, tap: {}, control: {}, local: {} });
    const sixth = bindingsFromSettings(loaded, 5);
    expect(sixth.tap.Space).toBeUndefined();
    expect(sixth.held.ArrowLeft).toBeUndefined();
    expect(sixth.tap['Pad5:B0']).toBeDefined();
    loaded.playerBindings[5].tap.KeyB = 'hardDrop';
    expect(DEFAULT_INPUT_SETTINGS.playerBindings[5].tap).toEqual({});
    expect(loaded.playerBindings[4].tap).not.toHaveProperty('KeyB');
    saveSettings(loaded);
    expect(loadSettings().playerBindings[5].tap).toEqual({ KeyB: 'hardDrop' });
    expect(loadBest('marathon')).toEqual(run(200));
    expect(loadNickname()).toBe('Anon-10101');
  });

  it('adds Tilt to legacy defaults without stealing custom bindings or removing Hold', () => {
    const settings = structuredClone(DEFAULT_INPUT_SETTINGS);
    settings.playerBindings[0]!.tap.KeyC = 'hold';
    delete settings.playerBindings[1]!.tap.KeyR;
    delete settings.playerBindings[2]!.tap.KeyY;
    delete settings.playerBindings[3]!.tap.Numpad3;
    for (const pad of settings.padBindings) pad.tap.B5 = 'hold';
    localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings }));

    const loaded = loadSettings();
    for (const [seat, code] of ['KeyC', 'KeyR', 'KeyY', 'Numpad3'].entries()) {
      expect(loaded.playerBindings[seat]!.tap[code]).toBe('tilt');
    }
    expect(loaded.playerBindings[0]!.tap.ShiftRight).toBe('hold');
    expect(loaded.padBindings.every((pad) => pad.tap.B5 === 'tilt' && pad.tap.B4 === 'hold')).toBe(true);

    settings.playerBindings[0]!.tap.KeyC = 'hold';
    settings.playerBindings[0]!.tap.ShiftRight = 'hardDrop';
    settings.playerBindings[1]!.tap.KeyR = 'hardDrop';
    settings.playerBindings[2]!.tap.KeyT = 'tilt';
    settings.padBindings[0]!.tap.B5 = 'hardDrop';
    localStorage.setItem('neonfall.v1', JSON.stringify({ settingsVersion: 2, settings }));
    const custom = loadSettings();
    expect(custom.playerBindings[0]!.tap).toMatchObject({ KeyC: 'hold', ShiftRight: 'hardDrop' });
    expect(custom.playerBindings[1]!.tap.KeyR).toBe('hardDrop');
    expect(custom.playerBindings[2]!.tap.KeyT).toBe('tilt');
    expect(custom.playerBindings[2]!.tap.KeyY).toBeUndefined();
    expect(custom.padBindings[0]!.tap.B5).toBe('hardDrop');
  });

  it('retains the language through settings, records and stats resets', () => {
    saveLanguage('ja');
    saveSettings({ ...DEFAULT_INPUT_SETTINGS, music: false });
    recordResult('marathon', run(100));
    recordRun('marathon', run(100));
    resetLocalStats();
    expect(loadLanguage()).toBe('ja');
    expect(loadSettings().music).toBe(false);
  });

  it('does not overwrite malformed saved data or block play on storage failure', () => {
    localStorage.setItem('neonfall.v1', '{broken');
    saveLanguage('fr');
    expect(localStorage.getItem('neonfall.v1')).toBe('{broken');
    expect(loadLanguage()).toBe('en');
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(() => saveLanguage('ru')).not.toThrow();
    expect(loadLanguage()).toBe('en');
  });
});

describe('resetting local stats', () => {
  beforeEach(() => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('clears every mode while preserving settings, identity and unrelated data exactly', () => {
    const saved = {
      networkMode: 'online', nickname: 'Anon-10102', playerId: 'local-stats-test-device',
      settingsVersion: 1, settings: { ...DEFAULT_INPUT_SETTINGS, tapRotation: 'ccw', softDropMultiplier: 35 },
      bests: { marathon: run(100), sprint: run(200), ultra: run(300), blitz: run(400), cosmic: run(500) },
      history: { marathon: [run(100)], sprint: [run(200)], ultra: [run(300)], blitz: [run(400)], cosmic: [run(500)] },
      futurePreference: { keep: true },
    };
    localStorage.setItem('neonfall.v1', JSON.stringify(saved));
    localStorage.setItem('unrelated-app', 'keep');

    resetLocalStats();

    expect(JSON.parse(localStorage.getItem('neonfall.v1')!)).toEqual({ ...saved, bests: {}, history: {} });
    expect(localStorage.getItem('unrelated-app')).toBe('keep');
    for (const mode of GAME_MODE_IDS) {
      expect(loadBest(mode)).toBeNull();
      expect(loadHistory(mode)).toEqual([]);
    }
    resetLocalStats();
    expect(JSON.parse(localStorage.getItem('neonfall.v1')!)).toEqual({ ...saved, bests: {}, history: {} });
  });

  it('does not create saved data when there is nothing to reset', () => {
    const write = vi.spyOn(localStorage, 'setItem');
    resetLocalStats();
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['{broken', 'null', '[]', '"invalid"'])('refuses unreadable saved data instead of replacing it: %s', (raw) => {
    localStorage.setItem('neonfall.v1', raw);
    const write = vi.spyOn(localStorage, 'setItem');
    expect(() => resetLocalStats()).toThrow();
    expect(write).not.toHaveBeenCalled();
    expect(localStorage.getItem('neonfall.v1')).toBe(raw);
  });

  it('surfaces read failures without attempting to overwrite saved data', () => {
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('Read blocked'); });
    const write = vi.spyOn(localStorage, 'setItem');
    expect(() => resetLocalStats()).toThrow('Read blocked');
    expect(write).not.toHaveBeenCalled();
  });

  it('surfaces write failures and keeps the original stats', () => {
    const raw = JSON.stringify({ bests: { marathon: run(100) }, playerId: 'local-stats-test-device' });
    localStorage.setItem('neonfall.v1', raw);
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Write blocked'); });
    expect(() => resetLocalStats()).toThrow('Write blocked');
    expect(localStorage.getItem('neonfall.v1')).toBe(raw);
  });

  it('allows new records and history to accumulate after resetting', () => {
    recordResult('marathon', run(100));
    recordRun('marathon', run(100));
    resetLocalStats();
    recordResult('marathon', run(10));
    recordRun('marathon', run(10));
    expect(loadBest('marathon')?.score).toBe(10);
    expect(loadHistory('marathon')).toEqual([run(10)]);
  });
});

describe('run history', () => {
  beforeEach(() => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('adds Architect bests and bounded history without resetting existing records or preferences', () => {
    recordResult('marathon', run(900));
    recordRun('marathon', run(900));
    const before = JSON.parse(localStorage.getItem('neonfall.v1')!);
    before.settings.rotationMode = 'stable';
    before.nickname = 'Anon-04217';
    before.playerId = 'private-device-id';
    before.language = 'fr';
    localStorage.setItem('neonfall.v1', JSON.stringify(before));
    expect(loadBest('architect')).toBeNull();
    expect(loadHistory('architect')).toEqual([]);
    recordResult('architect', run(1000));
    recordResult('architect', run(500));
    for (let index = 0; index < HISTORY_LIMIT + 2; index++) recordRun('architect', run(index));
    expect(loadBest('architect')?.score).toBe(1000);
    expect(loadHistory('architect')).toHaveLength(HISTORY_LIMIT);
    const after = JSON.parse(localStorage.getItem('neonfall.v1')!);
    expect(after).toEqual({ ...before,
      bests: { ...before.bests, architect: run(1000) },
      history: { ...before.history, architect: loadHistory('architect') },
    });
    expect(after.settingsVersion).toBe(2);
  });

  const chillRun = (overrides: Partial<ChillRecord> = {}): ChillRecord => ({
    id: 'local:attempt', category: 'solo', level: 1, score: 100, lines: 10, piecesPlaced: 40,
    elapsedTicks: 600, matchTicks: 700, at: 123, source: 'local', playerCount: 1, botCount: 0, seat: 0, team: null,
    ...overrides,
  });

  it('keeps planar and projected ordinary and Chill records separate', () => {
    recordResult('marathon', run(100));
    recordRun('marathon', run(100));
    recordResult('marathon', run(300), 'projected3d');
    recordRun('marathon', run(300), 'projected3d');
    expect(loadBest('marathon')?.score).toBe(100);
    expect(loadHistory('marathon').map((entry) => entry.score)).toEqual([100]);
    expect(loadBest('marathon', 'projected3d')?.score).toBe(300);
    expect(loadHistory('marathon', 'projected3d').map((entry) => entry.score)).toEqual([300]);

    recordChillResult(chillRun({ id: 'local:planar', score: 120, blockGeometry: 'planar' }));
    recordChillResult(chillRun({ id: 'local:projected', score: 240, blockGeometry: 'projected3d' }));
    const chill = loadChillStats();
    expect(chill.bests.solo?.id).toBe('local:planar');
    expect(chill.geometryBests?.solo?.id).toBe('local:projected');

    resetLocalStats();
    expect(loadBest('marathon')).toBeNull();
    expect(loadBest('marathon', 'projected3d')).toBeNull();
    expect(loadChillStats()).toEqual({ bests: {}, history: {} });
  });

  it('pools Chill levels and transports, saves once, and leaves ordinary data unchanged', () => {
    recordResult('marathon', run(900));
    recordRun('marathon', run(900));
    const before = JSON.parse(localStorage.getItem('neonfall.v1')!);
    localStorage.setItem('neonfall.v1', JSON.stringify({ ...before, futurePreference: 'keep' }));
    const first = chillRun();
    expect(recordChillResult(first)?.isRecord).toBe(true);
    const write = vi.spyOn(localStorage, 'setItem');
    expect(recordChillResult(first)?.isRecord).toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(recordChillResult(chillRun({ id: 'online:round:p1', source: 'online', level: 20, score: 200 }))?.isRecord).toBe(true);
    expect(recordChillResult(chillRun({ id: 'local:third', level: 5, score: 200 }))?.isRecord).toBe(false);
    const saved = JSON.parse(localStorage.getItem('neonfall.v1')!);
    expect(saved).toMatchObject({ ...before, futurePreference: 'keep' });
    expect(loadChillStats().bests.solo?.id).toBe('online:round:p1');
    expect(loadChillStats().history.solo?.map((record) => record.level)).toEqual([5, 20, 1]);
    expect(loadBest('chill')).toBeNull();
    expect(loadHistory('chill')).toEqual([]);
    resetLocalStats();
    expect(loadChillStats()).toEqual({ bests: {}, history: {} });
    expect(JSON.parse(localStorage.getItem('neonfall.v1')!)).toEqual({ ...before, bests: {}, history: {}, futurePreference: 'keep' });
  });

  it('keeps Cosmic best and recent runs separate without resetting preferences or other modes', () => {
    saveSettings({ ...DEFAULT_INPUT_SETTINGS, dasTicks: 19 });
    saveLanguage('ja');
    recordResult('marathon', run(900));
    recordRun('marathon', run(900));
    recordChillResult(chillRun());
    const chill = loadChillStats();
    recordResult('cosmic', run(100));
    recordRun('cosmic', run(100));
    recordResult('cosmic', run(50));
    recordRun('cosmic', run(50));
    expect(loadBest('cosmic')).toEqual(run(100));
    expect(loadHistory('cosmic')).toEqual([run(50), run(100)]);
    expect(loadBest('marathon')).toEqual(run(900));
    expect(loadHistory('marathon')).toEqual([run(900)]);
    expect(loadChillStats()).toEqual(chill);
    expect(loadLanguage()).toBe('ja');
    expect(loadSettings().dasTicks).toBe(19);
  });

  it('bounds all seven Chill histories and keeps best records after history eviction', () => {
    for (const category of CHILL_CATEGORIES) {
      for (let index = 0; index < HISTORY_LIMIT + 5; index++) {
        recordChillResult(chillRun({ category, id: `${category}:${index}`, score: 1000 - index,
          team: category === 'teamWar' ? 'B' : null, playerCount: category === 'solo' ? 1 : 4, botCount: category === 'solo' ? 0 : 2 }));
      }
      expect(loadChillStats().history[category]).toHaveLength(HISTORY_LIMIT);
      expect(loadChillStats().bests[category]?.score).toBe(1000);
    }
  });

  it('validates Chill storage and refuses failed reads or writes without claiming a save', () => {
    const record = chillRun();
    localStorage.setItem('neonfall.v1', JSON.stringify({ chillStats: {
      bests: { solo: { ...record, level: 50 } },
      history: { solo: [record, record, null, { ...record, id: 'other', source: 'cloud' }], unexpected: [record] },
    } }));
    expect(loadChillStats()).toEqual({ bests: {}, history: { solo: [record] } });
    const before = localStorage.getItem('neonfall.v1');
    const read = vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const write = vi.spyOn(localStorage, 'setItem');
    expect(recordChillResult(record)).toBeNull();
    expect(write).not.toHaveBeenCalled();
    read.mockRestore();
    write.mockImplementation(() => { throw new Error('blocked'); });
    expect(recordChillResult(chillRun({ id: 'new' }))).toBeNull();
    expect(localStorage.getItem('neonfall.v1')).toBe(before);
  });

  it('keeps runs newest first and per mode', () => {
    recordRun('marathon', run(100));
    recordRun('marathon', run(200));
    recordRun('sprint', run(300));

    expect(loadHistory('marathon').map((entry) => entry.score)).toEqual([200, 100]);
    expect(loadHistory('sprint').map((entry) => entry.score)).toEqual([300]);
    expect(loadHistory('ultra')).toEqual([]);
    expect(loadHistory('blitz')).toEqual([]);
  });

  it('keeps Blitz bests and history separate from Ultra and ranks both by score', () => {
    recordResult('ultra', run(900));
    recordRun('ultra', run(900));
    expect(loadBest('blitz')).toBeNull();
    expect(loadHistory('blitz')).toEqual([]);

    recordResult('blitz', run(200));
    recordRun('blitz', run(200));
    recordResult('blitz', run(100));
    recordRun('blitz', run(100));
    expect(loadBest('blitz')).toEqual(run(200));
    expect(loadHistory('blitz')).toEqual([run(100), run(200)]);
    expect(loadBest('ultra')).toEqual(run(900));
    expect(loadHistory('ultra')).toEqual([run(900)]);

    const higher = { ...run(300), elapsedTicks: 3600 };
    recordResult('blitz', higher);
    recordRun('blitz', higher);
    recordResult('ultra', run(1000));
    recordRun('ultra', run(1000));
    expect(loadBest('blitz')).toEqual(higher);
    expect(loadHistory('blitz')).toEqual([higher, run(100), run(200)]);
    expect(loadBest('ultra')).toEqual(run(1000));
    expect(loadHistory('ultra')).toEqual([run(1000), run(900)]);
  });

  it('drops the oldest run once the limit is reached', () => {
    for (let index = 0; index < HISTORY_LIMIT + 5; index++) recordRun('marathon', run(index));

    const history = loadHistory('marathon');
    expect(history).toHaveLength(HISTORY_LIMIT);
    expect(history[0]?.score).toBe(HISTORY_LIMIT + 4);
    // The five oldest were pushed off the end rather than kept forever.
    expect(history.at(-1)?.score).toBe(5);
  });

  it('survives a settings version bump, as bests do', () => {
    const best = { score: 500, lines: 4, elapsedTicks: 600 };
    localStorage.setItem('neonfall.v1', JSON.stringify({
      settingsVersion: 1, settings: { softDropMultiplier: 99 },
      bests: { marathon: best, blitz: run(300) },
      history: { marathon: [run(700)], blitz: [run(300)] },
    }));

    // The stale settings are discarded; the record of play is not.
    expect(loadSettings().softDropMultiplier).not.toBe(99);
    expect(loadBest('marathon')).toEqual(best);
    expect(loadHistory('marathon').map((entry) => entry.score)).toEqual([700]);
    expect(loadBest('blitz')).toEqual(run(300));
    expect(loadHistory('blitz')).toEqual([run(300)]);
  });

  it('discards anything in storage that is not a run', () => {
    localStorage.setItem('neonfall.v1', JSON.stringify({
      history: { marathon: [run(1), { score: 'nonsense' }, null], sprint: 'not an array' },
    }));

    expect(loadHistory('marathon').map((entry) => entry.score)).toEqual([1]);
    expect(loadHistory('sprint')).toEqual([]);
  });
});

describe('music preferences', () => {
  beforeEach(() => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defaults to music on at twenty-five percent', () => {
    expect(loadSettings()).toMatchObject({ music: true, musicVolume: 0.25, musicVersion: 'country', soundTheme: 'zen' });
  });

  it('preserves saved mute and volume choices', () => {
    saveSettings({ ...DEFAULT_INPUT_SETTINGS, music: false, musicVolume: 0.6 });
    expect(loadSettings()).toMatchObject({ music: false, musicVolume: 0.6 });
  });

  it.each(['original', 'oriental', 'country'] as const)('remembers the %s version', (musicVersion) => {
    saveSettings({ ...DEFAULT_INPUT_SETTINGS, musicVersion, music: true, musicVolume: 0.6 });
    expect(loadSettings()).toMatchObject({ musicVersion, music: true, musicVolume: 0.6 });
  });

  it('fills in the new preference without resetting existing settings', () => {
    localStorage.setItem('neonfall.v1', JSON.stringify({
      settingsVersion: 2, settings: { music: true, musicVolume: 0.6, softDropMultiplier: 35 },
    }));
    expect(loadSettings()).toMatchObject({
      musicVersion: 'country', music: true, musicVolume: 0.6, softDropMultiplier: 35,
    });
  });

  it.each(['missing-track', null, 123])('rejects an invalid stored version: %s', (musicVersion) => {
    localStorage.setItem('neonfall.v1', JSON.stringify({
      settingsVersion: 2, settings: { musicVersion, musicVolume: 0.6 },
    }));
    expect(loadSettings()).toMatchObject({ musicVersion: 'country', musicVolume: 0.6 });
  });

  it.each(['classic', 'retro', 'zen'] as const)('remembers the %s sound theme', (soundTheme) => {
    saveSettings({ ...DEFAULT_INPUT_SETTINGS, soundTheme, soundVolume: 0.4 });
    expect(loadSettings()).toMatchObject({ soundTheme, soundVolume: 0.4 });
  });

  it.each([undefined, 'missing-theme', null, 3])('falls back to the zen sound theme for %s', (soundTheme) => {
    localStorage.setItem('neonfall.v1', JSON.stringify({
      settingsVersion: 2, settings: { soundTheme, soundVolume: 0.4, musicVersion: 'oriental' },
    }));
    expect(loadSettings()).toMatchObject({ soundTheme: 'zen', soundVolume: 0.4, musicVersion: 'oriental' });
  });

  it('defaults the graphics switches on and keeps saved choices and controls', () => {
    expect(loadSettings()).toMatchObject({ backgroundAnimation: true, backgroundCollisions: true, wellEffects: true, streakEffects: true });
    const bindings = DEFAULT_INPUT_SETTINGS.playerBindings.map((binding, seat) =>
      seat === 0 ? { ...binding, held: { ...binding.held, KeyQ: 'left' as const } } : binding);
    saveSettings({
      ...DEFAULT_INPUT_SETTINGS, playerBindings: bindings, backgroundAnimation: false, backgroundCollisions: false,
      wellEffects: false, streakEffects: false,
    });
    expect(loadSettings()).toMatchObject({
      backgroundAnimation: false, backgroundCollisions: false, wellEffects: false, streakEffects: false, playerBindings: bindings,
    });
  });

  it('turns streak effects on for settings saved before the switch existed', () => {
    localStorage.setItem('neonfall.v1', JSON.stringify({
      settingsVersion: 2, settings: { wellEffects: false, softDropMultiplier: 35 },
    }));
    expect(loadSettings()).toMatchObject({ streakEffects: true, wellEffects: false, softDropMultiplier: 35 });
  });

  it('allows screen rotation by default, keeps a saved choice and rejects invalid values', () => {
    expect(loadSettings().allowRotation).toBe(true);
    saveSettings({ ...DEFAULT_INPUT_SETTINGS, allowRotation: false });
    expect(loadSettings().allowRotation).toBe(false);
    localStorage.setItem('neonfall.v1', JSON.stringify({
      settingsVersion: 2, settings: { allowRotation: 'off', softDropMultiplier: 35 },
    }));
    expect(loadSettings()).toMatchObject({ allowRotation: true, softDropMultiplier: 35 });
  });

  it('remembers the effect level a device settles on until reset, untouched by settings saves', () => {
    expect(loadLearnedEffects()).toEqual({ quality: 1, clean: 0 });
    const stale = loadSettings();
    recordEffectReport({ start: 1, quality: 0.5, judgedFrames: 900, smooth: false });
    expect(loadLearnedEffects()).toEqual({ quality: 0.5, clean: 0 });
    saveSettings({ ...stale, music: false });
    expect(loadLearnedEffects()).toEqual({ quality: 0.5, clean: 0 });
    forgetLearnedEffects();
    expect(loadLearnedEffects()).toEqual({ quality: 1, clean: 0 });
    expect(loadSettings().music).toBe(false);
    const stored = JSON.parse(localStorage.getItem('neonfall.v1')!);
    expect(stored).not.toHaveProperty('learnedEffects');
    localStorage.setItem('neonfall.v1', JSON.stringify({ ...stored, learnedEffects: { quality: 'low' } }));
    expect(loadLearnedEffects()).toEqual({ quality: 1, clean: 0 });
  });

  it('does not write storage when a match teaches nothing', () => {
    const before = localStorage.getItem('neonfall.v1');
    recordEffectReport({ start: 1, quality: 1, judgedFrames: 0, smooth: true });
    expect(localStorage.getItem('neonfall.v1')).toBe(before);
  });

  it('keeps individually muted sounds, plays everything for older saves and drops unknown entries', () => {
    expect(loadSettings().mutedSounds).toEqual([]);
    saveSettings({ ...DEFAULT_INPUT_SETTINGS, mutedSounds: ['danger', 'drop'] });
    expect(loadSettings()).toMatchObject({ mutedSounds: ['danger', 'drop'], sound: true });
    localStorage.setItem('neonfall.v1', JSON.stringify({
      settingsVersion: 2, settings: { mutedSounds: ['buildUp', 'mystery', 7], softDropMultiplier: 35 },
    }));
    expect(loadSettings()).toMatchObject({ mutedSounds: ['buildUp'], softDropMultiplier: 35 });
  });

  it.each(['off', null, 0])('rejects an invalid stored graphics value: %s', (value) => {
    localStorage.setItem('neonfall.v1', JSON.stringify({
      settingsVersion: 2,
      settings: {
        backgroundAnimation: value, backgroundCollisions: value, wellEffects: value, streakEffects: value, softDropMultiplier: 35,
      },
    }));
    expect(loadSettings()).toMatchObject({
      backgroundAnimation: true, backgroundCollisions: true, wellEffects: true, streakEffects: true, softDropMultiplier: 35,
    });
  });

  it('follows the system motion preference by default and keeps a saved override', () => {
    expect(loadSettings().reduceMotion).toBe('system');
    for (const reduceMotion of ['on', 'off', 'system'] as const) {
      saveSettings({ ...DEFAULT_INPUT_SETTINGS, reduceMotion });
      expect(loadSettings().reduceMotion).toBe(reduceMotion);
    }
  });

  it.each(['reduce', true, null, 1])('rejects an invalid stored motion preference: %s', (reduceMotion) => {
    localStorage.setItem('neonfall.v1', JSON.stringify({
      settingsVersion: 2, settings: { reduceMotion, softDropMultiplier: 35 },
    }));
    expect(loadSettings()).toMatchObject({ reduceMotion: 'system', softDropMultiplier: 35 });
  });
});

describe('rotation preferences', () => {
  beforeEach(() => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    });
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it.each(['srs', 'stable'] as const)('persists %s and carries it into a new game config', (rotationMode) => {
    saveSettings({ ...DEFAULT_INPUT_SETTINGS, rotationMode, softDropMultiplier: 35 });
    expect(loadSettings().rotationMode).toBe(rotationMode);
    const config = gameConfigFrom(loadSettings());
    saveSettings({ ...DEFAULT_INPUT_SETTINGS, rotationMode: 'srs' });
    expect(config).toEqual({ rotationMode, softDropMultiplier: 35 });
  });

  it.each([undefined, 'unknown', null, 1, true, {}])('defaults invalid or missing modes without resetting bindings: %s', (rotationMode) => {
    const playerBindings = [{ KeyQ: 'rotateCw', KeyE: 'rotateCcw' }];
    localStorage.setItem('neonfall.v1', JSON.stringify({
      settingsVersion: 2,
      settings: { rotationMode, playerBindings, tapRotation: 'ccw', softDropMultiplier: 35 },
    }));
    expect(loadSettings()).toMatchObject({
      rotationMode: 'srs', playerBindings: [...playerBindings, ...DEFAULT_INPUT_SETTINGS.playerBindings.slice(1)],
      tapRotation: 'ccw', softDropMultiplier: 35,
    });
  });

  it('keeps the choice when only local statistics are reset', () => {
    saveSettings({ ...DEFAULT_INPUT_SETTINGS, rotationMode: 'stable' });
    resetLocalStats();
    expect(loadSettings().rotationMode).toBe('stable');
  });
});

describe('private device identity', () => {
  beforeEach(() => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps the same private UUID across submissions and preference updates', () => {
    const randomUUID = vi.fn(() => 'd7b3d728-c083-46ea-b1ca-ae02c5a68464');
    vi.stubGlobal('crypto', { randomUUID });

    const identity = loadPlayerId();
    saveNickname('Anon-04217');

    expect(loadPlayerId()).toBe(identity);
    expect(randomUUID).toHaveBeenCalledTimes(1);
  });

  it('defaults to Offline and only remembers Online with a valid gamer tag', () => {
    expect(loadNetworkPreference()).toEqual({ mode: 'offline', name: '' });
    saveNetworkPreference('online', '  ');
    expect(loadNetworkPreference().mode).toBe('offline');
    saveNetworkPreference('online', ' Anon-04217 ');
    expect(loadNetworkPreference()).toEqual({ mode: 'online', name: 'Anon-04217' });
    saveNetworkPreference('offline', 'Anon-04217');
    expect(loadNetworkPreference()).toEqual({ mode: 'offline', name: 'Anon-04217' });
  });

  it('remembers Online without a guest tag only for an account, keeping any saved tag', () => {
    saveNetworkPreference('online', '', true);
    expect(loadNetworkPreference()).toEqual({ mode: 'online', name: '' });
    saveNetworkPreference('offline', '');
    saveNetworkPreference('online', 'porn', true);
    expect(loadNetworkPreference().mode).toBe('offline');
    saveNetworkPreference('online', 'Anon-04217', true);
    expect(loadNetworkPreference()).toEqual({ mode: 'online', name: 'Anon-04217' });
  });

  it('keeps the accepted gamer tag and permission when a rejected one is saved', () => {
    saveNetworkPreference('online', 'Anon-04217');
    const saved = localStorage.getItem('neonfall.v1');
    saveNickname('porn123');
    saveNetworkPreference('online', 'Ada Lovelace');
    saveNetworkPreference('online', 'Guest');
    saveNetworkPreference('online', 'AdaGuest');
    saveNickname('Cassidy');
    expect(localStorage.getItem('neonfall.v1')).toBe(saved);
    expect(loadNetworkPreference()).toEqual({ mode: 'online', name: 'Anon-04217' });
  });

  it('requests a replacement for a blocked saved name without resetting records or controls', () => {
    const best = { score: 500, lines: 4, elapsedTicks: 600 };
    const playerBindings = [{ KeyQ: 'rotateCw', KeyE: 'rotateCcw' }];
    localStorage.setItem('neonfall.v1', JSON.stringify({
      networkMode: 'online', nickname: 'porn', playerId: 'keep-this-private-id',
      settingsVersion: 2, settings: { rotationMode: 'stable', playerBindings, softDropMultiplier: 35 },
      bests: { marathon: best }, history: { marathon: [run(100)] },
    }));
    expect(loadNickname()).toBe('');
    expect(loadNetworkPreference()).toEqual({ mode: 'online', name: '' });
    const extendedBindings = [...playerBindings, ...DEFAULT_INPUT_SETTINGS.playerBindings.slice(1)];
    expect(loadSettings()).toMatchObject({ rotationMode: 'stable', playerBindings: extendedBindings, softDropMultiplier: 35 });
    expect(loadBest('marathon')).toEqual(best);
    expect(loadHistory('marathon')).toEqual([run(100)]);
    expect(loadPlayerId()).toBe('keep-this-private-id');
    saveNetworkPreference('online', 'Anon-11223');
    expect(JSON.parse(localStorage.getItem('neonfall.v1')!)).toMatchObject({
      networkMode: 'online', nickname: 'Anon-11223', playerId: 'keep-this-private-id',
      settingsVersion: 2, settings: { rotationMode: 'stable', playerBindings: extendedBindings, softDropMultiplier: 35 },
      bests: { marathon: best }, history: { marathon: [run(100)] },
    });
  });

  it.each(['a'.repeat(30), 'Ada Lovelace', 'Ada', 'Player', 'Cassidy', 'Anon-45500'])('asks again for an old chosen name %s without losing bests, controls or identity', (nickname) => {
    const best = { score: 500, lines: 4, elapsedTicks: 600 };
    localStorage.setItem('neonfall.v1', JSON.stringify({
      settingsVersion: 2, settings: { softDropMultiplier: 35 }, networkMode: 'online',
      bests: { marathon: best }, nickname, playerId: 'keep-this-private-id',
    }));
    expect(loadNickname()).toBe('');
    expect(loadNetworkPreference()).toEqual({ mode: 'online', name: '' });
    saveNickname(' Anon-04217 ');
    expect(loadNickname()).toBe('Anon-04217');
    expect(loadBest('marathon')).toEqual(best);
    expect(loadSettings().softDropMultiplier).toBe(35);
    expect(loadPlayerId()).toBe('keep-this-private-id');
  });

  it('uses secure random bytes when randomUUID is unavailable over HTTP', () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      bytes.fill(0xa5);
      return bytes;
    });
    vi.stubGlobal('crypto', { getRandomValues });
    const weakRandom = vi.spyOn(Math, 'random');

    expect(loadPlayerId()).toBe('a5a5a5a5-a5a5-45a5-a5a5-a5a5a5a5a5a5');
    expect(getRandomValues).toHaveBeenCalledTimes(1);
    expect(weakRandom).not.toHaveBeenCalled();
  });
});