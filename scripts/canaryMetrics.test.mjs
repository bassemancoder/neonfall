import { describe, expect, it } from 'vitest';
import {
  CANARY_BUDGETS, METRICS, browserMetrics, budgetsFrom, compareBaseline, compareHistory, drifted, evaluateBudgets, trimHistory,
} from './canaryMetrics.mjs';

const page = (overrides = {}) => ({
  connectMs: { max: 300 }, snapshotGapMs: { p95: 60, max: 120 }, pingMs: { p95: 40 },
  inputToOwnSnapshotMs: { p95: 90 }, inputToPeerSnapshotMs: { p95: 110 }, snapshotKBps: 5, receivedKBps: 6, sentKBps: 0.4,
  deltaBytes: { p95: 220 }, fullBytes: { p95: 900 }, fullShare: 0.05, compressionRatio: 5, errors: [], ...overrides,
});

describe('canary metrics', () => {
  it('takes the worse page for each metric and counts every error plus an unfinished run', () => {
    const metrics = browserMetrics({ completed: false, pages: {
      host: page({ snapshotGapMs: { p95: 80, max: 400 }, compressionRatio: 6, errors: ['console: boom'] }),
      guest: page({ pingMs: { p95: 70 }, compressionRatio: 4, inputToPeerSnapshotMs: { p95: null } }),
    } });
    expect(metrics).toMatchObject({
      'browser.errors': 2, 'browser.snapshotGapP95Ms': 80, 'browser.snapshotGapMaxMs': 400, 'browser.pingP95Ms': 70,
      'browser.compressionRatio': 4, 'browser.inputToPeerP95Ms': 110,
    });
    for (const key of Object.keys(metrics)) expect(METRICS).toHaveProperty([key]);
  });

  it('fails only fail-severity breaches, at the exact limits, and leaves missing values unavailable', () => {
    const verdicts = evaluateBudgets({
      'browser.snapshotGapP95Ms': 150, 'browser.snapshotGapMaxMs': 1000.1, 'browser.fullShare': 0.02,
      'server.minTickRate': 57.9, 'server.cpuMaxPercent': 95,
    });
    const status = Object.fromEntries(verdicts.map((verdict) => [verdict.key, verdict.status]));
    expect(status).toMatchObject({
      'browser.snapshotGapP95Ms': 'ok', 'browser.snapshotGapMaxMs': 'fail', 'browser.fullShare': 'ok',
      'server.minTickRate': 'fail', 'server.cpuMaxPercent': 'warn', 'server.wireMismatch': 'unavailable',
    });
    expect(verdicts).toHaveLength(Object.keys(CANARY_BUDGETS).length);
    for (const key of Object.keys(CANARY_BUDGETS)) expect(METRICS).toHaveProperty([key]);
  });

  it('accepts JSON budget overrides for known metrics only', () => {
    const budgets = budgetsFrom('{"browser.snapshotGapP95Ms":{"max":1},"server.slowIntervals":{"max":2}}');
    expect(budgets['browser.snapshotGapP95Ms']).toEqual({ max: 1, severity: 'fail' });
    expect(budgets['server.slowIntervals']).toEqual({ max: 2, severity: 'fail' });
    expect(budgetsFrom(undefined)).toBe(CANARY_BUDGETS);
    expect(() => budgetsFrom('{"browser.nope":{"max":1}}')).toThrow('Unknown canary metric');
  });

  it('needs both the ratio and the absolute floor to call a drift, in the right direction', () => {
    expect(drifted('browser.snapshotGapP95Ms', 100, 60)).toBe(true);
    expect(drifted('browser.snapshotGapP95Ms', 30, 15)).toBe(false);
    expect(drifted('browser.snapshotGapP95Ms', 80, 60)).toBe(false);
    expect(drifted('server.stalls', 1, 0)).toBe(true);
    expect(drifted('server.minTickRate', 38, 60)).toBe(true);
    expect(drifted('server.minTickRate', 59.5, 60)).toBe(false);
    expect(drifted('browser.compressionRatio', 6, 4)).toBe(false);
    expect(drifted('browser.snapshotGapP95Ms', null, 60)).toBe(false);
  });

  it('compares with the median of the last ten passing runs once three exist', () => {
    const run = (gap, passed = true) => ({ passed, metrics: { 'browser.snapshotGapP95Ms': gap } });
    expect(compareHistory({ 'browser.snapshotGapP95Ms': 500 }, [run(50), run(50)]).warnings).toEqual([]);
    const history = [run(400), ...Array.from({ length: 10 }, () => run(50)), run(999, false), run(60)];
    const result = compareHistory({ 'browser.snapshotGapP95Ms': 120 }, history);
    expect(result.median['browser.snapshotGapP95Ms']).toBe(50);
    expect(result.warnings).toEqual([{ key: 'browser.snapshotGapP95Ms', value: 120, reference: 50, against: 'history' }]);
    expect(compareHistory({ 'browser.snapshotGapP95Ms': 70 }, history).warnings).toEqual([]);
  });

  it('compares server metrics with the previous hour and keeps the latest history lines', () => {
    expect(compareBaseline({ 'server.loopP99MaxMs': 40, 'server.stalls': 0 }, { 'server.loopP99MaxMs': 12, 'server.stalls': 0 }))
      .toEqual([{ key: 'server.loopP99MaxMs', value: 40, reference: 12, against: 'baseline' }]);
    expect(compareBaseline({ 'server.stalls': 2 }, undefined)).toEqual([]);
    expect(trimHistory([1, 2, 3, 4], 2)).toEqual([3, 4]);
  });
});
