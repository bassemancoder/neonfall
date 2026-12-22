import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { metadataPath, ROOT, runAsync, timed } from './release.mjs';
import { reportPrunedE2ERuns } from './e2e-artifacts.mjs';

export const PLAYWRIGHT_CLI = resolve(ROOT, 'node_modules/@playwright/test/cli.js');
const ISOLATION_KEYS = ['NEONFALL_E2E_RUN_ID', 'NEONFALL_E2E_WEB_PORT', 'NEONFALL_E2E_SERVER_PORT'];

export function e2eEnvironment(environment, isolated) {
  const child = { ...environment };
  if (isolated) for (const key of ISOLATION_KEYS) delete child[key];
  return child;
}

export function e2ePlan(args = [], environment = process.env, cpus = availableParallelism()) {
  const single = [[{ label: 'browser tests', args: ['test', ...args], isolated: false }]];
  if (args.length) return single;
  const fixed = ISOLATION_KEYS.some((key) => environment[key] !== undefined);
  const requested = environment.NEONFALL_E2E_SHARDS;
  // One web server and one backend serve the whole run: measured faster than multi-pair sharding
  // and it exercises a long-lived backend. Values 2-4 remain available for isolated shard pairs.
  const shards = requested === undefined ? 1 : Number(requested);
  if (!Number.isInteger(shards) || shards < 1 || shards > 4) throw new Error('NEONFALL_E2E_SHARDS must be an integer from 1 to 4.');
  if (shards === 1) return single;
  if (fixed) throw new Error('Parallel E2E shards require automatic ports and run IDs. Unset E2E port/run overrides or use NEONFALL_E2E_SHARDS=1.');
  // Every shard also runs a web and a backend server, so leave each one a spare core.
  const workers = Math.max(1, Math.min(4, Math.floor(cpus / shards) - 1));
  return [
    Array.from({ length: shards }, (_, index) => ({
      label: `desktop shard ${index + 1}/${shards}`,
      args: ['test', '--project=desktop-online', '--project=desktop-online-serial', '--project=desktop', '--no-deps', `--workers=${workers}`, `--shard=${index + 1}/${shards}`],
      isolated: true,
    })),
    [{
      label: 'native audio',
      args: ['test', '--project=desktop-audio', '--no-deps', '--workers=1'],
      isolated: true,
    }],
    Array.from({ length: shards }, (_, index) => ({
      label: `touch shard ${index + 1}/${shards}`,
      args: ['test', '--project=touch', '--no-deps', '--workers=1', `--shard=${index + 1}/${shards}`],
      isolated: true,
    })),
  ];
}

export async function runE2E({ args = [], environment = process.env, cpus = availableParallelism(), execute = runAsync, lastRun = null } = {}) {
  const plan = e2ePlan(args, environment, cpus);
  // Only a whole-suite single invocation leaves a complete record for `--resume`; shards would overwrite each other.
  const recording = lastRun && args.length === 0 && plan.length === 1 && plan[0].length === 1;
  if (lastRun && args.length === 0) rmSync(lastRun, { force: true });
  console.log(`Browser groups: ${plan.map((group) => group.map((job) => job.label).join(' + ')).join(' -> ')}`);
  for (const group of plan) {
    const results = await Promise.allSettled(group.map((job) => timed(job.label, async () => {
      const env = e2eEnvironment(environment, job.isolated);
      if (recording) env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE = lastRun;
      const cache = job.isolated ? mkdtempSync(join(tmpdir(), 'neonfall-e2e-cache-')) : null;
      try {
        if (cache) {
          env.NEONFALL_E2E_CACHE_DIR = join(cache, 'node_modules', '.vite');
          mkdirSync(env.NEONFALL_E2E_CACHE_DIR, { recursive: true });
        }
        return await execute(process.execPath, [PLAYWRIGHT_CLI, ...job.args], { cwd: ROOT, env, label: job.label });
      } finally {
        if (cache) rmSync(cache, { recursive: true, force: true, maxRetries: 3 });
      }
    })));
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length) throw new AggregateError(
      failures.map((result) => result.reason),
      failures.map((result) => result.reason?.message ?? String(result.reason)).join('\n'),
    );
  }
}

/** The configured project dependency order; a resume runs each phase without re-running its dependencies. */
export const PROJECT_PHASES = [['desktop-online', 'desktop'], ['desktop-online-serial'], ['desktop-audio'], ['touch']];

export function lastRunPath(root = ROOT) {
  return metadataPath('e2e-last-run', root);
}

/** Tests that failed or never ran, as Playwright records them; null when there is no usable record. */
export function readLastRun(path) {
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(record.failedTests) && record.failedTests.every((id) => typeof id === 'string') ? record.failedTests : null;
  } catch {
    return null;
  }
}

function writeLastRun(path, failedTests) {
  writeFileSync(path, `${JSON.stringify({ status: failedTests.length ? 'failed' : 'passed', failedTests }, null, 2)}\n`);
}

export async function listProjectTests(environment = process.env, execute = runAsync) {
  const report = JSON.parse(await execute(process.execPath, [PLAYWRIGHT_CLI, 'test', '--list', '--reporter=json'], {
    cwd: ROOT, env: e2eEnvironment(environment, false), capture: true, label: 'list browser tests',
  }));
  const byProject = new Map();
  const collect = (suites) => {
    for (const suite of suites) {
      for (const spec of suite.specs ?? []) {
        for (const entry of spec.tests) byProject.set(entry.projectName, [...(byProject.get(entry.projectName) ?? []), spec.id]);
      }
      collect(suite.suites ?? []);
    }
  };
  collect(report.suites);
  return byProject;
}

/**
 * Re-runs only the tests the last whole-suite run left failed or unrun, phase by phase in
 * dependency order, so passed dependency projects are not repeated. The record shrinks as tests pass.
 */
export async function resumeE2E({ lastRun, environment = process.env, execute = runAsync, list = listProjectTests, runAll = runE2E } = {}) {
  const recorded = readLastRun(lastRun);
  if (!recorded) {
    console.log('No recorded browser run to resume; running the whole suite.');
    return runAll({ environment, execute, lastRun });
  }
  if (recorded.length === 0) {
    console.log('The last recorded browser run passed; nothing to resume.');
    return;
  }
  const byProject = await list(environment, execute);
  const known = new Set([...byProject.values()].flat());
  const pending = new Set(recorded.filter((id) => known.has(id)));
  const vanished = recorded.length - pending.size;
  if (vanished) console.log(`${vanished} recorded test(s) no longer exist (renamed or removed) and are not re-run; run the whole suite to cover them.`);
  writeLastRun(lastRun, [...pending]);
  const stage = `${lastRun}.stage.json`;
  for (const phase of PROJECT_PHASES) {
    const selected = phase.flatMap((project) => byProject.get(project) ?? []).filter((id) => pending.has(id));
    if (!selected.length) continue;
    const label = `resume ${phase.join(' + ')} (${selected.length})`;
    writeLastRun(stage, selected);
    try {
      await timed(label, () => execute(process.execPath, [
        PLAYWRIGHT_CLI, 'test', ...phase.map((project) => `--project=${project}`), '--no-deps', '--last-failed', '--last-failed-file', stage,
      ], { cwd: ROOT, env: e2eEnvironment(environment, false), label }));
    } finally {
      // A run that died before reporting leaves the selection in place, so nothing is lost.
      const left = readLastRun(stage) ?? selected;
      for (const id of selected) pending.delete(id);
      for (const id of left) pending.add(id);
      writeLastRun(lastRun, [...pending]);
      rmSync(stage, { force: true });
    }
  }
  if (pending.size) throw new Error(`${pending.size} browser test(s) are still unfinished.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === '--resume') {
      await timed('Browser verification total', () => resumeE2E({ lastRun: lastRunPath() }));
    } else {
      await timed('Browser verification total', () => runE2E({ args, lastRun: lastRunPath() }));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    reportPrunedE2ERuns();
  }
}