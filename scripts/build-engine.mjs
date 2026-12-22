// Builds the standalone `neonfall-engine` library: core's engine, game, bot and host layers as plain
// JavaScript with type definitions. Run with: npm run build:engine
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CORE = join(ROOT, 'packages/core');
/** Core's `net` layer stays out: it needs the private contract package and third-party modules. */
const LAYERS = ['bot', 'engine', 'game', 'host'];
/** Only these three have an index; engine modules are imported by path, as inside this repository. */
const ENTRY_LAYERS = ['bot', 'game', 'host'];

/**
 * The sources omit file extensions, which bundlers accept but Node and other projects' compilers
 * refuse, so every import names its file. Anything outside the package is an error.
 */
export function completeSpecifiers(file) {
  const extension = file.endsWith('.d.ts') ? '.d.ts' : '.js';
  let text = readFileSync(file, 'utf8');
  for (const { fileName, pos } of ts.preProcessFile(text, true, true).importedFiles.reverse()) {
    const target = join(dirname(file), fileName);
    let complete;
    if (fileName.startsWith('.') && existsSync(`${target}${extension}`)) complete = `${fileName}.js`;
    else if (fileName.startsWith('.') && existsSync(join(target, `index${extension}`))) complete = `${fileName}/index.js`;
    else throw new Error(`${file} imports "${fileName}", which is not part of the engine package`);
    const start = text.indexOf(fileName, pos);
    text = text.slice(0, start) + complete + text.slice(start + fileName.length);
  }
  writeFileSync(file, text);
}

/** Core's own subpaths, so an import differs from this repository's only in the package name. */
function packageExports(coreExports) {
  const target = (path) => ({ types: `./dist/${path}.d.ts`, default: `./dist/${path}.js` });
  const subpaths = Object.entries(coreExports)
    .filter(([subpath]) => LAYERS.includes(subpath.split('/')[1]))
    .map(([subpath, source]) => [subpath, target(source.replace(/^\.\/src\//, '').replace(/\.ts$/, ''))]);
  return { '.': target('index'), ...Object.fromEntries(subpaths) };
}

export function buildEngine(outDir) {
  const dist = join(outDir, 'dist');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });
  execFileSync(process.execPath, [
    join(ROOT, 'node_modules/typescript-native/bin/tsc'), '-p', join(CORE, 'tsconfig.engine.json'), '--outDir', dist,
  ], { stdio: 'inherit' });

  // The compiler follows imports, so a layer that starts using `net` would show up here.
  const emitted = readdirSync(dist).sort();
  if (emitted.join() !== LAYERS.join()) {
    throw new Error(`The engine package may only contain ${LAYERS.join(', ')}; the build produced ${emitted.join(', ')}`);
  }
  const index = ENTRY_LAYERS.map((layer) => `export * from './${layer}';\n`).join('');
  writeFileSync(join(dist, 'index.js'), index);
  writeFileSync(join(dist, 'index.d.ts'), index);
  for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) completeSpecifiers(join(entry.parentPath, entry.name));
  }

  const { version, license } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const core = JSON.parse(readFileSync(join(CORE, 'package.json'), 'utf8'));
  writeFileSync(join(outDir, 'package.json'), `${JSON.stringify({
    name: 'neonfall-engine',
    version,
    description: 'Deterministic falling-block game engine with game modes, multiplayer rules, replays and CPU players.',
    keywords: ['falling-block', 'game-engine', 'deterministic', 'bot', 'ai', 'replay'],
    license,
    repository: { type: 'git', url: 'git+https://github.com/bassemancoder/neonfall.git', directory: 'packages/core' },
    type: 'module',
    exports: packageExports(core.exports),
  }, null, 2)}\n`);
  cpSync(join(CORE, 'README.md'), join(outDir, 'README.md'));
  cpSync(join(ROOT, 'LICENSE'), join(outDir, 'LICENSE'));
  return { version };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  rmSync(join(CORE, 'dist'), { recursive: true, force: true });
  const outDir = join(CORE, 'dist/neonfall-engine');
  const { version } = buildEngine(outDir);
  console.log(`Built neonfall-engine ${version} in ${relative(ROOT, outDir)}`);
}
