import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkSkillCommands,
  extractAfkCommandInvocations,
  extractCommandTree,
  extractRegisteredCommands,
  validateCommandInvocations,
} from './check-skill-commands.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const scriptPath = fileURLToPath(new URL('./check-skill-commands.mjs', import.meta.url));

test('extractRegisteredCommands parses the 7 CLI v2 top-level commands and __complete from command-registry.ts', () => {
  const registrySource = readFileSync(join(repoRoot, 'apps/cli/src/command-registry.ts'), 'utf8');
  const commands = extractRegisteredCommands(registrySource);

  assert.deepEqual(
    [...commands].sort(),
    ['__complete', 'backlog', 'dev', 'learn', 'observe', 'prd', 'run', 'system'],
  );

  for (const removed of [
    'board', 'loop', 'schedule', 'execute', 'reconcile', 'qa', 'env',
    'log', 'retro', 'experience', 'doctor', 'plugin', 'host', 'kanban',
    'update', 'completion', 'signal', 'tmux', 'isolate', 'debug', 'graph',
  ]) {
    assert.equal(commands.has(removed), false, `expected removed command '${removed}' to be absent`);
  }

  const synthetic = extractRegisteredCommands(`
    export const COMMANDS = [
      { names: ['alpha', 'alias-a'] },
      { names: ["beta"] },
    ] as const;
  `);
  assert.deepEqual([...synthetic].sort(), ['alias-a', 'alpha', 'beta']);

  assert.throws(() => extractRegisteredCommands('export const OTHER = [];'), /COMMANDS/);
});

test('extractCommandTree resolves nested v2 subcommands and validates valid vs removed invocations', () => {
  const tree = extractCommandTree(repoRoot);
  assert.deepEqual(
    [...tree.keys()].sort(),
    ['__complete', 'backlog', 'dev', 'learn', 'observe', 'prd', 'run', 'system'],
  );

  const subNames = (...path) => {
    let node = tree.get(path[0]);
    for (const seg of path.slice(1)) node = node?.subcommands.get(seg);
    return [...(node?.subcommands.keys() ?? [])].sort();
  };

  assert.deepEqual(subNames('prd'), ['authorize', 'check', 'close', 'converge', 'env', 'run', 'status', 'verify']);
  assert.deepEqual(subNames('prd', 'env'), ['lease', 'release', 'status']);
  assert.deepEqual(subNames('run'), ['item', 'loop', 'qa', 'reconcile', 'schedule']);
  assert.deepEqual(subNames('run', 'loop'), ['start', 'status', 'stop']);
  assert.deepEqual(subNames('backlog'), ['children', 'create', 'list', 'retry', 'set', 'show', 'sync', 'triage']);
  assert.deepEqual(subNames('backlog', 'sync'), ['adopt', 'associate', 'init', 'manifest', 'merge', 'reconcile']);
  assert.deepEqual(subNames('observe'), ['execution', 'executions', 'explain', 'replay', 'runs', 'timeline', 'verify']);
  assert.deepEqual(subNames('learn'), ['experience', 'retro']);
  assert.deepEqual(subNames('learn', 'retro'), ['run', 'show']);
  assert.deepEqual(subNames('learn', 'experience', 'worker'), ['once', 'watch']);
  assert.deepEqual(subNames('learn', 'experience', 'knowledge'), ['prepare', 'publish', 'reconcile']);
  assert.deepEqual(subNames('system'), ['completion', 'doctor', 'host', 'kanban', 'plugin', 'update']);
  assert.deepEqual(subNames('system', 'plugin', 'auth'), ['login', 'logout', 'status']);
  assert.deepEqual(subNames('dev'), ['debug', 'graph', 'isolate', 'signal', 'tmux']);
  assert.deepEqual(subNames('dev', 'debug'), ['hypothesize', 'investigate', 'propose', 'reproduce', 'reset', 'status', 'verify']);

  const markdown = [
    'Valid v2 commands:',
    '- `afk prd check --id <prd>`',
    '- `afk prd env status --env staging`',
    '- `afk run --backlog-id <id>`',
    '- `afk run item --work-item-id <id>`',
    '- `afk run schedule --parent <prd>`',
    '- `afk run loop --daemon`',
    '- `afk run loop start --poll-interval 5`',
    '- `afk run qa --backlog-id <id>`',
    '- `afk run reconcile --work-item-id <id> --execution-id <eid>`',
    '- `afk backlog list --global`',
    '- `afk backlog set --id <prd> --role prd --description-file PRD.md`',
    '- `afk backlog sync manifest plan.yaml --dry-run`',
    '- `afk backlog retry --id <id> --interrupt --reason manual`',
    '- `afk observe run-123`',
    '- `afk observe timeline run-123`',
    '- `afk learn retro run --run-id r1 --workspace .`',
    '- `afk learn experience worker once --scope github:org/repo --request <key>`',
    '- `afk system doctor --all`',
    '- `afk system plugin auth login google --client client.json`',
    '- `afk dev debug`',
    '- `afk dev debug reproduce "npm test"`',
    '',
    'Invalid v1 or unknown commands:',
    '- `afk schedule --parent <prd>`',
    '- `afk debug`',
    '- `afk backlog apply-manifest plan.yaml`',
    '- `afk backlog revise --id <prd>`',
    '- `afk backlog role --id <prd> --kind prd`',
    '- `afk backlog inventory`',
    '- `afk backlog sync unknown-sync`',
    '- `afk prd env unknown-env`',
    '- `afk run unknown-run`',
    '- `afk run loop unknown-loop`',
    '- `afk dev debug unknown-debug`',
    '- `afk learn experience worker unknown-worker`',
  ].join('\n');

  const invocations = extractAfkCommandInvocations(markdown, 'skills/test/SKILL.md');
  const violations = validateCommandInvocations(invocations, tree);

  assert.deepEqual(
    violations.map(item => item.command),
    [
      'schedule',
      'debug',
      'backlog apply-manifest',
      'backlog revise',
      'backlog role',
      'backlog inventory',
      'backlog sync unknown-sync',
      'prd env unknown-env',
      'run unknown-run',
      'run loop unknown-loop',
      'dev debug unknown-debug',
      'learn experience worker unknown-worker',
    ],
  );
  assert.match(violations[2].message, /Unknown subcommand 'afk backlog apply-manifest'/);
});

test('extractAfkCommandInvocations and validateCommandInvocations catch unknown commands in inline code and fenced blocks', () => {
  const markdown = [
    '---',
    'name: demo-skill',
    'description: Uses ```mermaid and `afk` words in metadata.',
    '---',
    '',
    'Run `afk bogus --flag` or `afk run --backlog-id <id>`.',
    '',
    '```bash',
    '# afk commented-out should be ignored',
    '$ afk missing-in-bash --json',
    'pnpm exec afk another-unknown && afk prd check --id github:org/repo#1',
    '```',
    '',
    '~~~',
    'OUT=$(afk subshell-unknown)',
    '~~~',
  ].join('\n');

  const invocations = extractAfkCommandInvocations(markdown, 'skills/demo/SKILL.md');
  assert.deepEqual(
    invocations.map(item => ({ line: item.line, command: item.command, source: item.source })),
    [
      { line: 6, command: 'bogus', source: 'inline' },
      { line: 6, command: 'run', source: 'inline' },
      { line: 10, command: 'missing-in-bash', source: 'fenced' },
      { line: 11, command: 'another-unknown', source: 'fenced' },
      { line: 11, command: 'prd', source: 'fenced' },
      { line: 15, command: 'subshell-unknown', source: 'fenced' },
    ],
  );

  const registered = new Set(['run', 'prd']);
  const violations = validateCommandInvocations(invocations, registered);
  assert.deepEqual(
    violations.map(item => ({ filePath: item.filePath, line: item.line, command: item.command })),
    [
      { filePath: 'skills/demo/SKILL.md', line: 6, command: 'bogus' },
      { filePath: 'skills/demo/SKILL.md', line: 10, command: 'missing-in-bash' },
      { filePath: 'skills/demo/SKILL.md', line: 11, command: 'another-unknown' },
      { filePath: 'skills/demo/SKILL.md', line: 15, command: 'subshell-unknown' },
    ],
  );
  assert.match(violations[0].message, /Unknown command 'afk bogus'/);
});

test('ignores placeholders, top-level flags, hyphenated words, paths, and non-command prose', () => {
  const markdown = [
    'Use `afk <cmd>`, `afk <subcommand> --help`, `afk [command]`, `afk ...`, `afk --help`, `afk --version`, `afk -h`, `afk -V`.',
    'Prose tokens: `afk-cli`, `afk-scheduler`, `afk/`, `afk/issue-123`, `/afk:wiki`, `.afk-signal.json`, `afk`.',
    'Flag value or key-value: `playwright-cli -s=afk attach --cdp=http://127.0.0.1:9222`, `executionMode: afk`.',
    'Valid nested afk value: `afk backlog list --state ready --mode afk`.',
    '',
    '```yaml',
    'executionMode: afk | hitl',
    'command: afk yaml-not-shell',
    '```',
    '',
    '```bash',
    'echo "afk quoted-text"',
    'afk <command> --help',
    '```',
  ].join('\n');

  const invocations = extractAfkCommandInvocations(markdown, 'skills/clean/SKILL.md');
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0].command, 'backlog');
  assert.deepEqual(invocations[0].args, ['list', '--state', 'ready', '--mode', 'afk']);
  assert.deepEqual(validateCommandInvocations(invocations, new Set(['backlog'])), []);
});

test('catches invalid command combinations such as afk run loop --max-concurrent while allowing afk run schedule --max-concurrent', () => {
  const markdown = [
    'Inline invalid: `afk run loop --max-concurrent`.',
    'Inline equals: `afk run loop --max-concurrent=4`.',
    'Inline subcommand: `afk run loop start --poll-interval 5 --max-concurrent 2`.',
    'Inline removed agent flag: `afk run loop --agent codex`.',
    'Valid negative guidance: Do not pass `--max-concurrent` to `afk run loop` (separate tokens).',
    'Valid loop usage: `afk run loop --daemon` and `afk run loop status`.',
    'Valid schedule usage: `afk run schedule --parent github:org/repo#1 --max-concurrent 4`.',
    '',
    '```bash',
    'afk run loop \\',
    '  --poll-interval 5 \\',
    '  --max-concurrent 2',
    '```',
  ].join('\n');

  const invocations = extractAfkCommandInvocations(markdown, 'skills/afk-implement/SKILL.md');
  const violations = validateCommandInvocations(invocations, new Set(['run']));

  assert.deepEqual(
    violations.map(item => ({ line: item.line, command: item.command })),
    [
      { line: 1, command: 'run loop' },
      { line: 2, command: 'run loop' },
      { line: 3, command: 'run loop' },
      { line: 4, command: 'run loop' },
      { line: 10, command: 'run loop' },
    ],
  );
  assert.match(violations[0].message, /--max-concurrent/);
  assert.match(violations[3].message, /--agent/);
});

test('CLI reports violations with file path and line number, exits 1 on failure, and exits 0 on clean repo', t => {
  const dir = mkdtempSync(join(tmpdir(), 'afk-check-skill-cmds-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, 'apps/cli/src'), { recursive: true });
  mkdirSync(join(dir, 'skills/sample'), { recursive: true });
  mkdirSync(join(dir, 'docs/guides'), { recursive: true });

  writeFileSync(
    join(dir, 'apps/cli/src/command-registry.ts'),
    "export const COMMANDS = [{ names: ['prd', 'run', 'backlog'] }];\n",
  );
  writeFileSync(join(dir, 'docs/guides/skills.md'), 'Use `afk run --backlog-id 1`.\n');
  writeFileSync(join(dir, 'docs/guides/skills.zh.md'), '使用 `afk run schedule --parent org/repo#1 --max-concurrent 2`。\n');
  writeFileSync(join(dir, 'skills/sample/SKILL.md'), 'Valid `afk run loop --daemon`.\n');

  const okOut = execFileSync(process.execPath, [scriptPath, dir], { encoding: 'utf8' });
  assert.match(okOut, /checked 3 files \(3 invocations\), 0 invalid/);

  writeFileSync(join(dir, 'skills/sample/SKILL.md'), 'Line 1\nBroken `afk run loop --max-concurrent 2`\n');
  const failRun = spawnSync(process.execPath, [scriptPath, dir], { encoding: 'utf8' });
  assert.equal(failRun.status, 1);
  assert.match(failRun.stderr, /skills\/sample\/SKILL\.md:2/);
  assert.match(failRun.stderr, /--max-concurrent/);

  mkdirSync(join(dir, 'skills/sample/references'), { recursive: true });
  writeFileSync(join(dir, 'skills/sample/SKILL.md'), 'Valid `afk run loop --daemon`.\n');
  writeFileSync(join(dir, 'skills/sample/references/ref.md'), 'Broken `afk unknown-ref`\n');
  const refFail = spawnSync(process.execPath, [scriptPath, dir], { encoding: 'utf8' });
  assert.equal(refFail.status, 1);
  assert.match(refFail.stderr, /skills\/sample\/references\/ref\.md:1/);

  rmSync(join(dir, 'skills/sample/SKILL.md'));
  assert.throws(() => checkSkillCommands(dir), /Found 0 skills\/\*\/SKILL\.md/);
});
