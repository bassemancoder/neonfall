import type { GameModeId } from '@neonfall/core/engine/modes';
import { isRecordableGameMode } from '@neonfall/core/engine/modes/capabilities';
import { isRotationMode, type BlockGeometry } from '@neonfall/core/engine/types';
import { anonGuestTag } from '@neonfall/core/net';
import type { NetworkMode } from '@/net/connectivity';
import { DEFAULT_INPUT_SETTINGS, type InputSettings } from '@/input/settings';
import { cloneBindings, type KeyBindings } from '@/input/bindings';
import { PAD_BUTTON, padButtonRaw } from '@/input/gamepad/gamepad';
import { isSoundTheme } from '@/audio/soundThemes';
import { sanitizeMutedSounds } from '@/audio/soundGroups';
import { isLanguage, type Language } from '@/i18n/languages';
import { CHILL_CATEGORIES, parseChillRecord, type ChillRecord, type ChillStats, type SavedChillResult } from './chill/chillStats';
import { FULL_EFFECTS, learnFromMatch, sanitizeLearnedEffects, type LearnedEffects } from './session/effectLearning';
import type { EffectReport } from '@/render/Renderer';

const STORAGE_KEY = 'neonfall.v1';

/**
 * Bumped when a default becomes actively bad to keep. Version 2 raised the auto shift
 * delay, and a stored copy of the old default would have silently overridden the fix.
 */
const SETTINGS_VERSION = 2;

type StoredGameModeId = 'marathon' | 'sprint' | 'ultra' | 'blitz' | 'cosmic' | 'chill' | 'architect';

export interface BestRecord {
  score: number;
  lines: number;
  elapsedTicks: number;
}

/** One finished run, kept so a player can see a trend rather than only a high-water mark. */
export interface RunRecord extends BestRecord {
  piecesPlaced: number;
  /** Epoch milliseconds, so runs read newest first without a separate index. */
  at: number;
}

/** Enough to show a trend without letting one device's storage grow without bound. */
export const HISTORY_LIMIT = 20;

interface Persisted {
  language: Language;
  networkMode: NetworkMode;
  settingsVersion: number;
  settings: InputSettings;
  bests: Partial<Record<StoredGameModeId, BestRecord>>;
  /** Recent runs per mode, newest first. Kept across version bumps, like bests. */
  history: Partial<Record<StoredGameModeId, RunRecord[]>>;
  geometryBests?: Partial<Record<StoredGameModeId, Partial<Record<BlockGeometry, BestRecord>>>>;
  geometryHistory?: Partial<Record<StoredGameModeId, Partial<Record<BlockGeometry, RunRecord[]>>>>;
  chillStats?: ChillStats;
  /** The effect quality this device settles on; outside settings so a stale settings save cannot undo it. */
  learnedEffects?: LearnedEffects;
  nickname: string;
  /** Private device credential for replacing a leaderboard row; never publish it. */
  playerId: string;
}

const EMPTY: Persisted = {
  language: 'en',
  networkMode: 'offline',
  settingsVersion: SETTINGS_VERSION,
  settings: DEFAULT_INPUT_SETTINGS,
  bests: {},
  history: {},
  nickname: '',
  playerId: '',
};

/** Storage is editable by hand, so anything that is not a run is dropped on the way in. */
function isRunRecord(value: unknown): value is RunRecord {
  if (!value || typeof value !== 'object') return false;
  const run = value as Record<string, unknown>;
  return ['score', 'lines', 'elapsedTicks', 'piecesPlaced', 'at'].every(
    (key) => typeof run[key] === 'number',
  );
}

function sanitizeHistory(
  raw: Partial<Record<StoredGameModeId, RunRecord[]>> | undefined,
): Partial<Record<StoredGameModeId, RunRecord[]>> {
  if (!raw || typeof raw !== 'object') return {};

  const cleaned: Partial<Record<StoredGameModeId, RunRecord[]>> = {};
  for (const [mode, runs] of Object.entries(raw)) {
    if (!isRecordableGameMode(mode) || !Array.isArray(runs)) continue;
    const kept = (runs as unknown[]).filter(isRunRecord).slice(0, HISTORY_LIMIT);
    if (kept.length > 0) cleaned[mode] = kept;
  }
  return cleaned;
}

const KEYBOARD_TILT_CODES = ['KeyC', 'KeyR', 'KeyY', 'Numpad3'] as const;

function hasCode(bindings: KeyBindings, code: string): boolean {
  return [bindings.held, bindings.tap, bindings.control, bindings.local ?? {}]
    .some((table) => Object.hasOwn(table, code));
}

function withDefaultTilt(bindings: KeyBindings, code: string | undefined, holdBackup?: string): KeyBindings {
  if (!bindings || typeof bindings !== 'object' ||
    !bindings.held || typeof bindings.held !== 'object' ||
    !bindings.tap || typeof bindings.tap !== 'object' ||
    !bindings.control || typeof bindings.control !== 'object') return bindings;
  const next = cloneBindings(bindings);
  if (Object.values(next.tap).includes('tilt') || !code) return next;
  if (next.tap[code] === 'hold' && holdBackup && next.tap[holdBackup] === 'hold') {
    next.tap[code] = 'tilt';
  } else if (!hasCode(next, code)) {
    next.tap[code] = 'tilt';
  }
  return next;
}

// Storage can throw in private browsing modes, so every access is defensive.
function read(): Persisted {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return EMPTY;
    const parsed = JSON.parse(raw) as Partial<Persisted>;

    // Bests and run history are always kept; only input settings reset on a version bump.
    const settings =
      parsed.settingsVersion === SETTINGS_VERSION
        ? { ...DEFAULT_INPUT_SETTINGS, ...parsed.settings }
        : DEFAULT_INPUT_SETTINGS;

    return {
      language: isLanguage(parsed.language) ? parsed.language : 'en',
      networkMode: parsed.networkMode === 'online' ? 'online' : 'offline',
      settingsVersion: SETTINGS_VERSION,
      settings: {
        ...settings,
        playerBindings: DEFAULT_INPUT_SETTINGS.playerBindings.map((fallback, seat) =>
          withDefaultTilt(settings.playerBindings?.[seat] ?? fallback, KEYBOARD_TILT_CODES[seat],
            seat === 0 ? 'ShiftRight' : undefined)),
        padBindings: DEFAULT_INPUT_SETTINGS.padBindings.map((fallback, seat) =>
          withDefaultTilt(settings.padBindings?.[seat] ?? fallback, padButtonRaw(PAD_BUTTON.rightBumper),
            padButtonRaw(PAD_BUTTON.leftBumper))),
        padForSeat: DEFAULT_INPUT_SETTINGS.padForSeat.map((fallback, seat) => settings.padForSeat?.[seat] ?? fallback),
        rotationMode: isRotationMode(settings.rotationMode)
          ? settings.rotationMode
          : DEFAULT_INPUT_SETTINGS.rotationMode,
        musicVersion:
          settings.musicVersion === 'original' || settings.musicVersion === 'oriental' || settings.musicVersion === 'country'
            ? settings.musicVersion
            : DEFAULT_INPUT_SETTINGS.musicVersion,
        soundTheme: isSoundTheme(settings.soundTheme) ? settings.soundTheme : DEFAULT_INPUT_SETTINGS.soundTheme,
        mutedSounds: sanitizeMutedSounds(settings.mutedSounds),
        backgroundAnimation: typeof settings.backgroundAnimation === 'boolean'
          ? settings.backgroundAnimation
          : DEFAULT_INPUT_SETTINGS.backgroundAnimation,
        backgroundCollisions: typeof settings.backgroundCollisions === 'boolean'
          ? settings.backgroundCollisions
          : DEFAULT_INPUT_SETTINGS.backgroundCollisions,
        wellEffects: typeof settings.wellEffects === 'boolean' ? settings.wellEffects : DEFAULT_INPUT_SETTINGS.wellEffects,
        streakEffects: typeof settings.streakEffects === 'boolean' ? settings.streakEffects : DEFAULT_INPUT_SETTINGS.streakEffects,
        leaderboardRace: typeof settings.leaderboardRace === 'boolean'
          ? settings.leaderboardRace
          : DEFAULT_INPUT_SETTINGS.leaderboardRace,
        allowRotation: typeof settings.allowRotation === 'boolean' ? settings.allowRotation : DEFAULT_INPUT_SETTINGS.allowRotation,
        reduceMotion: settings.reduceMotion === 'system' || settings.reduceMotion === 'on' || settings.reduceMotion === 'off'
          ? settings.reduceMotion
          : DEFAULT_INPUT_SETTINGS.reduceMotion,
      },
      bests: parsed.bests ?? {},
      history: sanitizeHistory(parsed.history),
      ...(parsed.geometryBests ? { geometryBests: parsed.geometryBests } : {}),
      ...(parsed.geometryHistory ? { geometryHistory: parsed.geometryHistory } : {}),
      ...(parsed.chillStats !== undefined ? { chillStats: sanitizeChillStats(parsed.chillStats) } : {}),
      ...(parsed.learnedEffects !== undefined ? { learnedEffects: sanitizeLearnedEffects(parsed.learnedEffects) } : {}),
      // Guests only ever play under a dealt Anon tag; an older chosen tag is dropped for a new one.
      nickname: anonGuestTag(parsed.nickname),
      playerId: parsed.playerId ?? '',
    };
  } catch {
    return EMPTY;
  }
}

function write(value: Persisted): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Nothing to do; persistence is a convenience, not a requirement.
  }
}

export function loadSettings(): InputSettings {
  return read().settings;
}

export function loadLanguage(): Language {
  return read().language;
}

export function saveLanguage(language: Language): void {
  if (!isLanguage(language)) return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const current: unknown = raw === null ? {} : JSON.parse(raw);
    if (!current || typeof current !== 'object' || Array.isArray(current)) return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...current, language }));
  } catch {
    return;
  }
}

const settingsListeners = new Set<() => void>();

/** Notified after this page saves settings, so long-lived views can follow them. */
export function subscribeSettings(listener: () => void): () => void {
  settingsListeners.add(listener);
  return () => { settingsListeners.delete(listener); };
}

export function saveSettings(settings: InputSettings): void {
  write({ ...read(), settings });
  for (const listener of settingsListeners) listener();
}

export function loadLearnedEffects(): LearnedEffects {
  return read().learnedEffects ?? FULL_EFFECTS;
}

export function recordEffectReport(report: EffectReport): void {
  const current = read();
  const learned = current.learnedEffects ?? FULL_EFFECTS;
  const next = learnFromMatch(learned, report);
  if (next.quality === learned.quality && next.clean === learned.clean) return;
  write({ ...current, learnedEffects: next });
}

/** Part of Reset to defaults: the next match starts at full quality and learns again. */
export function forgetLearnedEffects(): void {
  const { learnedEffects: _forgotten, ...rest } = read();
  write(rest);
}

export function loadBest(mode: GameModeId, blockGeometry: BlockGeometry = 'planar'): BestRecord | null {
  if (!isRecordableGameMode(mode)) return null;
  const current = read();
  return blockGeometry === 'planar'
    ? current.bests[mode] ?? null
    : current.geometryBests?.[mode]?.[blockGeometry] ?? null;
}

/** Sprint is a race, so a lower time wins; the other modes rank on score. */
export function isBetter(mode: GameModeId, candidate: BestRecord, existing: BestRecord): boolean {
  if (!isRecordableGameMode(mode)) return false;
  if (mode === 'sprint') {
    if (candidate.lines < 40) return false;
    if (existing.lines < 40) return true;
    return candidate.elapsedTicks < existing.elapsedTicks;
  }
  return candidate.score > existing.score;
}

export function recordResult(
  mode: GameModeId,
  record: BestRecord,
  blockGeometry: BlockGeometry = 'planar',
): BestRecord | null {
  if (!isRecordableGameMode(mode)) throw new Error('This game mode does not support saved records.');
  const current = read();
  const existing = blockGeometry === 'planar'
    ? current.bests[mode]
    : current.geometryBests?.[mode]?.[blockGeometry];
  if (existing && !isBetter(mode, record, existing)) return existing;

  if (blockGeometry === 'planar') write({ ...current, bests: { ...current.bests, [mode]: record } });
  else write({
    ...current,
    geometryBests: {
      ...current.geometryBests,
      [mode]: { ...current.geometryBests?.[mode], [blockGeometry]: record },
    },
  });
  return record;
}

export function loadHistory(mode: GameModeId, blockGeometry: BlockGeometry = 'planar'): RunRecord[] {
  if (!isRecordableGameMode(mode)) return [];
  const current = read();
  return blockGeometry === 'planar'
    ? current.history[mode] ?? []
    : current.geometryHistory?.[mode]?.[blockGeometry] ?? [];
}

function sanitizeChillStats(value: unknown): ChillStats {
  const result: ChillStats = { bests: {}, history: {} };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  const raw = value as Partial<ChillStats>;
  for (const category of CHILL_CATEGORIES) {
    const best = parseChillRecord(raw.bests?.[category]);
    if (best?.category === category) result.bests[category] = best;
    const runs = raw.history?.[category];
    if (!Array.isArray(runs)) continue;
    const seen = new Set<string>();
    const kept: ChillRecord[] = [];
    for (const run of runs) {
      const record = parseChillRecord(run);
      if (!record || record.category !== category || seen.has(record.id)) continue;
      seen.add(record.id);
      kept.push(record);
      if (kept.length === HISTORY_LIMIT) break;
    }
    if (kept.length > 0) result.history[category] = kept;
    const projectedBest = parseChillRecord(raw.geometryBests?.[category]);
    if (projectedBest?.category === category && projectedBest.blockGeometry === 'projected3d') {
      (result.geometryBests ??= {})[category] = projectedBest;
    }
    const projectedRuns = raw.geometryHistory?.[category];
    if (Array.isArray(projectedRuns)) {
      const projected = projectedRuns.map(parseChillRecord).filter((run): run is ChillRecord =>
        run?.category === category && run.blockGeometry === 'projected3d').slice(0, HISTORY_LIMIT);
      if (projected.length > 0) (result.geometryHistory ??= {})[category] = projected;
    }
  }
  return result;
}

export function loadChillStats(): ChillStats {
  return read().chillStats ?? { bests: {}, history: {} };
}

export function recordChillResult(value: ChillRecord): SavedChillResult | null {
  const record = parseChillRecord(value);
  if (!record) return null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const current: unknown = raw === null ? EMPTY : JSON.parse(raw);
    if (!current || typeof current !== 'object' || Array.isArray(current)) return null;
    const stats = sanitizeChillStats((current as Partial<Persisted>).chillStats);
    const projected = record.blockGeometry === 'projected3d';
    const previous = projected ? stats.geometryBests?.[record.category] : stats.bests[record.category];
    const history = projected ? stats.geometryHistory?.[record.category] ?? [] : stats.history[record.category] ?? [];
    if (history.some((run) => run.id === record.id) || previous?.id === record.id) {
      return { record, best: previous ?? record, isRecord: previous?.id === record.id };
    }
    const isRecord = !previous || record.score > previous.score;
    const best = isRecord ? record : previous;
    if (projected) {
      (stats.geometryBests ??= {})[record.category] = best;
      (stats.geometryHistory ??= {})[record.category] = [record, ...history].slice(0, HISTORY_LIMIT);
    } else {
      stats.bests[record.category] = best;
      stats.history[record.category] = [record, ...history].slice(0, HISTORY_LIMIT);
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...current, chillStats: stats }));
    return { record, best, isRecord };
  } catch {
    return null;
  }
}

/** Explicit resets must report storage errors and preserve non-stat fields verbatim. */
export function resetLocalStats(): void {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw === null) return;
  const saved: unknown = JSON.parse(raw);
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    throw new Error('Saved local data is not an object.');
  }
  const {
    chillStats: _chillStats,
    geometryBests: _geometryBests,
    geometryHistory: _geometryHistory,
    ...rest
  } = saved as Record<string, unknown>;
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...rest, bests: {}, history: {} }));
}

/** Adds a finished run to the front of the history, dropping the oldest past the limit. */
export function recordRun(
  mode: GameModeId,
  run: RunRecord,
  blockGeometry: BlockGeometry = 'planar',
): RunRecord[] {
  if (!isRecordableGameMode(mode)) throw new Error('This game mode does not support saved records.');
  const current = read();
  const previous = blockGeometry === 'planar'
    ? current.history[mode] ?? []
    : current.geometryHistory?.[mode]?.[blockGeometry] ?? [];
  const kept = [run, ...previous].slice(0, HISTORY_LIMIT);
  if (blockGeometry === 'planar') write({ ...current, history: { ...current.history, [mode]: kept } });
  else write({
    ...current,
    geometryHistory: {
      ...current.geometryHistory,
      [mode]: { ...current.geometryHistory?.[mode], [blockGeometry]: kept },
    },
  });
  return kept;
}

export function loadNickname(): string {
  return read().nickname;
}

export function saveNickname(nickname: string): void {
  const clean = anonGuestTag(nickname.trim());
  if (nickname.trim() && !clean) return;
  write({ ...read(), nickname: clean });
}

export function loadNetworkPreference(): { mode: NetworkMode; name: string } {
  const saved = read();
  return { mode: saved.networkMode, name: saved.nickname };
}

/** `nameless` remembers Online without a guest tag, for a player whose account names them. */
export function saveNetworkPreference(mode: NetworkMode, name: string, nameless = false): void {
  const nickname = anonGuestTag(name.trim());
  if (name.trim() && !nickname) return;
  write({ ...read(), networkMode: mode === 'online' && (nickname || nameless) ? 'online' : 'offline', nickname });
}

/**
 * randomUUID exists only in a secure context, and the dev server is reachable over plain
 * http so a phone on the same network can play. getRandomValues remains available there.
 */
function newPlayerId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function loadPlayerId(): string {
  const current = read();
  if (current.playerId) return current.playerId;

  const playerId = newPlayerId();
  write({ ...current, playerId });
  return playerId;
}
