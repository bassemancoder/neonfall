import { buildVerifiedWeb, timed, verify } from './release.mjs';

try {
  const args = process.argv.slice(2);
  // Resuming is the default: an unfinished full run continues; otherwise this is a fresh full run.
  if (args.length === 0) await timed('Verification total', () => verify({ resume: true }));
  else if (args.length === 1 && args[0] === '--full') await timed('Verification total', () => verify());
  else if (args.length === 1 && args[0] === '--quick') await timed('Quick verification total', () => verify({ quick: true }));
  else if (args.length === 1 && args[0] === '--build-web') await buildVerifiedWeb();
  else throw new Error('Usage: node scripts/verify.mjs [--full | --quick | --build-web]');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}