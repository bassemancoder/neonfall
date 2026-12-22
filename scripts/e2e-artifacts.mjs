import { readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from './release.mjs';

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const KEEP_E2E_RUNS = 2;
/** A run touched this recently may belong to another session's suite that is still writing. */
export const ACTIVE_E2E_RUN_MS = 15 * 60_000;

function lastActivity(path) {
  let latest = statSync(path).mtimeMs;
  for (const entry of readdirSync(path)) {
    try { latest = Math.max(latest, statSync(join(path, entry)).mtimeMs); } catch { /* Removed meanwhile. */ }
  }
  return latest;
}

/** Deletes all but the newest browser run directories under test-results, sparing any still active. */
export function pruneE2ERuns({ root = join(ROOT, 'test-results'), keep = KEEP_E2E_RUNS, now = Date.now(), activeMs = ACTIVE_E2E_RUN_MS } = {}) {
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return { removed: [], kept: [] }; }
  const runs = entries.filter((entry) => entry.isDirectory() && RUN_ID.test(entry.name)).flatMap((entry) => {
    const path = join(root, entry.name);
    try { return [{ name: entry.name, path, at: lastActivity(path) }]; } catch { return []; }
  }).sort((left, right) => right.at - left.at);
  const removed = [];
  const kept = [];
  for (const [index, run] of runs.entries()) {
    if (index < keep || now - run.at < activeMs) {
      kept.push(run.name);
      continue;
    }
    try {
      rmSync(run.path, { recursive: true, force: true, maxRetries: 3 });
      removed.push(run.name);
    } catch {
      // A file another process still holds (Windows) keeps that run until the next prune.
      kept.push(run.name);
    }
  }
  return { removed, kept };
}

export function reportPrunedE2ERuns(result = pruneE2ERuns()) {
  if (result.removed.length) console.log(`Removed ${result.removed.length} old browser test run(s); kept ${result.kept.length}.`);
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) reportPrunedE2ERuns();
