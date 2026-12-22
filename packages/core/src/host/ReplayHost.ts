import { INPUT_ACTIONS, MAX_INPUT_ACTIONS_PER_TICK, TickInputBudget } from '../engine/actions';
import { MAX_PLAYERS } from '../engine/constants';
import { Match, MATCH_REPLAY_VERSION, type BoardEvents, type MatchReplay } from '../game';
import { MAX_REPLAY_FRAMES, maxTicksFor } from '../game/replayLimits';
import { createIntervalClock, type Clock } from './clock';
import type { MatchHostPort } from './MatchHost';
import type { ReplayPurpose, ReplaySpeed, ReplayToWorker } from './protocol';
import { isReplaySpeed } from './protocol';
import { LOCAL_REPLAY_MAX_FRAMES, LOCAL_REPLAY_MAX_TICKS, supportsLocalReplay } from './localReplay';

interface PlayingReplay {
  match: Match;
  replay: MatchReplay;
  frameIndex: number;
  tick: number;
}

interface ReplaySeek {
  active: PlayingReplay;
  tick: number;
  requestId: number;
}

const SEEK_BATCH_TICKS = 3600;

export class ReplayHost {
  private readonly port: MatchHostPort;
  private readonly clock: Clock;
  private active: PlayingReplay | null = null;
  private speed: ReplaySpeed = 1;
  /** Ticks owed at slow speeds: 0.25x runs one simulation tick every fourth 60Hz step. */
  private credit = 0;
  private clockRun = 0;
  private disposed = false;
  private seeking: ReplaySeek | null = null;
  private seekTimer: ReturnType<typeof setTimeout> | null = null;
  private resumeAfterSeek = false;

  constructor(port: MatchHostPort, clock: Clock = createIntervalClock()) {
    this.port = port;
    this.clock = clock;
  }

  handle(message: ReplayToWorker): void {
    if (this.disposed) return;
    switch (message.type) {
      case 'startReplay':
        this.start(message.replay, message.speed, message.purpose ?? 'public');
        break;
      case 'replaySpeed':
        this.setSpeed(message.speed);
        break;
      case 'replaySeek':
        this.seek(message.tick, message.requestId);
        break;
      case 'pause':
        this.stopClock();
        this.resumeAfterSeek = false;
        this.port.post({ type: 'paused', paused: true });
        break;
      case 'resume':
        this.resume();
        break;
      case 'dispose':
        this.dispose();
        break;
    }
  }

  private start(replay: MatchReplay, speed: ReplaySpeed, purpose: ReplayPurpose): void {
    this.stopClock();
    this.cancelSeek();
    this.active = null;
    this.credit = 0;
    this.setSpeed(speed);
    validateReplay(replay, purpose);
    const active = { match: new Match(replay.config), replay, frameIndex: 0, tick: 0 };
    this.active = active;
    this.port.post({ type: 'snapshot', snapshot: active.match.snapshot(), events: [] });
  }

  private setSpeed(speed: ReplaySpeed): void {
    if (!isReplaySpeed(speed)) throw new Error('Unsupported replay speed');
    this.speed = speed;
  }

  private resume(): void {
    if (this.seeking) { this.resumeAfterSeek = true; return; }
    const active = this.active;
    if (!active || this.clock.running || active.tick >= active.replay.totalTicks) return;
    const clockRun = ++this.clockRun;
    this.clock.start(() => {
      if (this.active !== active || this.clockRun !== clockRun || this.disposed) return;
      this.credit += this.speed;
      if (this.credit < 1) return;
      const events: BoardEvents[] = [];
      for (; this.credit >= 1 && active.tick < active.replay.totalTicks; this.credit--) {
        events.push(...this.advance(active));
      }
      this.port.post({ type: 'snapshot', snapshot: active.match.snapshot(), events });
      if (this.active === active && this.clockRun === clockRun && active.tick >= active.replay.totalTicks) this.stopClock();
    });
    if (this.active === active && this.clockRun === clockRun) this.port.post({ type: 'paused', paused: false });
  }

  private advance(active: PlayingReplay): BoardEvents[] {
    active.tick++;
    while (active.frameIndex < active.replay.frames.length && active.replay.frames[active.frameIndex].tick === active.tick) {
      const frame = active.replay.frames[active.frameIndex++];
      active.match.enqueue(frame.playerId, frame.actions);
    }
    const events = active.match.step();
    if (active.match.finished !== (active.tick === active.replay.totalTicks)) {
      this.stopClock();
      throw new Error('Replay does not match its terminal tick');
    }
    return events;
  }

  private seek(tick: number, requestId: number): void {
    if (!Number.isSafeInteger(tick) || !Number.isSafeInteger(requestId) || requestId < 1) throw new Error('Invalid replay seek');
    let active = this.active;
    if (!active) return;
    const target = Math.max(0, Math.min(tick, active.replay.totalTicks));
    const resume = this.clock.running || this.resumeAfterSeek;
    this.stopClock();
    this.cancelSeek();
    this.credit = 0;
    this.resumeAfterSeek = resume;
    if (target < active.tick) {
      active = { match: new Match(active.replay.config), replay: active.replay, frameIndex: 0, tick: 0 };
      this.active = active;
    }
    const request = { active, tick: target, requestId };
    this.seeking = request;
    this.port.post({ type: 'paused', paused: true });
    this.continueSeek(request);
  }

  private continueSeek(request: ReplaySeek): void {
    if (this.seeking !== request || this.active !== request.active || this.disposed) return;
    this.seekTimer = null;
    const active = request.active;
    const end = Math.min(request.tick, active.tick + SEEK_BATCH_TICKS);
    while (active.tick < end) this.advance(active);
    if (active.tick < request.tick) {
      this.seekTimer = setTimeout(() => this.continueSeek(request), 0);
      return;
    }
    this.seeking = null;
    const resume = this.resumeAfterSeek;
    this.resumeAfterSeek = false;
    const clockRun = this.clockRun;
    this.port.post({ type: 'replaySeeked', snapshot: active.match.snapshot(), requestId: request.requestId });
    if (resume && this.active === active && this.clockRun === clockRun && !this.disposed) this.resume();
  }

  private cancelSeek(): void {
    if (this.seekTimer !== null) clearTimeout(this.seekTimer);
    this.seekTimer = null;
    this.seeking = null;
    this.resumeAfterSeek = false;
  }

  private stopClock(): void {
    this.clockRun++;
    this.clock.stop();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopClock();
    this.cancelSeek();
    this.active = null;
  }
}

function validateReplay(replay: MatchReplay, purpose: ReplayPurpose): void {
  if (purpose !== 'public' && purpose !== 'local') throw new Error('Unsupported replay purpose');
  if (purpose === 'local' && !supportsLocalReplay(replay.config)) throw new Error('Unsupported local replay');
  const maxTicks = purpose === 'local' ? LOCAL_REPLAY_MAX_TICKS : maxTicksFor(replay.config.gameMode);
  const maxFrames = purpose === 'local' ? LOCAL_REPLAY_MAX_FRAMES : MAX_REPLAY_FRAMES;
  if (replay.version !== MATCH_REPLAY_VERSION || !Number.isSafeInteger(replay.totalTicks) ||
    replay.totalTicks <= 0 || replay.totalTicks > maxTicks ||
    !Array.isArray(replay.frames) || replay.frames.length > maxFrames) throw new Error('Unsupported replay');
  const players = replay.config.boards.flatMap((board) => board.players);
  // Public recordings are human-only; a local game's CPU inputs are recorded frames like any other.
  if (players.length > MAX_PLAYERS || (purpose === 'public' && players.some((player) => player.bot))) {
    throw new Error('Unsupported replay players');
  }
  const playerIds = new Set(players.map((player) => player.id));
  let previousTick = 0;
  const budgets = new Map<string, TickInputBudget>();
  for (const frame of replay.frames) {
    if (!Number.isSafeInteger(frame.tick) || frame.tick < 1 || frame.tick < previousTick || frame.tick > replay.totalTicks ||
      !playerIds.has(frame.playerId) || !Array.isArray(frame.actions) || frame.actions.length > MAX_INPUT_ACTIONS_PER_TICK) throw new Error('Invalid replay frame');
    if (frame.tick !== previousTick) budgets.clear();
    previousTick = frame.tick;
    const budget = budgets.get(frame.playerId) ?? new TickInputBudget();
    budgets.set(frame.playerId, budget);
    if (!frame.actions.every((action) => INPUT_ACTIONS.includes(action) && budget.accept(action))) throw new Error('Invalid replay input');
  }
}