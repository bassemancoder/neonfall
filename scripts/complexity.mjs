import { ESLint } from 'eslint';
import { readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SOURCES = ['packages/*/src/**/*.{ts,tsx}'];
const IGNORES = ['**/*.test.ts', '**/*.test.tsx', '**/*.d.ts', '**/__tests__/**'];

function nodeName(node, source) {
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  if (ts.isGetAccessorDeclaration(node)) return `get ${node.name.getText(source)}`;
  if (ts.isSetAccessorDeclaration(node)) return `set ${node.name.getText(source)}`;
  if (node.name) return node.name.getText(source);
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertyAssignment(parent)) {
    return parent.name.getText(source);
  }
  const position = source.getLineAndCharacterOfPosition(node.getStart(source));
  return `<anonymous@${position.line + 1}:${position.character + 1}>`;
}

function declaredClass(node) {
  const member = ts.isPropertyDeclaration(node.parent) ? node.parent : node;
  return ts.isClassLike(member.parent) ? member.parent : null;
}

function compareMetrics(left, right) {
  return right.complexity - left.complexity || left.path.localeCompare(right.path) ||
    left.line - right.line || left.column - right.column;
}

export function sourceMetrics(filePath, text, messages) {
  const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const path = relative(ROOT, filePath).replaceAll('\\', '/');
  const callables = [];
  const classes = new Map();
  const visit = (node, scope = '') => {
    if (ts.isClassLike(node)) {
      const name = [scope, nodeName(node, source)].filter(Boolean).join('.');
      const position = source.getLineAndCharacterOfPosition(node.getStart(source));
      classes.set(node, {
        path, name, line: position.line + 1, column: position.character + 1,
        methods: 0, complexity: 0, maxMethodComplexity: 0,
      });
      scope = name;
    }
    if (ts.isFunctionLike(node) && node.body) {
      const declaration = ts.isPropertyAssignment(node.parent) || ts.isPropertyDeclaration(node.parent)
        ? node.parent : node;
      const start = declaration.getStart(source);
      const position = source.getLineAndCharacterOfPosition(start);
      const name = [scope, nodeName(node, source)].filter(Boolean).join('.');
      callables.push({
        start, headEnd: node.body.getStart(source), name, owner: declaredClass(node),
        lines: source.getLineAndCharacterOfPosition(node.getEnd()).line - position.line + 1,
      });
      scope = name;
    }
    ts.forEachChild(node, (child) => visit(child, scope));
  };
  visit(source);
  callables.sort((left, right) => right.start - left.start);

  const functions = [];
  let initializers = 0;
  for (const message of messages) {
    if (message.severity === 2) throw new Error(`${path}:${message.line}: ${message.message}`);
    if (message.ruleId !== 'complexity') continue;
    if (message.message.startsWith('Class ')) {
      initializers++;
      continue;
    }
    const complexity = Number(message.message.match(/has a complexity of (\d+)\./)?.[1]);
    const offset = source.getPositionOfLineAndCharacter(message.line - 1, message.column - 1);
    const callable = callables.find((candidate) => candidate.start <= offset && offset <= candidate.headEnd);
    if (!Number.isInteger(complexity) || !callable) {
      throw new Error(`Unrecognized complexity diagnostic at ${path}:${message.line}: ${message.message}`);
    }
    functions.push({ path, name: callable.name, line: message.line, column: message.column, complexity, lines: callable.lines });
    const owner = classes.get(callable.owner);
    if (owner) {
      owner.methods++;
      owner.complexity += complexity;
      owner.maxMethodComplexity = Math.max(owner.maxMethodComplexity, complexity);
    }
  }
  return { functions, classes: [...classes.values()], initializers };
}

export async function analyzeComplexity(patterns = SOURCES) {
  const engine = new ESLint({
    cwd: ROOT,
    overrideConfig: [
      { ignores: IGNORES },
      { rules: { complexity: ['warn', { max: 0, variant: 'classic' }] } },
    ],
  });
  const results = await engine.lintFiles(patterns);
  const metrics = await Promise.all(results.map(async (result) =>
    sourceMetrics(result.filePath, await readFile(result.filePath, 'utf8'), result.messages)));
  return {
    metric: 'ESLint classic cyclomatic complexity',
    files: results.length,
    excludedInitializerScopes: metrics.reduce((sum, metric) => sum + metric.initializers, 0),
    functions: metrics.flatMap((metric) => metric.functions).sort(compareMetrics),
    classes: metrics.flatMap((metric) => metric.classes).sort(compareMetrics),
  };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { top: { type: 'string', default: '10' }, json: { type: 'boolean', default: false } },
  });
  const top = Number(values.top);
  if (!Number.isInteger(top) || top < 1 || top > 1000) throw new Error('--top must be an integer from 1 to 1000');
  const report = await analyzeComplexity(positionals.length ? positionals : SOURCES);
  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`${report.metric}: ${report.files} files, ${report.functions.length} functions/methods, ${report.classes.length} classes`);
  console.log('CC counts independent paths; lines are physical source spans. Nested functions are measured separately.');
  console.table(report.functions.slice(0, top).map((entry) => ({
    CC: entry.complexity, Lines: entry.lines, Function: entry.name, Location: `${entry.path}:${entry.line}`,
  })));
  console.log('Class CC is the sum of declared callable members, including constructors/accessors/function fields, excluding nested callbacks and initializer scopes.');
  console.table(report.classes.slice(0, top).map((entry) => ({
    CC: entry.complexity, Max: entry.maxMethodComplexity, Methods: entry.methods, Class: entry.name, Location: `${entry.path}:${entry.line}`,
  })));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();