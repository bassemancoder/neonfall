import { describe, expect, it, vi } from 'vitest';
import { MatchHost, type Clock, type WorkerToMain } from '@neonfall/core/host';
import { coopMatchConfig } from '@neonfall/core/game';
import { E2EClock, type E2EClockReply } from './e2eClock';

function setup() {
  const realtime: Clock = { running: false, start: vi.fn(), stop: vi.fn() };
  const replies: E2EClockReply[] = [];
  const clock = new E2EClock(realtime, (reply) => replies.push(reply));
  const configure = () => clock.handle({ type: 'e2e:configureClock', sessionId: 'session-one' });
  const advance = (ticks: number, requestId = 1, sessionId = 'session-one') =>
    clock.handle({ type: 'e2e:advanceClock', sessionId, requestId, ticks });
  return { clock, realtime, replies, configure, advance };
}

describe('E2E worker clock', () => {
  it('retains real-time hosting unless configured before startup', () => {
    const { clock, realtime, configure, replies } = setup();
    const tick = vi.fn();
    clock.start(tick);
    expect(realtime.start).toHaveBeenCalledWith(tick);
    configure();
    expect(replies).toEqual([]);
    clock.stop();
    expect(realtime.stop).toHaveBeenCalledOnce();
  });

  it('forwards frame pulses to real time, but a manual clock ignores them', () => {
    const pulse = vi.fn();
    const live = new E2EClock({ running: false, start: vi.fn(), stop: vi.fn(), pulse }, () => undefined);
    live.pulse();
    expect(pulse).toHaveBeenCalledOnce();
    const manual = new E2EClock({ running: false, start: vi.fn(), stop: vi.fn(), pulse }, () => undefined);
    manual.handle({ type: 'e2e:configureClock', sessionId: 'session-one' });
    const tick = vi.fn();
    manual.start(tick);
    manual.pulse();
    expect(pulse).toHaveBeenCalledOnce();
    expect(tick).not.toHaveBeenCalled();
  });

  it('advances the real co-op host only by requested ticks, including normal Hold inputs', () => {
    const { clock, realtime, configure, advance, replies } = setup();
    const messages: WorkerToMain[] = [];
    const host = new MatchHost({ post: (message) => messages.push(message) }, clock);
    configure();
    host.handle({ type: 'start', config: coopMatchConfig({ gameMode: 'marathon', seed: 4, playerCount: 2, extended: false }) });
    expect(realtime.start).not.toHaveBeenCalled();
    expect(messages).toHaveLength(1);
    advance(1);
    const first = messages.at(-1);
    if (first?.type !== 'snapshot') throw new Error('Missing opening snapshot');
    expect(first.snapshot.tick).toBe(1);
    expect(first.snapshot.boards[0].pilots.every((pilot) => pilot.active !== null)).toBe(true);
    for (const playerId of ['p1', 'p2']) host.handle({ type: 'input', playerId, actions: ['hold'] });
    advance(1, 2);
    const held = messages.at(-1);
    if (held?.type !== 'snapshot') throw new Error('Missing held snapshot');
    expect(held.snapshot.tick).toBe(2);
    expect(held.snapshot.boards[0].pilots.map((pilot) => pilot.hold))
      .toEqual(first.snapshot.boards[0].pilots.map((pilot) => pilot.active!.type));
    expect(held.snapshot.boards[0].pilots.every((pilot) => pilot.holdLocked)).toBe(true);
    expect(replies.at(-1)).toEqual({ type: 'e2e:clockAdvanced', sessionId: 'session-one', requestId: 2, ticks: 1 });
    host.dispose();
    expect(clock.running).toBe(false);
  });

  it('rejects stale sessions, repeated requests and out-of-bounds steps', () => {
    const { clock, configure, advance, replies } = setup();
    configure();
    const tick = vi.fn();
    clock.start(tick);
    advance(1, 1, 'old-session');
    expect(tick).not.toHaveBeenCalled();
    advance(1);
    advance(1);
    expect(tick).toHaveBeenCalledOnce();
    for (const [index, ticks] of [0, -1, 1.5, 601, Number.NaN, Number.POSITIVE_INFINITY].entries()) {
      advance(ticks, index + 2);
      expect(replies.at(-1)).toMatchObject({ ticks: 0, error: 'Invalid tick count' });
    }
    expect(tick).toHaveBeenCalledOnce();
    expect(clock.handle({ type: 'input', playerId: 'p1', actions: ['hold'] })).toBe(false);
  });

  it('respects pause and stops a step batch when its callback stops the clock', () => {
    const { clock, configure, advance, replies } = setup();
    configure();
    advance(1);
    expect(replies.at(-1)).toMatchObject({ ticks: 0, error: 'Clock is stopped' });
    const tick = vi.fn(() => clock.stop());
    clock.start(tick);
    advance(600, 2);
    expect(tick).toHaveBeenCalledOnce();
    expect(replies.at(-1)).toMatchObject({ ticks: 1 });
    expect(clock.running).toBe(false);
  });
});