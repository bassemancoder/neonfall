import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { readDeployTarget, requireSiteHost } from './deployTarget.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function validatePool(config) {
  const settings = config.loadTest;
  if (settings?.workers !== 4 || settings.vmSize !== 'Standard_D2as_v5' || settings.location !== 'canadacentral'
    || settings.diskGiB !== 32 || settings.diskType !== 'StandardSSD_LRS' || settings.stageSeconds !== 120
    || settings.jobMinutes !== 30 || !settings.retainResources || !settings.deallocateAfterRun
    || JSON.stringify(settings.stages) !== '[12,16,20,24]' || !/^neonfall-loadtest$/.test(settings.resourceGroupPrefix)
    || settings.coordinatorAddress !== '10.77.0.4' || settings.coordinatorPort !== 9010
    || JSON.stringify(settings.workerAddresses) !== '["10.77.0.4","10.77.0.5","10.77.0.6","10.77.0.7"]'
    || settings.nodeVersion !== '24.14.0') throw new Error('Load-test configuration is outside approved bounds');
  return settings;
}

export function command(executable, args, environment = process.env, timeout = 15 * 60_000) {
  return new Promise((resolve, reject) => {
    const windows = process.platform === 'win32' && executable === 'az';
    if (args.some((argument) => /[\r\n"]/.test(argument))) return reject(new Error('Invalid process argument'));
    const quote = (argument) => /[\s&()^|<>]/.test(argument) ? `"${argument.replaceAll('%', '%%')}"` : argument.replaceAll('%', '%%');
    const child = spawn(windows ? 'cmd.exe' : executable, windows ? ['/d', '/s', '/c', ['az.cmd', ...args].map(quote).join(' ')] : args,
      { cwd: root, env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let bytes = 0;
    let stopped = false;
    const timer = setTimeout(() => {
      stopped = true;
      if (windows && child.pid) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else child.kill('SIGKILL');
    }, timeout);
    child.stdout.on('data', (chunk) => { bytes += chunk.length; if (bytes < 4 * 1024 * 1024) output += chunk; });
    child.stderr.resume();
    child.once('error', () => { clearTimeout(timer); reject(new Error(`${executable} could not start`)); });
    child.once('close', (code) => { clearTimeout(timer); if (code === 0 && !stopped) resolve(output); else reject(new Error(`${executable} ${args.slice(0, 3).join(' ')} failed (${code ?? 'timeout'})`)); });
  });
}

async function az(args, environment) {
  const output = await command('az', [...args, '--output', 'json', '--only-show-errors'], environment);
  return output.trim() ? JSON.parse(output) : null;
}

async function secureWrite(path, content) {
  await writeFile(path, content, { mode: 0o600 });
  if (process.platform === 'win32') {
    const owner = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
    await command('icacls', [path, '/inheritance:r', '/grant:r', `${owner}:(F)`]);
  }
}

function sshPublicKey() {
  const { publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const field = (value) => { const size = Buffer.alloc(4); size.writeUInt32BE(value.length); return Buffer.concat([size, value]); };
  return `ssh-ed25519 ${Buffer.concat([field(Buffer.from('ssh-ed25519')), field(raw)]).toString('base64')}`;
}

export function stageHealthy(status) {
  const latest = status.stages?.at(-1);
  return status.phase === 'between' && latest?.success === true && latest.cleanupConfirmed === true
    && latest.tickRateMin >= 58 && latest.snapshotP95MaxMs <= 150 && latest.generatorCpuMax <= 80;
}

async function main() {
  const config = readDeployTarget();
  const settings = validatePool(config);
  const args = process.argv.slice(2);
  const resumePath = args.length === 2 && args[0] === '--resume-and-run' ? resolve(args[1]) : null;
  if (!resumePath && (args.length !== 1 || args[0] !== '--provision-and-run')) {
    console.log(JSON.stringify({ kind: 'loadTestPlan', location: settings.location, workers: settings.workers,
      vmSize: settings.vmSize, stages: settings.stages, seconds: settings.stageSeconds, retainResources: true,
      deallocateAfterRun: true, instructions: 'Requires explicit approval, then --provision-and-run. No resources changed by this plan.' }));
    return;
  }
  const siteHost = requireSiteHost(config);
  // Billable resources: never fall back to whichever subscription the Azure CLI has active.
  if (!config.subscription) throw new Error('Set "subscription" in infra/deploy.local.json before provisioning a load test.');
  const origin = `https://${siteHost}`;
  const map = await (await fetch(`${origin}/shards.json`, { signal: AbortSignal.timeout(5_000) })).json();
  const target = map.shards.find((shard) => shard.id === 0)?.url;
  if (![`https://s0-a.${siteHost}`, `https://s0-b.${siteHost}`].includes(target)) throw new Error('Invalid target');
  const health = await (await fetch(`${target}/health`, { signal: AbortSignal.timeout(5_000) })).json();
  if (health.rooms !== 0 || !health.ready || !health.accepting) throw new Error('Target not empty and ready');
  const catalog = await (await fetch(`${target}/tournaments`, { signal: AbortSignal.timeout(5_000) })).json();
  if (catalog.tournaments.some((entry) => entry.hostShard === 0 && (entry.status === 'running'
    || (['registration', 'scheduled'].includes(entry.status) && entry.startsAt > catalog.serverNow - 300_000 && entry.startsAt < catalog.serverNow + 90 * 60_000)))) {
    throw new Error('Tournament too close to provisioning window');
  }
  const account = await az(['account', 'show']);
  if (account.id !== config.subscription) throw new Error('Unexpected subscription');
  const previous = resumePath ? JSON.parse(await readFile(resumePath, 'utf8')) : null;
  if (previous && (!/^neonfall-loadtest-[0-9a-f]{8}$/.test(previous.group) || previous.location !== settings.location || previous.target !== target
    || !previous.created || previous.workers.length !== 4)) throw new Error('Invalid retained pool state');
  const work = resumePath ? dirname(resumePath) : await mkdtemp(join(tmpdir(), 'neonfall-loadtest-'));
  const runId = previous?.runId ?? randomUUID();
  const prefix = previous?.group ?? `${settings.resourceGroupPrefix}-${runId.slice(0, 8)}`;
  const token = randomBytes(32).toString('hex');
  const statePath = resumePath ?? join(work, 'state.json');
  if (previous) await secureWrite(join(work, `previous-${Date.now()}.json`), JSON.stringify(previous, null, 2));
  const state = previous ? { ...previous, stages: [], deallocated: false }
    : { runId, group: prefix, location: settings.location, target, created: false, workers: [], retained: true, deallocated: false, stages: [] };
  const save = () => secureWrite(statePath, JSON.stringify(state, null, 2));
  const artifact = join(work, 'distributed.mjs');
  await build({ entryPoints: [join(root, 'packages/server/src/benchmark/distributed.ts')], outfile: artifact, bundle: true,
    platform: 'node', format: 'esm', target: 'node24', banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' }, logLevel: 'silent' });
  const hash = createHash('sha256').update(await readFile(artifact)).digest('hex');
  const params = join(work, 'parameters.json');
  await secureWrite(params, JSON.stringify({ parameters: { prefix: { value: prefix }, adminPublicKey: { value: sshPublicKey() }, settings: { value: settings } } }));
  await save();
  console.log(JSON.stringify({ kind: 'loadTestResources', group: prefix, statePath, target, retainResources: true }));
  const stopFlag = { value: false };
  const cancelled = () => { stopFlag.value = true; };
  process.on('SIGINT', cancelled); process.on('SIGTERM', cancelled);
  let environment;
  let blobBase;
  let readSas;
  let storageName;
  const invoke = async (worker, script) => {
    const path = join(work, `command-${worker}-${randomUUID()}.sh`);
    await secureWrite(path, script);
    const result = await az(['vm', 'run-command', 'invoke', '-g', prefix, '-n', `${prefix}-vm-${worker}`,
      '--command-id', 'RunShellScript', '--scripts', `@${path}`]);
    const text = result.value?.map((entry) => entry.message).join('\n') ?? '';
    const marker = text.split(/\r?\n/).filter((line) => line.startsWith('{')).at(-1);
    return marker ? JSON.parse(marker) : { message: 'No JSON reply' };
  };
  const control = (action) => invoke(0, `#!/bin/sh\nset -eu\n/opt/node/bin/node /opt/neonfall/distributed.mjs control /opt/neonfall/config.json ${action}\n`);
  try {
    if (!previous) {
      await az(['group', 'create', '-n', prefix, '-l', settings.location, '--tags', `purpose=neonfall-loadtest`, `run=${runId}`, 'retention=retain-deallocated']);
      state.created = true; await save();
      console.log('Provisioning the isolated worker pool.');
      const deployment = await az(['deployment', 'group', 'create', '-g', prefix, '-n', 'workers', '--template-file', join(root, 'infra/loadtest.bicep'), '--parameters', `@${params}`]);
      state.workers = deployment.properties.outputs.workers.value;
      storageName = deployment.properties.outputs.storageName.value;
      state.coordinator = deployment.properties.outputs.coordinator.value;
    } else {
      const group = await az(['group', 'show', '-n', prefix]);
      if (group.tags?.run !== runId || group.tags?.purpose !== 'neonfall-loadtest') throw new Error('Retained resource group identity changed');
      storageName = previous.storage;
      console.log('Starting the same retained workers.');
      await Promise.all([0, 1, 2, 3].map((worker) => az(['vm', 'start', '-g', prefix, '-n', `${prefix}-vm-${worker}`])));
    }
    state.storage = storageName;
    if (state.workers.length !== 4 || new Set(state.workers.map((worker) => worker.ip)).size !== 4) throw new Error('Invalid worker outputs');
    await save();
    if (stopFlag.value) throw new Error('Cancelled');
    const keys = await az(['storage', 'account', 'keys', 'list', '-g', prefix, '-n', storageName]);
    environment = { ...process.env, AZURE_STORAGE_ACCOUNT: storageName, AZURE_STORAGE_KEY: keys[0].value };
    blobBase = `https://${storageName}.blob.core.windows.net/benchmark`;
    await az(['storage', 'blob', 'upload', '--container-name', 'benchmark', '--name', 'distributed.mjs', '--file', artifact, '--overwrite'], environment);
    const expiry = new Date(Date.now() + 3 * 60 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    readSas = await az(['storage', 'container', 'generate-sas', '--name', 'benchmark', '--permissions', 'r', '--https-only', '--expiry', expiry], environment);
    const ips = state.workers.map((worker) => worker.ip);
    const bootstrap = async (worker) => {
      const workerConfig = { runId, worker, token, coordinator: state.coordinator, expectedIps: ips,
        output: `/opt/neonfall/worker-${worker}-results.json`, target, origin, shard: 0 };
      const encoded = Buffer.from(JSON.stringify(workerConfig)).toString('base64');
      const script = `#!/bin/sh\nset -eu\numask 077\nsystemctl stop neonfall-worker neonfall-coordinator 2>/dev/null || true\nsystemctl reset-failed neonfall-worker neonfall-coordinator 2>/dev/null || true\nmkdir -p /opt/neonfall /opt/node\ncd /opt/neonfall\ncurl -fsS --max-time 120 https://nodejs.org/dist/v${settings.nodeVersion}/node-v${settings.nodeVersion}-linux-x64.tar.xz -o node.tar.xz\ncurl -fsS --max-time 30 https://nodejs.org/dist/v${settings.nodeVersion}/SHASUMS256.txt -o sums.txt\ngrep ' node-v${settings.nodeVersion}-linux-x64.tar.xz$' sums.txt | sed 's#node-v${settings.nodeVersion}-linux-x64.tar.xz#node.tar.xz#' | sha256sum -c -\ntar -xJf node.tar.xz --strip-components=1 -C /opt/node\ncurl -fsS --max-time 60 '${blobBase}/distributed.mjs?${readSas}' -o distributed.mjs\necho '${hash}  distributed.mjs' | sha256sum -c -\necho '${encoded}' | base64 -d > config.json\nchmod 600 config.json\n${worker === 0 ? `systemd-run --unit=neonfall-coordinator --property=RuntimeMaxSec=1800 /opt/node/bin/node /opt/neonfall/distributed.mjs server /opt/neonfall/config.json\n` : ''}systemd-run --unit=neonfall-worker --property=RuntimeMaxSec=1800 /opt/node/bin/node /opt/neonfall/distributed.mjs worker /opt/neonfall/config.json\necho '{"bootstrapped":true,"worker":${worker}}'\n`;
      return invoke(worker, script);
    };
    console.log('Bootstrapping checksum-verified workers with no public inbound ports.');
    const boot = await Promise.all([0, 1, 2, 3].map(bootstrap));
    if (boot.some((result) => !result.bootstrapped)) throw new Error('Worker bootstrap failed');
    let status = await control('status');
    if (status.workers !== 4) status = await control('status');
    if (status.workers !== 4) throw new Error('Not all workers verified distinct outbound IPs');
    const plan = `/subscriptions/${account.id}/resourceGroups/${config.resourceGroup}/providers/Microsoft.Web/serverfarms/${config.name}-plan-s0`;
    for (const games of settings.stages) {
      if (stopFlag.value) throw new Error('Cancelled');
      console.log(`Starting stage: ${games} games, 120 measured seconds.`);
      status = await control('advance');
      if (status.busy) status = await control('advance');
      if (status.phase !== 'creating') throw new Error('Stage could not start');
      const stageDeadline = Date.now() + 5 * 60_000;
      while (Date.now() < stageDeadline && !stopFlag.value) {
        await delay(10_000);
        status = await control('status');
        console.log(JSON.stringify(status));
        if (status.phase === 'stopped') throw new Error('Distributed workload stopped at safety limit');
        if (status.phase === 'between' && status.stages?.at(-1)?.success) break;
      }
      if (!stageHealthy(status)) throw new Error('Stage failed or did not complete within its bound');
      const stage = status.stages.at(-1);
      const metrics = await az(['monitor', 'metrics', 'list', '--resource', plan, '--metric', 'CpuPercentage', 'MemoryPercentage',
        '--interval', 'PT1M', '--aggregation', 'Average', 'Maximum', '--start-time', stage.startedAt, '--end-time', stage.endedAt]);
      const points = metrics.value.flatMap((metric) => metric.timeseries.flatMap((series) => series.data.map((point) => ({
        metric: metric.name.value, time: point.timeStamp, average: point.average ?? null, maximum: point.maximum ?? null,
      }))));
      const measured = { ...stage, azure: points };
      state.stages.push(measured); await save();
      console.log(JSON.stringify({ kind: 'loadTestStage', ...measured }));
      if (!['CpuPercentage', 'MemoryPercentage'].every((name) => points.some((point) => point.metric === name && point.average !== null))) throw new Error('Azure headroom metrics unavailable; ramp paused');
      if (points.some((point) => point.metric === 'MemoryPercentage' && (point.average ?? 0) >= 85)
        || points.some((point) => point.metric === 'CpuPercentage' && (point.average ?? 0) >= 85)) throw new Error('Azure headroom threshold reached');
    }
    console.log(JSON.stringify({ kind: 'loadTestComplete', limitReached: false, maximumHealthyGames: 24, statePath }));
  } finally {
    if (state.created) {
      try { await control('stop'); } catch { console.log('Could not confirm coordinator stop; deallocating workers.'); }
      if (storageName && environment) {
        try {
          const expiry = new Date(Date.now() + 60 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
          const writeSas = await az(['storage', 'container', 'generate-sas', '--name', 'benchmark', '--permissions', 'cw', '--https-only', '--expiry', expiry], environment);
          await Promise.allSettled([0, 1, 2, 3].map((worker) => invoke(worker, `#!/bin/sh\nset -eu\nsystemctl stop neonfall-worker || true\n${worker === 0 ? 'systemctl stop neonfall-coordinator || true\n' : ''}test ! -f /opt/neonfall/worker-${worker}-results.json || curl -fsS --max-time 30 -X PUT -H 'x-ms-blob-type: BlockBlob' --data-binary @/opt/neonfall/worker-${worker}-results.json '${blobBase}/worker-${worker}-results.json?${writeSas}'\necho '{"stopped":true}'\n`)));
        } catch { console.log('Result export incomplete; retained worker disks keep local results.'); }
      }
      console.log('Deallocating worker VMs; retaining every created resource.');
      const results = await Promise.allSettled([0, 1, 2, 3].map((worker) => az(['vm', 'deallocate', '-g', prefix, '-n', `${prefix}-vm-${worker}`])));
      state.deallocated = results.every((result) => result.status === 'fulfilled');
      state.retained = true; await save();
      console.log(JSON.stringify({ kind: 'loadTestRetained', group: prefix, deallocated: state.deallocated, statePath,
        note: 'Resources retained. Disks, public IPs and storage continue billing.' }));
      if (!state.deallocated) process.exitCode = 1;
    }
    process.removeListener('SIGINT', cancelled); process.removeListener('SIGTERM', cancelled);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error) => { console.error(error instanceof Error ? error.message : 'Load test failed'); process.exitCode = 1; });
}