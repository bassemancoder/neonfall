// Reads shard 0's own logs for a canary run from Log Analytics: the canary room's lines, and the
// shard's minute summaries, stalls and warnings in the run window and the hour before it.

const SHARD_EVENTS = ['trafficSummary', 'mainThreadStall', 'unattributedStall', 'serverListening', 'processCrashed', 'processStopping'];
/** Each minute summary covers the minute before it, so the first one at or after the end covers the end. */
export const WINDOW_TAIL_MS = 65_000;
export const BASELINE_MS = 60 * 60_000;

const kqlDate = (ms) => `datetime(${new Date(ms).toISOString()})`;

export function roomQuery(code, sinceMs) {
  if (!/^[A-Z0-9]{6}$/.test(code)) throw new Error(`Invalid room code ${code}`);
  return [
    'ContainerAppConsoleLogs',
    `| where TimeGenerated > ${kqlDate(sinceMs)}`,
    `| where Log has '${code}'`,
    '| project TimeGenerated, ResultDescription = Log',
  ].join('\n');
}

export function shardQuery(shard, fromMs, toMs) {
  if (!Number.isInteger(shard)) throw new Error(`Invalid shard ${shard}`);
  const events = SHARD_EVENTS.map((event) => `'${event}'`).join(', ');
  return [
    'ContainerAppConsoleLogs',
    `| where TimeGenerated between (${kqlDate(fromMs)} .. ${kqlDate(toMs)})`,
    `| where Log has_any (${events}, 'warn', 'error')`,
    '| extend j = parse_json(Log)',
    `| where toint(j.shard) == ${shard}`,
    `| where tostring(j.event) in (${events}) or tostring(j.level) in ('warn', 'error')`,
    '| project TimeGenerated, ResultDescription = Log',
    '| take 5000',
  ].join('\n');
}

/** Rows from `az monitor log-analytics query -o json` (each line projected as ResultDescription), as parsed log lines. */
export function parseRows(rows) {
  return rows.flatMap((row) => {
    try {
      const line = JSON.parse(row.ResultDescription);
      const at = Date.parse(line.ts ?? row.TimeGenerated);
      return line && typeof line.event === 'string' && Number.isFinite(at) ? [{ ...line, at }] : [];
    } catch {
      return [];
    }
  });
}

const sum = (values) => values.reduce((total, value) => total + (Number(value) || 0), 0);
const maxOf = (values) => {
  const present = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  return present.length ? Math.max(...present) : null;
};

/** Shard health from one process's lines in [fromMs, toMs). */
export function serverMetrics(lines, { instance, fromMs, toMs }) {
  const own = lines.filter((line) => line.at >= fromMs && line.at < toMs && (instance === undefined || line.instance === instance));
  const summaries = own.filter((line) => line.event === 'trafficSummary');
  const counted = (match) => sum(summaries.flatMap((line) => Object.entries(line.counts ?? {}).filter(([key]) => match(key)).map(([, value]) => value)));
  const stallLines = own.filter((line) => line.event === 'mainThreadStall' || line.event === 'unattributedStall');
  const sections = summaries.flatMap((line) => Object.values(line.blocking?.sections ?? {}));
  const ticking = summaries.filter((line) => typeof line.clock?.tickRate === 'number' && line.clock.ticks > 0);
  const warnLines = own.filter((line) => line.level === 'warn' && !stallLines.includes(line));
  const errorLines = own.filter((line) => line.level === 'error');
  return {
    metrics: {
      'server.restarts': own.filter((line) => line.event === 'serverListening').length,
      'server.crashes': own.filter((line) => line.event === 'processCrashed').length,
      'server.badFrames': counted((key) => key === 'socket textFrame' || key === 'socket badFrame'),
      'server.backpressure': counted((key) => key === 'socket backpressure'),
      'server.clampedIntervals': ticking.length ? sum(summaries.map((line) => line.clock?.clampedIntervals)) : null,
      'server.slowIntervals': ticking.length ? sum(summaries.map((line) => line.clock?.slowIntervals)) : null,
      'server.minTickRate': ticking.length ? Math.min(...ticking.map((line) => line.clock.tickRate)) : null,
      'server.loopP99MaxMs': maxOf(summaries.map((line) => line.eventLoop?.p99Ms)),
      'server.loopMaxMs': maxOf(summaries.map((line) => line.eventLoop?.maxMs)),
      'server.cpuMaxPercent': maxOf(summaries.map((line) => line.cpuPercent)),
      'server.rssMaxMb': maxOf(summaries.map((line) => line.rssMb)),
      'server.stalls': summaries.length
        ? sum(sections.map((section) => section.stalls)) + sum(summaries.map((line) => line.blocking?.unattributedStalls))
        : stallLines.length,
      'server.stallMaxMs': maxOf([...stallLines.map((line) => line.durationMs ?? line.lagMs),
        ...sections.filter((section) => section.stalls > 0).map((section) => section.maxMs)]) ?? 0,
      'server.storeBusy': counted((key) => key.startsWith('store busy')),
      'server.http5xx': counted((key) => /^http .* 5\d\d$/.test(key)),
      'server.errorLines': errorLines.length,
      'server.warnLines': warnLines.length,
    },
    summaries: summaries.length,
    events: Object.entries([...warnLines, ...errorLines].reduce((counts, line) => {
      counts[line.event] = (counts[line.event] ?? 0) + 1;
      return counts;
    }, {})).sort(([, a], [, b]) => b - a),
  };
}

/** The canary room's own lines, with each finished round's server wire stats checked against the browsers. */
export function roomFindings(lines, code, report) {
  const games = lines.filter((line) => line.event === 'gameFinished' && line.room === code).sort((a, b) => a.at - b.at);
  const closed = lines.find((line) => line.event === 'roomClosed' && line.code === code);
  const created = lines.some((line) => line.event === 'roomCreated' && line.code === code);
  const pages = Object.values(report.pages ?? {});
  const browserBytes = new Map();
  for (const page of pages) {
    for (const round of page.rounds ?? []) browserBytes.set(round.matchId, (browserBytes.get(round.matchId) ?? 0) + round.snapshotBytes);
  }
  const browserRounds = [...browserBytes.values()];
  const wired = games.filter((game) => game.wire && typeof game.wire.snapshotBytes === 'number');
  const metrics = { 'server.wireDeltaShare': null, 'server.wireMismatch': null, 'server.snapshotKBpsPerRecipient': null };
  if (wired.length > 0 && wired.length === games.length) {
    metrics['server.wireDeltaShare'] = Math.min(...wired.map(({ wire }) => wire.deltas / Math.max(1, wire.fullSnapshots + wire.deltas)));
    metrics['server.snapshotKBpsPerRecipient'] = Math.max(...wired.map((game) =>
      game.wire.snapshotBytes / Math.max(1, game.wire.maxRecipients) / Math.max(1, game.length / 60) / 1024));
    if (browserRounds.length === wired.length && !wired.some(({ wire }) => wire.restored)) {
      metrics['server.wireMismatch'] = Math.max(...wired.map(({ wire }, index) =>
        Math.abs(wire.snapshotBytes - browserRounds[index]) / Math.max(1, wire.snapshotBytes)));
    }
  }
  return {
    created, closedReason: closed?.reason ?? null, games: games.length,
    wire: games.map((game) => game.wire ?? null),
    notes: [
      ...(games.length > 0 && wired.length < games.length ? ['gameFinished has no wire stats: the shard predates them'] : []),
      ...(wired.some(({ wire }) => wire.restored) ? ['a round was restored by handover, so its wire stats are partial'] : []),
    ],
    metrics,
  };
}

/**
 * Waits for both rounds' gameFinished lines (Log Analytics ingests minutes late) and a summary covering
 * the game's end, then reads the window and the previous hour. `query(kql)` returns parsed rows.
 */
export async function readShardLogs({
  query, code, shard, instance, startedAt, finishedAt, rounds, report,
  waitMs = 10 * 60_000, pollMs = 30_000, now = Date.now, sleep = (ms) => new Promise((done) => setTimeout(done, ms)), progress = () => {},
}) {
  const fromMs = startedAt;
  const toMs = finishedAt + WINDOW_TAIL_MS;
  const deadline = now() + waitMs;
  let roomLines = [];
  let shardLines = [];
  let complete = false;
  for (;;) {
    roomLines = parseRows(await query(roomQuery(code, fromMs)));
    const games = roomLines.filter((line) => line.event === 'gameFinished' && line.room === code).length;
    if (games >= rounds) {
      shardLines = parseRows(await query(shardQuery(shard, fromMs - BASELINE_MS, toMs)));
      complete = shardLines.some((line) => line.event === 'trafficSummary' && line.instance === instance && line.at >= finishedAt);
      if (complete) break;
    }
    if (now() + pollMs > deadline) break;
    progress(games >= rounds ? 'waiting for the minute summary after the game' : `waiting for gameFinished lines (${games}/${rounds})`);
    await sleep(pollMs);
  }
  if (shardLines.length === 0) shardLines = parseRows(await query(shardQuery(shard, fromMs - BASELINE_MS, toMs)));
  const window = serverMetrics(shardLines, { instance, fromMs, toMs });
  const baseline = serverMetrics(shardLines, { instance, fromMs: fromMs - BASELINE_MS, toMs: fromMs });
  const room = roomFindings(roomLines, code, report);
  return {
    complete, window, baseline, room,
    metrics: { ...window.metrics, ...room.metrics },
    notes: [...(complete ? [] : ['logs were still incomplete when the wait ended']), ...room.notes],
  };
}
