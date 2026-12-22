import { cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildVerifiedWeb, fingerprint, infrastructureFingerprint, matchesVerification, metadataPath, parseDeployArgs,
  readReceipt, requireInfrastructure, requireShardConfiguration, requireUnchanged, requireVerification, verificationState, verify,
  productionAccountSettings, run, runAsync, verificationPlan, writeReceipt, lockedSwaCli,
} from './release.mjs';
import { prepareWebPublisher, publishWebArtifact } from './publisher.mjs';
import { deployGraph } from './deployGraph.mjs';
import { runGraph } from './taskGraph.mjs';
import { webSecurityConfig, writeWebSecurityConfig } from './web-security.mjs';

const state = { schema: 1, commit: 'abc', clean: true, dependencies: 'deps', runtime: 'node', environment: 'env' };
const receipt = { ...state, passed: true };

describe('browser security configuration', () => {
  it('ships an enforced policy without inline scripts, eval, framing or localhost connections', () => {
    const headers = webSecurityConfig().globalHeaders;
    const policy = headers['Content-Security-Policy'];
    expect(policy).toContain("script-src 'self';");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).not.toMatch(/unsafe-eval|localhost|127\.0\.0\.1|nonce-/);
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['X-Frame-Options']).toBe('DENY');
    expect(headers['Cross-Origin-Resource-Policy']).toBe('same-origin');
    expect(headers['Cross-Origin-Opener-Policy']).toBeUndefined();
    expect(headers['Cache-Control']).toBeUndefined();
    expect(headers['Permissions-Policy']).not.toMatch(/gamepad|clipboard/);
  });

  it('restricts connections to supplied shard origins without broad script exceptions', () => {
    const policy = webSecurityConfig(['https://s1.neonfall.example.com', 'https://s2.neonfall.example.com']).globalHeaders['Content-Security-Policy'];
    expect(policy).toContain("connect-src 'self' https://s1.neonfall.example.com wss://s1.neonfall.example.com https://s2.neonfall.example.com wss://s2.neonfall.example.com;");
    expect(policy).not.toContain('s0.neonfall');
    expect(policy).toContain("script-src 'self';");
  });

  it('allows local tooling an explicit backend without weakening scripts or modifying the shipped policy', () => {
    const policy = webSecurityConfig(['http://localhost:8787']).globalHeaders['Content-Security-Policy'];
    expect(policy).toContain("script-src 'self';");
    expect(policy).toContain('http://localhost:8787 ws://localhost:8787');
    expect(webSecurityConfig().globalHeaders['Content-Security-Policy']).not.toContain('localhost');
    expect(() => webSecurityConfig(['javascript:alert(1)'])).toThrow();
    expect(() => webSecurityConfig(['https://server.example/path'])).toThrow();
  });

  it('writes policy into the artifact for exactly the deployed shard origins', () => {
    const output = mkdtempSync(join(tmpdir(), 'neonfall-policy-test-'));
    try {
      writeWebSecurityConfig(output, ['https://s2.neonfall.example.com']);
      expect(JSON.parse(readFileSync(join(output, 'staticwebapp.config.json'), 'utf8'))).toEqual(webSecurityConfig(['https://s2.neonfall.example.com']));
      const deploy = readFileSync(new URL('./deploy.mjs', import.meta.url), 'utf8');
      expect(deploy).toMatch(/writeWebSecurityConfig\(outputDirectory,\s*map\.origins\)/);
    } finally { rmSync(output, { recursive: true, force: true }); }
  });
});

describe('installed CLI dependency security', () => {
  it('keeps the pinned CLI on a Forge-free certificate dependency', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
    const cli = lockedSwaCli();
    const requireFromCli = createRequire(cli.path);
    const dependency = JSON.parse(readFileSync(requireFromCli.resolve('selfsigned/package.json'), 'utf8'));

    expect(cli.version).toBe('2.0.10');
    expect(manifest.overrides['@azure/static-web-apps-cli'].selfsigned).toBe('5.5.0');
    expect(dependency.version).toBe('5.5.0');
    expect(dependency.dependencies).not.toHaveProperty('node-forge');
    expect(Object.keys(lock.packages).filter((path) => path.endsWith('/node-forge'))).toEqual([]);
  });

  it('does not call the overridden selfsigned API from the shipped CLI', () => {
    const distribution = new URL('../node_modules/@azure/static-web-apps-cli/dist/', import.meta.url);
    const scripts = readdirSync(distribution, { recursive: true }).filter((path) => path.endsWith('.js'));
    expect(scripts.length).toBeGreaterThan(0);
    for (const path of scripts) {
      const source = readFileSync(new URL(path.replaceAll('\\', '/'), distribution), 'utf8');
      expect(source, path).not.toMatch(/["']selfsigned(?:\/[^"']*)?["']/);
    }
    expect(readFileSync(new URL('core/ssl.js', distribution), 'utf8')).toContain('pem.createCertificate(');
  });
});

describe('locked web publishing tools', () => {
  let root;
  const name = '@azure/static-web-apps-cli';
  const bytes = Buffer.from('synthetic uploader, never executed');
  const release = {
    buildId: 'test-build', baseUrl: 'https://publisher.example.test',
    files: { win32: { name: 'windows/uploader.exe', sha256: createHash('sha256').update(bytes).digest('hex') } },
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'neonfall-publisher-test-'));
    mkdirSync(join(root, 'node_modules', name, 'dist/cli'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { [name]: '2.0.10' } }));
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ packages: {
      [`node_modules/${name}`]: { version: '2.0.10', integrity: 'sha512-fixture' },
    } }));
    writeFileSync(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ version: '2.0.10', bin: { swa: 'dist/cli/bin.js' } }));
    writeFileSync(join(root, 'node_modules', name, 'dist/cli/bin.js'), '');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const prepare = (fetcher) => prepareWebPublisher({ root, cacheDirectory: join(root, 'cache'), platform: 'win32', arch: 'x64', release, fetcher });

  it('resolves only an installed, exactly pinned CLI with a matching lockfile', () => {
    expect(lockedSwaCli(root).version).toBe('2.0.10');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { [name]: '^2.0.10' } }));
    expect(() => lockedSwaCli(root)).toThrow('npm ci');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { [name]: '2.0.11' } }));
    expect(() => lockedSwaCli(root)).toThrow('npm ci');
  });

  it('fails before downloading when the locked CLI is absent', async () => {
    rmSync(join(root, 'node_modules'), { recursive: true });
    const fetcher = vi.fn();
    await expect(prepare(fetcher)).rejects.toThrow('npm ci');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('downloads an immutable URL, verifies bytes, and rehashes cached executables', async () => {
    const fetcher = vi.fn(async () => new Response(bytes));
    const publisher = await prepare(fetcher);
    expect(fetcher).toHaveBeenCalledWith('https://publisher.example.test/test-build/windows/uploader.exe', expect.objectContaining({ redirect: 'error' }));
    expect(readFileSync(publisher.binary)).toEqual(bytes);
    await prepare(fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    writeFileSync(publisher.binary, 'tampered');
    await prepare(fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(readFileSync(publisher.binary)).toEqual(bytes);
  });

  it('never returns a downloaded uploader with the wrong digest', async () => {
    await expect(prepare(async () => new Response('different bytes'))).rejects.toThrow('checksum mismatch');
  });

  it('rehashes immediately before execution and keeps tokens out of arguments and inherited settings', async () => {
    const publisher = await prepare(async () => new Response(bytes));
    const execute = vi.fn();
    const output = join(root, 'artifact');
    await publishWebArtifact(publisher, output, 'synthetic-token', { execute, environment: {
      PATH: 'system-path', GOOGLE_CLIENT_SECRET: 'not-for-publisher', DEPLOYMENT_ENVIRONMENT: 'preview', VERBOSE: 'true',
    } });
    expect(execute).toHaveBeenCalledExactlyOnceWith(publisher.binary, [], {
      cwd: expect.any(String), label: 'Static Web Apps publish', env: {
        PATH: 'system-path', DEPLOYMENT_ACTION: 'upload', DEPLOYMENT_PROVIDER: 'SwaCli', DEPLOYMENT_TOKEN: 'synthetic-token',
        REPOSITORY_BASE: output, APP_LOCATION: output, CONFIG_FILE_LOCATION: output,
        SKIP_APP_BUILD: 'true', SKIP_API_BUILD: 'true', VERBOSE: 'false', SWA_CLI_VERSION: '2.0.10',
      },
    });
    writeFileSync(publisher.binary, 'tampered');
    await expect(publishWebArtifact(publisher, output, 'synthetic-token', { execute })).rejects.toThrow('verification failed');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('packages outside the artifact and cleans temporary files when failed=%s', async (failed) => {
    const publisher = await prepare(async () => new Response(bytes));
    const output = join(root, 'artifact');
    mkdirSync(output);
    writeFileSync(join(output, 'index.html'), 'app');
    let workingDirectory;
    const execute = vi.fn(async (_binary, _args, options) => {
      workingDirectory = options.cwd;
      expect(dirname(workingDirectory)).toBe(tmpdir());
      expect(workingDirectory).not.toBe(output);
      expect(existsSync(workingDirectory)).toBe(true);
      writeFileSync(join(workingDirectory, 'app.zip'), 'synthetic archive');
      await new Promise((resolve) => setImmediate(resolve));
      expect(existsSync(workingDirectory)).toBe(true);
      if (failed) throw new Error('synthetic upload failure');
    });
    const publish = publishWebArtifact(publisher, output, 'synthetic-token', { execute, environment: {} });
    if (failed) await expect(publish).rejects.toThrow('synthetic upload failure');
    else await publish;
    expect(execute).toHaveBeenCalledTimes(1);
    expect(existsSync(workingDirectory)).toBe(false);
    expect(readFileSync(join(output, 'index.html'), 'utf8')).toBe('app');
  });
});

describe('production account deployment configuration', () => {
  const siteHost = 'neonfall.example.com';
  const values = {
    GOOGLE_CLIENT_ID: 'production-client.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'server-only-fixture',
    GOOGLE_REDIRECT_URI: 'https://neonfall.example.com/auth/google/callback.html',
    AUTH_SESSION_SECRET: Buffer.alloc(32, 7).toString('base64url'),
    AUTH_SERVER_URL: 'https://s0.neonfall.example.com',
    AUTH_ALLOWED_ORIGINS: 'https://neonfall.example.com',
    AUTH_COOKIE_DOMAIN: 'neonfall.example.com',
  };

  it('selects only required authentication settings, never unrelated store settings', () => {
    expect(productionAccountSettings({ ...values, COSMOS_ENDPOINT: 'unrelated', PORT: '9999' }, siteHost)).toEqual(values);
  });

  it('accepts either sign-in shard app as the configured origin, sharing the site callback', () => {
    for (const origin of ['https://s0-a.neonfall.example.com', 'https://s0-b.neonfall.example.com']) {
      expect(productionAccountSettings({ ...values, AUTH_SERVER_URL: origin }, siteHost))
        .toMatchObject({ AUTH_SERVER_URL: origin });
    }
    expect(() => productionAccountSettings({ ...values, AUTH_SERVER_URL: 'https://s0-c.neonfall.example.com' }, siteHost)).toThrow();
  });

  it('binds every origin, callback and cookie to the configured site host', () => {
    expect(() => productionAccountSettings(values, 'play.example.org')).toThrow('play.example.org');
    expect(() => productionAccountSettings(values)).toThrow('site host');
    expect(() => productionAccountSettings({ ...values, AUTH_SERVER_URL: 'https://s0.neonfallxexample.com' }, siteHost)).toThrow();
  });

  it.each([
    { GOOGLE_CLIENT_SECRET: '' }, { GOOGLE_CLIENT_ID: 'not-a-client' }, { AUTH_SESSION_SECRET: 'short' },
    { AUTH_SERVER_URL: 'http://localhost:8787' }, { AUTH_SERVER_URL: 'https://s0.neonfall.example.com/path' },
    { GOOGLE_REDIRECT_URI: 'https://other.example/callback' }, { AUTH_ALLOWED_ORIGINS: '*' },
    { GOOGLE_REDIRECT_URI: 'https://s0.neonfall.example.com/auth/google/callback' },
    { GOOGLE_REDIRECT_URI: 'https://neonfall.example.com/auth/google/callback' },
    { AUTH_COOKIE_DOMAIN: 'example.com' },
  ])('rejects invalid production configuration before deployment: %j', (change) => {
    expect(() => productionAccountSettings({ ...values, ...change }, siteHost)).toThrow();
  });

  it('pushes the image before infrastructure, rolls out every shard together before the browser artifact and stops old apps only after the site is live', () => {
    const app = (shard, slot) => ({ shard, appName: `neonfall-s${shard}-${slot}` });
    const rollouts = [
      { shard: 0, mode: 'handover', source: app(0, 'a'), target: app(0, 'b') },
      { shard: 1, mode: 'cold', target: app(1, 'a'), other: app(1, 'b') },
      { shard: 2, mode: 'handover', source: app(2, 'b'), target: app(2, 'a') },
    ];
    const steps = new Proxy({}, { get: () => () => undefined });
    const dependencies = (tasks) => new Map(tasks.map(({ id, dependsOn = [] }) => [id, dependsOn]));
    const shards = ['rollout:s0', 'rollout:s1', 'rollout:s2'];

    for (const infraChanged of [false, true]) {
      const graph = dependencies(deployGraph({ rollouts, infraChanged, steps }));
      // Infrastructure creates a missing app with the new image, so the image comes first.
      expect(graph.get('image')).toEqual([]);
      expect(graph.get('infra')).toEqual(['image']);
      for (const shard of shards) {
        expect(graph.get(shard)).toEqual(['infra']);
        expect(graph.get('publishWeb')).toContain(shard);
      }
      expect(graph.get('publishWeb')).toContain('buildWeb');
      expect(graph.get('buildWeb')).toEqual([]);
      expect(graph.get('verifyLive')).toEqual(['publishWeb']);
      expect([...graph.keys()].filter((id) => id.startsWith('stop:'))).toEqual(['stop:s0', 'stop:s2']);
      expect(graph.get('stop:s0')).toEqual(['verifyMap', 'verifyLive']);
      expect(graph.get('check:s1')).toEqual(['verifyMap', 'verifyLive', 'stop:s0', 'stop:s2']);
      // Bicep carries every setting and each app's running image, so no source needs restoring.
      expect([...graph.keys()].some((id) => id.startsWith('restore:'))).toBe(false);
    }

    const serial = dependencies(deployGraph({ rollouts, infraChanged: false, serialShards: true, steps }));
    expect(serial.get('rollout:s0')).toEqual(['infra']);
    expect(serial.get('rollout:s1')).toEqual(['infra', 'rollout:s0']);
    expect(serial.get('rollout:s2')).toEqual(['infra', 'rollout:s1']);
  });

  it('runs the deploy through the task graph', () => {
    const source = readFileSync(new URL('./deploy.mjs', import.meta.url), 'utf8');
    expect(source).toContain('await runGraph(tasks)');
    expect(source).toContain("rollout.mode === 'handover' ? handoverShard(rollout, context) : coldShard(rollout, context)");
    expect(source.match(/await checkTournaments\(pairs, apps, cold\)/g)).toHaveLength(2);
    expect(source.indexOf('await runGraph(tasks)')).toBeGreaterThan(source.indexOf("'Re-read shard app states'"));

    const handover = source.slice(source.indexOf('async function handoverShard'), source.indexOf('async function coldShard'));
    const targetPreparation = handover.indexOf('await deployFresh(target');
    const targetReady = handover.indexOf('Wait for standby');
    const sourceReady = handover.indexOf('Confirm owner');
    const beginHandover = handover.indexOf('beginAndWaitForHandover');
    expect(targetPreparation).toBeGreaterThanOrEqual(0);
    expect(targetPreparation).toBeLessThan(targetReady);
    expect(targetReady).toBeLessThan(sourceReady);
    expect(sourceReady).toBeLessThan(beginHandover);
    expect(handover).not.toContain('updateContainer(source');
    expect(handover).not.toContain('stopApp(source');
    // Stop, start, then one template update: no process of the previous deployment can answer afterwards.
    const fresh = source.slice(source.indexOf('async function deployFresh'), source.indexOf('async function handoverShard'));
    expect(fresh.indexOf('stopApp(')).toBeLessThan(fresh.indexOf('startApp('));
    expect(fresh.indexOf('startApp(')).toBeLessThan(fresh.indexOf('updateContainer('));
    const update = source.slice(source.indexOf('async function updateContainer'), source.indexOf('async function waitForRevision'));
    expect(update).toContain('await waitForRevision(appName, previous)');
    // A start returns Running while Azure still provisions it; a template change then fails with a 409 conflict.
    expect(update.indexOf('await waitForState(appName)')).toBeLessThan(update.indexOf("armRequest('patch'"));
    for (const name of ['stopApp', 'startApp']) {
      const lifecycle = source.slice(source.indexOf(`async function ${name}`));
      expect(lifecycle.indexOf('await waitForState(appName)')).toBeLessThan(lifecycle.indexOf("armRequest('post'"));
    }
    expect(source).toMatch(/if \(!settling\(provisioning\) && \(desired === undefined \|\| running === desired\)\)/);
  });

  it('leaves publication and the active source untouched when target rollout fails', async () => {
    const source = { shard: 0, appName: 'neonfall-s0-a' };
    const target = { shard: 0, appName: 'neonfall-s0-b' };
    const events = [];
    const mark = (event) => () => { events.push(event); };
    const tasks = deployGraph({
      rollouts: [{ shard: 0, mode: 'handover', source, target }],
      infraChanged: false,
      steps: {
        image: mark('image'), infra: mark('infra'), buildWeb: mark('buildWeb'),
        rollout: () => { events.push('rollout target'); throw new Error('target did not become standby'); },
        publishWeb: mark('publishWeb'), verifyMap: mark('verifyMap'), verifyLive: mark('verifyLive'),
        stopSource: mark('stop source'), checkTarget: mark('check target'),
      },
    });

    await expect(runGraph(tasks, { execute: (task) => task.run() })).rejects.toThrow('target did not become standby');
    expect(events).toContain('rollout target');
    expect(events).not.toContain('publishWeb');
    expect(events).not.toContain('verifyMap');
    expect(events).not.toContain('verifyLive');
    expect(events).not.toContain('stop source');
    expect(events).not.toContain('check target');
  });

  it('keeps the full receipt guard for every deploy except an explicit risky-fast run', () => {
    const source = readFileSync(new URL('./deploy.mjs', import.meta.url), 'utf8');
    const cleanCheck = source.indexOf('if (!beforeContractRelease.clean)');
    const prepare = source.indexOf('prepareContractRelease()');
    const initial = source.indexOf('const initial = verificationState()', prepare);
    const verification = source.indexOf('const verified = await timed(', initial);
    expect(cleanCheck).toBeGreaterThanOrEqual(0);
    expect(cleanCheck).toBeLessThan(prepare);
    const audit = source.indexOf("await timed('Audit runtime dependencies', () => runAsync('npm', ['run', 'audit:runtime']");
    expect(audit).toBeGreaterThan(cleanCheck);
    expect(audit).toBeLessThan(prepare);
    expect(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts['audit:security'])
      .toBe('npm audit --audit-level=moderate');
    expect(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts['audit:runtime'])
      .toBe('npm audit --omit=dev --audit-level=moderate');
    expect(prepare).toBeLessThan(initial);
    expect(initial).toBeLessThan(verification);
    expect(source).toContain("await timed('Prepare API contract release', () => prepareContractRelease());");
    expect(source).toContain('const guard = riskyFast && !fullyVerified ? (at) => requireUnchanged(verified, at) : requireVerification;');
    // The baseline is verification's own starting state, never the pre-configuration `initial`.
    expect(source).not.toContain('requireUnchanged(initial');
    expect(source.indexOf('process.env.VITE_AUTH_SERVER_URL =')).toBeLessThan(source.indexOf('const verified = await timed('));
    expect(source).toContain('verify({ reuse: true, riskyFast, noE2E })');
    // A long verification must not leave the build pointing at a stale sign-in app.
    expect(source.indexOf("'Re-read shard app states'")).toBeGreaterThan(source.indexOf('const verified = await timed('));
    const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts;
    expect(scripts['deploy:risky-fast']).toBe('node scripts/deploy.mjs --risky-fast');
    expect(scripts['deploy:fast-fast-risky']).toBe('node scripts/deploy.mjs --risky-fast --no-e2e');
  });
});

it('runs npm commands through the shared runner', () => {
  expect(run('npm', ['--version'], { capture: true })).toMatch(/^\d+\.\d+\.\d+$/);
});

describe('asynchronous command runner', () => {
  it('runs Windows npm shims without blocking the event loop', async () => {
    let exited = false;
    const task = runAsync('npm', ['--version'], { capture: true })
      .then((value) => { exited = true; return value; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(exited).toBe(false);
    expect(await task).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('respects the working directory and environment', async () => {
    const output = await runAsync(process.execPath, ['-e', 'console.log(process.cwd(), process.env.NEONFALL_RUNNER_TEST)'], {
      cwd: tmpdir(), env: { ...process.env, NEONFALL_RUNNER_TEST: 'async' }, capture: true,
    });
    expect(output).toBe(`${tmpdir()} async`);
  });

  it('rejects failed commands with the stage label and captured error', async () => {
    await expect(runAsync(process.execPath, ['-e', 'console.error("bad test"); process.exitCode = 3'], {
      capture: true, label: 'test',
    })).rejects.toThrow('test failed (3): bad test');
  });

  it('rejects commands that cannot be started', async () => {
    await expect(runAsync(join(tmpdir(), 'neonfall-no-such-command'), [], {
      capture: true, label: 'missing',
    })).rejects.toThrow('missing failed (ENOENT)');
  });
});

describe('bounded verification parallelism', () => {
  it('uses an explicit smoke gate for quick feedback without selecting full browser verification', () => {
    const plan = verificationPlan({}, 16, true);
    expect(plan.map((group) => group.map(({ task }) => task))).toEqual([
      ['typecheck', 'lint', 'test'], ['e2e:smoke'],
    ]);
    expect(plan[1][0].args).toEqual(['run', 'e2e:smoke']);
  });

  it('overlaps static checks with unit tests and keeps browsers isolated', () => {
    const plan = verificationPlan({}, 16);
    expect(plan.map((group) => group.map(({ task }) => task))).toEqual([
      ['typecheck', 'lint', 'test'], ['e2e'], ['e2e:handover'], ['e2e:security'],
    ]);
    expect(plan[0][2].args).toEqual(['run', 'test', '--', '--maxWorkers=4']);
    expect(plan[1][0].args).toEqual(['run', 'e2e']);
    expect(verificationPlan({}, 4)[0][2].args).toContain('--maxWorkers=2');
  });

  it('supports serial troubleshooting and defaults to serial on small machines', () => {
    for (const plan of [verificationPlan({ NEONFALL_VERIFY_PARALLEL: '0' }, 16), verificationPlan({}, 2)]) {
      expect(plan.map((group) => group.map(({ task }) => task))).toEqual([
        ['typecheck'], ['lint'], ['test'], ['e2e'], ['e2e:handover'], ['e2e:security'],
      ]);
      expect(plan[2][0].args).toEqual(['run', 'test']);
    }
    expect(verificationPlan({ NEONFALL_VERIFY_PARALLEL: '1' }, 2)[0][2].args).toContain('--maxWorkers=1');
  });

  it('rejects mistyped configuration rather than silently changing behavior', () => {
    expect(() => verificationPlan({ NEONFALL_VERIFY_PARALLEL: 'yes' }, 16)).toThrow('must be 0');
  });

  it('keeps smoke and security but not the full browser suite for risky-fast deploys', () => {
    expect(verificationPlan({}, 16, false, true).map((group) => group.map(({ task }) => task))).toEqual([
      ['typecheck', 'lint', 'test'], ['e2e:smoke'], ['e2e:security'],
    ]);
    expect(verificationPlan({ NEONFALL_VERIFY_PARALLEL: '0' }, 16, false, true).map((group) => group.map(({ task }) => task)))
      .toEqual([['typecheck'], ['lint'], ['test'], ['e2e:smoke'], ['e2e:security']]);
  });

  it('runs no browser suite at all for fast-fast-risky deploys', () => {
    expect(verificationPlan({}, 16, false, true, null, true).map((group) => group.map(({ task }) => task)))
      .toEqual([['typecheck', 'lint', 'test']]);
    expect(verificationPlan({ NEONFALL_VERIFY_PARALLEL: '0' }, 16, false, true, null, true).map((group) => group.map(({ task }) => task)))
      .toEqual([['typecheck'], ['lint'], ['test']]);
  });

  it('resumes with static and unit checks, then only unfinished browser suites', () => {
    const plan = verificationPlan({}, 16, false, false, { e2e: false, handover: false, security: false });
    expect(plan.map((group) => group.map(({ task }) => task))).toEqual([
      ['typecheck', 'lint', 'test'], ['e2e'], ['e2e:handover'], ['e2e:security'],
    ]);
    expect(plan[1][0].args).toEqual(['run', 'e2e', '--', '--resume']);
    expect(verificationPlan({}, 16, false, false, { e2e: true, handover: false, security: false }).map((group) => group.map(({ task }) => task)))
      .toEqual([['typecheck', 'lint', 'test'], ['e2e:handover'], ['e2e:security']]);
    expect(verificationPlan({}, 16, false, false, { e2e: true, handover: true, security: false }).map((group) => group.map(({ task }) => task)))
      .toEqual([['typecheck', 'lint', 'test'], ['e2e:security']]);
    expect(verificationPlan({}, 16, false, false, { e2e: true, security: true }).map((group) => group.map(({ task }) => task)))
      .toEqual([['typecheck', 'lint', 'test'], ['e2e:handover']]);
  });
});

describe('deploy arguments', () => {
  it('accepts the ordinary, app-only, cold, serial-shard, risky-fast and fast-fast-risky forms', () => {
    const flags = { appOnly: false, riskyFast: false, cold: false, noE2E: false, serialShards: false };
    expect(parseDeployArgs([], {})).toEqual(flags);
    expect(parseDeployArgs(['--app-only'], {})).toEqual({ ...flags, appOnly: true });
    expect(parseDeployArgs(['--risky-fast'], {})).toEqual({ ...flags, riskyFast: true });
    expect(parseDeployArgs(['--risky-fast', '--app-only'], {})).toEqual({ ...flags, appOnly: true, riskyFast: true });
    expect(parseDeployArgs(['--cold'], {})).toEqual({ ...flags, cold: true });
    expect(parseDeployArgs(['--risky-fast', '--cold'], {})).toEqual({ ...flags, riskyFast: true, cold: true });
    expect(parseDeployArgs(['--risky-fast', '--no-e2e'], {})).toEqual({ ...flags, riskyFast: true, noE2E: true });
    expect(parseDeployArgs(['--serial-shards'], {})).toEqual({ ...flags, serialShards: true });
  });

  it('lets a cold deploy skip every browser suite with --skip-e2e', () => {
    const flags = { appOnly: false, riskyFast: true, cold: true, noE2E: true, serialShards: false };
    expect(parseDeployArgs(['--cold', '--skip-e2e'], {})).toEqual(flags);
    expect(parseDeployArgs(['--skip-e2e', '--cold', '--serial-shards'], {})).toEqual({ ...flags, serialShards: true });
    expect(parseDeployArgs(['--cold', '--skip-e2e', '--risky-fast', '--no-e2e'], {})).toEqual(flags);
    expect(() => parseDeployArgs(['--skip-e2e'], {})).toThrow('requires --cold');
    expect(() => parseDeployArgs(['--skip-e2e', '--app-only'], {})).toThrow('requires --cold');
  });

  it('refuses --no-e2e outside a risky-fast deploy', () => {
    expect(() => parseDeployArgs(['--no-e2e'], {})).toThrow('requires --risky-fast');
    expect(() => parseDeployArgs(['--no-e2e', '--cold'], {})).toThrow('requires --risky-fast');
  });

  it('rejects unknown, retired and repeated flags', () => {
    expect(() => parseDeployArgs(['--skip-tests'], {})).toThrow('Usage');
    expect(() => parseDeployArgs(['--app-only', '--app-only'], {})).toThrow('Usage');
    expect(() => parseDeployArgs(['--handover'], {})).toThrow('Usage');
    expect(() => parseDeployArgs(['--bootstrap-handover'], {})).toThrow('Usage');
  });

  /** `npm run deploy --risky-fast` reaches the script only as npm's own config variable. */
  it('refuses the form npm swallows instead of guessing either way', () => {
    expect(() => parseDeployArgs([], { npm_config_risky_fast: 'true' })).toThrow('npm run deploy:risky-fast');
    expect(parseDeployArgs(['--risky-fast'], { npm_config_risky_fast: 'true' }).riskyFast).toBe(true);
  });
});

describe('verification reuse', () => {
  it('requires successful verification of the exact clean commit and environment', () => {
    expect(matchesVerification(receipt, state)).toBe(true);
    for (const change of [
      { commit: 'def' }, { clean: false }, { dependencies: 'new-install' },
      { dependencies: null }, { runtime: 'new-node' }, { environment: 'different-tests' },
    ]) expect(matchesVerification(receipt, { ...state, ...change })).toBe(false);
    expect(matchesVerification(null, state)).toBe(false);
    expect(matchesVerification({ ...receipt, passed: false }, state)).toBe(false);
    expect(matchesVerification({ ...receipt, schema: 0 }, state)).toBe(false);
  });
});

describe('app-only infrastructure guard', () => {
  const files = [['infra/main.bicep', 'template'], ['infra/dns.bicep', 'dns']];
  const target = { subscription: 'sub', resourceGroup: 'rg', shardIds: [0] };
  const expected = infrastructureFingerprint(files, target);
  const deployment = { properties: { provisioningState: 'Succeeded', timestamp: 'now', outputs: { siteUrl: { value: 'https://example.test' } } } };
  const infraReceipt = { fingerprint: expected, timestamp: 'now', outputsHash: fingerprint(deployment.properties.outputs) };

  it('accepts only the recorded deployment for unchanged templates and parameters', () => {
    expect(requireInfrastructure(infraReceipt, expected, deployment)).toEqual(deployment.properties.outputs);
    expect(infrastructureFingerprint([...files].reverse(), target)).toBe(expected);
    for (const changed of [
      infrastructureFingerprint([...files, ['infra/tls.bicep', 'new']], target),
      infrastructureFingerprint(files, { ...target, subscription: 'other' }),
      infrastructureFingerprint(files, { ...target, shardIds: [0, 1] }),
    ]) expect(() => requireInfrastructure(infraReceipt, changed, deployment)).toThrow('full infrastructure');
  });

  it('refuses missing history, in-progress, failed, replaced, or altered deployments', () => {
    expect(() => requireInfrastructure(null, expected, deployment)).toThrow();
    for (const properties of [
      { ...deployment.properties, provisioningState: 'Running' },
      { ...deployment.properties, provisioningState: 'Failed' },
      { ...deployment.properties, timestamp: 'later' },
      { ...deployment.properties, outputs: {} },
    ]) expect(() => requireInfrastructure(infraReceipt, expected, { properties })).toThrow();
  });
});

describe('verification lifecycle in a disposable repository', () => {
  let template;
  let root;
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString();
  const seedVerified = () => {
    const verified = { ...verificationState(root), passed: true };
    writeReceipt(metadataPath('verified', root), verified);
    return verified;
  };

  beforeAll(() => {
    template = mkdtempSync(join(tmpdir(), 'neonfall-release-template-'));
    root = template;
    git('init');
    // Fixtures are LF; a machine-wide core.autocrlf would only add CRLF warnings.
    git('config', 'core.autocrlf', 'false');
    writeFileSync(join(root, '.gitignore'), 'node_modules\n');
    const verificationStages = ['typecheck', 'lint', 'test', 'e2e', 'e2e:handover', 'e2e:security'];
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      private: true,
      scripts: Object.fromEntries(verificationStages.map((stage) => [stage, 'node -e "process.exit(0)"'])),
    }));
    writeFileSync(join(root, 'source.txt'), 'source');
    mkdirSync(join(root, 'node_modules'));
    writeFileSync(join(root, 'node_modules/.package-lock.json'), '{}');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'neonfall-release-test-'));
    cpSync(template, root, { recursive: true });
    vi.stubEnv('NEONFALL_VERIFY_PARALLEL', '1');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  afterAll(() => rmSync(template, { recursive: true, force: true }));

  it('quick checks never create a full verification receipt', async () => {
    const execute = vi.fn();
    await verify({ root, execute, quick: true });
    expect(execute.mock.calls.map((call) => call[1][1])).toEqual(['typecheck', 'lint', 'test', 'e2e:smoke']);
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
    expect(() => requireVerification(root)).toThrow('exact clean commit');
  });

  it('quick checks always run but preserve an already valid full receipt on success', async () => {
    const recorded = seedVerified();
    const execute = vi.fn();
    await verify({ root, execute, quick: true, reuse: true });
    expect(execute.mock.calls.map((call) => call[1][1])).toEqual(['typecheck', 'lint', 'test', 'e2e:smoke']);
    expect(readReceipt(metadataPath('verified', root))).toEqual(recorded);
  });

  it('a failed quick check invalidates a prior full verification receipt', async () => {
    seedVerified();
    const execute = vi.fn((_command, args) => {
      if (args[1] === 'e2e:smoke') throw new Error('smoke failed');
    });
    await expect(verify({ root, execute, quick: true })).rejects.toThrow('smoke failed');
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
  });

  it('runs every verification stage and records a clean success outside the worktree', async () => {
    const execute = vi.fn();
    const verified = await verify({ root, execute });
    expect(execute.mock.calls.map((call) => call[1][1])).toEqual(['typecheck', 'lint', 'test', 'e2e', 'e2e:handover', 'e2e:security']);
    expect(JSON.parse(readFileSync(join(template, 'package.json'), 'utf8')).scripts['e2e:handover'])
      .toBe('node -e "process.exit(0)"');
    const path = metadataPath('verified', root);
    expect(readReceipt(path)).toMatchObject({ ...verified, passed: true });
    expect(git('status', '--porcelain').trim()).toBe('');
  });

  it('reuses a matching clean receipt without executing any stage', async () => {
    const recorded = seedVerified();
    const execute = vi.fn();
    await verify({ root, execute, reuse: true });
    expect(execute).not.toHaveBeenCalled();
    expect(requireVerification(root).commit).toBe(recorded.commit);
  });

  it('bundles an already verified web app without running typechecking again', async () => {
    seedVerified();
    const bundle = vi.fn();
    await buildVerifiedWeb({ root, execute: bundle });
    expect(bundle).toHaveBeenCalledExactlyOnceWith('npm', ['exec', '--', 'vite', 'build'], { cwd: join(root, 'packages/web') });
  });

  it('can bundle outside the local preview directory without bypassing verification', async () => {
    seedVerified();
    const bundle = vi.fn();
    const outputDirectory = join(root, 'deployment-artifact');
    await buildVerifiedWeb({ root, execute: bundle, outputDirectory });
    expect(bundle).toHaveBeenCalledExactlyOnceWith('npm', ['exec', '--', 'vite', 'build', '--outDir', outputDirectory], { cwd: join(root, 'packages/web') });
  });

  it('invalidates the receipt after the dependency install changes', () => {
    seedVerified();
    writeFileSync(join(root, 'node_modules/.package-lock.json'), '{"changed":true}');
    expect(() => requireVerification(root)).toThrow('exact clean commit');
  });

  it('does not keep an old success after a failed verification', async () => {
    seedVerified();
    const execute = vi.fn((_command, args) => { if (args[1] === 'lint') throw new Error('lint failed'); });
    await expect(verify({ root, execute })).rejects.toThrow('lint failed');
    expect(execute.mock.calls.map((call) => call[1][1])).toEqual(['typecheck', 'lint', 'test']);
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
  });

  it('runs each group concurrently and writes the receipt only after every stage finishes', async () => {
    const gates = new Map();
    const execute = vi.fn((_command, args) => new Promise((resolve) => gates.set(args[1], resolve)));
    let settled = false;
    const pending = verify({ root, execute }).then((value) => { settled = true; return value; });
    expect([...gates.keys()]).toEqual(['typecheck', 'lint', 'test']);
    gates.get('typecheck')();
    await new Promise((resolve) => setImmediate(resolve));
    expect(execute).toHaveBeenCalledTimes(3);
    gates.get('lint')();
    await new Promise((resolve) => setImmediate(resolve));
    expect([...gates.keys()]).toEqual(['typecheck', 'lint', 'test']);
    gates.get('test')();
    await new Promise((resolve) => setImmediate(resolve));
    expect([...gates.keys()]).toEqual(['typecheck', 'lint', 'test', 'e2e']);
    expect(settled).toBe(false);
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
    gates.get('e2e')();
    await new Promise((resolve) => setImmediate(resolve));
    expect([...gates.keys()]).toEqual(['typecheck', 'lint', 'test', 'e2e', 'e2e:handover']);
    expect(settled).toBe(false);
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
    gates.get('e2e:handover')();
    await new Promise((resolve) => setImmediate(resolve));
    expect([...gates.keys()]).toEqual(['typecheck', 'lint', 'test', 'e2e', 'e2e:handover', 'e2e:security']);
    expect(settled).toBe(false);
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
    gates.get('e2e:security')();
    await pending;
    expect(readReceipt(metadataPath('verified', root))?.passed).toBe(true);
  });

  it.each(['typecheck', 'lint', 'test'])('waits for siblings when %s fails and never starts browsers', async (failed) => {
    seedVerified();
    const siblings = [];
    let settled = false;
    const execute = vi.fn((_command, args) => {
      if (args[1] === failed) return Promise.reject(new Error(`${failed} failed`));
      return new Promise((resolve) => siblings.push(resolve));
    });
    const pending = verify({ root, execute }).finally(() => { settled = true; });
    const rejected = expect(pending).rejects.toThrow(`${failed} failed`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
    siblings.forEach((resolve) => resolve());
    await rejected;
    expect(execute.mock.calls.map((call) => call[1][1])).toEqual(['typecheck', 'lint', 'test']);
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
  });

  it('reports both failed checks instead of hiding one behind the other', async () => {
    const execute = vi.fn((_command, args) => {
      if (args[1] === 'lint' || args[1] === 'test') throw new Error(`${args[1]} failed`);
    });
    await expect(verify({ root, execute })).rejects.toThrow('lint failed\ntest failed');
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
  });

  it.each(['e2e', 'e2e:handover', 'e2e:security'])('does not record success when %s fails after the parallel group', async (task) => {
    seedVerified();
    const execute = vi.fn((_command, args) => {
      if (args[1] === task) return Promise.reject(new Error('browser check failed'));
    });
    await expect(verify({ root, execute })).rejects.toThrow('browser check failed');
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
  });

  it('can run all stages serially and stops before starting later checks on failure', async () => {
    vi.stubEnv('NEONFALL_VERIFY_PARALLEL', '0');
    const execute = vi.fn((_command, args) => {
      if (args[1] === 'lint') throw new Error('lint failed');
    });
    await expect(verify({ root, execute })).rejects.toThrow('lint failed');
    expect(execute.mock.calls.map((call) => call[1][1])).toEqual(['typecheck', 'lint']);
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
  });

  it('does not record a success when verification starts with a dirty tree', async () => {
    writeFileSync(join(root, 'source.txt'), 'dirty');
    await verify({ root, execute: vi.fn() });
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
  });

  it('does not record a success when the tree changes during verification', async () => {
    await verify({ root, execute: () => writeFileSync(join(root, 'untracked.txt'), 'in progress') });
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
  });

  const tasks = (execute) => execute.mock.calls.map(([, [, task, ...rest]]) => (rest.includes('--resume') ? `${task} --resume` : task));

  it('starts a fresh full run when there is nothing to resume, and clears progress on success', async () => {
    writeReceipt(metadataPath('e2e-last-run', root), { failedTests: ['stale'] });
    const execute = vi.fn();
    await verify({ root, execute, resume: true });
    expect(tasks(execute)).toEqual(['typecheck', 'lint', 'test', 'e2e', 'e2e:handover', 'e2e:security']);
    expect(existsSync(metadataPath('e2e-last-run', root))).toBe(false);
    expect(readReceipt(metadataPath('verify-progress', root))).toBeNull();
    expect(readReceipt(metadataPath('verified', root))?.passed).toBe(true);
  });

  it('resumes only unfinished browser work and records a receipt when nothing changed', async () => {
    const failing = vi.fn((_command, args) => { if (args[1] === 'e2e') throw new Error('browser failed'); });
    await expect(verify({ root, execute: failing })).rejects.toThrow('browser failed');
    expect(readReceipt(metadataPath('verify-progress', root))).toMatchObject({ e2e: false, handover: false, security: false });
    const execute = vi.fn();
    await verify({ root, execute, resume: true });
    expect(tasks(execute)).toEqual(['typecheck', 'lint', 'test', 'e2e --resume', 'e2e:handover', 'e2e:security']);
    expect(readReceipt(metadataPath('verified', root))?.passed).toBe(true);
    expect(readReceipt(metadataPath('verify-progress', root))).toBeNull();
  });

  it('adds handover to older progress records without rerunning completed ordinary E2E', async () => {
    writeReceipt(metadataPath('verify-progress', root), {
      schema: 1, state: verificationState(root), e2e: true, security: true,
    });
    const execute = vi.fn();
    await verify({ root, execute, resume: true });
    expect(tasks(execute)).toEqual(['typecheck', 'lint', 'test', 'e2e:handover']);
    expect(readReceipt(metadataPath('verified', root))?.passed).toBe(true);
  });

  it('skips a browser suite that already passed and keeps progress across repeated failures', async () => {
    const failing = vi.fn((_command, args) => { if (args[1] === 'e2e:security') throw new Error('security failed'); });
    await expect(verify({ root, execute: failing })).rejects.toThrow('security failed');
    await expect(verify({ root, execute: failing, resume: true })).rejects.toThrow('security failed');
    expect(tasks(failing).slice(6)).toEqual(['typecheck', 'lint', 'test', 'e2e:security']);
    expect(readReceipt(metadataPath('verify-progress', root))).toMatchObject({ e2e: true, handover: true, security: false });
  });

  it('writes no receipt when resuming after the tree changed since the recorded run', async () => {
    const failing = vi.fn((_command, args) => { if (args[1] === 'e2e') throw new Error('browser failed'); });
    await expect(verify({ root, execute: failing })).rejects.toThrow('browser failed');
    writeFileSync(join(root, 'source.txt'), 'fixed');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-am', 'fix');
    await verify({ root, execute: vi.fn(), resume: true });
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
    expect(readReceipt(metadataPath('verify-progress', root))).toBeNull();
  });

  it('never resumes quick or explicit full runs', async () => {
    const failing = vi.fn((_command, args) => { if (args[1] === 'e2e') throw new Error('browser failed'); });
    await expect(verify({ root, execute: failing })).rejects.toThrow('browser failed');
    const execute = vi.fn();
    await verify({ root, execute });
    expect(tasks(execute)).toEqual(['typecheck', 'lint', 'test', 'e2e', 'e2e:handover', 'e2e:security']);
    await verify({ root, execute: vi.fn(), quick: true, resume: true });
    expect(readReceipt(metadataPath('verify-progress', root))).toBeNull();
  });

  it('refuses to bundle without a verification receipt', async () => {
    const execute = vi.fn();
    await expect(buildVerifiedWeb({ root, execute })).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });

  it('risky-fast runs static, smoke and security checks and never creates a receipt', async () => {
    const execute = vi.fn();
    await verify({ root, execute, reuse: true, riskyFast: true });
    expect(execute.mock.calls.map((call) => call[1][1])).toEqual(['typecheck', 'lint', 'test', 'e2e:smoke', 'e2e:security']);
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
    expect(() => requireVerification(root)).toThrow('exact clean commit');
  });

  it('fast-fast-risky runs only static and unit checks and never creates a receipt', async () => {
    const execute = vi.fn();
    await verify({ root, execute, reuse: true, riskyFast: true, noE2E: true });
    expect(execute.mock.calls.map((call) => call[1][1])).toEqual(['typecheck', 'lint', 'test']);
    expect(readReceipt(metadataPath('verified', root))).toBeNull();
    await expect(verify({ root, execute, noE2E: true })).rejects.toThrow('only valid for risky-fast');
  });

  it('risky-fast reuses a matching full receipt instead of running anything', async () => {
    const recorded = seedVerified();
    const execute = vi.fn();
    await verify({ root, execute, reuse: true, riskyFast: true });
    expect(execute).not.toHaveBeenCalled();
    expect(readReceipt(metadataPath('verified', root))).toEqual(recorded);
  });

  it('risky-fast stops on a failed browser check and neither revokes nor replaces another receipt', async () => {
    const stale = { ...verificationState(root), passed: true, commit: 'someothercommit' };
    writeReceipt(metadataPath('verified', root), stale);
    const failing = vi.fn((_command, args) => { if (args[1] === 'e2e:smoke') throw new Error('smoke failed'); });
    await expect(verify({ root, execute: failing, riskyFast: true })).rejects.toThrow('smoke failed');
    // A failed smoke stage must stop before the security stage starts.
    expect(failing.mock.calls.map((call) => call[1][1])).not.toContain('e2e:security');
    expect(readReceipt(metadataPath('verified', root))).toEqual(stale);
    const insecure = vi.fn((_command, args) => { if (args[1] === 'e2e:security') throw new Error('security failed'); });
    await expect(verify({ root, execute: insecure, riskyFast: true })).rejects.toThrow('security failed');
    expect(readReceipt(metadataPath('verified', root))).toEqual(stale);
    await verify({ root, execute: vi.fn(), riskyFast: true });
    expect(readReceipt(metadataPath('verified', root))).toEqual(stale);
  });

  it('risky-fast bundles with the receipt-free guard, and only that guard', async () => {
    const initial = verificationState(root);
    const bundle = vi.fn();
    await buildVerifiedWeb({ root, execute: bundle, guard: (at) => requireUnchanged(initial, at) });
    expect(bundle).toHaveBeenCalledOnce();
    await expect(buildVerifiedWeb({ root, execute: vi.fn() })).rejects.toThrow('exact clean commit');
  });

  it('the receipt-free guard names each change: tree, commit, install, runtime or environment', () => {
    const initial = verificationState(root);
    expect(requireUnchanged(initial, root).commit).toBe(initial.commit);
    expect(() => requireUnchanged({ ...initial, environment: 'other' }, root)).toThrow('risky-fast deployment: environment.');
    expect(() => requireUnchanged({ ...initial, runtime: 'other' }, root)).toThrow('risky-fast deployment: runtime.');
    writeFileSync(join(root, 'node_modules/.package-lock.json'), '{"changed":true}');
    expect(() => requireUnchanged(initial, root)).toThrow('risky-fast deployment: dependencies.');
    const reinstalled = verificationState(root);
    writeFileSync(join(root, 'untracked.txt'), 'in progress');
    expect(() => requireUnchanged(reinstalled, root)).toThrow('risky-fast deployment: working tree.');
    rmSync(join(root, 'untracked.txt'));
    writeFileSync(join(root, 'source.txt'), 'next');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-am', 'next');
    expect(() => requireUnchanged(reinstalled, root)).toThrow('risky-fast deployment: commit.');
  });

  /**
   * The real failure: deploy sets VITE_AUTH_SERVER_URL after capturing its starting state, so a
   * guard anchored there rejected every risky-fast deploy. Verification's own starting state is
   * taken afterwards, like a receipt, and is the correct baseline.
   */
  it('risky-fast anchors its guard where verification started, after deploy configures its environment', async () => {
    const beforeConfiguring = verificationState(root);
    vi.stubEnv('VITE_AUTH_SERVER_URL', 'https://shard.example.invalid');
    const verified = await verify({ root, execute: vi.fn(), riskyFast: true });
    expect(() => requireUnchanged(beforeConfiguring, root)).toThrow('risky-fast deployment: environment.');
    expect(requireUnchanged(verified, root).commit).toBe(beforeConfiguring.commit);
    // A genuine later change is still caught against that baseline.
    vi.stubEnv('NEONFALL_LATE_CHANGE', '1');
    expect(() => requireUnchanged(verified, root)).toThrow('risky-fast deployment: environment.');
  });

  it('ignores npm lifecycle noise but invalidates real test environment changes', () => {
    const base = verificationState(root, { CI: 'true', npm_lifecycle_event: 'verify' });
    expect(verificationState(root, { CI: 'true', npm_lifecycle_event: 'deploy' }).environment).toBe(base.environment);
    expect(verificationState(root, { CI: 'false' }).environment).not.toBe(base.environment);
    expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('source');
  });
});

it('keeps the in-memory shard deployment invariants in app-only mode', () => {
  const app = {
    location: 'Canada Central',
    properties: {
      configuration: { activeRevisionsMode: 'Single', ingress: { external: true, targetPort: 8080 } },
      template: { containers: [{ name: 'server' }], scale: { minReplicas: 0, maxReplicas: 1 } },
    },
  };
  expect(() => requireShardConfiguration(app, 'canadacentral')).not.toThrow();
  expect(() => requireShardConfiguration(app, 'westeurope')).toThrow();
  const changed = (path, value) => {
    const copy = structuredClone(app);
    const keys = path.split('.');
    keys.slice(0, -1).reduce((target, key) => target[key], copy)[keys.at(-1)] = value;
    return copy;
  };
  for (const [path, value] of [
    ['properties.template.scale.maxReplicas', 2], ['properties.template.scale.minReplicas', 1],
    ['properties.configuration.activeRevisionsMode', 'Multiple'], ['properties.configuration.ingress.external', false],
    ['properties.configuration.ingress.targetPort', 80], ['properties.template.containers', [{}, {}]],
  ]) {
    expect(() => requireShardConfiguration(changed(path, value), 'canadacentral')).toThrow();
  }
  expect(() => requireShardConfiguration(null, 'canadacentral')).toThrow();
});