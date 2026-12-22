import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';
import { BOARD_CAPACITY, LEADERBOARD_SCOPES, RANKED_GAME_MODE_IDS, leaderboardId, leaderboardSupportsMode } from '@neonfall/core/net';

const scriptPath = fileURLToPath(new URL('./reset-scoreboard.ps1', import.meta.url));
const parseOnly = `
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:NEONFALL_RESET_SCRIPT_FILE, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) { throw ($errors.Message -join '\n') }
$values = @{}
foreach ($name in @('script:ResetBoards', 'script:ResetCosmosProgram')) {
  $assignments = @($ast.FindAll({ param($node)
    $node -is [System.Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -ceq ('$' + $name)
  }, $true))
  if ($assignments.Count -ne 1) { throw "Expected exactly one constant assignment for $name" }
  $allowed = @('ArrayExpressionAst', 'ArrayLiteralAst', 'CommandExpressionAst', 'PipelineAst', 'StatementBlockAst', 'StringConstantExpressionAst')
  $nodes = $assignments[0].Right.FindAll({ param($node) $true }, $true)
  foreach ($node in $nodes) {
    if ($node.GetType().Name -notin $allowed) { throw "Nonconstant node in $name" }
  }
  $literals = @($nodes | Where-Object { $_ -is [System.Management.Automation.Language.StringConstantExpressionAst] })
  if ($name -eq 'script:ResetBoards') {
    $values[$name] = @($literals | ForEach-Object { $_.SafeGetValue() })
  } else {
    if ($literals.Count -ne 1) { throw "Expected one string for $name" }
    $values[$name] = $literals[0].SafeGetValue()
  }
}
@{ boards = $values['script:ResetBoards']; program = $values['script:ResetCosmosProgram'] } | ConvertTo-Json -Depth 5 -Compress
`;

describe.skipIf(process.platform !== 'win32')('Windows scoreboard reset compatibility, without operational execution', () => {
  let manifest;
  let source;
  let nodes;

  beforeAll(() => {
    const parsed = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', parseOnly], {
      encoding: 'utf8', timeout: 10_000,
      env: { ...process.env, NEONFALL_RESET_SCRIPT_FILE: scriptPath },
    });
    expect(parsed.error).toBeUndefined();
    expect(parsed.status, parsed.stderr).toBe(0);
    manifest = JSON.parse(parsed.stdout);
    source = ts.createSourceFile('reset-program.mjs', manifest.program, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    nodes = [];
    const visit = (node) => {
      nodes.push(node);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }, 15_000);

  function declaration(name) {
    const matches = nodes.filter((node) =>
      ((ts.isClassDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name?.text === name) ||
      (ts.isVariableStatement(node) && node.declarationList.declarations.some((item) => item.name.getText(source) === name)),
    );
    expect(matches).toHaveLength(1);
    return matches[0].getText(source);
  }

  function assertion(conditionStart) {
    const matches = nodes.filter((node) => ts.isExpressionStatement(node) &&
      ts.isCallExpression(node.expression) && node.expression.expression.getText(source) === 'requireCondition' &&
      node.expression.arguments[0]?.getText(source).startsWith(conditionStart));
    expect(matches).toHaveLength(1);
    return matches[0].getText(source);
  }

  function evaluate(statements, context = {}) {
    return runInNewContext([
      declaration('ResetError'), declaration('requireCondition'), ...statements,
    ].join('\n'), context, { timeout: 1000 });
  }

  it('keeps the explicit sorted allowlist aligned with every ranked mode and section', () => {
    const expected = RANKED_GAME_MODE_IDS.flatMap((mode) => LEADERBOARD_SCOPES.filter((scope) => leaderboardSupportsMode(scope, mode))
      .map((scope) => leaderboardId(mode, scope))).sort();
    expect(manifest.boards).toEqual(expected);
    expect(new Set(manifest.boards).size).toBe(expected.length);
    expect(manifest.boards.some((board) => board.endsWith(':online'))).toBe(false);
    expect(manifest.boards.some((board) => board.endsWith(':onlineVersus'))).toBe(false);
    expect(manifest.boards.some((board) => board.endsWith(':versusWar'))).toBe(false);
    expect(manifest.boards.some((board) => board.startsWith('chill:'))).toBe(false);
    expect(manifest.boards.some((board) => board.endsWith(':coop'))).toBe(false);
    expect(manifest.boards.filter((board) => board.endsWith(':teamWar'))).toEqual(['architect:teamWar', 'cosmic:teamWar', 'marathon:teamWar']);
    expect(manifest.boards).toHaveLength(39);
    const guide = readFileSync(new URL('../.github/skills/sb_reset_score_board/SKILL.md', import.meta.url), 'utf8');
    for (const board of expected) expect(guide).toContain('`' + board + '`');
    expect(readFileSync(scriptPath, 'utf8')).not.toMatch(/all eight/i);
  });

  it('checks embedded JavaScript syntax without importing the SDK or running any operation', () => {
    const checked = spawnSync(process.execPath, ['--check', '--input-type=module'], {
      input: manifest.program, encoding: 'utf8', timeout: 10_000,
    });
    expect(checked.error).toBeUndefined();
    expect(checked.status, checked.stderr).toBe(0);
  });

  it('finds, stops and restarts container app writers as well as any App Service writer', () => {
    const script = readFileSync(scriptPath, 'utf8');
    const discovery = script.slice(script.indexOf('function Get-ResetWriters'), script.indexOf('function Get-ResetWriterState'));
    expect(discovery).toContain("'resource', 'list', '--resource-type', 'Microsoft.App/containerApps'");
    expect(discovery).toContain("kind = 'containerapp'");
    expect(discovery).toContain("kind = 'webapp'");
    expect(discovery).toContain('properties.runningStatus');
    const control = script.slice(script.indexOf('function Set-ResetWriterRunning'), script.indexOf('function Assert-ResetWritersQuiesced'));
    expect(control).toContain("'resource', 'invoke-action', '--action', $action");
    expect(script).toMatch(/\$script:ResetContainerAppsApi = '2025-07-01'/);
    // Every stop and restart goes through the kind-aware helpers, never a bare App Service command.
    expect(script).not.toMatch(/'webapp', '(stop|start)'/);
    expect(script.match(/Set-ResetWriterRunning \$(writer|Writer) \$(false|true)/g)).toHaveLength(2);
  });

  it('allows exactly the selected board capacity and rejects one extra row', () => {
    expect(evaluate([declaration('boardCapacity'), 'boardCapacity'])).toBe(BOARD_CAPACITY);
    for (const boards of [manifest.boards, ['blitz:versus']]) {
      const limit = boards.length * BOARD_CAPACITY;
      const statements = [declaration('boardCapacity'), declaration('maximumRows'), assertion('selectedTotal'), 'maximumRows'];
      expect(evaluate(statements, { boards, selectedTotal: limit })).toBe(limit);
      expect(() => evaluate(statements, { boards, selectedTotal: limit + 1 })).toThrow(`More than ${limit}`);
    }
  });

  it('binds confirmation to the exact board selection and stopped-writer proof', () => {
    const boards = manifest.boards;
    const target = { subscription: 'test-subscription', account: 'test-account', database: 'test-db', container: 'scores' };
    const phrase = evaluate([declaration('phrase'), 'phrase'], { boards, target });
    expect(phrase).toBe(`RESET SCOREBOARD test-subscription test-account/test-db/scores ${boards.join(',')} AND STOP LISTED SHARDS`);
    const statements = [declaration('phrase'), assertion('context.confirmation')];
    expect(() => evaluate(statements, { boards, target, context: { confirmation: phrase, quiesced: true } })).not.toThrow();
    for (const context of [
      { confirmation: phrase, quiesced: false },
      { confirmation: phrase.replace(',blitz:versus', ''), quiesced: true },
      { confirmation: '', quiesced: true },
    ]) expect(() => evaluate(statements, { boards, target, context })).toThrow('Fresh confirmation');
  });

  it('validates synthetic versus backups without discarding private replay metadata or admitting legacy rows', () => {
    const boards = manifest.boards;
    const target = { account: 'fixture', database: 'fixture', container: 'scores' };
    const counts = Object.fromEntries([...boards.map((board) => [board, 1]), ['marathon:online', 3]]);
    const backup = { version: 1, target, boards, capturedAt: '2026-09-13T00:00:00Z', counts,
      documents: boards.map((board, index) => ({ id: `fixture-${index}`, leaderboardId: board, _etag: 'fixture', replayTicks: 400 })),
    };
    const statements = [declaration('sameCounts'), declaration('validateBackup'), 'validateBackup(backup)'];
    const context = { approvedCounts: counts };
    expect(() => evaluate(statements, { boards, target, context, backup })).not.toThrow();
    const invalid = structuredClone(backup);
    invalid.documents[0].leaderboardId = 'marathon:online';
    expect(() => evaluate(statements, { boards, target, context, backup: invalid })).toThrow('Unapproved snapshot partition');
    expect(() => evaluate(statements, { boards, target, context, backup: { ...backup, boards: boards.slice(1) } }))
      .toThrow('Backup board selection mismatch');
  });
});