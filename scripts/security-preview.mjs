import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'vite';
import { ROOT, lockedSwaCli } from './release.mjs';
import { localShardMap } from './local.mjs';
import { writeWebSecurityConfig } from './web-security.mjs';

const webPort = Number(process.env.NEONFALL_E2E_WEB_PORT);
const serverPort = Number(process.env.NEONFALL_E2E_SERVER_PORT);
if (!process.env.NEONFALL_E2E_RUN_ID || process.env.COSMOS_ENDPOINT || process.env.GOOGLE_CLIENT_SECRET ||
  ![webPort, serverPort].every((port) => Number.isInteger(port) && port > 0 && port <= 65535) || webPort === serverPort) {
  throw new Error('The security preview requires isolated E2E ports and no production credentials.');
}
const cli = lockedSwaCli();
const artifact = mkdtempSync(join(tmpdir(), 'neonfall-security-'));
const backend = `http://localhost:${serverPort}`;
let child;
let stopping = false;
const stop = () => { stopping = true; child?.kill(); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  await build({
    root: resolve(ROOT, 'packages/web'), configFile: resolve(ROOT, 'packages/web/vite.config.ts'),
    build: { outDir: artifact, emptyOutDir: true },
    define: { 'import.meta.env.VITE_AUTH_SERVER_URL': JSON.stringify(backend) },
  });
  writeWebSecurityConfig(artifact, [backend]);
  writeFileSync(join(artifact, 'shards.json'), JSON.stringify(localShardMap(backend)));
  child = spawn(process.execPath, [cli.path, 'start', artifact, '--host', 'localhost', '--port', String(webPort), '--swa-config-location', artifact], {
    cwd: artifact, stdio: 'inherit',
    env: { ...process.env, SWA_CLI_DEBUG: 'error', SWA_CLI_DEPLOYMENT_TOKEN: '', SWA_CLI_TELEMETRY_ENABLED: 'false' },
  });
  await new Promise((done, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => {
      if (!stopping && code !== 0) reject(new Error('The security preview emulator failed.'));
      else done();
    });
  });
} finally {
  stop();
  rmSync(artifact, { recursive: true, force: true });
}