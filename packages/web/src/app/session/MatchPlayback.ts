import type { MatchSource } from '@/worker/MatchSource';
import type { MatchHudState } from '../store';
import { ResumeCountdown } from './resumeCountdown';

interface PlaybackEffects {
  publish: (state: Partial<Pick<MatchHudState, 'paused' | 'starting' | 'resumeCountdown'>>) => void;
  setInputEnabled: (enabled: boolean) => void;
  releaseInput: () => void;
  prepareCountdown: () => Promise<void> | null;
  startCountdown: (startedAt: number, seconds: number) => void;
  cancelCountdown: () => void;
  suspendMusic: (suspended: boolean) => void;
  onPause?: () => void;
}

/** One match's startup, pause and foreground lifecycle; resuming preserves this instance. */
export class MatchPlayback {
  private readonly source: Pick<MatchSource, 'canPause' | 'pause' | 'resume'>;
  private readonly effects: PlaybackEffects;
  private readonly countdownEnabled: boolean;
  private readonly countdown = new ResumeCountdown();
  private preparingCountdown: object | null = null;
  private countdownTimer: ReturnType<typeof setTimeout> | null = null;
  private countdownDeadline = 0;
  private lastCountdownTime = 0;
  private paused = false;
  private waitingForSnapshot = false;
  private backgrounded = false;
  private disposed = false;

  constructor(source: Pick<MatchSource, 'canPause' | 'pause' | 'resume'>, effects: PlaybackEffects, { countdown = true } = {}) {
    this.source = source;
    this.effects = effects;
    this.countdownEnabled = countdown;
    window.addEventListener('blur', this.onBlur);
    window.addEventListener('focus', this.onFocus);
    window.addEventListener('pagehide', this.onBlur);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  get isPaused(): boolean {
    return this.paused;
  }

  holdForStartup(hasSnapshot: boolean): void {
    if (this.disposed || !this.source.canPause) return;
    this.paused = true;
    this.effects.setInputEnabled(false);
    this.source.pause();
    this.syncMusic();
    this.waitingForSnapshot = true;
    this.effects.publish({ starting: true });
    if (hasSnapshot) this.snapshotReceived();
  }

  snapshotReceived(): void {
    if (this.disposed || !this.waitingForSnapshot) return;
    this.waitingForSnapshot = false;
    if (document.hidden) this.effects.publish({ starting: false, paused: true });
    else this.beginCountdown();
  }

  pause(): void {
    if (this.disposed) return;
    this.effects.onPause?.();
    // The count already holds the match; pausing it returns to the menu.
    if (this.countdown.active || this.preparingCountdown) {
      this.cancelCountdown();
      this.effects.setInputEnabled(false);
      return;
    }
    if (this.paused) return;
    this.effects.cancelCountdown();
    this.effects.setInputEnabled(false);
    this.paused = true;
    this.source.pause();
    this.syncMusic();
  }

  resume(): void {
    if (this.disposed || !this.paused || this.countdown.active || this.preparingCountdown || !this.source.canPause) return;
    this.beginCountdown();
  }

  fail(): void {
    if (this.disposed) return;
    this.waitingForSnapshot = false;
    this.cancelCountdown();
    this.paused = true;
    this.effects.setInputEnabled(false);
    this.syncMusic();
  }

  advance(): void {
    if (this.disposed || !this.countdown.active) return;
    const now = performance.now();
    const step = this.countdown.advance((now - this.lastCountdownTime) / 1000);
    this.lastCountdownTime = now;
    if (step.finished) {
      this.clearCountdownTimer();
      // Do not wait for the worker acknowledgement and briefly flash the pause menu.
      this.effects.publish({ paused: false, resumeCountdown: null });
      this.paused = false;
      this.effects.setInputEnabled(true);
      this.source.resume();
      this.syncMusic();
    } else if (step.turned) {
      this.effects.publish({ resumeCountdown: step.showing });
    }
  }

  private beginCountdown(): void {
    if (!this.countdownEnabled) {
      if (document.hidden) {
        this.effects.publish({ starting: false, paused: true });
        return;
      }
      this.paused = false;
      this.effects.publish({ starting: false, paused: false, resumeCountdown: null });
      this.effects.setInputEnabled(true);
      this.source.resume();
      this.syncMusic();
      return;
    }
    const attempt = {};
    this.preparingCountdown = attempt;
    const begin = () => {
      if (this.disposed || this.preparingCountdown !== attempt) return;
      this.preparingCountdown = null;
      if (document.hidden) {
        this.effects.publish({ starting: false, paused: true });
        return;
      }
      this.lastCountdownTime = performance.now();
      const seconds = this.countdown.start();
      this.countdownDeadline = this.lastCountdownTime + seconds * 1000;
      this.effects.setInputEnabled(true);
      this.effects.publish({ starting: false, resumeCountdown: seconds });
      if (!this.backgrounded) this.effects.startCountdown(this.lastCountdownTime, seconds);
      this.scheduleCountdown();
    };
    const ready = this.effects.prepareCountdown();
    if (ready) void ready.then(begin, begin);
    else begin();
  }

  private scheduleCountdown(): void {
    if (this.disposed || this.countdown.value === null) return;
    const next = this.countdownDeadline - (this.countdown.value - 1) * 1000;
    this.countdownTimer = setTimeout(() => {
      this.countdownTimer = null;
      this.advance();
      this.scheduleCountdown();
    }, Math.max(1, Math.ceil(next - performance.now())));
  }

  private clearCountdownTimer(): void {
    if (this.countdownTimer !== null) clearTimeout(this.countdownTimer);
    this.countdownTimer = null;
  }

  private cancelCountdown(): void {
    if (!this.countdown.active && !this.preparingCountdown) return;
    this.clearCountdownTimer();
    this.preparingCountdown = null;
    this.countdown.cancel();
    this.effects.cancelCountdown();
    this.effects.publish({ starting: false, paused: true, resumeCountdown: null });
  }

  private onBlur = (): void => {
    if (this.disposed) return;
    this.effects.releaseInput();
    this.effects.cancelCountdown();
    this.backgrounded = true;
    this.syncMusic();
  };

  private onFocus = (): void => {
    if (this.disposed) return;
    this.backgrounded = false;
    this.syncMusic();
  };

  private onVisibilityChange = (): void => {
    if (this.disposed) return;
    this.backgrounded = document.hidden;
    if (document.hidden && this.source.canPause) this.pause();
    this.syncMusic();
  };

  private syncMusic(): void {
    this.effects.suspendMusic(this.paused || this.backgrounded);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.preparingCountdown = null;
    this.clearCountdownTimer();
    this.countdown.cancel();
    this.effects.cancelCountdown();
    window.removeEventListener('blur', this.onBlur);
    window.removeEventListener('focus', this.onFocus);
    window.removeEventListener('pagehide', this.onBlur);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
  }
}
