import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compareContracts, contractsEqual, findLatestBaseline, readAllowlist, readCurrentContract,
} from '../packages/contract/scripts/compat.mjs';
import { ROOT, run as runCommand } from './release.mjs';

const COMMIT_PATHS = [
  'packages/contract/src/generated',
  'packages/contract/released',
  'packages/contract/spec/asyncapi.yaml',
  'packages/core/src/net/protocol.ts',
];

function readProtocol(root) {
  const path = resolve(root, 'packages/core/src/net/protocol.ts');
  const source = readFileSync(path, 'utf8');
  const version = Number(source.match(/export const NETWORK_PROTOCOL_VERSION\s*=\s*(\d+)\s*;/)?.[1]);
  const minimum = Number(source.match(/export const MIN_NETWORK_PROTOCOL_VERSION\s*=\s*(\d+)\s*;/)?.[1]);
  const cutoverMatch = source.match(/export const NETWORK_PROTOCOL_CUTOVER_VERSION\s*=\s*(\d+)\s*;/);
  const cutover = Number(cutoverMatch?.[1] ?? 0);
  if (!Number.isInteger(version)) throw new Error('Could not read NETWORK_PROTOCOL_VERSION from packages/core/src/net/protocol.ts');
  if (!Number.isInteger(minimum)) throw new Error('Could not read MIN_NETWORK_PROTOCOL_VERSION from packages/core/src/net/protocol.ts');
  if ((!cutoverMatch && source.includes('export const NETWORK_PROTOCOL_CUTOVER_VERSION')) || cutover > version) {
    throw new Error('Invalid NETWORK_PROTOCOL_CUTOVER_VERSION');
  }
  return { path, source, version, minimum, cutover };
}

function replaceConstant(source, name, value) {
  const pattern = new RegExp(`(^export const ${name}\\s*=\\s*)\\d+(\\s*;)`, 'm');
  if (!pattern.test(source)) throw new Error(`Could not update ${name} in packages/core/src/net/protocol.ts`);
  return source.replace(pattern, `$1${value}$2`);
}

function writeProtocol(root, version, minimum) {
  const protocol = readProtocol(root);
  const source = replaceConstant(replaceConstant(protocol.source, 'NETWORK_PROTOCOL_VERSION', version),
    'MIN_NETWORK_PROTOCOL_VERSION', minimum);
  if (source !== protocol.source) writeFileSync(protocol.path, source);
}

function setAsyncApiVersion(root, version) {
  const path = resolve(root, 'packages/contract/spec/asyncapi.yaml');
  const source = readFileSync(path, 'utf8');
  const pattern = /(^info:\r?\n(?:(?!^[^\s]).*\r?\n)*?^[ \t]+version:[ \t]*)(['"]?)(\d+\.\d+\.\d+)\2([ \t]*(?:#.*)?$)/m;
  const match = source.match(pattern);
  if (!match) throw new Error('Could not find info.version in packages/contract/spec/asyncapi.yaml');
  const next = source.replace(pattern, `$1$2${version}.0.0$2$4`);
  if (next !== source) writeFileSync(path, next);
}

function latestVersion(root) {
  const released = resolve(root, 'packages/contract/released');
  if (!existsSync(released)) throw new Error('No released contract baseline exists');
  const versions = readdirSync(released, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
    .map((entry) => Number(entry.name))
    .sort((left, right) => right - left);
  if (!versions.length) throw new Error('No released contract baseline exists');
  return versions[0];
}

function changedPaths(status) {
  return status.split(/\r?\n/).filter(Boolean).map((line) =>
    /^[A-Z] \S/.test(line) ? line.slice(2) : line.slice(3))
    .flatMap((path) => path.includes(' -> ') ? path.split(' -> ') : [path]);
}

function isReleasePath(path) {
  return path === 'packages/contract/src/generated' || path.startsWith('packages/contract/src/generated/') ||
    path === 'packages/contract/released' || path.startsWith('packages/contract/released/') ||
    path === 'packages/contract/spec/asyncapi.yaml' || path === 'packages/core/src/net/protocol.ts';
}

function reportDiagnostics(result) {
  return result.diagnostics.map((item) =>
    `${item.severity.toUpperCase()} ${item.direction} ${item.path}: ${item.message}`,
  ).join('\n');
}

export function prepareContractRelease({ root = ROOT, run = runCommand, log = console.log } = {}) {
  const invoke = (command, args, options = {}) => run(command, args, { cwd: root, ...options });
  invoke(process.execPath, ['packages/contract/scripts/generate.mjs'], { label: 'Contract generation' });

  const baseline = findLatestBaseline(root);
  if (!baseline) throw new Error('No released contract baseline exists');
  const previous = latestVersion(root);
  if (baseline.protocolVersion !== previous) {
    throw new Error(`Released contract directory ${previous} declares protocol ${baseline.protocolVersion}`);
  }
  const protocol = readProtocol(root);
  if (protocol.version < previous) {
    throw new Error(`NETWORK_PROTOCOL_VERSION ${protocol.version} is older than released contract ${previous}`);
  }

  let bumped = false;
  let snapshot = false;
  let version = protocol.version;
  const minimum = Math.max(previous, protocol.cutover);
  if (protocol.minimum < protocol.cutover) writeProtocol(root, version, protocol.cutover);
  const current = readCurrentContract(root);

  if (protocol.version === previous && !contractsEqual(current, baseline)) {
    const result = compareContracts(baseline, current, readAllowlist(resolve(root, 'packages/contract/compat-allow.yaml')));
    if (!result.compatible) {
      throw new Error(`Contract change is incompatible with protocol ${previous}:\n${reportDiagnostics(result)}`);
    }
    version = previous + 1;
    writeProtocol(root, version, minimum);
    setAsyncApiVersion(root, version);
    invoke(process.execPath, ['packages/contract/scripts/generate.mjs'], { label: 'Contract regeneration' });
    bumped = true;
    snapshot = true;
    log(`Contract changed compatibly; releasing protocol ${version} with minimum ${minimum}.`);
  } else if (protocol.version > previous) {
    if (protocol.minimum !== minimum) writeProtocol(root, protocol.version, minimum);
    snapshot = true;
    log(`Protocol ${protocol.version} was already bumped; setting minimum ${minimum} and capturing its baseline.`);
  } else {
    log(contractsEqual(current, baseline)
      ? `Contract matches released protocol ${previous}; no protocol bump.`
      : `Contract protocol ${previous} requires a compatibility decision.`);
  }

  if (snapshot) {
    invoke(process.execPath, ['packages/contract/scripts/snapshot.mjs'], { label: 'Contract snapshot' });
    invoke('npx', ['vitest', 'run', 'packages/core/src/net/contract.fixtures.test.ts'], {
      label: 'Contract fixture capture',
      env: { ...process.env, NEONFALL_CONTRACT_SNAPSHOT: '1' },
    });
    version = readCurrentContract(root).protocolVersion;
  }

  const status = invoke('git', ['status', '--porcelain', '--untracked-files=all'], { capture: true });
  const paths = changedPaths(status);
  const unexpected = paths.filter((path) => !isReleasePath(path));
  if (unexpected.length) {
    throw new Error(`Contract release found changes outside its allowed paths; nothing was committed:\n${unexpected.join('\n')}`);
  }

  let committed = false;
  if (paths.length) {
    invoke('git', ['add', '--', ...COMMIT_PATHS]);
    const message = snapshot ? `Release contract v${version}` : 'Regenerate API contract output';
    invoke('git', ['commit', '-m', message, '--only', '--', ...COMMIT_PATHS], { label: 'Contract release commit' });
    committed = true;
    log(`Committed ${message}.`);
  }

  return { bumped, version, committed };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = prepareContractRelease();
    console.log(`Contract release complete: protocol ${result.version}; bumped=${result.bumped}; committed=${result.committed}.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
