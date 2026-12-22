import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ACTIVE_E2E_RUN_MS, pruneE2ERuns } from './e2e-artifacts.mjs';

const NOW = Date.parse('2026-10-10T12:00:00Z');
const runId = (index) => `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000`;

describe('browser run pruning', () => {
  let root;
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  /** A run directory last touched `ageMs` ago, with one test folder inside it. */
  const run = (index, ageMs, testAgeMs = ageMs) => {
    const path = join(root, runId(index));
    const test = join(path, 'some-test-desktop');
    mkdirSync(test, { recursive: true });
    writeFileSync(join(test, 'trace.zip'), 'x');
    const at = (age) => new Date(NOW - age);
    utimesSync(test, at(testAgeMs), at(testAgeMs));
    utimesSync(path, at(ageMs), at(ageMs));
    return runId(index);
  };

  it('keeps the two newest runs and deletes the rest, leaving other files alone', () => {
    root = mkdtempSync(join(tmpdir(), 'neonfall-e2e-prune-'));
    const ids = [1, 2, 3, 4].map((index) => run(index, (index + 1) * 3_600_000));
    writeFileSync(join(root, '.last-run.json'), '{}');
    mkdirSync(join(root, 'not-a-run'));
    expect(pruneE2ERuns({ root, now: NOW })).toEqual({ removed: [ids[2], ids[3]], kept: [ids[0], ids[1]] });
    expect(readdirSync(root).sort()).toEqual(['.last-run.json', ids[0], ids[1], 'not-a-run'].sort());
  });

  it('spares an older run that another session is still writing to', () => {
    root = mkdtempSync(join(tmpdir(), 'neonfall-e2e-prune-'));
    const newest = run(1, 60_000);
    const second = run(2, 120_000);
    const writing = run(3, 5 * 3_600_000, ACTIVE_E2E_RUN_MS - 1);
    expect(pruneE2ERuns({ root, now: NOW })).toEqual({ removed: [], kept: [newest, second, writing] });
    const stale = run(4, 6 * 3_600_000);
    expect(pruneE2ERuns({ root, now: NOW }).removed).toEqual([stale]);
  });

  it('does nothing without a test-results directory', () => {
    expect(pruneE2ERuns({ root: join(tmpdir(), 'neonfall-missing-test-results'), now: NOW })).toEqual({ removed: [], kept: [] });
  });
});
