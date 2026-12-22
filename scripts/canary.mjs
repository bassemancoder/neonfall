// Production canary: `npm run e2e:canary [-- --no-logs]`.
// Two guest browsers play a private Versus War room with a rematch on shard 0 of the live site
// (e2e/canary.spec.ts), then this reads shard 0's own logs for the run from Log Analytics.
// Fixed limits fail the run; drift from recent passing runs or the shard's previous hour only warns.
// NEONFALL_CANARY_URL picks the site (default: https://<siteHost> from the deployment target),
// NEONFALL_CANARY_EXPECT_VERSION the build it must serve, and
// NEONFALL_CANARY_BUDGETS (JSON) overrides limits. History stays in the gitignored .canary/ folder.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ROOT, runAsync } from './release.mjs';
import { readDeployTarget, requireSiteHost } from './deployTarget.mjs';
import { tournamentDeployBlock } from './handover.mjs';
import { readShardLogs } from './canaryLogs.mjs';
import {
  METRICS, browserMetrics, budgetsFrom, compareBaseline, compareHistory, evaluateBudgets, trimHistory,
} from './canaryMetrics.mjs';

const SHARD = 0;
const CANARY_DIR = resolve(ROOT, '.canary');
const LATEST = join(CANARY_DIR, 'latest');
const HISTORY = join(CANARY_DIR, 'history.jsonl');

async function getJson(url, timeoutMs = 10_000) {
  const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  return response.json();
}

async function preflight(site) {
  const map = await getJson(new URL('/shards.json', site));
  const shard = map.shards?.find((entry) => entry.id === SHARD);
  if (!shard?.url) throw new Error(`The published shard map has no shard ${SHARD}.`);
  const samples = [];
  let health = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const started = performance.now();
    health = await getJson(new URL('/health', shard.url));
    samples.push(performance.now() - started);
  }
  samples.sort((left, right) => left - right);
  if (!health.accepting || health.state !== 'ready') throw new Error(`Shard ${SHARD} is not a ready owner (${health.state}).`);
  const site_ = await getJson(new URL('/version.json', site));
  const block = tournamentDeployBlock(await getJson(new URL('/tournaments', shard.url)), SHARD, Date.now());
  if (block) throw new Error(`Canary refused: ${block.replace('Deploy after', 'Run it after')}`);
  return {
    shardUrl: shard.url, instance: health.instance, shardVersion: health.version, siteVersion: site_.version,
    protocol: [health.minProtocolVersion, health.protocolVersion], uptimeSeconds: health.uptimeSeconds,
    rooms: health.rooms, healthMedianMs: Math.round(samples[2]),
  };
}

function readHistory() {
  if (!existsSync(HISTORY)) return [];
  return readFileSync(HISTORY, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

async function azJson(args) {
  return JSON.parse(await runAsync('az', [...args, '-o', 'json'], { capture: true, label: 'az' }));
}

async function serverLogs(report, info) {
  const target = readDeployTarget();
  const subscription = target.subscription ? ['--subscription', target.subscription] : [];
  const workspace = (await runAsync('az', ['monitor', 'log-analytics', 'workspace', 'show', '-g', target.resourceGroup,
    '-n', `${target.name}-logs`, '--query', 'customerId', '-o', 'tsv', ...subscription], { capture: true, label: 'az' })).trim();
  const scratch = mkdtempSync(join(tmpdir(), 'neonfall-canary-'));
  let queries = 0;
  try {
    const query = async (kql) => {
      const file = join(scratch, `query-${queries++}.kql`);
      writeFileSync(file, kql);
      return azJson(['monitor', 'log-analytics', 'query', '-w', workspace, '--analytics-query', `@${file}`]);
    };
    return await readShardLogs({
      query, code: report.roomCode, shard: SHARD, instance: info.instance,
      startedAt: Date.parse(report.startedAt), finishedAt: Date.parse(report.finishedAt),
      rounds: report.pages.host.rounds.length, report,
      progress: (message) => console.log(`[logs] ${message}`),
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const format = (value) => value === null || value === undefined ? '-'
  : Number.isInteger(value) ? String(value) : value.toFixed(Math.abs(value) < 10 ? 2 : 1);

function printTable(metrics, verdicts, medians, baseline) {
  const verdictFor = new Map(verdicts.map((verdict) => [verdict.key, verdict]));
  const rows = Object.keys(METRICS).map((key) => {
    const verdict = verdictFor.get(key);
    const budget = verdict?.budget;
    const limit = !budget ? '' : [budget.min !== undefined ? `>=${budget.min}` : '', budget.max !== undefined ? `<=${budget.max}` : ''].filter(Boolean).join(' ');
    return [key, `${format(metrics[key])} ${METRICS[key].unit}`, limit, format(medians[key]), format(baseline?.[key]), verdict?.status ?? ''];
  });
  const header = ['metric', 'value', 'limit', 'history', 'prev hour', 'status'];
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column].length)));
  for (const row of [header, ...rows]) console.log(row.map((cell, column) => cell.padEnd(widths[column])).join('  '));
}

async function main() {
  const noLogs = process.argv.includes('--no-logs');
  const site = process.env.NEONFALL_CANARY_URL ?? `https://${requireSiteHost(readDeployTarget())}`;
  const budgets = budgetsFrom(process.env.NEONFALL_CANARY_BUDGETS);
  const failures = [];
  const info = await preflight(site);
  console.log(`Shard ${SHARD}: ${info.shardUrl} (instance ${info.instance}, build ${info.shardVersion}, ${info.healthMedianMs} ms health)`);
  const expected = process.env.NEONFALL_CANARY_EXPECT_VERSION;
  if (expected && info.siteVersion !== expected) failures.push(`The site serves ${info.siteVersion}, not ${expected}.`);
  if (expected && info.shardVersion !== expected) failures.push(`Shard ${SHARD} runs ${info.shardVersion}, not ${expected}.`);

  mkdirSync(CANARY_DIR, { recursive: true });
  const reportPath = join(CANARY_DIR, 'report.json');
  rmSync(reportPath, { force: true });
  try {
    await runAsync('npx', ['playwright', 'test', '--config', 'playwright.canary.config.ts'], {
      label: 'canary', env: { ...process.env, NEONFALL_CANARY_URL: site, NEONFALL_CANARY_REPORT: reportPath },
    });
  } catch (error) {
    failures.push(`The browser run failed: ${error.message}`);
  }
  if (!existsSync(reportPath)) throw new Error(`The browser run wrote no report. ${failures.join(' ')}`);
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));

  let server = null;
  if (noLogs) console.log('Skipping shard logs (--no-logs).');
  else if (!report.roomCode) console.log('Skipping shard logs: no room was created.');
  else {
    console.log('Reading shard logs from Log Analytics (ingestion takes a few minutes)...');
    try {
      server = await serverLogs(report, info);
    } catch (error) {
      console.warn(`Shard logs unavailable: ${error.message}`);
    }
  }

  const metrics = { ...browserMetrics(report), ...(server?.metrics ?? {}) };
  const verdicts = evaluateBudgets(metrics, budgets);
  const history = readHistory();
  const drift = compareHistory(metrics, history);
  const baselineWarnings = server ? compareBaseline(server.window.metrics, server.baseline.metrics) : [];
  failures.push(...verdicts.filter((verdict) => verdict.status === 'fail').map((verdict) => `${verdict.key} = ${format(verdict.value)} breaks ${JSON.stringify(verdict.budget)}`));
  const passed = failures.length === 0;

  console.log('');
  printTable(metrics, verdicts, drift.median, server?.baseline.metrics);
  for (const page of Object.entries(report.pages)) for (const error of page[1].errors) console.log(`error (${page[0]}): ${error}`);
  if (server) {
    console.log(`Room ${report.roomCode}: ${server.room.games} games logged, closed: ${server.room.closedReason ?? 'not yet (an empty room closes at the next sweep)'}`);
    for (const [event, count] of server.window.events) console.log(`shard warn/error in window: ${event} x${count}`);
    for (const note of server.notes) console.log(`note: ${note}`);
  }
  for (const verdict of verdicts.filter((entry) => entry.status === 'warn')) console.log(`warning: ${verdict.key} = ${format(verdict.value)} is past ${JSON.stringify(verdict.budget)}`);
  for (const warning of [...drift.warnings, ...baselineWarnings]) {
    console.log(`drift: ${warning.key} = ${format(warning.value)} against ${warning.against} ${format(warning.reference)}`);
  }

  const entry = { at: new Date().toISOString(), passed, site, version: info.siteVersion, roomCode: report.roomCode, metrics };
  writeFileSync(HISTORY, `${trimHistory([...history, entry]).map((line) => JSON.stringify(line)).join('\n')}\n`);
  mkdirSync(LATEST, { recursive: true });
  writeFileSync(join(LATEST, 'canary.json'), `${JSON.stringify({ ...entry, preflight: info, failures, verdicts, drift, baselineWarnings, server, report }, null, 2)}\n`);

  console.log(`\nCanary ${passed ? 'passed' : 'FAILED'}. Details: ${join(LATEST, 'canary.json')}`);
  for (const failure of failures) console.error(`  - ${failure}`);
  if (!passed) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(`Canary could not run: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}
