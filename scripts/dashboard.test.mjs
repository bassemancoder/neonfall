import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DASHBOARD_DIRECTORY, DASHBOARD_STACK, dashboardStackArgs, deployDashboard, readDashboardConfig } from './dashboard.mjs';
import { deployGraph } from './deployGraph.mjs';
import { assertDashboard } from './handover.mjs';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

function serverSources(directory = new URL('packages/server/src/', root)) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return serverSources(new URL(`${entry.name}/`, directory));
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [readFileSync(new URL(entry.name, directory), 'utf8')] : [];
  });
}

function workbookQueries(node, queries = []) {
  if (Array.isArray(node)) node.forEach((child) => workbookQueries(child, queries));
  else if (node && typeof node === 'object') {
    if (typeof node.query === 'string') queries.push(node.query);
    Object.values(node).forEach((child) => workbookQueries(child, queries));
  }
  return queries;
}

describe('operations dashboard as code', () => {
  it('validates the committed settings and rejects anything else', () => {
    expect(readDashboardConfig()).toEqual({ displayName: 'Neonfall operations' });
    for (const broken of [undefined, {}, { displayName: ' ' }, { displayName: 'x'.repeat(129) }, { displayName: 'Ops', extra: 1 }]) {
      expect(() => assertDashboard(broken)).toThrow('dashboard.json');
    }
  });

  it('deploys its own stack that deletes what the template stops declaring', async () => {
    const args = dashboardStackArgs({ resourceGroup: 'neonfall-rg', name: 'neonfall', location: 'canadacentral', subscription: 'sub-1' });
    expect(args).toEqual([
      'stack', 'group', 'create', '-g', 'neonfall-rg', '-n', DASHBOARD_STACK, '-f', `${DASHBOARD_DIRECTORY}/dashboard.bicep`,
      '-p', 'name=neonfall', 'location=canadacentral', '--action-on-unmanage', 'deleteResources', '--deny-settings-mode', 'none',
      '--yes', '-o', 'none', '--subscription', 'sub-1',
    ]);
    expect(DASHBOARD_STACK).not.toBe('main');
    expect(() => dashboardStackArgs({ resourceGroup: 'rg;rm', name: 'neonfall', location: 'canadacentral' })).toThrow('resourceGroup');
    const calls = [];
    await deployDashboard({ resourceGroup: 'neonfall-rg', name: 'neonfall', location: 'canadacentral', az: (input) => { calls.push(input); } });
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain('--subscription');
  });

  it('declares one fixed-id workbook over the existing log workspace, outside the main stack fingerprint', () => {
    const bicep = read(`${DASHBOARD_DIRECTORY}/dashboard.bicep`);
    expect(bicep).toContain("resource logWorkspace 'Microsoft.OperationalInsights/workspaces@2023-09-01' existing");
    expect(bicep).toContain("name: '${name}-logs'");
    expect(bicep).toContain("guid(resourceGroup().id, 'neonfall-operations-dashboard')");
    expect(bicep).toContain("loadTextContent('dashboard.workbook.json')");
    expect(bicep).toContain("loadJsonContent('dashboard.json')");
    expect(read('infra/main.bicep')).not.toContain('Microsoft.Insights/workbooks');
    const deploy = read('scripts/deploy.mjs');
    expect(deploy).toContain('if (relative === DASHBOARD_DIRECTORY) return [];');
    expect(deploy).toContain('readDashboardConfig();');
    expect(JSON.parse(read('package.json')).scripts['dashboard:deploy']).toBe('node scripts/dashboard.mjs');
  });

  it('only queries log events the server actually writes', () => {
    const workbook = JSON.parse(read(`${DASHBOARD_DIRECTORY}/dashboard.workbook.json`));
    expect(workbook.version).toBe('Notebook/1.0');
    const queries = workbookQueries(workbook);
    expect(queries.length).toBeGreaterThan(15);
    const events = new Set();
    for (const query of queries) {
      for (const match of query.matchAll(/tostring\(j\.event\) (?:== '(\w+)'|in \(([^)]*)\))/g)) {
        if (match[1]) events.add(match[1]);
        else for (const name of match[2].matchAll(/'(\w+)'/g)) events.add(name[1]);
      }
    }
    expect([...events]).toEqual(expect.arrayContaining(['trafficSummary', 'gameFinished', 'scoreSubmitted', 'runTicketIssued', 'accountsSummary']));
    const sources = serverSources().join('\n');
    for (const event of events) expect(sources, event).toContain(`'${event}'`);
    for (const field of ['online', 'tickRate', 'p99Ms', 'cpuPercent', 'players', 'outcome', 'accounts']) {
      expect(queries.join('\n')).toContain(field);
    }
  });

  it('reads the Container Apps console table and container app metrics, never App Service', () => {
    const text = read(`${DASHBOARD_DIRECTORY}/dashboard.workbook.json`);
    const workbook = JSON.parse(text);
    const logQueries = workbookQueries(workbook).filter((query) => !query.startsWith('resources'));
    expect(logQueries.length).toBeGreaterThan(15);
    for (const query of logQueries) {
      const tables = query.match(/ContainerAppConsoleLogs/g) ?? [];
      expect(tables.length, query).toBeGreaterThan(0);
      expect(query.match(/ContainerAppConsoleLogs\n\| extend ResultDescription = Log/g), query).toHaveLength(tables.length);
    }
    expect(text).not.toMatch(/AppServiceConsoleLogs|microsoft\.web\/serverfarms|_ResourceId/);
    for (const metric of ['CpuPercentage', 'MemoryPercentage', 'Replicas', 'Requests']) {
      expect(text).toContain(`microsoft.app/containerapps--${metric}`);
    }
    expect(text).toContain("type =~ 'microsoft.app/containerapps'");
  });

  it('rebuilds the dashboard last, after every shard check, so it never holds back a rollout', () => {
    const app = (shard, slot) => ({ shard, appName: `neonfall-s${shard}-${slot}` });
    const tasks = deployGraph({
      rollouts: [
        { shard: 0, mode: 'handover', source: app(0, 'a'), target: app(0, 'b') },
        { shard: 1, mode: 'cold', target: app(1, 'a'), other: app(1, 'b') },
      ],
      infraChanged: false,
      steps: new Proxy({}, { get: () => () => undefined }),
    });
    const dashboard = tasks.find(({ id }) => id === 'dashboard');
    expect(dashboard.dependsOn).toEqual(['verifyMap', 'verifyLive', 'stop:s0', 'check:s0', 'check:s1']);
    expect(tasks.filter(({ dependsOn = [] }) => dependsOn.includes('dashboard'))).toEqual([]);
    expect(tasks.at(-1)).toBe(dashboard);
  });

  it('keeps the dashboard files in their own directory', () => {
    expect(readdirSync(new URL(`${DASHBOARD_DIRECTORY}/`, root)).sort())
      .toEqual(['dashboard.bicep', 'dashboard.json', 'dashboard.workbook.json']);
    expect(join(DASHBOARD_DIRECTORY)).toMatch(/^infra[\\/]dashboard$/);
  });
});
