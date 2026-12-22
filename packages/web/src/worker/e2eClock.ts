import type { Clock } from '@neonfall/core/host';

export type E2EClockReply =
  | { type: 'e2e:clockReady'; sessionId: string }
  | { type: 'e2e:clockAdvanced'; sessionId: string; requestId: number; ticks: number; error?: string };

export class E2EClock implements Clock {
  private readonly realtime: Clock;
  private readonly post: (reply: E2EClockReply) => void;
  private onTick: (() => void) | null = null;
  private started = false;
  private sessionId: string | null = null;
  private lastRequest = 0;

  constructor(realtime: Clock, post: (reply: E2EClockReply) => void) {
    this.realtime = realtime;
    this.post = post;
  }

  get running(): boolean {
    return this.sessionId === null ? this.realtime.running : this.onTick !== null;
  }

  start(onTick: () => void): void {
    this.started = true;
    this.onTick = onTick;
    if (this.sessionId === null) this.realtime.start(onTick);
  }

  stop(): void {
    this.onTick = null;
    this.realtime.stop();
  }

  pulse(): void {
    if (this.sessionId === null) this.realtime.pulse?.();
  }

  handle(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const message = value as Record<string, unknown>;
    if (message.type === 'e2e:configureClock') {
      if (!this.started && this.sessionId === null && typeof message.sessionId === 'string' &&
          message.sessionId.length > 0 && message.sessionId.length <= 64) {
        this.sessionId = message.sessionId;
        this.post({ type: 'e2e:clockReady', sessionId: this.sessionId });
      }
      return true;
    }
    if (message.type !== 'e2e:advanceClock') return false;
    if (this.sessionId === null || message.sessionId !== this.sessionId ||
        !Number.isSafeInteger(message.requestId) || (message.requestId as number) <= this.lastRequest) return true;
    const requestId = message.requestId as number;
    this.lastRequest = requestId;
    const ticks = message.ticks;
    if (typeof ticks !== 'number' || !Number.isInteger(ticks) || ticks < 1 || ticks > 600) {
      this.post({ type: 'e2e:clockAdvanced', sessionId: this.sessionId, requestId, ticks: 0, error: 'Invalid tick count' });
      return true;
    }
    const onTick = this.onTick;
    if (!onTick) {
      this.post({ type: 'e2e:clockAdvanced', sessionId: this.sessionId, requestId, ticks: 0, error: 'Clock is stopped' });
      return true;
    }
    let advanced = 0;
    while (advanced < ticks && this.onTick === onTick) {
      onTick();
      advanced++;
    }
    this.post({ type: 'e2e:clockAdvanced', sessionId: this.sessionId, requestId, ticks: advanced });
    return true;
  }
}