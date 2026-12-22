import { describe, expect, it } from 'vitest';
import { BASELINE_MS, WINDOW_TAIL_MS, parseRows, readShardLogs, roomFindings, roomQuery, serverMetrics, shardQuery } from './canaryLogs.mjs';

const started = Date.parse('2026-10-08T12:00:00Z');
const finished = started + 3 * 60_000;
const row = (line) => ({ TimeGenerated: new Date(line.at ?? started).toISOString(), ResultDescription: JSON.stringify({ ts: new Date(line.at ?? started).toISOString(), level: 'info', shard: 0, instance: 'b', ...line, at: undefined }) });
const summary = (at, overrides = {}) => ({
  event: 'trafficSummary', at, counts: {}, rssMb: 120, cpuPercent: 12, eventLoop: { p50Ms: 10, p99Ms: 12, maxMs: 20 },
  clock: { ticks: 3600, roomSeconds: 60, tickRate: 60, slowIntervals: 0, clampedIntervals: 0 },
  blocking: { sections: { roomTick: { count: 10, totalMs: 5, maxMs: 2, stalls: 0 } }, unattributedStalls: 0, suppressedLogs: 0 }, ...overrides,
});
const wire = (overrides = {}) => ({
  fullSnapshots: 4, deltas: 76, snapshotBytes: 40_000, maxSnapshotBytes: 1500, maxDeltaBytes: 400, bytesOut: 45_000, maxRecipients: 2, restored: false, ...overrides,
});
const report = { pages: {
  host: { rounds: [{ matchId: 'm1', snapshotBytes: 20_000 }, { matchId: 'm2', snapshotBytes: 21_000 }] },
  guest: { rounds: [{ matchId: 'm1', snapshotBytes: 20_000 }, { matchId: 'm2', snapshotBytes: 21_000 }] },
} };

describe('canary shard logs', () => {
  it('builds bounded queries and refuses malformed room codes or shards', () => {
    expect(roomQuery('ABC234', started)).toContain("has 'ABC234'");
    expect(() => roomQuery("A' or 1", started)).toThrow('Invalid room code');
    const kql = shardQuery(0, started - BASELINE_MS, finished);
    expect(kql).toContain('toint(j.shard) == 0');
    expect(kql).toContain('take 5000');
    expect(() => shardQuery('0', started, finished)).toThrow('Invalid shard');
  });

  it('parses log rows and skips anything that is not a JSON log line', () => {
    const lines = parseRows([row({ event: 'roomCreated', code: 'ABC234' }), { TimeGenerated: 'x', ResultDescription: 'plain text' }]);
    expect(lines).toEqual([expect.objectContaining({ event: 'roomCreated', code: 'ABC234', at: started })]);
  });

  it('sums the active process minute summaries, stalls and warnings in the window only', () => {
    const lines = parseRows([
      row(summary(started + 60_000, { counts: { 'socket badFrame': 1, 'socket backpressure': 2, 'store busy scores.top': 3, 'http /leaderboard 503': 4, 'http /health 200': 9 } })),
      row(summary(started + 120_000, { cpuPercent: 40, eventLoop: { p99Ms: 55, maxMs: 300 }, clock: { ticks: 3000, roomSeconds: 60, tickRate: 50, slowIntervals: 3, clampedIntervals: 1 },
        blocking: { sections: { roomTick: { count: 1, totalMs: 260, maxMs: 260, stalls: 1 } }, unattributedStalls: 1, suppressedLogs: 0 } })),
      row(summary(started + 180_000, { clock: { ticks: 0, roomSeconds: 0, tickRate: null } })),
      row(summary(started + 120_000, { instance: 'a', cpuPercent: 99 })),
      row({ event: 'mainThreadStall', level: 'warn', at: started + 100_000, section: 'roomTick', durationMs: 260 }),
      row({ event: 'serverListening', at: started + 30_000 }),
      row({ event: 'storeOperationFailed', level: 'warn', at: started + 30_000 }),
      row({ event: 'httpHandlerFailed', level: 'error', at: started + 30_000 }),
      row(summary(started - 30 * 60_000, { cpuPercent: 5 })),
    ]);
    const window = serverMetrics(lines, { instance: 'b', fromMs: started, toMs: finished + WINDOW_TAIL_MS });
    expect(window.metrics).toEqual({
      'server.restarts': 1, 'server.crashes': 0, 'server.badFrames': 1, 'server.backpressure': 2, 'server.clampedIntervals': 1,
      'server.slowIntervals': 3, 'server.minTickRate': 50, 'server.loopP99MaxMs': 55, 'server.loopMaxMs': 300, 'server.cpuMaxPercent': 40,
      'server.rssMaxMb': 120, 'server.stalls': 2, 'server.stallMaxMs': 260, 'server.storeBusy': 3, 'server.http5xx': 4,
      'server.errorLines': 1, 'server.warnLines': 1,
    });
    expect(window.events).toEqual([['storeOperationFailed', 1], ['httpHandlerFailed', 1]]);
    const baseline = serverMetrics(lines, { instance: 'b', fromMs: started - BASELINE_MS, toMs: started });
    expect(baseline.metrics['server.cpuMaxPercent']).toBe(5);
    expect(baseline.summaries).toBe(1);
    const idle = serverMetrics(parseRows([row(summary(started, { clock: { ticks: 0, roomSeconds: 0, tickRate: null, slowIntervals: 0, clampedIntervals: 0 } }))]),
      { instance: 'b', fromMs: started, toMs: finished });
    expect(idle.metrics).toMatchObject({ 'server.slowIntervals': null, 'server.clampedIntervals': null, 'server.minTickRate': null });
  });

  it('checks each round of server wire stats against the bytes both browsers received', () => {
    const lines = parseRows([
      row({ event: 'roomCreated', code: 'ABC234' }),
      row({ event: 'gameFinished', room: 'ABC234', length: 1200, at: started + 120_000, wire: wire({ snapshotBytes: 42_000, deltas: 70, fullSnapshots: 10 }) }),
      row({ event: 'gameFinished', room: 'ABC234', length: 1200, at: started + 60_000, wire: wire() }),
      row({ event: 'roomClosed', code: 'ABC234', reason: 'hostLeft' }),
    ]);
    const findings = roomFindings(lines, 'ABC234', report);
    expect(findings).toMatchObject({ created: true, closedReason: 'hostLeft', games: 2, notes: [] });
    expect(findings.metrics['server.wireDeltaShare']).toBeCloseTo(0.875);
    expect(findings.metrics['server.wireMismatch']).toBe(0);
    expect(findings.metrics['server.snapshotKBpsPerRecipient']).toBeCloseTo(42_000 / 2 / 20 / 1024);

    const old = roomFindings(parseRows([row({ event: 'gameFinished', room: 'ABC234', length: 1200 })]), 'ABC234', report);
    expect(old.metrics['server.wireDeltaShare']).toBeNull();
    expect(old.notes).toEqual(['gameFinished has no wire stats: the shard predates them']);
    const restored = roomFindings(parseRows([row({ event: 'gameFinished', room: 'ABC234', length: 1200, wire: wire({ restored: true }) })]), 'ABC234', report);
    expect(restored.metrics['server.wireMismatch']).toBeNull();
  });

  it('waits for both games and the summary after the game, then gives up at the deadline', async () => {
    let clock = 0;
    const games = [row({ event: 'gameFinished', room: 'ABC234', length: 600, wire: wire() }), row({ event: 'gameFinished', room: 'ABC234', length: 600, wire: wire() })];
    const roomResponses = [[], games];
    const shardResponses = [[row(summary(finished - 1))], [row(summary(finished - 1)), row(summary(finished + 59_000))]];
    const next = (list) => (list.length > 1 ? list.shift() : list[0]);
    const queries = [];
    const query = async (kql) => {
      const room = kql.includes("has 'ABC234'");
      queries.push(room ? 'room' : 'shard');
      return next(room ? roomResponses : shardResponses);
    };
    const result = await readShardLogs({
      query, code: 'ABC234', shard: 0, instance: 'b', startedAt: started, finishedAt: finished, rounds: 2, report,
      now: () => clock, sleep: async (ms) => { clock += ms; }, pollMs: 30_000, waitMs: 600_000,
    });
    expect(queries).toEqual(['room', 'room', 'shard', 'room', 'shard']);
    expect(result.complete).toBe(true);
    expect(result.room.games).toBe(2);
    expect(result.notes).toEqual([]);

    clock = 0;
    const empty = await readShardLogs({
      query: async () => [], code: 'ABC234', shard: 0, instance: 'b', startedAt: started, finishedAt: finished, rounds: 2, report,
      now: () => clock, sleep: async (ms) => { clock += ms; }, pollMs: 30_000, waitMs: 90_000,
    });
    expect(empty.complete).toBe(false);
    expect(empty.notes).toEqual(['logs were still incomplete when the wait ended']);
    expect(empty.metrics['server.minTickRate']).toBeNull();
  });
});
