import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function lockedSwaCli(root = ROOT) {
  const name = '@azure/static-web-apps-cli';
  const folder = resolve(root, 'node_modules', name);
  try {
    const declared = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).devDependencies?.[name];
    const locked = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8')).packages?.[`node_modules/${name}`];
    const installed = JSON.parse(readFileSync(resolve(folder, 'package.json'), 'utf8'));
    const path = resolve(folder, 'dist/cli/bin.js');
    if (!/^\d+\.\d+\.\d+$/.test(declared ?? '') || declared !== locked?.version || declared !== installed.version ||
      !locked.integrity || installed.bin?.swa !== 'dist/cli/bin.js' || !statSync(path).isFile()) throw new Error('Unpinned CLI');
    return { path, version: declared };
  } catch {
    throw new Error('The exact locked Static Web Apps CLI must be installed with npm ci.');
  }
}

const WINDOWS_COMMAND_SHIMS = new Set(['az', 'npm', 'npx']);

function quoteForCmd(value) {
  const text = String(value).replaceAll('%', '%%');
  return text === '' || /[\s"&()^|<>]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function resolveCommand(command, args) {
  if (process.platform !== 'win32' || !WINDOWS_COMMAND_SHIMS.has(command.toLowerCase())) {
    return { command, args };
  }
  return {
    command: process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', [`${command}.cmd`, ...args].map(quoteForCmd).join(' ')],
  };
}

export function run(command, args, options = {}) {
  const invocation = resolveCommand(command, args);
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: options.cwd ?? ROOT,
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    env: options.env ?? process.env,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${options.label ?? command} failed (${result.status ?? result.error?.code})`);
  }
  return (result.stdout ?? '').trim();
}

export function runAsync(command, args, options = {}) {
  const invocation = resolveCommand(command, args);
  const label = options.label ?? command;
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd: options.cwd ?? ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: options.env ?? process.env,
    });
    let stdout = '';
    let stderr = '';
    if (options.capture) {
      child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    } else {
      for (const [input, output] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
        createInterface({ input }).on('line', (line) => output.write(`[${label}] ${line}\n`));
      }
    }
    child.once('error', (error) => reject(new Error(`${label} failed (${error.code})`, { cause: error })));
    child.once('close', (code, signal) => {
      if (code !== 0) {
        reject(new Error(`${label} failed (${signal ?? code})${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
      } else {
        resolve(stdout.trim());
      }
    });
  });
}

export async function timed(label, operation) {
  const start = performance.now();
  console.log(`\n==> ${label}`);
  try {
    return await operation();
  } finally {
    console.log(`    ${label}: ${((performance.now() - start) / 1000).toFixed(1)}s`);
  }
}

export function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function metadataPath(name, root = ROOT) {
  return resolve(root, run('git', ['rev-parse', '--git-path', `neonfall/${name}.json`], { capture: true, cwd: root }));
}

export function readReceipt(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

export function writeReceipt(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function verificationState(root = ROOT, env = process.env) {
  const git = (args) => run('git', args, { capture: true, cwd: root });
  const clean = git(['status', '--porcelain', '--untracked-files=all']) === '';
  const installed = resolve(root, 'node_modules/.package-lock.json');
  let dependencies = null;
  try {
    dependencies = fingerprint([readFileSync(installed, 'utf8'), statSync(installed).mtimeMs]);
  } catch { dependencies = null; }
  const environment = Object.entries(env)
    .filter(([key]) => !/^(npm_|INIT_CWD$|_$)/i.test(key))
    .sort(([left], [right]) => left.localeCompare(right));
  return {
    schema: 1,
    commit: git(['rev-parse', 'HEAD']),
    shortCommit: git(['rev-parse', '--short', 'HEAD']),
    clean,
    dependencies,
    runtime: fingerprint([process.version, process.execPath, process.platform, process.arch]),
    environment: fingerprint(environment),
  };
}

export function matchesVerification(receipt, state) {
  return !!state.clean && !!state.dependencies && receipt?.passed === true &&
    receipt.schema === 1 && receipt.commit === state.commit &&
    receipt.dependencies === state.dependencies && receipt.runtime === state.runtime &&
    receipt.environment === state.environment;
}

export function requireVerification(root = ROOT) {
  const state = verificationState(root);
  if (!matchesVerification(readReceipt(metadataPath('verified', root)), state)) {
    throw new Error('A successful verification of this exact clean commit and environment is required. Run npm run verify.');
  }
  return state;
}

/**
 * The receipt-free guard for `--risky-fast`: the same clean-commit, install, runtime and
 * environment identity the receipt pins, compared against the state verification started from.
 * The baseline must be taken after deploy finishes configuring its own environment, exactly as
 * a receipt would be, or the deploy's own settings read as a change.
 */
export function requireUnchanged(baseline, root = ROOT) {
  const state = verificationState(root);
  const changed = [
    ...(state.clean ? [] : ['working tree']),
    ...(state.dependencies ? [] : ['dependency install (missing)']),
    ...['commit', 'dependencies', 'runtime', 'environment'].filter((key) => state[key] !== baseline[key]),
  ];
  if (changed.length > 0) {
    throw new Error(`Changed during a risky-fast deployment: ${[...new Set(changed)].join(', ')}.`);
  }
  return state;
}

export const RISKY_FAST_FLAG = '--risky-fast';
export const NO_E2E_FLAG = '--no-e2e';
export const SKIP_E2E_FLAG = '--skip-e2e';

/**
 * `npm run deploy --risky-fast` never reaches the script: npm consumes it as its own config
 * and only sets `npm_config_risky_fast`. Refuse that form rather than guess, so a mistyped
 * command can neither skip browser tests silently nor surprise anyone with a full run.
 */
export function parseDeployArgs(args, env = process.env) {
  const known = new Set(['--app-only', '--cold', '--serial-shards', RISKY_FAST_FLAG, NO_E2E_FLAG, SKIP_E2E_FLAG]);
  if (args.some((arg) => !known.has(arg)) || new Set(args).size !== args.length) {
    throw new Error('Usage: npm run deploy [-- --app-only|--cold|--serial-shards], npm run deploy -- --cold --skip-e2e, npm run deploy:risky-fast [-- --app-only|--cold|--serial-shards], or npm run deploy:fast-fast-risky [-- --app-only|--cold|--serial-shards]');
  }
  const cold = args.includes('--cold');
  const skipE2E = args.includes(SKIP_E2E_FLAG);
  if (skipE2E && !cold) throw new Error('--skip-e2e requires --cold. Use npm run deploy:fast-fast-risky otherwise.');
  // A cold --skip-e2e deploy is fast-fast-risky: static and unit checks only.
  const riskyFast = args.includes(RISKY_FAST_FLAG) || skipE2E;
  if (!riskyFast && env.npm_config_risky_fast !== undefined) {
    throw new Error('npm swallowed --risky-fast as its own setting. Use npm run deploy:risky-fast, or npm run deploy -- --risky-fast.');
  }
  const noE2E = args.includes(NO_E2E_FLAG) || skipE2E;
  if (noE2E && !riskyFast) throw new Error('--no-e2e requires --risky-fast. Use npm run deploy:fast-fast-risky.');
  return { appOnly: args.includes('--app-only'), riskyFast, cold, noE2E, serialShards: args.includes('--serial-shards') };
}

export function verificationPlan(env = process.env, cpus = availableParallelism(), quick = false, riskyFast = false, progress = null, noE2E = false) {
  const parallel = env.NEONFALL_VERIFY_PARALLEL;
  if (parallel !== undefined && parallel !== '0' && parallel !== '1') {
    throw new Error('NEONFALL_VERIFY_PARALLEL must be 0 (serial) or 1 (parallel).');
  }
  // A resumed run repeats the cheap static and unit checks, then only the browser work left unfinished.
  const resumed = progress ? [
    ...(progress.e2e ? [] : [['e2e']]),
    ...(progress.handover ? [] : [['e2e:handover']]),
    ...(progress.security ? [] : [['e2e:security']]),
  ] : null;
  // Risky-fast deploys keep the smoke subset and the compiled security suite, skipping only the full browser suite.
  const browsers = resumed ?? (riskyFast ? (noE2E ? [] : [['e2e:smoke'], ['e2e:security']])
    : quick ? [['e2e:smoke']] : [['e2e'], ['e2e:handover'], ['e2e:security']]);
  const groups = parallel === '0' || (parallel === undefined && cpus < 4)
    ? [['typecheck'], ['lint'], ['test'], ...browsers]
    : [['typecheck', 'lint', 'test'], ...browsers];
  const workers = Math.max(1, Math.min(4, cpus - 2));
  return groups.map((tasks) => tasks.map((task) => ({
    task,
    args: ['run', task, ...(task === 'test' && tasks.length > 1
      ? ['--', `--maxWorkers=${workers}`] : []), ...(task === 'e2e' && progress ? ['--', '--resume'] : [])],
  })));
}

const PROGRESS_KEYS = { e2e: 'e2e', 'e2e:handover': 'handover', 'e2e:security': 'security' };
const sameState = (left, right) => ['commit', 'clean', 'dependencies', 'runtime', 'environment']
  .every((key) => left?.[key] === right?.[key]);

/**
 * `resume` continues an unfinished full verification: failed and never-run browser tests only.
 * It records a receipt only when nothing changed since the recorded run, so every test has then
 * passed once on this exact clean commit, install, runtime and environment.
 */
export async function verify({ reuse = false, quick = false, riskyFast = false, noE2E = false, resume = false, root = ROOT, execute = runAsync } = {}) {
  if (noE2E && !riskyFast) throw new Error('noE2E is only valid for risky-fast verification.');
  const path = metadataPath('verified', root);
  const progressPath = metadataPath('verify-progress', root);
  const before = verificationState(root);
  // A matching full receipt is stronger evidence than the risky-fast subset, so it is reused.
  if (!quick && reuse && matchesVerification(readReceipt(path), before)) {
    console.log(`Verification reused for clean commit ${before.commit.slice(0, 7)}.`);
    return before;
  }
  const full = !quick && !riskyFast;
  const recorded = full && resume ? readReceipt(progressPath) : null;
  const progress = recorded?.schema === 1 && (!recorded.e2e || !recorded.handover || !recorded.security) ? recorded : null;
  // The risky-fast subset neither creates nor revokes the full receipt; nothing it proves belongs in it.
  if (full) rmSync(path, { force: true });
  if (full && !progress) {
    rmSync(metadataPath('e2e-last-run', root), { force: true });
    writeReceipt(progressPath, { schema: 1, state: before, e2e: false, handover: false, security: false });
  }
  const plan = verificationPlan(process.env, availableParallelism(), quick, riskyFast, progress, noE2E);
  if (progress) console.log('Resuming the last unfinished verification: static and unit checks, then only unfinished browser work.');
  console.log(`Verification groups: ${plan.map((group) => group.map(({ task }) => task).join(' + ')).join(' -> ')}`);
  for (const group of plan) {
    // Wait for every sibling to exit before failing; none may outlive verification.
    const results = await Promise.allSettled(group.map(({ task, args }) =>
      timed(`Verify: ${task}`, () => execute('npm', args, { cwd: root, label: task })),
    ));
    const failures = results.filter((result) => result.status === 'rejected');
    if (failures.length > 0) {
      if (quick) rmSync(path, { force: true });
      throw new AggregateError(
        failures.map((result) => result.reason),
        failures.map((result) => result.reason?.message ?? String(result.reason)).join('\n'),
      );
    }
    if (full) {
      const current = readReceipt(progressPath);
      const finished = Object.fromEntries(group.filter(({ task }) => PROGRESS_KEYS[task]).map(({ task }) => [PROGRESS_KEYS[task], true]));
      if (current && Object.keys(finished).length) writeReceipt(progressPath, { ...current, ...finished });
    }
  }
  if (full) rmSync(progressPath, { force: true });
  if (quick) {
    console.log('Quick checks passed. No release-verification receipt was created.');
    return before;
  }
  if (riskyFast && noE2E) {
    console.log('Fast-fast-risky checks passed. NO browser suite ran (no smoke, security, full or handover E2E), and no receipt was created.');
    return before;
  }
  if (riskyFast) {
    console.log('Risky-fast checks passed. The smoke and security browser suites ran; the full browser suite did NOT, and no receipt was created.');
    return before;
  }
  const after = verificationState(root);
  const receipt = { ...before, passed: true };
  if (progress && !sameState(progress.state, before)) {
    console.log('Resumed verification passed, but no receipt was written: the commit, tree, install, runtime or environment changed since the recorded run. Run npm run verify -- --full for a release receipt.');
  } else if (before.clean && matchesVerification(receipt, after)) {
    writeReceipt(path, { ...receipt, verifiedAt: new Date().toISOString() });
    console.log(`Verification recorded for clean commit ${after.commit.slice(0, 7)}.`);
  } else {
    console.log('Verification passed, but no reusable receipt was written: the tree or environment changed, or is not clean.');
  }
  return after;
}

export function infrastructureFingerprint(files, target) {
  return fingerprint({ files: [...files].sort(([left], [right]) => left.localeCompare(right)), target });
}

export function requireInfrastructure(receipt, expected, deployment) {
  if (!receipt || receipt.fingerprint !== expected ||
    deployment?.properties?.provisioningState !== 'Succeeded' ||
    deployment.properties.timestamp !== receipt.timestamp ||
    fingerprint(deployment.properties.outputs) !== receipt.outputsHash) {
    throw new Error('App-only deployment requires an unchanged successful full infrastructure deployment. Run npm run deploy.');
  }
  return deployment.properties.outputs;
}

/** `guard` defaults to the full receipt; only risky-fast deploys pass `requireUnchanged` instead. */
export async function buildVerifiedWeb({ root = ROOT, execute = run, outputDirectory, guard = requireVerification } = {}) {
  const before = guard(root);
  await timed('Build web (already typechecked)', () =>
    execute('npm', ['exec', '--', 'vite', 'build', ...(outputDirectory ? ['--outDir', outputDirectory] : [])], { cwd: resolve(root, 'packages/web') }),
  );
  const after = guard(root);
  if (before.commit !== after.commit) throw new Error('Commit changed during the web build.');
}

/**
 * A shard container app holds its rooms in memory, so it may run at most one replica of one revision,
 * may scale to zero when idle, and serves the bundled server's port through external ingress.
 */
export function requireShardConfiguration(app, region) {
  const properties = app?.properties ?? {};
  const scale = properties.template?.scale ?? {};
  const ingress = properties.configuration?.ingress ?? {};
  if (scale.maxReplicas !== 1 || scale.minReplicas !== 0 || properties.configuration?.activeRevisionsMode !== 'Single' ||
    ingress.external !== true || ingress.targetPort !== 8080 || properties.template?.containers?.length !== 1 ||
    String(app?.location ?? '').toLowerCase().replaceAll(' ', '') !== region) {
    throw new Error('Shard must be one container app in its region with at most one replica, a single revision and external ingress to port 8080. Run a full deployment to reconcile configuration.');
  }
}

/** The private auth settings, checked against the deployment target's site host. */
export function productionAccountSettings(values, siteHost) {
  const keys = [
    'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI',
    'AUTH_SESSION_SECRET', 'AUTH_SERVER_URL', 'AUTH_ALLOWED_ORIGINS', 'AUTH_COOKIE_DOMAIN',
  ];
  if (keys.some((key) => typeof values[key] !== 'string' || !values[key].trim())) {
    throw new Error('Production Google settings are incomplete. Configure the private production auth environment file.');
  }
  if (!/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(values.GOOGLE_CLIENT_ID) ||
    !/^[A-Za-z0-9_-]{43}$/.test(values.AUTH_SESSION_SECRET) ||
    Buffer.from(values.AUTH_SESSION_SECRET, 'base64url').length !== 32) {
    throw new Error('Invalid production Google client ID or session key.');
  }
  if (typeof siteHost !== 'string' || !/^[a-z0-9.-]+$/.test(siteHost)) throw new Error('A site host is required.');
  const site = `https://${siteHost}`;
  const shardHost = new RegExp(`^s(?:[0-9]|[12][0-9]|3[01])(?:-[ab])?\\.${siteHost.replaceAll('.', '\\.')}$`);
  const authUrl = new URL(values.AUTH_SERVER_URL);
  if (authUrl.protocol !== 'https:' || authUrl.origin !== values.AUTH_SERVER_URL ||
    !shardHost.test(authUrl.hostname) ||
    values.GOOGLE_REDIRECT_URI !== `${site}/auth/google/callback.html` ||
    values.AUTH_ALLOWED_ORIGINS !== site ||
    values.AUTH_COOKIE_DOMAIN !== siteHost) {
    throw new Error(`Production authentication must match the site host ${siteHost}: AUTH_ALLOWED_ORIGINS ${site}, ` +
      `GOOGLE_REDIRECT_URI ${site}/auth/google/callback.html, AUTH_COOKIE_DOMAIN ${siteHost} and ` +
      `AUTH_SERVER_URL https://s<shard>[-a|-b].${siteHost}.`);
  }
  return Object.fromEntries(keys.map((key) => [key, values[key]]));
}