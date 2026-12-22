import { execSync } from 'node:child_process';
import { build } from 'esbuild';

/** Stamps the bundle so a running shard can report which commit it was built from. */
function buildVersion() {
  try {
    const sha = execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
    const dirty = execSync('git status --porcelain', { encoding: 'utf8' }).trim() !== '';
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return 'dev';
  }
}

await build({
  entryPoints: { server: 'src/main.ts', verifyWorker: 'src/scores/verifyWorker.ts' },
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  outdir: 'dist',
  outExtension: { '.js': '.cjs' },
  // Substituting the env lookup keeps `tsx` in development free of any build step.
  define: {
    'process.env.NEONFALL_VERSION': JSON.stringify(buildVersion()),
    // The shard loads its replay verifier from this file beside server.cjs.
    'process.env.NEONFALL_VERIFY_WORKER': JSON.stringify('verifyWorker.cjs'),
  },
  // main.ts reaches import.meta.url only when run from source, where the worker entry is TypeScript.
  logOverride: { 'empty-import-meta': 'silent' },
});
