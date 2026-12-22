import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareContractRelease } from './contract-release.mjs';
import { run as runCommand } from './release.mjs';

let root;
const RELEASED_VERSION = Math.max(...readdirSync(new URL('../packages/contract/released/', import.meta.url), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
  .map((entry) => Number(entry.name)));

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function git(...args) {
  return execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim();
}

function createRepository({ version = RELEASED_VERSION, minimum = RELEASED_VERSION, cutover = 0 } = {}) {
  root = mkdtempSync(join(tmpdir(), 'neonfall-contract-release-'));
  const generated = join(root, 'packages/contract/src/generated');
  const baseline = join(root, 'packages/contract/released', String(RELEASED_VERSION));
  mkdirSync(generated, { recursive: true });
  mkdirSync(baseline, { recursive: true });
  mkdirSync(join(root, 'packages/contract/scripts'), { recursive: true });
  mkdirSync(join(root, 'packages/contract/spec'), { recursive: true });
  mkdirSync(join(root, 'packages/core/src/net'), { recursive: true });
  writeFileSync(join(root, 'packages/core/src/net/protocol.ts'),
    `export const NETWORK_PROTOCOL_VERSION = ${version};\nexport const MIN_NETWORK_PROTOCOL_VERSION = ${minimum};\nexport const NETWORK_PROTOCOL_CUTOVER_VERSION = ${cutover};\n`);
  writeFileSync(join(root, 'packages/contract/spec/asyncapi.yaml'),
    `asyncapi: 3.1.0\ninfo:\n  title: Fixture\n  version: ${version}.0.0\nchannels: {}\n`);
  const schema = { $defs: { Payload: {
    type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false,
  } } };
  writeJson(join(generated, 'schema.json'), schema);
  writeJson(join(generated, 'openapi.json'), { info: { version: `${version}.0.0` }, paths: {} });
  writeFileSync(join(generated, 'messages.ts'), "export const clientMessages = [\n  'Payload',\n] as const;\nexport const serverMessages = [\n] as const;\n");
  writeFileSync(join(generated, 'types.ts'), 'export type Payload = unknown;\n');
  writeJson(join(baseline, 'manifest.json'), {
    formatVersion: 1, protocolVersion: RELEASED_VERSION, apiVersion: `${RELEASED_VERSION}.0.0`,
  });
  writeJson(join(baseline, 'schema.json'), schema);
  writeJson(join(baseline, 'operations.json'), []);
  writeJson(join(baseline, 'messages.json'), { clientMessages: ['Payload'], serverMessages: [] });
  writeFileSync(join(root, 'packages/contract/compat-allow.yaml'), '[]\n');
  for (const script of ['snapshot.mjs', 'surface.mjs']) {
    cpSync(new URL(`../packages/contract/scripts/${script}`, import.meta.url),
      join(root, 'packages/contract/scripts', script));
  }

  git('init');
  // Fixtures are LF; a machine-wide core.autocrlf would only add CRLF warnings.
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.name', 'Contract test');
  git('config', 'user.email', 'contract-test@example.invalid');
  git('add', '.');
  git('commit', '-m', 'fixture');
  return { generated };
}

function createRunner(generated, updateContract = () => {}) {
  const calls = [];
  let generation = 0;
  const run = (command, args, options = {}) => {
    calls.push({ command, args, options });
    if (command === process.execPath && args[0] === 'packages/contract/scripts/generate.mjs') {
      generation++;
      if (generation === 1) updateContract(generated);
      const asyncApi = readFileSync(join(root, 'packages/contract/spec/asyncapi.yaml'), 'utf8');
      const version = asyncApi.match(/^[ ]{2}version: (\d+\.\d+\.\d+)$/m)?.[1];
      const openapiPath = join(generated, 'openapi.json');
      const openapi = JSON.parse(readFileSync(openapiPath, 'utf8'));
      if (version && openapi.info.version !== version) {
        openapi.info.version = version;
        writeJson(openapiPath, openapi);
      }
      return '';
    }
    if (command === 'npx' && args[0] === 'vitest') {
      expect(options.env.NEONFALL_CONTRACT_SNAPSHOT).toBe('1');
      const protocol = readFileSync(join(root, 'packages/core/src/net/protocol.ts'), 'utf8');
      const version = protocol.match(/NETWORK_PROTOCOL_VERSION = (\d+)/)?.[1];
      const fixtureDir = join(root, 'packages/contract/released', version, 'fixtures');
      mkdirSync(fixtureDir, { recursive: true });
      writeJson(join(fixtureDir, 'payload.json'), { captured: true });
      return '';
    }
    return runCommand(command, args, { ...options, cwd: root });
  };
  return { calls, run };
}

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe('automatic contract release', () => {
  it('leaves an unchanged contract at the released version without a commit', () => {
    const { generated } = createRepository();
    const { calls, run } = createRunner(generated);
    const result = prepareContractRelease({ root, run, log: () => {} });
    expect(result).toEqual({ bumped: false, version: RELEASED_VERSION, committed: false });
    expect(calls.some(({ args }) => args[0] === 'packages/contract/scripts/snapshot.mjs')).toBe(false);
    expect(git('status', '--porcelain')).toBe('');
  });

  it('regenerates annotation-only changes without bumping the protocol', () => {
    const { generated } = createRepository();
    const { calls, run } = createRunner(generated, (directory) => {
      const path = join(directory, 'schema.json');
      const schema = JSON.parse(readFileSync(path, 'utf8'));
      schema.$defs.Payload.description = 'A changed description';
      writeJson(path, schema);
    });
    const result = prepareContractRelease({ root, run, log: () => {} });
    expect(result).toEqual({ bumped: false, version: RELEASED_VERSION, committed: true });
    expect(git('log', '-1', '--format=%s')).toBe('Regenerate API contract output');
    expect(calls.some(({ args }) => args[0] === 'packages/contract/scripts/snapshot.mjs')).toBe(false);
  });

  it('bumps compatible changes, captures snapshots and fixtures, and commits the release', () => {
    const { generated } = createRepository();
    const { calls, run } = createRunner(generated, (directory) => {
      const path = join(directory, 'schema.json');
      const schema = JSON.parse(readFileSync(path, 'utf8'));
      schema.$defs.Payload.properties.next = { type: 'boolean' };
      writeJson(path, schema);
    });
    const result = prepareContractRelease({ root, run, log: () => {} });
    expect(result).toEqual({ bumped: true, version: RELEASED_VERSION + 1, committed: true });
    expect(readFileSync(join(root, 'packages/core/src/net/protocol.ts'), 'utf8'))
      .toContain(`MIN_NETWORK_PROTOCOL_VERSION = ${RELEASED_VERSION}`);
    expect(readFileSync(join(root, 'packages/contract/spec/asyncapi.yaml'), 'utf8'))
      .toContain(`version: ${RELEASED_VERSION + 1}.0.0`);
    expect(existsSync(join(root, 'packages/contract/released', String(RELEASED_VERSION + 1), 'fixtures/payload.json'))).toBe(true);
    expect(calls.some(({ args }) => args[0] === 'packages/contract/scripts/snapshot.mjs')).toBe(true);
    expect(calls.some(({ command, args, options }) => command === 'npx' && args[0] === 'vitest' &&
      options.env.NEONFALL_CONTRACT_SNAPSHOT === '1')).toBe(true);
    expect(git('log', '-1', '--format=%s')).toBe(`Release contract v${RELEASED_VERSION + 1}`);
  });

  it('rejects incompatible changes before bumping or committing', () => {
    const { generated } = createRepository();
    const { calls, run } = createRunner(generated, (directory) => {
      const path = join(directory, 'schema.json');
      const schema = JSON.parse(readFileSync(path, 'utf8'));
      schema.$defs.Payload.required = ['value'];
      writeJson(path, schema);
    });
    expect(() => prepareContractRelease({ root, run, log: () => {} })).toThrow(new RegExp(`incompatible with protocol ${RELEASED_VERSION}`));
    expect(readFileSync(join(root, 'packages/core/src/net/protocol.ts'), 'utf8'))
      .toContain(`NETWORK_PROTOCOL_VERSION = ${RELEASED_VERSION}`);
    expect(calls.some(({ args }) => args[0] === 'packages/contract/scripts/snapshot.mjs')).toBe(false);
    expect(git('log', '-1', '--format=%s')).toBe('fixture');
  });

  it('captures a hand-bumped protocol and repairs its minimum without another bump', () => {
    const { generated } = createRepository({ version: RELEASED_VERSION + 1, minimum: RELEASED_VERSION - 1 });
    const { calls, run } = createRunner(generated);
    const result = prepareContractRelease({ root, run, log: () => {} });
    expect(result).toEqual({ bumped: false, version: RELEASED_VERSION + 1, committed: true });
    expect(readFileSync(join(root, 'packages/core/src/net/protocol.ts'), 'utf8'))
      .toContain(`MIN_NETWORK_PROTOCOL_VERSION = ${RELEASED_VERSION}`);
    expect(existsSync(join(root, 'packages/contract/released', String(RELEASED_VERSION + 1), 'fixtures/payload.json'))).toBe(true);
    expect(git('log', '-1', '--format=%s')).toBe(`Release contract v${RELEASED_VERSION + 1}`);
    expect(calls.some(({ args }) => args[0] === 'packages/contract/scripts/snapshot.mjs')).toBe(true);
  });

  it('preserves a declared cutoff when capturing a breaking hand-bumped protocol', () => {
    const next = RELEASED_VERSION + 1;
    const { generated } = createRepository({ version: next, minimum: RELEASED_VERSION, cutover: next });
    const { run } = createRunner(generated, (directory) => {
      const path = join(directory, 'schema.json');
      const schema = JSON.parse(readFileSync(path, 'utf8'));
      schema.$defs.Payload.properties.value.type = 'number';
      writeJson(path, schema);
    });
    expect(prepareContractRelease({ root, run, log: () => {} })).toEqual({ bumped: false, version: next, committed: true });
    expect(readFileSync(join(root, 'packages/core/src/net/protocol.ts'), 'utf8')).toContain(`MIN_NETWORK_PROTOCOL_VERSION = ${next}`);
    expect(existsSync(join(root, 'packages/contract/released', String(next), 'fixtures/payload.json'))).toBe(true);
  });

  it('does not reopen excluded clients when the released contract is unchanged', () => {
    const { generated } = createRepository({ minimum: RELEASED_VERSION - 1, cutover: RELEASED_VERSION });
    const { run } = createRunner(generated);
    prepareContractRelease({ root, run, log: () => {} });
    expect(readFileSync(join(root, 'packages/core/src/net/protocol.ts'), 'utf8')).toContain(`MIN_NETWORK_PROTOCOL_VERSION = ${RELEASED_VERSION}`);
  });

  it('uses normal N-1 releases above the cutoff', () => {
    const { generated } = createRepository({ cutover: RELEASED_VERSION - 1 });
    const { run } = createRunner(generated, (directory) => {
      const path = join(directory, 'schema.json');
      const schema = JSON.parse(readFileSync(path, 'utf8'));
      schema.$defs.Payload.properties.next = { type: 'boolean' };
      writeJson(path, schema);
    });
    expect(prepareContractRelease({ root, run, log: () => {} }).version).toBe(RELEASED_VERSION + 1);
    expect(readFileSync(join(root, 'packages/core/src/net/protocol.ts'), 'utf8')).toContain(`MIN_NETWORK_PROTOCOL_VERSION = ${RELEASED_VERSION}`);
  });

  it('rejects a cutoff beyond the current protocol before staging', () => {
    const { generated } = createRepository({ cutover: RELEASED_VERSION + 1 });
    const { calls, run } = createRunner(generated);
    expect(() => prepareContractRelease({ root, run, log: () => {} })).toThrow('Invalid NETWORK_PROTOCOL_CUTOVER_VERSION');
    expect(calls.some(({ args }) => args[0] === 'add')).toBe(false);
    expect(git('log', '-1', '--format=%s')).toBe('fixture');
  });

  it('commits only a snapshot when a hand-bumped protocol already has the correct minimum', () => {
    const { generated } = createRepository({ version: RELEASED_VERSION + 1, minimum: RELEASED_VERSION });
    const { run } = createRunner(generated);
    const result = prepareContractRelease({ root, run, log: () => {} });
    const committedPaths = git('diff', 'HEAD^', 'HEAD', '--name-only').split(/\r?\n/);
    expect(result).toEqual({ bumped: false, version: RELEASED_VERSION + 1, committed: true });
    expect(committedPaths.length).toBeGreaterThan(0);
    expect(committedPaths.every((path) => path.startsWith(`packages/contract/released/${RELEASED_VERSION + 1}/`))).toBe(true);
  });

  it('refuses unexpected dirty paths before staging or committing', () => {
    const { generated } = createRepository();
    writeFileSync(join(root, 'unrelated.txt'), 'preserve');
    const { calls, run } = createRunner(generated);
    expect(() => prepareContractRelease({ root, run, log: () => {} })).toThrow(/outside its allowed paths/);
    expect(calls.some(({ args }) => args[0] === 'add')).toBe(false);
    expect(git('log', '-1', '--format=%s')).toBe('fixture');
  });
});