import { createServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveConfig } from 'vite';
import { configureE2ERun, reserveExtraPorts } from './e2e-runtime.ts';
import { ROOT, runAsync } from './release.mjs';
import { e2eEnvironment, e2ePlan, PLAYWRIGHT_CLI, PROJECT_PHASES, readLastRun, resumeE2E, runE2E } from './e2e.mjs';

const listeners = [];

async function listen(port = 0) {
  const server = createServer();
  listeners.push(server);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, exclusive: true }, resolve);
  });
  return server.address().port;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(listeners.splice(0).filter((server) => server.listening).map((server) =>
    new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  ));
});

describe('E2E control isolation', () => {
  const config = (mode, command) => resolveConfig({ root: `${ROOT}/packages/web`, mode }, command);

  it('hard-disables controls in builds and rejects E2E build mode', async () => {
    vi.stubEnv('VITE_NEONFALL_E2E_CONTROL', 'true');
    for (const mode of ['production', 'development']) {
      const resolved = await config(mode, 'build');
      expect(resolved.define['import.meta.env.NEONFALL_E2E_CONTROL']).toBe('false');
    }
    await expect(config('e2e', 'build')).rejects.toThrow('cannot be built');
  });

  it('requires an isolated runner and binds controlled serving to loopback', async () => {
    vi.stubEnv('NEONFALL_E2E_RUN_ID', undefined);
    await expect(config('e2e', 'serve')).rejects.toThrow('isolated development server');
    vi.stubEnv('NEONFALL_E2E_RUN_ID', '00000000-0000-4000-8000-000000000001');
    vi.stubEnv('NEONFALL_E2E_SERVER_PORT', '55082');
    const resolved = await config('e2e', 'serve');
    expect(resolved.define['import.meta.env.NEONFALL_E2E_CONTROL']).toBe('true');
    expect(resolved.server.host).toBe('127.0.0.1');
  });

  it('rejects control code in either main chunks or emitted worker assets', async () => {
    const resolved = await config('production', 'build');
    const guard = resolved.plugins.find((plugin) => plugin.name === 'neonfall-e2e-shard').generateBundle;
    const context = { error: (message) => { throw new Error(message); } };
    expect(() => guard.call(context, {}, { main: { type: 'chunk', fileName: 'main.js', code: 'const game = 1;' } })).not.toThrow();
    for (const marker of ['__neonfallE2E', 'e2e:configureClock', 'e2e:advanceClock', 'e2e:clockReady', 'e2e:clockAdvanced']) {
      expect(() => guard.call(context, {}, { main: { type: 'chunk', fileName: 'main.js', code: marker } })).toThrow('must not be published');
      expect(() => guard.call(context, {}, { worker: { type: 'asset', fileName: 'worker.js', source: new TextEncoder().encode(marker) } })).toThrow('must not be published');
    }
  });
});

describe('parallel browser scheduling', () => {
  it('serves the whole run from one server pair by default and shards only on request', () => {
    // Measured: one long-lived web server and backend beat multi-pair sharding on this workload.
    expect(e2ePlan([], {}, 16)).toEqual([
      [{ label: 'browser tests', args: ['test'], isolated: false }],
    ]);
    const plan = e2ePlan([], { NEONFALL_E2E_SHARDS: '4' }, 16);
    expect(plan.map((group) => group.length)).toEqual([4, 1, 4]);
    for (const [index, job] of plan[0].entries()) {
      expect(job.args).toEqual(['test', '--project=desktop-online', '--project=desktop-online-serial', '--project=desktop', '--no-deps', '--workers=3', `--shard=${index + 1}/4`]);
      expect(job.isolated).toBe(true);
    }
    expect(plan[1]).toEqual([{
      label: 'native audio', args: ['test', '--project=desktop-audio', '--no-deps', '--workers=1'], isolated: true,
    }]);
    for (const [index, job] of plan[2].entries()) {
      expect(job.args).toEqual(['test', '--project=touch', '--no-deps', '--workers=1', `--shard=${index + 1}/4`]);
      expect(job.isolated).toBe(true);
    }
    expect(e2ePlan([], { NEONFALL_E2E_SHARDS: '2' }, 4)[0]).toHaveLength(2);
  });

  it('never lets the shard workers outgrow the available cores', () => {
    const workers = (cpus) => e2ePlan([], { NEONFALL_E2E_SHARDS: '4' }, cpus)[0][0].args.find((arg) => arg.startsWith('--workers='));
    expect(workers(4)).toBe('--workers=1');
    expect(workers(8)).toBe('--workers=1');
    expect(workers(12)).toBe('--workers=2');
    expect(workers(64)).toBe('--workers=4');
  });

  it('passes focused filters and reporter options through without adding sharding or skipping dependencies', () => {
    const args = ['e2e/spawn.spec.ts', '--project=desktop', '--workers=2', '--reporter=json'];
    expect(e2ePlan(args, { NEONFALL_E2E_SHARDS: '4' }, 16)).toEqual([
      [{ label: 'browser tests', args: ['test', ...args], isolated: false }],
    ]);
  });

  it('preserves fixed-port runs and provides a single-run troubleshooting mode', () => {
    const environment = { NEONFALL_E2E_WEB_PORT: '12345' };
    expect(e2ePlan([], environment, 16)[0][0].args).toEqual(['test']);
    expect(e2ePlan([], { NEONFALL_E2E_SHARDS: '1' }, 16)[0][0].args).toEqual(['test']);
    expect(() => e2ePlan([], { ...environment, NEONFALL_E2E_SHARDS: '4' }, 16)).toThrow('automatic ports');
    expect(e2eEnvironment(environment, false)).toEqual(environment);
    expect(e2eEnvironment({ ...environment, NEONFALL_E2E_RUN_ID: 'old', NEONFALL_E2E_SERVER_PORT: '12346', CUSTOM_SETTING: 'kept' }, true)).toEqual({ CUSTOM_SETTING: 'kept' });
  });

  it.each(['', '0', '-1', '1.5', '5', 'bad'])('rejects invalid shard count %j', (value) => {
    expect(() => e2ePlan([], { NEONFALL_E2E_SHARDS: value }, 16)).toThrow('NEONFALL_E2E_SHARDS');
  });

  it('waits for every desktop shard and native audio before starting touch', async () => {
    const gates = new Map();
    const execute = vi.fn((_command, _args, options) => new Promise((resolve) => gates.set(options.label, resolve)));
    const pending = runE2E({ environment: { NEONFALL_E2E_SHARDS: '2' }, cpus: 16, execute });
    expect([...gates.keys()]).toEqual(['desktop shard 1/2', 'desktop shard 2/2']);
    gates.get('desktop shard 1/2')();
    await new Promise((resolve) => setImmediate(resolve));
    expect(gates.has('native audio')).toBe(false);
    expect(gates.has('touch shard 1/2')).toBe(false);
    gates.get('desktop shard 2/2')();
    await new Promise((resolve) => setImmediate(resolve));
    expect(gates.has('native audio')).toBe(true);
    expect(gates.has('touch shard 1/2')).toBe(false);
    gates.get('native audio')();
    await new Promise((resolve) => setImmediate(resolve));
    expect(gates.has('touch shard 1/2')).toBe(true);
    expect(gates.has('touch shard 2/2')).toBe(true);
    gates.get('touch shard 1/2')();
    gates.get('touch shard 2/2')();
    await pending;
    expect(execute).toHaveBeenCalledTimes(5);
    expect(execute.mock.calls[0][2].env).not.toBe(execute.mock.calls[1][2].env);
  });

  it('waits for in-flight shards after failure and never starts touch', async () => {
    let finish;
    let settled = false;
    const execute = vi.fn((_command, _args, options) => {
      if (options.label === 'desktop shard 1/2') return Promise.reject(new Error('shard failed'));
      return new Promise((resolve) => { finish = resolve; });
    });
    const pending = runE2E({ environment: { NEONFALL_E2E_SHARDS: '2' }, cpus: 16, execute }).finally(() => { settled = true; });
    const rejected = expect(pending).rejects.toThrow('shard failed');
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    finish();
    await rejected;
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('does not start touch or report success after native audio fails', async () => {
    const execute = vi.fn(async (_command, _args, options) => {
      if (options.label === 'native audio') throw new Error('native audio failed');
    });
    await expect(runE2E({ environment: { NEONFALL_E2E_SHARDS: '2' }, cpus: 16, execute }))
      .rejects.toThrow('native audio failed');
    expect(execute.mock.calls.map((call) => call[2].label))
      .toEqual(['desktop shard 1/2', 'desktop shard 2/2', 'native audio']);
  });

  it.each([false, true])('isolates and cleans optimizer caches when failed=%s', async (failed) => {
    const caches = [];
    const execute = vi.fn(async (_command, _args, options) => {
      const path = options.env.NEONFALL_E2E_CACHE_DIR;
      caches.push(path);
      expect(basename(path)).toBe('.vite');
      expect(basename(dirname(path))).toBe('node_modules');
      expect(existsSync(path)).toBe(true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(existsSync(path)).toBe(true);
      if (failed) throw new Error('test failure');
    });
    const pending = runE2E({ environment: { NEONFALL_E2E_SHARDS: '2' }, cpus: 16, execute });
    if (failed) await expect(pending).rejects.toThrow('test failure');
    else await pending;
    expect(new Set(caches).size).toBe(failed ? 2 : 5);
    for (const path of caches) expect(existsSync(dirname(dirname(path)))).toBe(false);
  });

  it('lists exactly the same test cases once across desktop, native audio and touch', async () => {
    const environment = e2eEnvironment(process.env, true);
    const list = async (args, runEnvironment = environment) => {
      const report = JSON.parse(await runAsync(process.execPath, [PLAYWRIGHT_CLI, ...args, '--list', '--reporter=json'], {
        cwd: ROOT, env: runEnvironment, capture: true, label: 'List browser coverage',
      }));
      const collect = (suites, ancestors = []) => suites.flatMap((suite) => {
        const titles = [...ancestors, suite.title];
        return [
          ...(suite.specs ?? []).flatMap((spec) => spec.tests.map((entry) => ({
            key: `${entry.projectName}:${spec.id}`, project: entry.projectName,
            source: `${spec.file}:${[...titles, spec.title].join(' > ')}`,
          }))),
          ...collect(suite.suites ?? [], titles),
        ];
      });
      return collect(report.suites);
    };
    const reference = await list(['test']);
    expect(reference.some((entry) => entry.source.includes('handover.spec.ts'))).toBe(false);
    const jobs = e2ePlan([], {}, 16).flat();
    const actual = (await Promise.all(jobs.map((job) => list(job.args)))).flat();
    expect(reference.length).toBeGreaterThan(0);
    const nativeAudio = reference.filter((entry) => entry.project === 'desktop-audio');
    expect(nativeAudio).toHaveLength(8);
    expect(nativeAudio.filter((entry) => entry.source.includes('three Ace boards'))).toHaveLength(2);
    expect(new Set(reference.map((entry) => entry.source)).size).toBe(reference.length);
    expect(new Set(actual.map((entry) => entry.key)).size).toBe(actual.length);
    expect(actual.map((entry) => entry.key).sort()).toEqual(reference.map((entry) => entry.key).sort());
    const handoverEnvironment = { ...environment };
    delete handoverEnvironment.NEONFALL_E2E_HANDOVER_PORTS;
    delete handoverEnvironment.NEONFALL_E2E_HANDOVER_CONFIG;
    const dedicated = await list([
      'test', '--config', join(ROOT, 'playwright.handover.config.ts'), 'e2e/handover.spec.ts', '--project=handover',
    ], handoverEnvironment);
    expect(dedicated.length).toBeGreaterThan(0);
    expect(dedicated.every((entry) => entry.project === 'handover' && entry.source.includes('handover.spec.ts'))).toBe(true);
    expect(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts['e2e:handover'])
      .toBe('node scripts/e2e-handover.mjs');
    // A resume runs these phases in order, so they must name every configured project exactly once.
    expect(PROJECT_PHASES.flat().sort()).toEqual([...new Set(reference.map((entry) => entry.project))].sort());
    // Listing every project spawns several Playwright processes at once, so this budget covers
    // the contention of the parallel verification group rather than a quiet machine.
  }, 45_000);
});

describe('resumable browser runs', () => {
  let directory;
  let lastRun;
  const record = (failedTests) => writeFileSync(lastRun, JSON.stringify({ status: 'failed', failedTests }));
  const projects = new Map([
    ['desktop-online', ['online-a']], ['desktop', ['desk-a', 'desk-b']], ['desktop-online-serial', ['serial-a']],
    ['desktop-audio', ['audio-a']], ['touch', ['touch-a']],
  ]);
  const list = async () => projects;
  const stageArgs = (args) => ({ projects: args.filter((arg) => arg.startsWith('--project=')), stage: args[args.indexOf('--last-failed-file') + 1] });

  afterEach(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });
  const setup = () => {
    directory = mkdtempSync(join(tmpdir(), 'neonfall-e2e-resume-'));
    lastRun = join(directory, 'last-run.json');
  };

  it('records only a whole-suite single invocation and starts it from an empty record', async () => {
    setup();
    record(['old']);
    const execute = vi.fn();
    await runE2E({ environment: {}, cpus: 16, execute, lastRun });
    expect(existsSync(lastRun)).toBe(false);
    expect(execute.mock.calls[0][2].env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE).toBe(lastRun);
    await runE2E({ environment: { NEONFALL_E2E_SHARDS: '2' }, cpus: 16, execute, lastRun });
    await runE2E({ args: ['e2e/help.spec.ts'], environment: {}, cpus: 16, execute, lastRun });
    for (const call of execute.mock.calls.slice(1)) expect(call[2].env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE).toBeUndefined();
  });

  it('re-runs unfinished tests phase by phase without dependencies and shrinks the record', async () => {
    setup();
    record(['desk-b', 'serial-a', 'touch-a']);
    const phases = [];
    const execute = vi.fn(async (_command, args) => {
      const { projects: selected, stage } = stageArgs(args);
      phases.push({ selected, tests: readLastRun(stage) });
      expect(args).toContain('--no-deps');
      expect(args).toContain('--last-failed');
      writeFileSync(stage, JSON.stringify({ status: 'passed', failedTests: [] }));
    });
    await resumeE2E({ lastRun, environment: {}, execute, list });
    expect(phases).toEqual([
      { selected: ['--project=desktop-online', '--project=desktop'], tests: ['desk-b'] },
      { selected: ['--project=desktop-online-serial'], tests: ['serial-a'] },
      { selected: ['--project=touch'], tests: ['touch-a'] },
    ]);
    expect(readLastRun(lastRun)).toEqual([]);
    expect(existsSync(`${lastRun}.stage.json`)).toBe(false);
  });

  it('stops at a failing phase and keeps its failures and every later test', async () => {
    setup();
    record(['desk-a', 'desk-b', 'audio-a']);
    const execute = vi.fn(async (_command, args) => {
      writeFileSync(stageArgs(args).stage, JSON.stringify({ status: 'failed', failedTests: ['desk-b'] }));
      throw new Error('browser tests failed');
    });
    await expect(resumeE2E({ lastRun, environment: {}, execute, list })).rejects.toThrow('browser tests failed');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(readLastRun(lastRun).sort()).toEqual(['audio-a', 'desk-b']);
  });

  it('keeps the whole selection when a run dies before reporting', async () => {
    setup();
    record(['desk-a', 'online-a']);
    const execute = vi.fn(async () => { throw new Error('crashed'); });
    await expect(resumeE2E({ lastRun, environment: {}, execute, list })).rejects.toThrow('crashed');
    expect(readLastRun(lastRun).sort()).toEqual(['desk-a', 'online-a']);
  });

  it('drops tests that no longer exist, does nothing after a passing run and runs everything without a record', async () => {
    setup();
    record(['gone']);
    const execute = vi.fn();
    await resumeE2E({ lastRun, environment: {}, execute, list });
    expect(execute).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(lastRun, 'utf8')).failedTests).toEqual([]);
    const runAll = vi.fn();
    await resumeE2E({ lastRun, environment: {}, execute, list, runAll });
    expect(runAll).not.toHaveBeenCalled();
    rmSync(lastRun);
    await resumeE2E({ lastRun, environment: {}, execute, list, runAll });
    expect(runAll).toHaveBeenCalledWith({ environment: {}, execute, lastRun });
  });
});

describe('E2E run isolation', () => {
  it('allocates separate ports and artifact directories for simultaneous invocations', async () => {
    const environments = Array.from({ length: 6 }, () => ({}));
    const runs = await Promise.all(environments.map((env) => configureE2ERun(env)));
    expect(new Set(runs.flatMap((run) => [run.webPort, run.serverPort])).size).toBe(runs.length * 2);
    expect(new Set(runs.map((run) => run.outputDir)).size).toBe(runs.length);
    for (const [index, run] of runs.entries()) {
      expect(environments[index].NEONFALL_E2E_WEB_PORT).toBe(String(run.webPort));
      expect(environments[index].NEONFALL_E2E_SERVER_PORT).toBe(String(run.serverPort));
      expect(dirname(run.outputDir)).toBe('test-results');
      expect(basename(run.outputDir)).toBe(environments[index].NEONFALL_E2E_RUN_ID);
    }
  });

  it('releases the selected sockets so the managed servers can bind them', async () => {
    const run = await configureE2ERun({});
    expect(await listen(run.webPort)).toBe(run.webPort);
    expect(await listen(run.serverPort)).toBe(run.serverPort);
  });

  it('reserves distinct free extra shard ports once and hands the same ones to workers', async () => {
    const env = {};
    const run = await configureE2ERun(env);
    const extra = await reserveExtraPorts('NEONFALL_E2E_SHARD_PORTS', 2, [run.webPort, run.serverPort], env);
    expect(new Set([run.webPort, run.serverPort, ...extra]).size).toBe(4);
    expect(env.NEONFALL_E2E_SHARD_PORTS).toBe(extra.join(','));
    for (const port of extra) expect(await listen(port)).toBe(port);
    expect(await reserveExtraPorts('NEONFALL_E2E_SHARD_PORTS', 2, [run.webPort, run.serverPort], { ...env })).toEqual(extra);
  });

  it.each(['1', '1,1', '1,bad', '0,2'])('rejects inherited extra shard ports %j', async (value) => {
    await expect(reserveExtraPorts('NEONFALL_E2E_SHARD_PORTS', 2, [], { NEONFALL_E2E_SHARD_PORTS: value })).rejects.toThrow('distinct ports');
  });

  it('reuses inherited settings in workers even after the managed servers have started', async () => {
    const env = {};
    const run = await configureE2ERun(env);
    await listen(run.webPort);
    await listen(run.serverPort);
    expect(await configureE2ERun({ ...env })).toEqual(run);
  });

  it.each(['NEONFALL_E2E_WEB_PORT', 'NEONFALL_E2E_SERVER_PORT'])('preserves the %s override', async (key) => {
    const available = await configureE2ERun({});
    const env = { [key]: String(available.webPort) };
    const run = await configureE2ERun(env);
    expect(env[key]).toBe(String(available.webPort));
    expect(run.webPort).not.toBe(run.serverPort);
    expect(await listen(run.webPort)).toBe(run.webPort);
    expect(await listen(run.serverPort)).toBe(run.serverPort);
  });

  it('preserves both explicit port overrides', async () => {
    const available = await configureE2ERun({});
    const run = await configureE2ERun({
      NEONFALL_E2E_WEB_PORT: String(available.webPort),
      NEONFALL_E2E_SERVER_PORT: String(available.serverPort),
    });
    expect(run.webPort).toBe(available.webPort);
    expect(run.serverPort).toBe(available.serverPort);
    expect(run.outputDir).not.toBe(available.outputDir);
  });

  it.each(['NEONFALL_E2E_WEB_PORT', 'NEONFALL_E2E_SERVER_PORT'])('rejects an occupied %s instead of reusing it', async (key) => {
    const port = await listen();
    await expect(configureE2ERun({ [key]: String(port) })).rejects.toThrow(`Cannot reserve ${key}`);
  });

  it('releases earlier reservations when a later requested port is occupied', async () => {
    const available = await configureE2ERun({});
    await listen(available.serverPort);
    const env = {
      NEONFALL_E2E_WEB_PORT: String(available.webPort),
      NEONFALL_E2E_SERVER_PORT: String(available.serverPort),
    };
    await expect(configureE2ERun(env)).rejects.toThrow('Cannot reserve NEONFALL_E2E_SERVER_PORT');
    expect(env.NEONFALL_E2E_RUN_ID).toBeUndefined();
    expect(await listen(available.webPort)).toBe(available.webPort);
  });

  it.each(['', '0', '-1', '65536', '1.5', 'bad', 'Infinity'])('rejects invalid port override %j', async (value) => {
    for (const key of ['NEONFALL_E2E_WEB_PORT', 'NEONFALL_E2E_SERVER_PORT']) {
      await expect(configureE2ERun({ [key]: value })).rejects.toThrow(`${key} must be an integer`);
    }
  });

  it('rejects identical explicit ports', async () => {
    await expect(configureE2ERun({
      NEONFALL_E2E_WEB_PORT: '12345',
      NEONFALL_E2E_SERVER_PORT: '12345',
    })).rejects.toThrow('must be different');
  });

  it('rejects incomplete or unsafe inherited settings', async () => {
    const env = {};
    await configureE2ERun(env);
    await expect(configureE2ERun({ NEONFALL_E2E_RUN_ID: env.NEONFALL_E2E_RUN_ID }))
      .rejects.toThrow('Invalid inherited');
    await expect(configureE2ERun({ ...env, NEONFALL_E2E_RUN_ID: '..' }))
      .rejects.toThrow('Invalid inherited');
  });
});

it('wires isolated ports, output, and backend settings through the Playwright config', async () => {
  const env = {
    ...process.env,
    COSMOS_ENDPOINT: 'https://not-the-test-store.invalid',
    COUNTRY_DB: 'not-the-test-country-database',
    SHARD_ID: '9',
    ACCEPTING: 'false',
    ALLOWED_ORIGINS: 'https://not-the-test-origin.invalid',
    NEONFALL_VERSION: 'not-the-test-version',
    GOOGLE_CLIENT_SECRET: 'not-the-test-secret',
    AUTH_SESSION_SECRET: 'not-the-test-session-key',
    AUTH_COOKIE_DOMAIN: 'not-the-test-domain',
  };
  for (const key of ['NEONFALL_E2E_RUN_ID', 'NEONFALL_E2E_WEB_PORT', 'NEONFALL_E2E_SERVER_PORT']) delete env[key];
  const script = `
    const { default: config } = await import('./playwright.config.ts');
    const { BACKEND_URL } = await import('./e2e/harness.ts');
    console.log(JSON.stringify({
      outputDir: config.outputDir,
      baseURL: config.use.baseURL,
      backendURL: BACKEND_URL,
      trace: config.use.trace,
      retries: config.retries,
      webServer: config.webServer,
      webPort: process.env.NEONFALL_E2E_WEB_PORT,
      serverPort: process.env.NEONFALL_E2E_SERVER_PORT,
    }));
  `;
  const configurations = await Promise.all([0, 1].map(() => runAsync(
    process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
    { cwd: ROOT, env, capture: true, label: 'Load Playwright config' },
  ).then(JSON.parse)));
  expect(configurations[0].outputDir).not.toBe(configurations[1].outputDir);
  for (const config of configurations) {
    expect(dirname(config.outputDir)).toBe('test-results');
    expect(config.baseURL).toBe(`http://localhost:${config.webPort}`);
    expect(config.webPort).not.toBe(config.serverPort);
    expect(config.trace).toBe('retain-on-failure');
    expect(config.retries).toBe(0);
    expect(config.webServer[0].command).toContain(`--port ${config.webPort} --strictPort`);
    expect(config.webServer[0].url).toBe(config.baseURL);
    expect(config.webServer[0].env.NEONFALL_E2E_SERVER_PORT).toBe(config.serverPort);
    expect(config.webServer[0].env.VITE_AUTH_SERVER_URL).toBe(config.backendURL);
    expect(config.webServer[0].env.GOOGLE_CLIENT_SECRET).toBe('');
    expect(config.webServer[0].env.AUTH_SESSION_SECRET).toBe('');
    expect(config.backendURL).toBe(`http://localhost:${config.serverPort}`);
    expect(config.webServer[1].url).toBe(`http://localhost:${config.serverPort}/health`);
    expect(config.webServer[1].env).toEqual({
      GOOGLE_CLIENT_ID: 'neonfall-e2e.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'neonfall-e2e-only',
      GOOGLE_REDIRECT_URI: `${config.baseURL}/auth/google/callback.html`,
      AUTH_SESSION_SECRET: '', AUTH_SERVER_URL: config.backendURL,
      AUTH_ALLOWED_ORIGINS: config.baseURL, AUTH_COOKIE_DOMAIN: '',
      PORT: config.serverPort,
      SHARD_ID: '0',
      ACCEPTING: 'true',
      ALLOWED_ORIGINS: '',
      TRUST_PROXY: 'azure',
      COSMOS_ENDPOINT: '',
      COUNTRY_DB: '',
      NEONFALL_VERSION: 'dev',
    });
    expect(config.webServer.every((server) => server.reuseExistingServer === false)).toBe(true);
  }
}, 15_000);
