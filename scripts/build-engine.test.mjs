import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildEngine, completeSpecifiers } from './build-engine.mjs';

const TSC = join(import.meta.dirname, '../node_modules/typescript-native/bin/tsc');
const README = join(import.meta.dirname, '../packages/core/README.md');

describe('neonfall-engine package', () => {
  let project;
  let library;
  const node = (...args) => execFileSync(process.execPath, args, { cwd: project, encoding: 'utf8' });

  beforeAll(() => {
    project = mkdtempSync(join(tmpdir(), 'neonfall-engine-'));
    library = join(project, 'node_modules/neonfall-engine');
    buildEngine(library);
    writeFileSync(join(project, 'package.json'), '{ "type": "module" }');
  });
  afterAll(() => rmSync(project, { recursive: true, force: true }));

  it('type-checks and runs every README example in an outside project', () => {
    const examples = [...readFileSync(README, 'utf8').matchAll(/```ts\r?\n([\s\S]*?)```/g)].map(([, code]) => code);
    examples.forEach((code, index) => writeFileSync(join(project, `example-${index}.ts`), code));
    writeFileSync(join(project, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        module: 'nodenext', target: 'es2022', lib: ['es2022', 'dom'], types: [], strict: true, noEmit: true, skipLibCheck: false,
      },
      include: ['*.ts'],
    }));
    node(TSC, '-p', '.');

    const output = examples.map((_, index) => node(`example-${index}.ts`));
    expect(output).toEqual([
      expect.stringMatching(/^b1: [1-9]\d* lines, [1-9]\d* points\nb2: [1-9]\d* lines, [1-9]\d* points\n$/),
      'replay matches: true\n',
      expect.stringMatching(/^pieces placed: [1-9]\d+\n$/),
    ]);
  });

  it('loads every module by its published path', () => {
    const { exports } = JSON.parse(readFileSync(join(library, 'package.json'), 'utf8'));
    const entries = Object.keys(exports).filter((subpath) => !subpath.includes('*')).map((subpath) => subpath.slice(1));
    expect(entries.sort()).toEqual(['', '/bot', '/engine/modes', '/game', '/host']);
    const modules = readdirSync(join(library, 'dist'), { recursive: true })
      .filter((file) => file.endsWith('.js') && file !== 'index.js')
      .map((file) => `/${file.replaceAll('\\', '/').slice(0, -3)}`);
    expect(modules).toEqual(expect.arrayContaining(['/bot/tactics', '/engine/reducer', '/engine/tactics']));
    const imports = [...entries, ...modules].map((path) => `await import('neonfall-engine${path}');`);
    writeFileSync(join(project, 'load.js'), imports.join('\n'));
    node('load.js');
  });

  it('refuses an import from outside the package', () => {
    const file = join(project, 'outside.js');
    writeFileSync(file, "import { deflateSync } from 'fflate';\nexport { deflateSync };\n");
    expect(() => completeSpecifiers(file)).toThrow('"fflate", which is not part of the engine package');
  });
});
