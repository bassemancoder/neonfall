import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectOperations, readMessageList } from './surface.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const contractDir = join(root, 'packages/contract');
const generatedDir = join(contractDir, 'src/generated');
const releasedDir = join(contractDir, 'released');

function snapshot() {
  const protocolSource = readFileSync(join(root, 'packages/core/src/net/protocol.ts'), 'utf8');
  const protocolMatch = protocolSource.match(/export const NETWORK_PROTOCOL_VERSION\s*=\s*(\d+)\s*;/);
  if (!protocolMatch) throw new Error('Could not read NETWORK_PROTOCOL_VERSION from packages/core/src/net/protocol.ts');
  const schema = JSON.parse(readFileSync(join(generatedDir, 'schema.json'), 'utf8'));
  const openapi = JSON.parse(readFileSync(join(generatedDir, 'openapi.json'), 'utf8'));
  const messagesSource = readFileSync(join(generatedDir, 'messages.ts'), 'utf8');
  const version = Number(protocolMatch[1]);
  const targetDir = join(releasedDir, String(version));
  const force = process.argv.includes('--force');
  if (existsSync(targetDir) && !force) {
    throw new Error(`Released contract ${version} already exists; pass --force to replace it.`);
  }
  // Fixtures are captured separately (NEONFALL_CONTRACT_SNAPSHOT=1), so a refresh keeps them.
  for (const name of ['schema.json', 'manifest.json', 'operations.json', 'messages.json']) {
    rmSync(join(targetDir, name), { force: true });
  }
  mkdirSync(targetDir, { recursive: true });

  const messages = {
    clientMessages: readMessageList(messagesSource, 'clientMessages'),
    serverMessages: readMessageList(messagesSource, 'serverMessages'),
  };
  const operations = collectOperations(openapi);
  const manifest = {
    formatVersion: 1,
    protocolVersion: version,
    apiVersion: openapi.info?.version,
  };
  for (const [name, value] of Object.entries({ schema, operations, messages, manifest })) {
    writeFileSync(join(targetDir, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
  }
  console.log(`Released contract ${version} captured in ${targetDir} (${operations.length} operations, ${messages.clientMessages.length} client and ${messages.serverMessages.length} server messages).`);
}

try {
  snapshot();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}