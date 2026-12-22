// Rebuilds the operations workbook from infra/dashboard/ in its own `dashboard` deployment stack.
// Usage: npm run dashboard:deploy   (also runs as the last step of every `npm run deploy`)
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertDashboard } from './handover.mjs';
import { readDeployTarget } from './deployTarget.mjs';
import { ROOT, run, runAsync, timed } from './release.mjs';

export const DASHBOARD_STACK = 'dashboard';
export const DASHBOARD_DIRECTORY = 'infra/dashboard';
export const DASHBOARD_TEMPLATE = `${DASHBOARD_DIRECTORY}/dashboard.bicep`;

export function readDashboardConfig(root = ROOT) {
  return assertDashboard(JSON.parse(readFileSync(resolve(root, DASHBOARD_DIRECTORY, 'dashboard.json'), 'utf8')));
}

/** A separate stack owns the workbook, so `main` never deletes it and removing it from the code does. */
export function dashboardStackArgs({ resourceGroup, name, location, subscription }) {
  for (const [key, value] of Object.entries({ resourceGroup, name, location })) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9._()-]+$/.test(value)) throw new Error(`Invalid dashboard ${key}.`);
  }
  return [
    'stack', 'group', 'create',
    '-g', resourceGroup,
    '-n', DASHBOARD_STACK,
    '-f', DASHBOARD_TEMPLATE,
    '-p', `name=${name}`, `location=${location}`,
    '--action-on-unmanage', 'deleteResources',
    '--deny-settings-mode', 'none',
    '--yes',
    '-o', 'none',
    ...(subscription ? ['--subscription', subscription] : []),
  ];
}

export function deployDashboard({ resourceGroup, name, location, subscription, az = (args) => runAsync('az', args, { label: 'dashboard' }) }) {
  readDashboardConfig();
  return az(dashboardStackArgs({ resourceGroup, name, location, subscription }));
}

async function main() {
  const target = readDeployTarget();
  const scope = target.subscription ? ['--subscription', target.subscription] : [];
  const subscription = await timed('Confirm Azure login', () => run('az', ['account', 'show', ...scope, '--query', 'id', '-o', 'tsv'], { capture: true }));
  await timed('Deploy operations dashboard', () => deployDashboard({
    resourceGroup: process.env.NEONFALL_RG ?? target.resourceGroup,
    name: process.env.NEONFALL_NAME ?? target.name,
    location: process.env.NEONFALL_LOCATION ?? target.location,
    subscription,
  }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (failure) {
    console.error(`\n\u001b[31m${failure instanceof Error ? failure.message : failure}\u001b[0m`);
    process.exitCode = 1;
  }
}
