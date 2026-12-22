import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { PLAYWRIGHT_CLI } from './e2e.mjs';
import { ROOT } from './release.mjs';

const config = resolve(ROOT, 'playwright.handover.config.ts');
const child = spawn(process.execPath, [
  PLAYWRIGHT_CLI,
  'test',
  '--config', config,
  'e2e/handover.spec.ts',
  '--project=handover',
  ...process.argv.slice(2),
], { cwd: ROOT, env: process.env, stdio: 'inherit' });

let interrupted = false;
const forwardSignal = (signal) => {
  interrupted = true;
  if (child.exitCode === null && child.signalCode === null) child.kill(signal);
};
process.on('SIGINT', forwardSignal);
process.on('SIGTERM', forwardSignal);

try {
  const result = await new Promise((resolveResult, rejectResult) => {
    child.once('error', rejectResult);
    child.once('close', (code, signal) => resolveResult({ code, signal }));
  });
  process.exitCode = interrupted || result.signal ? 1 : result.code ?? 1;
} finally {
  process.off('SIGINT', forwardSignal);
  process.off('SIGTERM', forwardSignal);
}
