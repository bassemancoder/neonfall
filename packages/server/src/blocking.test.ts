import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureLogs } from './log';
import { BlockingMonitor, STALL_MS } from './blocking';

/** A monitor whose clock advances only when a section says so. */
function controlled() {
  let now = 0;
  const monitor = new BlockingMonitor(() => now, { logStalls: true });
  return { monitor, spend: (milliseconds: number) => { now += milliseconds; }, at: () => now };
}

afterEach(() => { vi.useRealTimers(); });

describe('main-thread blocking attribution', () => {
  it('counts stalls without logging until the shard starts the monitor', () => {
    const logs = captureLogs('warn');
    try {
      let now = 0;
      const quiet = new BlockingMonitor(() => now);
      quiet.measure('roomTick', () => { now += STALL_MS * 2; });
      expect(logs.records).toEqual([]);
      expect(quiet.drain().sections.roomTick).toMatchObject({ stalls: 1 });
    } finally {
      logs.restore();
    }
  });

  it('counts every section and returns its value unchanged', () => {
    const { monitor, spend } = controlled();
    expect(monitor.measure('roomTick', () => { spend(2); return 'ticked'; })).toBe('ticked');
    monitor.measure('roomTick', () => spend(4));
    monitor.measure('replayHash', () => spend(1));
    expect(monitor.drain()).toEqual({
      sections: {
        replayHash: { count: 1, totalMs: 1, maxMs: 1, stalls: 0 },
        roomTick: { count: 2, totalMs: 6, maxMs: 4, stalls: 0 },
      },
      unattributedStalls: 0, suppressedLogs: 0,
    });
    expect(monitor.drain().sections).toEqual({});
  });

  it('still records a section that throws, and rethrows its error', () => {
    const { monitor, spend } = controlled();
    expect(() => monitor.measure('requestJson', () => { spend(3); throw new SyntaxError('bad'); })).toThrow('bad');
    expect(monitor.drain().sections.requestJson).toMatchObject({ count: 1, maxMs: 3 });
  });

  it('logs one stall per outermost section, naming its slowest inner section', () => {
    const logs = captureLogs('warn');
    try {
      const { monitor, spend } = controlled();
      monitor.measure('roomTick', () => {
        monitor.measure('botPlan', () => spend(STALL_MS + 10));
        monitor.measure('simulate', () => spend(5));
      });
      monitor.measure('roomTick', () => spend(STALL_MS - 1));
      expect(logs.records).toEqual([expect.objectContaining({
        event: 'mainThreadStall', section: 'roomTick', durationMs: STALL_MS + 15, inside: 'botPlan', insideMs: STALL_MS + 10,
      })]);
      expect(monitor.drain().sections).toEqual({
        botPlan: { count: 1, totalMs: STALL_MS + 10, maxMs: STALL_MS + 10, stalls: 1 },
        roomTick: { count: 2, totalMs: 2 * STALL_MS + 14, maxMs: STALL_MS + 15, stalls: 1 },
        simulate: { count: 1, totalMs: 5, maxMs: 5, stalls: 0 },
      });
    } finally {
      logs.restore();
    }
  });

  it('caps stall log lines per window and counts the rest', () => {
    const logs = captureLogs('warn');
    try {
      const { monitor, spend } = controlled();
      for (let index = 0; index < 25; index++) monitor.measure('tacticsCpu', () => spend(STALL_MS));
      expect(logs.records).toHaveLength(20);
      expect(monitor.drain()).toMatchObject({ suppressedLogs: 5, sections: { tacticsCpu: { stalls: 25 } } });
      monitor.measure('tacticsCpu', () => spend(STALL_MS));
      expect(logs.records).toHaveLength(21);
    } finally {
      logs.restore();
    }
  });

  it('reports a long event-loop delay that no section explains, but not one a section explains', () => {
    vi.useFakeTimers();
    const logs = captureLogs('warn');
    const { monitor, spend } = controlled();
    const probe = (gapMs: number) => { spend(gapMs); vi.advanceTimersByTime(50); };
    try {
      monitor.start(() => ({ rooms: 2 }));
      probe(50);
      expect(monitor.drain().unattributedStalls).toBe(0);

      // Something unmeasured held the thread for 250 ms before the probe could run.
      probe(300);
      expect(logs.records).toEqual([expect.objectContaining({ event: 'unattributedStall', lagMs: 250, rooms: 2 })]);
      expect(monitor.drain().unattributedStalls).toBe(1);

      // The same delay caused by a measured section is already logged as that section's stall.
      monitor.measure('tacticsCpu', () => spend(240));
      probe(60);
      expect(logs.records.map((record) => record.event)).toEqual(['unattributedStall', 'mainThreadStall']);
      expect(monitor.drain().unattributedStalls).toBe(0);
    } finally {
      monitor.stop();
      logs.restore();
    }
  });
});
