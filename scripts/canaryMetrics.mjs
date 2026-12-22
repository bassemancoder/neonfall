// Pure judging for the production canary: flattens a run into named numbers, checks the fixed
// limits, and compares against recent passing runs and the shard's previous hour.

/** Lower is better unless `better` is 'higher'. `floor` is the smallest change worth a drift warning. */
export const METRICS = {
  'browser.errors': { unit: 'count', floor: 1 },
  'browser.connectMs': { unit: 'ms', floor: 100 },
  'browser.snapshotGapP95Ms': { unit: 'ms', floor: 20 },
  'browser.snapshotGapMaxMs': { unit: 'ms', floor: 100 },
  'browser.pingP95Ms': { unit: 'ms', floor: 20 },
  'browser.inputToOwnP95Ms': { unit: 'ms', floor: 30 },
  'browser.inputToPeerP95Ms': { unit: 'ms', floor: 30 },
  'browser.snapshotKBps': { unit: 'KB/s', floor: 1 },
  'browser.receivedKBps': { unit: 'KB/s', floor: 1 },
  'browser.sentKBps': { unit: 'KB/s', floor: 0.5 },
  'browser.deltaBytesP95': { unit: 'B', floor: 100 },
  'browser.fullBytesP95': { unit: 'B', floor: 200 },
  'browser.fullShare': { unit: 'ratio', floor: 0.03 },
  'browser.compressionRatio': { unit: 'x', floor: 0.5, better: 'higher' },
  'server.restarts': { unit: 'count', floor: 1 },
  'server.crashes': { unit: 'count', floor: 1 },
  'server.badFrames': { unit: 'count', floor: 1 },
  'server.backpressure': { unit: 'count', floor: 1 },
  'server.clampedIntervals': { unit: 'count', floor: 1 },
  'server.slowIntervals': { unit: 'count', floor: 5 },
  'server.minTickRate': { unit: 'Hz', floor: 1, better: 'higher' },
  'server.loopP99MaxMs': { unit: 'ms', floor: 10 },
  'server.loopMaxMs': { unit: 'ms', floor: 50 },
  'server.cpuMaxPercent': { unit: '%', floor: 10 },
  'server.rssMaxMb': { unit: 'MB', floor: 50 },
  'server.stalls': { unit: 'count', floor: 1 },
  'server.stallMaxMs': { unit: 'ms', floor: 50 },
  'server.storeBusy': { unit: 'count', floor: 1 },
  'server.http5xx': { unit: 'count', floor: 1 },
  'server.errorLines': { unit: 'count', floor: 1 },
  'server.warnLines': { unit: 'count', floor: 3 },
  'server.wireDeltaShare': { unit: 'ratio', floor: 0.05, better: 'higher' },
  'server.wireMismatch': { unit: 'ratio', floor: 0.02 },
  'server.snapshotKBpsPerRecipient': { unit: 'KB/s', floor: 1 },
};

/** Fixed limits: `fail` stops the run, `warn` only reports. */
export const CANARY_BUDGETS = {
  'browser.errors': { max: 0, severity: 'fail' },
  'browser.connectMs': { max: 3000, severity: 'fail' },
  'browser.snapshotGapP95Ms': { max: 150, severity: 'fail' },
  'browser.snapshotGapMaxMs': { max: 1000, severity: 'fail' },
  'browser.pingP95Ms': { max: 500, severity: 'fail' },
  'browser.inputToOwnP95Ms': { max: 500, severity: 'fail' },
  'browser.inputToPeerP95Ms': { max: 600, severity: 'fail' },
  'browser.snapshotKBps': { max: 40, severity: 'fail' },
  'browser.fullShare': { min: 0.02, max: 0.2, severity: 'fail' },
  'server.restarts': { max: 0, severity: 'fail' },
  'server.crashes': { max: 0, severity: 'fail' },
  'server.badFrames': { max: 0, severity: 'fail' },
  'server.backpressure': { max: 0, severity: 'fail' },
  'server.clampedIntervals': { max: 0, severity: 'fail' },
  'server.minTickRate': { min: 58, severity: 'fail' },
  'server.loopP99MaxMs': { max: 50, severity: 'fail' },
  'server.wireDeltaShare': { min: 0.8, severity: 'fail' },
  'server.wireMismatch': { max: 0.1, severity: 'fail' },
  'server.stallMaxMs': { max: 200, severity: 'warn' },
  'server.stalls': { max: 0, severity: 'warn' },
  'server.cpuMaxPercent': { max: 80, severity: 'warn' },
  'server.storeBusy': { max: 0, severity: 'warn' },
  'server.http5xx': { max: 0, severity: 'warn' },
  'server.errorLines': { max: 0, severity: 'warn' },
};

const worst = (values, better = 'lower') => {
  const present = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (present.length === 0) return null;
  return better === 'higher' ? Math.min(...present) : Math.max(...present);
};

/** The browser report's numbers, taking the worse of the two pages. */
export function browserMetrics(report) {
  const pages = Object.values(report.pages ?? {});
  const pick = (read, better) => worst(pages.map(read), better);
  return {
    'browser.errors': pages.reduce((total, page) => total + (page.errors?.length ?? 0), 0) + (report.completed ? 0 : 1),
    'browser.connectMs': pick((page) => page.connectMs?.max),
    'browser.snapshotGapP95Ms': pick((page) => page.snapshotGapMs?.p95),
    'browser.snapshotGapMaxMs': pick((page) => page.snapshotGapMs?.max),
    'browser.pingP95Ms': pick((page) => page.pingMs?.p95),
    'browser.inputToOwnP95Ms': pick((page) => page.inputToOwnSnapshotMs?.p95),
    'browser.inputToPeerP95Ms': pick((page) => page.inputToPeerSnapshotMs?.p95),
    'browser.snapshotKBps': pick((page) => page.snapshotKBps),
    'browser.receivedKBps': pick((page) => page.receivedKBps),
    'browser.sentKBps': pick((page) => page.sentKBps),
    'browser.deltaBytesP95': pick((page) => page.deltaBytes?.p95),
    'browser.fullBytesP95': pick((page) => page.fullBytes?.p95),
    'browser.fullShare': pick((page) => page.fullShare),
    'browser.compressionRatio': pick((page) => page.compressionRatio, 'higher'),
  };
}

/** Limits from CANARY_BUDGETS, optionally overridden with a JSON object in NEONFALL_CANARY_BUDGETS. */
export function budgetsFrom(override) {
  if (!override) return CANARY_BUDGETS;
  const parsed = JSON.parse(override);
  const budgets = { ...CANARY_BUDGETS };
  for (const [key, value] of Object.entries(parsed)) {
    if (!(key in METRICS)) throw new Error(`Unknown canary metric ${key}`);
    budgets[key] = { severity: 'fail', ...budgets[key], ...value };
  }
  return budgets;
}

/** One verdict per budgeted metric; a missing value is `unavailable`, never a failure. */
export function evaluateBudgets(metrics, budgets = CANARY_BUDGETS) {
  return Object.entries(budgets).map(([key, budget]) => {
    const value = metrics[key];
    if (typeof value !== 'number') return { key, value: null, budget, status: 'unavailable' };
    const breached = (budget.max !== undefined && value > budget.max) || (budget.min !== undefined && value < budget.min);
    return { key, value, budget, status: breached ? budget.severity : 'ok' };
  });
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** True when `value` is worse than `reference` by both the ratio and the metric's absolute floor. */
export function drifted(key, value, reference, ratio = 1.5) {
  const metric = METRICS[key];
  if (!metric || typeof value !== 'number' || typeof reference !== 'number') return false;
  const change = metric.better === 'higher' ? reference - value : value - reference;
  if (change < metric.floor) return false;
  return metric.better === 'higher' ? value * ratio < reference : value > reference * ratio;
}

/** Drift warnings against the median of the last `window` passing runs, needing at least three of them. */
export function compareHistory(metrics, history, window = 10) {
  const passing = history.filter((entry) => entry.passed).slice(-window);
  if (passing.length < 3) return { median: {}, warnings: [] };
  const medians = {};
  const warnings = [];
  for (const key of Object.keys(METRICS)) {
    const reference = median(passing.map((entry) => entry.metrics?.[key]).filter((value) => typeof value === 'number'));
    if (reference === null) continue;
    medians[key] = reference;
    if (drifted(key, metrics[key], reference)) warnings.push({ key, value: metrics[key], reference, against: 'history' });
  }
  return { median: medians, warnings };
}

/** Server metrics in the run window against the shard's previous hour. */
export function compareBaseline(window, baseline) {
  const warnings = [];
  for (const key of Object.keys(window)) {
    if (drifted(key, window[key], baseline?.[key])) warnings.push({ key, value: window[key], reference: baseline[key], against: 'baseline' });
  }
  return warnings;
}

export function trimHistory(lines, keep = 200) {
  return lines.slice(-keep);
}
