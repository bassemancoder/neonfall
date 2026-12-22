import type { BoardEvents, BoardSnapshotView, MatchConfig, MatchSnapshot, PlayerId } from '@neonfall/core/game';
import type { DailyRankedEntry } from '@neonfall/core/net';
import { AudioEngine, soundFor, type SoundKind } from '@/audio/AudioEngine';
import { createsHole } from '@/audio/badPlacement';
import { dangerLevel, heartbeatBpm } from '@/audio/danger';
import { audioSettings } from '@/audio/audioSettings';
import type { InputSettings } from '@/input/settings';
import { createRenderer, rendererKindFromSearch } from '@/render/createRenderer';
import { fxFromEvents, type FxEvent } from '@/render/fx';
import type { BoardFrame, Renderer } from '@/render/Renderer';
import type { RacePass } from '@/render/race';
import { NEON_THEME } from '@/render/theme';
import { PerformanceMonitor } from '../diagnostics/PerformanceMonitor';
import { performanceDiagnosticsEnabled } from '../diagnostics/performanceStats';
import { prefersReducedMotion } from '../platform/reducedMotion';
import { i18n, translate } from '@/i18n';
import { loadLearnedEffects, recordEffectReport } from '../persistence';
import { StreakTracker, type StreakReading, type StreakTier } from '../streak/streakHeat';
import { DailyRace, raceAnnouncement, raceChip, racePass, type RaceChip } from '../daily/race';

const MAX_PENDING_FX = 128;
const MAX_FX_AGE_MS = 250;
/** Heat at which the build-up pulse starts, and its tempo range from there to full heat. */
const BUILD_UP_START = 0.12;
const BUILD_UP_MIN_BPM = 60;
const BUILD_UP_MAX_BPM = 170;
/** A snapshot this far past the last one is catch-up (a reconnect), not live play: no celebration. */
const CATCH_UP_TICKS = 60;
/** Matches the HUD's own update cadence, so the race chip never re-renders React at simulation rate. */
const RACE_CHIP_MS = 100;

export type StreakHud = Record<string, { tier: StreakTier; rises: number; rival?: true; alert?: true }>;

/** Today's Daily standings to race against: the top rows and the player's own rows. */
export interface RaceStandings {
  entries: readonly DailyRankedEntry[];
  own: readonly DailyRankedEntry[];
}

interface PresentationOptions {
  canvas: HTMLCanvasElement;
  config: MatchConfig;
  ownerId: PlayerId | null;
  allBoardsAudible: boolean;
  settings: InputSettings;
  source: 'local' | 'online';
  snapshotIntervalMs: number;
  onFrame: (delta: number) => void;
  view: () => { paused: boolean; identifying: PlayerId[]; reviewing: boolean };
  publishStreaks?: (streaks: StreakHud) => void;
  /** A Daily race pass to read aloud, or null once the race is gone. */
  publishRace?: (announcement: string | null) => void;
  publishRaceChip?: (chip: RaceChip | null) => void;
  /** Replays are viewing only: they never write device storage. */
  learnEffects?: boolean;
}

/** Disposable audiovisual resources and frame history for exactly one match. */
export class MatchPresentation {
  private readonly options: PresentationOptions;
  private readonly renderer: Renderer;
  private readonly audio = new AudioEngine();
  private readonly diagnostics: PerformanceMonitor | null;
  private readonly observer: ResizeObserver;
  private reducedMotion = false;
  private readonly pendingFx = new Map<string, Array<{ at: number; event: FxEvent }>>();
  private settings: InputSettings;
  private snapshot: MatchSnapshot | null = null;
  private snapshotTime = 0;
  private lastFrameTime = 0;
  private raf: number | null = null;
  private disposed = false;
  private discontinuity = false;
  private labels = { knockout: translate('KO'), done: translate('DONE') };
  private readonly streak = new StreakTracker();
  private streakPrimed = false;
  private streakTick: number | null = null;
  private streakHud: StreakHud = {};
  private buildUpHeat = 0;
  private buildUpBpm = 0;
  private heartbeatBpm = 0;
  /** The owned board online, which alone keeps full streak effects; null shows every board in full. */
  private streakFocus: string | null = null;
  /** Boards a person plays on, whose danger the local heartbeat follows; empty when only CPUs play. */
  private readonly humanBoards: ReadonlySet<string>;
  private race: DailyRace | null = null;
  /** The chip last published, and a newer one held back until the HUD cadence allows it. */
  private raceChip: RaceChip | null = null;
  private raceChipPending: RaceChip | null = null;
  private raceChipAt = -Infinity;
  /** Passes waiting for the next drawn frame, each delivered once. */
  private racePasses: RacePass[] = [];

  private updateLabels = (): void => {
    this.labels = { knockout: translate('KO'), done: translate('DONE') };
    if (this.race) this.publishChip(this.race);
  };

  constructor(options: PresentationOptions) {
    this.options = options;
    this.settings = options.settings;
    this.humanBoards = new Set(options.config.boards
      .filter((board) => board.players.some((player) => !player.bot)).map((board) => board.boardId));
    this.renderer = createRenderer(rendererKindFromSearch(window.location.search));
    this.renderer.init(options.canvas, { theme: NEON_THEME, effectQuality: loadLearnedEffects().quality });
    this.diagnostics = performanceDiagnosticsEnabled(window.location.search)
      ? new PerformanceMonitor(options.canvas, { renderer: this.renderer.name, source: options.source })
      : null;
    this.resize();
    this.observer = new ResizeObserver(this.resize);
    this.observer.observe(options.canvas);
    this.configure(options.settings);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    i18n.on('languageChanged', this.updateLabels);
    this.raf = requestAnimationFrame(this.frame);
  }

  configure(settings: InputSettings): void {
    if (this.disposed) return;
    this.settings = settings;
    this.reducedMotion = prefersReducedMotion(settings.reduceMotion);
    this.audio.configure(audioSettings(settings));
    if (!settings.streakEffects) this.clearStreaks();
    if (!settings.leaderboardRace) this.setRace(null);
  }

  /** Starts or refreshes the Daily race; null ends it. Never announces a rival already behind. */
  setRace(standings: RaceStandings | null): void {
    if (this.disposed) return;
    if (!standings || !this.settings.leaderboardRace) {
      if (!this.race) return;
      this.race = null;
      this.raceChip = null;
      this.raceChipPending = null;
      this.racePasses = [];
      this.options.publishRace?.(null);
      this.options.publishRaceChip?.(null);
      return;
    }
    if (this.race) this.race.setStandings(standings.entries, standings.own);
    else {
      this.race = new DailyRace(standings.entries, standings.own);
      const board = this.snapshot ? this.raceBoard(this.snapshot) : undefined;
      if (board) this.race.update(board.stats.score);
    }
    this.publishChip(this.race);
  }

  private publishChip(race: DailyRace, now = performance.now()): void {
    const chip = raceChip(race);
    const last = this.raceChip;
    const sameRival = last?.rank === chip.rank && last.next === chip.next;
    if (sameRival && last?.gap === chip.gap) {
      this.raceChipPending = null;
      return;
    }
    // A new rank or rival shows at once; a shrinking gap follows the HUD's own cadence.
    if (sameRival && now - this.raceChipAt < RACE_CHIP_MS) {
      this.raceChipPending = chip;
      return;
    }
    this.showChip(chip, now);
  }

  private showChip(chip: RaceChip, now: number): void {
    this.raceChip = chip;
    this.raceChipPending = null;
    this.raceChipAt = now;
    this.options.publishRaceChip?.(chip);
  }

  private raceBoard(snapshot: MatchSnapshot): BoardSnapshotView | undefined {
    const owner = this.options.ownerId;
    return snapshot.boards.find((board) => board.pilots.some((pilot) => pilot.playerId === owner)) ?? snapshot.boards[0];
  }

  private updateRace(snapshot: MatchSnapshot, time: number): void {
    const race = this.race;
    const board = race && this.raceBoard(snapshot);
    if (!race || !board || board.stats.score === race.current) return;
    const passed = race.update(board.stats.score);
    this.publishChip(race, time);
    if (passed.length === 0 || document.hidden) return;
    this.racePasses.push(...passed.map(racePass));
    this.audio.play(passed.some((rival) => rival.best) ? 'personalBest' : 'overtake');
    this.options.publishRace?.(raceAnnouncement(passed, race.standing().rank));
  }

  play(sound: SoundKind): void {
    if (!this.disposed) this.audio.play(sound);
  }

  prepareCountdown(): Promise<void> | null {
    return this.disposed ? null : this.audio.prepareCountdown();
  }

  startCountdown(startedAt: number, seconds: number): void {
    if (!this.disposed) this.audio.startCountdown(startedAt, seconds);
  }

  cancelCountdown(): void {
    if (!this.disposed) this.audio.cancelCountdown();
  }

  suspendMusic(suspended: boolean): void {
    if (!this.disposed) this.audio.setMusicSuspended(suspended);
  }

  receive(snapshot: MatchSnapshot, events: readonly BoardEvents[], time: number): void {
    if (this.disposed) return;
    this.snapshot = snapshot;
    this.snapshotTime = time;
    if (!this.options.view().paused && !snapshot.finished && snapshot.tick > 0) {
      this.diagnostics?.recordSimulation(time, snapshot.tick);
    }
    const owner = this.options.ownerId;
    const allBoards = this.options.allBoardsAudible;
    const mine = allBoards ? undefined : (owner === null ? undefined : snapshot.boards.find(
      (board) => board.pilots.some((pilot) => pilot.playerId === owner),
    )) ?? snapshot.boards[0];
    this.streakFocus = this.options.source === 'online' && owner !== null && !allBoards
      ? snapshot.boards.find((board) => board.pilots.some((pilot) => pilot.playerId === owner))?.boardId ?? null
      : null;
    this.updateHeartbeat(snapshot, allBoards ? null : mine?.boardId ?? null);
    this.updateStreaks(snapshot, allBoards ? null : mine?.boardId ?? null, time);
    this.updateRace(snapshot, time);
    // Several boards can sound the same cue on one tick; play it once rather than stacking.
    const sounded = new Set<SoundKind>();
    for (const entry of events) {
      if (!document.hidden && snapshot.boards.some((board) => board.boardId === entry.boardId)) {
        const queue = (this.pendingFx.get(entry.boardId) ?? []).filter((pending) => time - pending.at <= MAX_FX_AGE_MS);
        for (const event of fxFromEvents(entry.events)) queue.push({ at: time, event });
        if (queue.length > MAX_PENDING_FX) queue.splice(0, queue.length - MAX_PENDING_FX);
        this.pendingFx.set(entry.boardId, queue);
      }
      if (allBoards ? !snapshot.boards.some((board) => board.boardId === entry.boardId) : entry.boardId !== mine?.boardId) {
        continue;
      }
      for (const event of entry.events) {
        const sound = soundFor(event);
        if (!sound || (allBoards && sounded.has(sound))) continue;
        sounded.add(sound);
        this.audio.play(sound);
      }
      const board = snapshot.boards.find((candidate) => candidate.boardId === entry.boardId);
      if (board && !(allBoards && sounded.has('badPlacement')) && createsHole(board, entry.events)) {
        sounded.add('badPlacement');
        this.audio.play('badPlacement');
      }
    }
  }

  /** Quickens the heartbeat as the audible stack nears the top; locally, the most endangered human board. */
  private updateHeartbeat(snapshot: MatchSnapshot, audibleBoardId: string | null): void {
    let danger = 0;
    if (!snapshot.finished) {
      for (const board of snapshot.boards) {
        if (board.status !== 'playing') continue;
        const audible = audibleBoardId === null
          ? this.humanBoards.size === 0 || this.humanBoards.has(board.boardId)
          : board.boardId === audibleBoardId;
        if (audible) danger = Math.max(danger, dangerLevel(board));
      }
    }
    this.setHeartbeat(danger);
  }

  private setHeartbeat(danger: number): void {
    const bpm = heartbeatBpm(danger);
    if (bpm === this.heartbeatBpm) return;
    this.heartbeatBpm = bpm;
    this.audio.setHeartbeat(bpm, danger);
    // The heartbeat takes over while the stack is in danger, rather than two rhythms clashing.
    this.setBuildUp(this.buildUpHeat);
  }

  /** Tracks heat on every board, queues tier-up visuals and paces the build-up pulse. */
  private updateStreaks(snapshot: MatchSnapshot, audibleBoardId: string | null, time: number): void {
    if (!this.settings.streakEffects) return;
    const caughtUp = this.streakTick !== null && snapshot.tick - this.streakTick > CATCH_UP_TICKS;
    this.streakTick = snapshot.tick;
    const quiet = !this.streakPrimed || document.hidden || caughtUp;
    this.streakPrimed = true;
    let audible: StreakReading | null = null;
    let changed = false;
    const hud: StreakHud = {};
    for (const board of snapshot.boards) {
      let reading: StreakReading;
      if (snapshot.finished || board.status !== 'playing') {
        const previousTier = this.streak.stop(board.boardId);
        reading = { heat: 0, tier: 0, previousTier };
      } else {
        reading = this.streak.observe(board.boardId, snapshot.tick, board.stats);
      }
      const prior = this.streakHud[board.boardId];
      const rose = !quiet && reading.tier > reading.previousTier;
      const rises = (prior?.rises ?? 0) + (rose ? 1 : 0);
      const rival = this.streakFocus !== null && board.boardId !== this.streakFocus;
      if (rose && !rival) {
        const queue = this.pendingFx.get(board.boardId) ?? [];
        queue.push({ at: time, event: { kind: 'pulse', strength: 1 } }, { at: time, event: { kind: 'streak', tier: reading.tier } });
        this.pendingFx.set(board.boardId, queue);
      }
      // A rival alert belongs to a live tier-up; cooling or a quiet rise clears it so a remount cannot replay it.
      const alert = rival && reading.tier > 0 && (rose || (prior?.alert === true && reading.tier <= prior.tier));
      hud[board.boardId] = {
        tier: reading.tier, rises, ...(rival ? { rival: true as const } : {}), ...(alert ? { alert: true as const } : {}),
      };
      if (prior?.tier !== reading.tier || prior.rises !== rises || prior.rival !== hud[board.boardId]!.rival ||
        prior.alert !== hud[board.boardId]!.alert) changed = true;
      const wanted = audibleBoardId === null ? reading.heat > (audible?.heat ?? -1) : board.boardId === audibleBoardId;
      if (wanted) audible = reading;
    }
    if (changed) {
      this.streakHud = hud;
      this.options.publishStreaks?.(hud);
    }
    if (audible) this.setBuildUp(audible.heat);
  }

  private setBuildUp(heat: number): void {
    this.buildUpHeat = heat;
    const build = (heat - BUILD_UP_START) / (1 - BUILD_UP_START);
    const bpm = build <= 0 || this.heartbeatBpm > 0
      ? 0 : Math.round(BUILD_UP_MIN_BPM + (BUILD_UP_MAX_BPM - BUILD_UP_MIN_BPM) * Math.min(1, build));
    if (bpm === this.buildUpBpm) return;
    this.buildUpBpm = bpm;
    this.audio.setBuildUp(bpm, bpm === 0 ? 0 : heat);
  }

  seek(snapshot: MatchSnapshot, time: number): void {
    if (this.disposed) return;
    this.snapshot = snapshot;
    this.snapshotTime = time;
    this.lastFrameTime = 0;
    this.pendingFx.clear();
    this.discontinuity = true;
    this.setHeartbeat(0);
    this.clearStreaks();
  }

  /** Forgets all heat silently, for a seek or the setting being switched off. */
  private clearStreaks(): void {
    this.streak.reset();
    this.streakPrimed = false;
    this.streakTick = null;
    this.setBuildUp(0);
    if (Object.keys(this.streakHud).length > 0) {
      this.streakHud = {};
      this.options.publishStreaks?.({});
    }
  }

  private frame = (time: number): void => {
    if (this.disposed) return;
    const callbackStarted = this.diagnostics ? performance.now() : 0;
    const delta = this.lastFrameTime === 0 ? 1 / 60 : (time - this.lastFrameTime) / 1000;
    this.lastFrameTime = time;
    this.options.onFrame(delta);
    // Advancing playback can trigger application callbacks that dispose the session.
    if (this.disposed) return;
    if (this.raceChipPending && time - this.raceChipAt >= RACE_CHIP_MS) this.showChip(this.raceChipPending, time);
    const snapshot = this.snapshot;
    if (snapshot) {
      const view = this.options.view();
      const alpha = view.paused || this.discontinuity ? 0
        : Math.min(1, (performance.now() - this.snapshotTime) / this.options.snapshotIntervalMs);
      const ranks = new Map<string, number>();
      if (snapshot.boards.length > 1) {
        for (const result of snapshot.outcome.results) ranks.set(result.boardId, result.rank);
      }
      let backgroundHeat = 0;
      const focus = this.streakFocus;
      const boards: BoardFrame[] = snapshot.boards.map((board) => {
        const queue = this.pendingFx.get(board.boardId);
        const heat = this.streak.heat(board.boardId);
        const subtle = focus !== null && board.boardId !== focus;
        if (!subtle) backgroundHeat = Math.max(backgroundHeat, heat);
        return {
          snapshot: board,
          fx: document.hidden ? [] : (queue ?? [])
            .filter((pending) => time - pending.at <= MAX_FX_AGE_MS).map((pending) => pending.event),
          rank: ranks.get(board.boardId) ?? null,
          ...(heat > 0 ? { heat } : {}),
          ...(heat > 0 && subtle ? { subtleHeat: true } : {}),
        };
      });
      const drawStarted = this.diagnostics ? performance.now() : 0;
      this.renderer.render({
        labels: this.labels,
        discontinuity: this.discontinuity,
        boards, alpha, delta: Math.min(delta, 0.1), frameInterval: delta, reducedMotion: this.reducedMotion,
        backgroundPieces: this.settings.backgroundAnimation,
        backgroundCollisions: this.settings.backgroundCollisions,
        ...(backgroundHeat > 0 ? { backgroundHeat } : {}),
        wellEffects: this.settings.wellEffects,
        focusLocal: this.settings.focusLocalBoard, localPlayerId: this.options.ownerId,
        identifying: view.identifying,
        attackMode: this.options.config.matchMode === 'versusWar' || this.options.config.matchMode === 'teamWar',
        review: view.reviewing,
        ...(this.race ? { race: { passed: this.racePasses } } : {}),
      });
      if (import.meta.env.NEONFALL_E2E_CONTROL) {
        const canvas = this.options.canvas;
        window.__neonfallE2E?.rendered(snapshot, {
          width: canvas.width, height: canvas.height, cssWidth: canvas.clientWidth, cssHeight: canvas.clientHeight,
          dpr: window.devicePixelRatio, alpha,
        });
      }
      this.discontinuity = false;
      if (this.diagnostics) {
        const completedAt = performance.now();
        this.diagnostics.recordFrame(
          time, completedAt - drawStarted, !view.paused && !snapshot.finished && snapshot.tick > 0,
          { callbackMs: completedAt - callbackStarted, callbackDelayMs: callbackStarted - time },
        );
      }
      this.pendingFx.clear();
      if (this.racePasses.length > 0) this.racePasses = [];
    }
    this.raf = requestAnimationFrame(this.frame);
  };

  private resize = (): void => {
    if (this.disposed) return;
    const canvas = this.options.canvas;
    const rect = canvas.getBoundingClientRect();
    this.renderer.resize(
      rect.width || canvas.clientWidth || window.innerWidth,
      rect.height || canvas.clientHeight || window.innerHeight,
      window.devicePixelRatio || 1,
    );
  };

  private onVisibilityChange = (): void => {
    if (!this.disposed && document.hidden) {
      this.pendingFx.clear();
      this.racePasses = [];
    }
  };

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.raf !== null) cancelAnimationFrame(this.raf);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    i18n.off('languageChanged', this.updateLabels);
    this.observer.disconnect();
    const report = this.options.learnEffects === false ? undefined : this.renderer.effectReport?.();
    if (report) recordEffectReport(report);
    this.renderer.dispose();
    this.diagnostics?.dispose();
    this.audio.dispose();
    this.pendingFx.clear();
  }
}
