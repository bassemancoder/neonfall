// One-command deploy: Bicep owns every resource, this only pushes the artifacts.
// Usage: npm run deploy    (target settings live in infra/deploy.json, private ones in infra/deploy.local.json;
//                          NEONFALL_* env vars override them)
//        npm run deploy:risky-fast   skips the full browser suite; see RISKY_FAST_WARNING
//        npm run deploy:fast-fast-risky   skips every browser suite; see NO_E2E_WARNING
//        npm run deploy -- --cold    redeploys every shard's A app in place, accepting downtime
//        npm run deploy -- --cold --skip-e2e   the same, running only static and unit checks (fast-fast-risky)
//        npm run deploy -- --serial-shards   rolls shards out one at a time instead of together
// Every shard has two permanent container apps, A and B, in its Container Apps environment. A deploy
// starts the stopped one on the new image, hands the running games over to it and stops the old one;
// the first deploy is cold. Running apps scale to zero while idle and wake on their first request.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { parseEnv } from 'node:util';
import { fetchGeoDb, GEO_DB_PATH } from './fetch-geodb.mjs';
import { prepareWebPublisher, publishWebArtifact } from './publisher.mjs';
import { writeWebSecurityConfig } from './web-security.mjs';
import { prepareContractRelease } from './contract-release.mjs';
import { deployGraph } from './deployGraph.mjs';
import { DASHBOARD_DIRECTORY, deployDashboard, readDashboardConfig } from './dashboard.mjs';
import { readDeployTarget, requireSiteHost } from './deployTarget.mjs';
import { runGraph } from './taskGraph.mjs';
import { reportPrunedE2ERuns } from './e2e-artifacts.mjs';
import {
  RESET_SETTING, assertActiveFleetHealth, assertHandoverSourceHealth, assertHandoverTargetStandby, assertShardInstances,
  assertLogAnalytics, assertRegistry, assertShardContainer, beginAndWaitForHandover, planShardRollout, shardMap, shardPairs, verifyPublishedShardMap,
  shouldReadTournamentCatalog, tournamentDeployBlock, tournamentSlotsSetting,
} from './handover.mjs';
import {
  ROOT as root, buildVerifiedWeb, fingerprint, infrastructureFingerprint, matchesVerification, metadataPath, parseDeployArgs,
  productionAccountSettings, readReceipt, requireInfrastructure, requireShardConfiguration, requireUnchanged, requireVerification,
  run, runAsync, timed, verificationState, verify, writeReceipt,
} from './release.mjs';

const RISKY_FAST_WARNING = [
  '',
  '\u001b[33m!!! RISKY-FAST DEPLOY !!!',
  'Typecheck, lint, unit tests, e2e:smoke and e2e:security run. The full browser suite (desktop,',
  'online, native audio, touch) is SKIPPED. A broken UI, gameplay, online, audio or touch regression',
  'outside the smoke checks can reach players. No verification receipt is created.\u001b[0m',
  '',
].join('\n');

const NO_E2E_WARNING = [
  '',
  '\u001b[31m!!! FAST-FAST-RISKY DEPLOY !!!',
  'Only typecheck, lint and unit tests run. EVERY browser suite (smoke, security, desktop, online,',
  'native audio, touch, handover) is SKIPPED. A broken page, CSP, startup, gameplay or online regression',
  'can reach players. No verification receipt is created.\u001b[0m',
  '',
].join('\n');

// Shard 0 is the sign-in host and shares `location` with Cosmos.
const target = readDeployTarget();
const config = {
  name: process.env.NEONFALL_NAME ?? target.name,
  resourceGroup: process.env.NEONFALL_RG ?? target.resourceGroup,
  dnsResourceGroup: process.env.NEONFALL_DNS_RG ?? target.dnsResourceGroup,
  location: process.env.NEONFALL_LOCATION ?? target.location,
  // NEONFALL_SHARD_LOCATIONS takes id=region pairs, e.g. 0=canadacentral,1=westeurope.
  shardLocations: validateShardLocations(process.env.NEONFALL_SHARD_LOCATIONS
    ? process.env.NEONFALL_SHARD_LOCATIONS.split(',').filter((pair) => pair.trim()).map((pair) => pair.split('='))
    : Object.entries(target.shardLocations ?? {})),
};
config.shardIds = Object.keys(config.shardLocations).map(Number);
/** The existing registry shard images are pushed to; validated in main() with the rest of deploy.json. */
const registry = target.registry;

function validateShardLocations(entries) {
  const locations = {};
  for (const [id, region, extra] of entries.map((entry) => entry.map((value) => String(value).trim()))) {
    const shardId = Number(id);
    if (extra !== undefined || id === '' || !Number.isInteger(shardId) || shardId < 0 || shardId > 31 ||
      !/^[a-z0-9]+$/.test(region ?? '') || String(shardId) in locations) {
      throw new Error('Shard locations must map distinct shard ids 0-31 to Azure region names, e.g. 0=canadacentral');
    }
    locations[String(shardId)] = region;
  }
  return locations;
}

function shardRegion(id) {
  return config.shardLocations[String(id)];
}

let subscription;
const STACK_NAME = 'main';
function az(args, options) {
  return run('az', [...args, ...(subscription ? ['--subscription', subscription] : [])], options);
}

// Bounded so parallel shards do not start a burst of Azure CLI processes at once.
const AZ_CONCURRENCY = 4;
let azActive = 0;
const azWaiting = [];
async function azAsync(args, options = {}) {
  if (azActive >= AZ_CONCURRENCY) await new Promise((resolveSlot) => azWaiting.push(resolveSlot));
  else azActive += 1;
  try {
    // `az rest` takes the subscription from its URL and rejects --subscription.
    const scoped = options.subscription !== false && subscription ? ['--subscription', subscription] : [];
    return await runAsync('az', [...args, ...scoped], { label: 'az', ...options });
  } finally {
    // A waiter inherits the slot, so a new caller can never slip in between.
    const next = azWaiting.shift();
    if (next) next(); else azActive -= 1;
  }
}

const CONTAINER_APPS_API = '2025-07-01';

function appUrl(appName, suffix = '') {
  return `https://management.azure.com/subscriptions/${subscription}/resourceGroups/${config.resourceGroup}` +
    `/providers/Microsoft.App/containerApps/${appName}${suffix}?api-version=${CONTAINER_APPS_API}`;
}

/** One ARM call through `az rest`; a body goes through a private file, never the command line. */
async function armRequest(method, url, body, label) {
  const directory = body === undefined ? null : mkdtempSync(join(tmpdir(), 'neonfall-arm-'));
  try {
    const bodyArgs = [];
    if (directory) {
      const path = join(directory, 'body.json');
      writeFileSync(path, JSON.stringify(body), { mode: 0o600 });
      bodyArgs.push('--body', `@${path}`, '--headers', 'Content-Type=application/json');
    }
    const output = await azAsync(['rest', '--method', method, '--url', url, ...bodyArgs, '-o', 'json'],
      { capture: true, subscription: false, label });
    return output ? JSON.parse(output) : null;
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
}

/** The container app's ARM resource, or null when it does not exist (yet). */
async function containerApp(appName) {
  try {
    return await armRequest('get', appUrl(appName), undefined, `${appName} read`);
  } catch (error) {
    if (/ResourceNotFound|\(NotFound\)|Not Found/i.test(error instanceof Error ? error.message : String(error))) return null;
    throw error;
  }
}

/** ARM wraps every output as { type, value }; only the value is interesting. */
function unwrap(outputs, key) {
  const output = outputs[key];
  if (!output) throw new Error(`Deployment did not return "${key}"`);
  return output.value;
}

async function deployInfrastructure({ images, accountSettings, authShard, siteHost }) {
  const parameters = [
    `name=${config.name}`,
    `location=${config.location}`,
  ];
  if (config.dnsResourceGroup) parameters.push(`dnsResourceGroup=${config.dnsResourceGroup}`);

  // Object parameters go through a private file: inline JSON would not survive cmd.exe quoting,
  // and the account settings must never appear on a command line. Every setting from the merged
  // deployment target is passed, so infra/deploy.local.json overrides reach the template.
  const directory = mkdtempSync(join(tmpdir(), 'neonfall-infra-parameters-'));
  const parametersPath = join(directory, 'parameters.json');
  writeFileSync(parametersPath, JSON.stringify({
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#',
    contentVersion: '1.0.0.0',
    parameters: {
      siteHost: { value: siteHost },
      shardLocations: { value: config.shardLocations },
      shardAppRoles: { value: target.shardApps },
      shardContainer: { value: target.shardContainer },
      registry: { value: target.registry },
      logAnalytics: { value: target.logAnalytics },
      tournamentSlots: { value: target.tournamentSlots },
      shardImages: { value: images },
      accountSettings: { value: accountSettings },
      authShard: { value: authShard },
    },
  }), { mode: 0o600 });

  try {
    // The stack deletes whatever the template stops declaring, including records in the DNS group.
    await azAsync([
      'stack',
      'group',
      'create',
      '-g',
      config.resourceGroup,
      '-n',
      STACK_NAME,
      '-f',
      'infra/main.bicep',
      '-p',
      `@${parametersPath}`,
      ...parameters,
      '--action-on-unmanage',
      'deleteResources',
      '--deny-settings-mode',
      'none',
      '--yes',
      '-o',
      'none',
    ], { label: 'infrastructure' });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }

  return readDeployment();
}

/** Reshaped like a group deployment, which is what the infrastructure receipt checks. */
async function readDeployment() {
  const stack = JSON.parse(await azAsync(
    ['stack', 'group', 'show', '-g', config.resourceGroup, '-n', STACK_NAME, '-o', 'json'],
    { capture: true },
  ));
  const properties = stack.properties ?? stack;
  const state = String(properties.provisioningState);
  return {
    properties: {
      // Stacks report lowercase states ("succeeded"); deployments use "Succeeded".
      provisioningState: state.toLowerCase() === 'succeeded' ? 'Succeeded' : state,
      timestamp: stack.systemData?.lastModifiedAt,
      outputs: properties.outputs ?? {},
    },
  };
}

function infrastructureFiles(directory = 'infra') {
  return readdirSync(resolve(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const relative = join(directory, entry.name).replaceAll('\\', '/');
    // The dashboard has its own stack; editing it must never force a full deploy of `main`.
    if (relative === DASHBOARD_DIRECTORY) return [];
    return entry.isDirectory() ? infrastructureFiles(relative) : [[relative, readFileSync(resolve(root, relative), 'utf8')]];
  });
}

/** Each app is a single-replica container app in its shard's region; ARM reports display names ("Canada Central"). */
async function checkAppConfiguration(instance) {
  const app = await containerApp(instance.appName);
  if (!app) throw new Error(`${instance.appName} does not exist. Run a full deployment.`);
  requireShardConfiguration(app, shardRegion(instance.shard));
}

/** Generous: a request to an app scaled to zero waits for a replica to start before it is answered. */
const HEALTH_REQUEST_MS = 30_000;

async function getHealth(instance) {
  const response = await fetch(`${instance.url}/health`, {
    method: 'GET', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(HEALTH_REQUEST_MS),
  });
  if (!response.ok) throw new Error(`${instance.appName} health returned HTTP ${response.status}.`);
  return response.json();
}

/** Running status ("Running", "Stopped", or "missing") of every listed container app. */
async function readAppStates(pairs) {
  return new Map(await Promise.all(allApps(pairs).map(async ({ appName }) => {
    const app = await containerApp(appName);
    return [appName, app ? String(app.properties?.runningStatus ?? 'unknown') : 'missing'];
  })));
}

/**
 * Status plus health for every app of every pair. Reading health wakes an app scaled to zero, and a
 * waking owner first reports `warming` while it takes its lease, so a live owner is never mistaken
 * for an idle one (which would pick a cold deploy).
 */
async function probeApps(pairs) {
  const states = await readAppStates(pairs);
  return new Map(await Promise.all(allApps(pairs).map(async (instance) => {
    const state = states.get(instance.appName) ?? 'missing';
    let health = null;
    const deadline = Date.now() + 120_000;
    while (state === 'Running' && Date.now() < deadline) {
      try {
        health = await getHealth(instance);
        if (health?.state !== 'warming') break;
      } catch { /* starting or briefly unreachable: try again */ }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 2_000));
    }
    return [instance.appName, { state, health }];
  })));
}

function allApps(pairs) {
  return pairs.flatMap(({ a, b }) => [a, b]);
}

/**
 * Tournament rooms cannot be handed over, so a deploy waits while any running app hosts a live
 * tournament or one starting soon, or lists one whose host this deploy changes (a removed shard's
 * app is no longer probed, but every catalog lists every tournament). A server without the
 * endpoint (an older build) has none.
 */
async function checkTournaments(pairs, apps, cold) {
  const blocks = await Promise.all(allApps(pairs).filter(({ appName }) =>
    shouldReadTournamentCatalog(apps.get(appName), cold)).map(async (instance) => {
    try {
      const response = await fetch(`${instance.url}/tournaments`, {
        method: 'GET', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 404) return null;
      if (!response.ok) return `${instance.appName} tournaments returned HTTP ${response.status}.`;
      return tournamentDeployBlock(await response.json(), instance.shard, Date.now(), { nextHosts: target.tournamentSlots });
    } catch (error) {
      return `${instance.appName} tournaments could not be read (${error instanceof Error ? error.message : String(error)}).`;
    }
  }));
  const reasons = blocks.filter((reason) => reason !== null);
  if (reasons.length > 0) throw new Error(`Deployment refused during tournaments:\n  ${reasons.join('\n  ')}`);
}

function planRollouts(pairs, apps, cold) {
  return pairs.map((pair) => planShardRollout(pair, apps, { cold }));
}

function describeRollout(rollout) {
  return rollout.mode === 'handover'
    ? `  shard ${rollout.shard}: ${rollout.source.appName} -> ${rollout.target.appName} (games move over)`
    : `  shard ${rollout.shard}: cold deploy of ${rollout.target.appName} (running games are lost)`;
}

async function appState(appName) {
  const app = await containerApp(appName);
  return app ? String(app.properties?.runningStatus ?? 'unknown') : 'missing';
}

/** An ARM operation (a start, stop or template change) still provisioning refuses any other change with a 409. */
const settling = (provisioningState) => /^(InProgress|Deleting|Updating|Provisioning)$/i.test(String(provisioningState));

/** Waits until no operation is provisioning on the app and, when given, it reports that running status. */
async function waitForState(appName, desired, { attempts = 120, intervalMs = 5_000 } = {}) {
  let observed = 'unknown';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const app = await containerApp(appName);
    const running = app ? String(app.properties?.runningStatus ?? 'unknown') : 'missing';
    const provisioning = app?.properties?.provisioningState;
    observed = `${running}, provisioning ${provisioning ?? 'unknown'}`;
    if (!settling(provisioning) && (desired === undefined || running === desired)) return running;
    if (attempt < attempts) await new Promise((resolveDelay) => setTimeout(resolveDelay, intervalMs));
  }
  throw new Error(`${appName} did not become ${desired ?? 'idle'} (still ${observed}).`);
}

/** Stopping ends every replica (each gets SIGTERM and releases its lease); a stopped app never wakes on a request. */
async function stopApp(appName) {
  if (await waitForState(appName) === 'Stopped') return;
  await armRequest('post', appUrl(appName, '/stop'), undefined, `${appName} stop`);
  await waitForState(appName, 'Stopped');
}

async function startApp(appName) {
  if (await waitForState(appName) === 'Running') return;
  await armRequest('post', appUrl(appName, '/start'), undefined, `${appName} start`);
  await waitForState(appName, 'Running');
}

/**
 * Puts the image and the cold-reset nonce (or its absence) into the app's template. A changed template
 * is a new revision; in single-revision mode the old one is deactivated once the new one is ready.
 * Waits until the new revision is the only active one, so every later health answer comes from it.
 */
async function updateContainer(appName, { image, reset }) {
  await waitForState(appName);
  const app = await containerApp(appName);
  if (!app) throw new Error(`${appName} does not exist. Run a full deployment.`);
  const template = structuredClone(app.properties.template);
  const [container, ...rest] = template.containers;
  const env = (container.env ?? []).filter(({ name }) => name !== RESET_SETTING);
  if (reset) env.push({ name: RESET_SETTING, value: reset });
  const next = { ...container, ...(image ? { image } : {}), env };
  if (JSON.stringify(next) === JSON.stringify(container)) return;
  template.containers = [next, ...rest];
  const previous = app.properties.latestRevisionName;
  await armRequest('patch', appUrl(appName), { properties: { template } }, `${appName} update`);
  await waitForRevision(appName, previous);
}

async function waitForRevision(appName, previous, { attempts = 120, intervalMs = 5_000 } = {}) {
  let observed = 'no new revision';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const app = await containerApp(appName);
    const latest = app?.properties?.latestRevisionName;
    if (app?.properties?.provisioningState === 'Succeeded' && latest && latest !== previous &&
      app.properties.latestReadyRevisionName === latest) {
      const revisions = (await armRequest('get', appUrl(appName, '/revisions'), undefined, `${appName} revisions`))?.value ?? [];
      const stale = revisions.filter(({ name, properties }) => name !== latest && properties?.active === true).map(({ name }) => name);
      if (stale.length === 0) return;
      observed = `${latest} ready, still active: ${stale.join(', ')}`;
    } else {
      observed = `latest=${latest ?? 'none'} ready=${app?.properties?.latestReadyRevisionName ?? 'none'} state=${app?.properties?.provisioningState}`;
    }
    if (attempt < attempts) await new Promise((resolveDelay) => setTimeout(resolveDelay, intervalMs));
  }
  throw new Error(`${appName} did not switch to a new revision (${observed}).`);
}

async function waitForHealth(instance, accept, description, { attempts = 300, intervalMs = 2_000 } = {}) {
  // A request to an app with no replica waits for one to start, and a new owner may first take its lease.
  let observed = 'no response';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const health = await getHealth(instance);
      observed = `state=${health.state} version=${health.version} accepting=${health.accepting}`;
      if (accept(health)) return health;
    } catch (error) {
      observed = error instanceof Error ? error.message : String(error);
    }
    if (attempt < attempts) await new Promise((resolveDelay) => setTimeout(resolveDelay, intervalMs));
  }
  throw new Error(`${instance.appName} never became ${description} (${observed}).`);
}

const passes = (check) => (health) => { try { check(health); return true; } catch { return false; } };

/**
 * Stops the app first, so no process of the previous deployment can answer or claim anything, then
 * starts it and switches it to the image (and nonce) in one new revision. Any process that answers
 * afterwards is new.
 */
async function deployFresh(instance, { image, reset }, assertRelease) {
  assertRelease();
  await timed(`Stop ${instance.appName}`, () => stopApp(instance.appName));
  assertRelease();
  await timed(`Start ${instance.appName}`, () => startApp(instance.appName));
  assertRelease();
  await timed(`Update ${instance.appName}`, () => updateContainer(instance.appName, { image, reset }));
}

async function handoverShard({ source, target }, context) {
  const { image, settings, expectedVersion, protocolVersion, assertRelease } = context;
  // Do not touch the source until the candidate is a fresh, healthy standby on the expected build.
  // The stopped app may still hold an earlier cold-reset nonce; the update removes it.
  await deployFresh(target, { image, reset: null }, assertRelease);
  const targetHealth = await timed(`Wait for standby ${target.appName}`, () => waitForHealth(target,
    passes((health) => assertHandoverTargetStandby(health, target, null, expectedVersion)), `a standby running ${expectedVersion}`));
  const sourceHealth = await timed(`Confirm owner ${source.appName}`, () => waitForHealth(source,
    passes((health) => assertHandoverSourceHealth(health, source)), 'the ready owner'));
  assertRelease();
  const evidence = await timed(`Hand over ${source.appName} -> ${target.appName}`, () => beginAndWaitForHandover({
    source, target, sourceGeneration: sourceHealth.generation, targetGeneration: targetHealth.generation,
    expectedVersion, secret: settings.AUTH_SESSION_SECRET,
  }));
  assertActiveFleetHealth(evidence.targetHealth, target, protocolVersion, expectedVersion);
}

async function coldShard({ target, other }, context) {
  const { image, expectedVersion, protocolVersion, assertRelease } = context;
  const active = (health) => assertActiveFleetHealth(health, target, protocolVersion, expectedVersion);
  assertRelease();
  // The reset claims ownership whatever the record says, so the sibling must be proven stopped first.
  await timed(`Stop ${other.appName}`, () => stopApp(other.appName));
  if (await appState(other.appName) !== 'Stopped') throw new Error(`${other.appName} did not stop; refusing a cold ownership reset.`);
  await deployFresh(target, { image, reset: `cold-${randomUUID()}` }, assertRelease);
  const reset = await timed(`Wait for owner ${target.appName}`, () => waitForHealth(target, passes(active), `the ready owner on ${expectedVersion}`));
  // Remove the nonce so no later restart or handover can meet it again; the new revision restarts the app once.
  assertRelease();
  await timed(`Clear the reset of ${target.appName}`, () => updateContainer(target.appName, { image, reset: null }));
  await timed(`Wait for owner ${target.appName} after reset cleanup`, () => waitForHealth(target,
    (health) => health.generation !== reset.generation && passes(active)(health), `the ready owner on ${expectedVersion}`));
}

/**
 * Written into the build output rather than public/, so the committed copy stays pointed
 * at localhost and a deploy never dirties the working tree.
 */
function writeShardMap(map, outputDirectory) {
  writeFileSync(resolve(outputDirectory, 'shards.json'), `${JSON.stringify({ shards: map.shards }, null, 2)}\n`);
  writeWebSecurityConfig(outputDirectory, map.origins);
  console.log(map.shards.map((shard) => `  ${shard.id} -> ${shard.url}`).join('\n'));
}

async function buildWebArtifact(map, outputDirectory, assertRelease, guard) {
  assertRelease();
  await buildVerifiedWeb({
    outputDirectory, guard, execute: (command, args, options) => runAsync(command, args, { ...options, label: 'web build' }),
  });
  writeShardMap(map, outputDirectory);
}

async function publishWeb(outputDirectory, assertRelease) {
  const publisher = await timed('Verify pinned web publisher', () => prepareWebPublisher());
  const token = await timed('Read web deployment credential', async () => (await azAsync(
    [
      'staticwebapp',
      'secrets',
      'list',
      '-g',
      config.resourceGroup,
      '-n',
      `${config.name}-web`,
      '--query',
      'properties.apiKey',
      '-o',
      'tsv',
    ],
    { capture: true },
  )).trim());

  assertRelease();
  await timed('Publish web', () => publishWebArtifact(publisher, outputDirectory, token));
}

/**
 * Builds the bundle and the shard image in the registry (`az acr build`, so no local Docker). The tag
 * is unique per deploy: a rebuilt commit can still differ (the monthly country database), and a new
 * tag always makes a new revision.
 */
async function buildServerImage(assertRelease, version) {
  assertRelease();
  await timed('Build server', () => runAsync('npm', ['run', 'build', '-w', '@neonfall/server'], { label: 'server build' }));
  await timed('Prepare country database', () => fetchGeoDb());

  const context = mkdtempSync(join(tmpdir(), 'neonfall-image-'));
  try {
    for (const file of [resolve(root, 'packages/server/Dockerfile'), resolve(root, 'packages/server/dist/server.cjs'),
      resolve(root, 'packages/server/dist/verifyWorker.cjs'), GEO_DB_PATH]) {
      if (existsSync(file)) copyFileSync(file, join(context, file.split(/[\\/]/).at(-1)));
    }
    if (!existsSync(join(context, 'server.cjs')) || !existsSync(join(context, 'verifyWorker.cjs'))) {
      throw new Error('The server build did not produce server.cjs and verifyWorker.cjs.');
    }
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const tag = `${version}-${stamp}`;
    assertRelease();
    await timed('Build and push server image', () => azAsync([
      'acr', 'build', '--registry', registry.name, '--image', `${registry.repository}:${tag}`,
      '--file', join(context, 'Dockerfile'), context,
    ], { label: 'image' }));
    return `${registry.name}.azurecr.io/${registry.repository}:${tag}`;
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

/** Each app's running image, so a template change never replaces it; an app being created gets the new one. */
async function currentImages(pairs, image) {
  return Object.fromEntries(await Promise.all(allApps(pairs).map(async ({ appName }) => {
    const app = await containerApp(appName);
    return [appName, app?.properties?.template?.containers?.[0]?.image ?? image];
  })));
}

async function verifyLiveWeb(siteUrl, expected, { attempts = 60, intervalMs = 2_000 } = {}) {
  // Static Web Apps can keep serving the previous entry page for a short while after reporting success.
  let observed = 'no response';
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(siteUrl, { signal: AbortSignal.timeout(30_000), cache: 'no-store' });
      const html = response.ok ? await response.text() : '';
      const asset = html.match(/\/assets\/[A-Za-z0-9_.-]+\.js/);
      const script = asset ? await fetch(new URL(asset[0], siteUrl), { signal: AbortSignal.timeout(60_000) }) : null;
      const body = script?.ok ? await script.text() : '';
      if (body.includes(`${expected}-dirty`)) throw new Error(`Web build is dirty (${expected}-dirty)`);
      // Running pages compare themselves with version.json to offer a refresh.
      // Rolldown minifies string literals to template literals.
      const stamp = new RegExp(`["'\`]${expected}["'\`]`).test(body)
        ? await fetch(new URL('/version.json', siteUrl), { signal: AbortSignal.timeout(30_000), cache: 'no-store' }) : null;
      const published = stamp?.ok ? await stamp.json().catch(() => null) : null;
      if (published?.version === expected) break;
      observed = !response.ok ? `page HTTP ${response.status}` : !asset ? 'entry bundle not found'
        : !script?.ok ? `bundle HTTP ${script?.status}` : !stamp ? `bundle ${asset[0]} lacks ${expected}`
          : !stamp.ok ? `version.json HTTP ${stamp.status}` : `version.json reports ${published?.version ?? 'nothing'}`;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Web build is dirty')) throw error;
      observed = `request failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (attempt >= attempts) throw new Error(`Web version mismatch (expected ${expected}; observed ${observed})`);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, intervalMs));
  }
  console.log(`  web: ${expected}`);
  console.log(`\nPlay at ${siteUrl}`);
}

async function waitForPublishedMap(siteUrl, map, assertRelease) {
  // Static Web Apps can keep serving the previous map for a short while after reporting success.
  let failure;
  for (let attempt = 0; attempt < 60; attempt++) {
    assertRelease();
    try {
      await verifyPublishedShardMap(siteUrl, map);
      return;
    } catch (error) { failure = error; }
    if (attempt < 59) await new Promise((resolveDelay) => setTimeout(resolveDelay, 2000));
  }
  throw failure;
}

const samePlan = (left, right) => left.length === right.length && left.every((rollout, index) =>
  rollout.mode === right[index].mode && rollout.target === right[index].target && rollout.source === right[index].source);


async function main() {
  const { appOnly, riskyFast, cold, noE2E, serialShards } = parseDeployArgs(process.argv.slice(2));
  const warning = noE2E ? NO_E2E_WARNING : RISKY_FAST_WARNING;
  if (config.shardIds.length === 0) throw new Error('infra/deploy.json must list at least one shard in shardLocations');
  for (const key of ['name', 'resourceGroup', 'location']) {
    if (typeof config[key] !== 'string' || !config[key]) throw new Error(`infra/deploy.json must set "${key}"`);
  }
  const siteHost = requireSiteHost(target);
  assertShardContainer(target.shardContainer);
  assertRegistry(target.registry);
  assertLogAnalytics(target.logAnalytics);
  readDashboardConfig();
  tournamentSlotsSetting(target.tournamentSlots, config.shardLocations);
  const beforeContractRelease = verificationState();
  if (!beforeContractRelease.clean) throw new Error('Deployment requires a clean working tree. Commit changes first; do not stash or discard them.');
  // Every deploy mode, even one reusing a receipt, so browser artifacts never pile up.
  reportPrunedE2ERuns();
  // Every deploy mode, including a reused receipt, so a newly published advisory still blocks.
  await timed('Audit runtime dependencies', () => runAsync('npm', ['run', 'audit:runtime'], { label: 'audit' }));
  await timed('Prepare API contract release', () => prepareContractRelease());
  const initial = verificationState();
  if (!initial.clean) throw new Error('Contract release did not leave a clean working tree.');
  const contract = JSON.parse(readFileSync(resolve(root, 'packages/contract/src/generated/asyncapi.json'), 'utf8'));
  const protocolVersion = Number(String(contract.info.version).split('.')[0]);
  if (riskyFast) console.warn(warning);
  // A configured subscription is used for every call; otherwise the Azure CLI's active one.
  subscription = target.subscription;
  subscription = await timed('Confirm Azure login', () => az(['account', 'show', '--query', 'id', '-o', 'tsv'], { capture: true }));
  const authPath = resolve(root, process.env.NEONFALL_AUTH_ENV_FILE ?? 'packages/server/.env.production.local');
  if (!existsSync(authPath)) throw new Error('Production auth configuration is missing. Set NEONFALL_AUTH_ENV_FILE to its private environment file.');
  const accountSettings = productionAccountSettings(parseEnv(readFileSync(authPath, 'utf8')), siteHost);
  // Checked before the stack runs, since a map without the sign-in shard would delete it.
  const authShard = Number(/^s(\d+)(?:-[ab])?\./.exec(new URL(accountSettings.AUTH_SERVER_URL).hostname)?.[1]);
  if (!Number.isInteger(authShard) || !config.shardIds.includes(authShard)) {
    throw new Error(`Shard locations must include the sign-in shard (${accountSettings.AUTH_SERVER_URL}).`);
  }
  const siteUrl = `https://${siteHost}`;
  const pairs = shardPairs({
    name: config.name, shardLocations: config.shardLocations, siteHost, shardApps: target.shardApps,
  });
  const rollouts = await timed('Read shard app states', async () => {
    const apps = await probeApps(pairs);
    await checkTournaments(pairs, apps, cold);
    return planRollouts(pairs, apps, cold);
  });
  console.log(rollouts.map(describeRollout).join('\n'));
  if (rollouts.some(({ mode }) => mode === 'cold')) {
    console.warn('\u001b[33mCold shards restart in place: their running games are lost and play pauses briefly.\u001b[0m');
  }
  // The browser bakes in its sign-in origin: the sign-in shard's app that is active after this deploy.
  process.env.VITE_AUTH_SERVER_URL = rollouts.find(({ shard }) => shard === authShard).target.url;
  const infraHash = infrastructureFingerprint(infrastructureFiles(), {
    ...config, subscription, authShard,
    // The merged target, so an override file outside infra/ still forces a full deploy when it changes.
    deployTarget: fingerprint(target),
    // Bicep carries the account settings, so changing them (a rotated secret) must redeploy it.
    accountSettings: fingerprint(accountSettings),
  });
  const infraPath = metadataPath(`infrastructure-${fingerprint([subscription, config.resourceGroup])}`);
  const stacks = JSON.parse(az(['stack', 'group', 'list', '-g', config.resourceGroup, '--query', '[].name', '-o', 'json'], { capture: true }));
  const existingDeployment = stacks.includes(STACK_NAME) ? await readDeployment() : null;
  let infraUnchanged = false;
  try {
    requireInfrastructure(readReceipt(infraPath), infraHash, existingDeployment);
    infraUnchanged = true;
  } catch (error) {
    if (appOnly) throw error;
  }
  if (infraUnchanged) {
    await timed('Check shard app configuration', () => Promise.all(allApps(pairs).map(checkAppConfiguration)));
  }
  // `verify` returns the state it started from, captured after this deploy set its own environment
  // (VITE_AUTH_SERVER_URL above). That, not `initial`, is the baseline a receipt would have recorded.
  const verified = await timed(noE2E ? 'Fast-fast-risky checks (no browser suites)'
    : riskyFast ? 'Risky-fast checks (smoke and security browser suites only)' : 'Verification',
  () => verify({ reuse: true, riskyFast, noE2E }));
  // Ordinary deploys always require the full receipt. Only an explicit risky-fast run without a
  // matching receipt falls back to the receipt-free identity check against the verified state.
  const fullyVerified = matchesVerification(readReceipt(metadataPath('verified')), verificationState());
  if (riskyFast && fullyVerified) console.log('A full verification receipt matches this commit, so its guards apply.');
  const guard = riskyFast && !fullyVerified ? (at) => requireUnchanged(verified, at) : requireVerification;
  const assertRelease = () => {
    if (guard(root).commit !== initial.commit) throw new Error('Commit changed during deployment.');
  };
  assertRelease();
  // A long verification must not leave the build pointing at a sign-in app that is no longer the target.
  // Verification can take long enough for a tournament to come within its guard window.
  const confirmed = await timed('Re-read shard app states', async () => {
    const apps = await probeApps(pairs);
    await checkTournaments(pairs, apps, cold);
    return planRollouts(pairs, apps, cold);
  });
  if (!samePlan(rollouts, confirmed)) throw new Error('Shard apps changed during verification. Run the deploy again.');
  // One refresh now, so parallel Azure CLI processes do not all renew the sign-in cache at once.
  await timed('Refresh Azure sign-in', () => azAsync(['account', 'get-access-token', '-o', 'none'], { capture: true }));

  let outputs = existingDeployment?.properties.outputs;
  const map = shardMap(pairs, new Map(rollouts.map(({ shard, target }) => [shard, target])));
  const context = { image: null, settings: accountSettings, expectedVersion: initial.shortCommit, protocolVersion, assertRelease };
  const webDirectory = mkdtempSync(join(tmpdir(), 'neonfall-web-deploy-'));
  const tasks = deployGraph({
    rollouts,
    infraChanged: !infraUnchanged,
    serialShards,
    steps: {
      image: async () => { context.image = await buildServerImage(assertRelease, initial.shortCommit); },
      infra: async () => {
        if (!infraUnchanged) {
          assertRelease();
          const images = await currentImages(pairs, context.image);
          const deployment = await deployInfrastructure({ images, accountSettings, authShard, siteHost });
          if (deployment.properties.provisioningState !== 'Succeeded') throw new Error('Infrastructure deployment did not succeed');
          outputs = deployment.properties.outputs;
          writeReceipt(infraPath, { fingerprint: infraHash, timestamp: deployment.properties.timestamp, outputsHash: fingerprint(outputs) });
        }
        assertShardInstances(pairs, unwrap(outputs, 'shardInstances'));
        if (unwrap(outputs, 'siteUrl') !== siteUrl) throw new Error('Production authentication does not match the deployed site.');
      },
      buildWeb: () => buildWebArtifact(map, webDirectory, assertRelease, guard),
      rollout: (rollout) => rollout.mode === 'handover' ? handoverShard(rollout, context) : coldShard(rollout, context),
      publishWeb: () => publishWeb(webDirectory, assertRelease),
      verifyMap: () => waitForPublishedMap(siteUrl, map, assertRelease),
      verifyLive: () => verifyLiveWeb(siteUrl, initial.shortCommit),
      stopSource: ({ source }) => { assertRelease(); return stopApp(source.appName); },
      checkTarget: ({ target }) => checkAppConfiguration(target),
      dashboard: () => deployDashboard({
        resourceGroup: config.resourceGroup, name: config.name, location: config.location,
        az: (args) => azAsync(args, { label: 'dashboard' }),
      }),
    },
  });
  try {
    await runGraph(tasks);
  } finally {
    rmSync(webDirectory, { recursive: true, force: true });
  }
  assertRelease();
  // Last and warning-only: the release is already live, so a canary failure must not fail the deploy.
  await timed('Production canary', async () => {
    try {
      await runAsync('npm', ['run', '--silent', 'e2e:canary'], {
        label: 'canary', env: { ...process.env, NEONFALL_CANARY_URL: siteUrl, NEONFALL_CANARY_EXPECT_VERSION: initial.shortCommit },
      });
    } catch (error) {
      console.warn(`\u001b[33mCanary did not pass (${error.message}); the release stays live. See .canary/latest/canary.json.\u001b[0m`);
    }
  });
  if (riskyFast && !fullyVerified) console.warn(warning.replace('DEPLOY !!!', 'DEPLOY FINISHED !!!'));
}

try {
  await timed('Deployment total', main);
} catch (failure) {
  console.error(`\n\u001b[31m${failure instanceof Error ? failure.message : failure}\u001b[0m`);
  process.exitCode = 1;
}
