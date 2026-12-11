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
  extractRegisteredCommands,
  validateCommandInvocations,
} from './check-skill-commands.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const scriptPath = fileURLToPath(new URL('./check-skill-commands.mjs', import.meta.url));

test('extractRegisteredCommands parses top-level commands and aliases from command-registry.ts', () => {
  const registrySource = readFileSync(join(repoRoot, 'apps/cli/src/command-registry.ts'), 'utf8');
  const commands = extractRegisteredCommands(registrySource);

  for (const expected of ['run', 'loop', 'schedule', 'backlog', 'execute', 'reconcile', 'observe', 'log', 'completion', '__complete', 'update']) {
    assert.ok(commands.has(expected), `expected '${expected}' in registered commands`);
  }
  assert.equal(commands.has('board'), false);

  const synthetic = extractRegisteredCommands(`
    export const COMMANDS = [
      { names: ['alpha', 'alias-a'] },
      { names: ["beta"] },
    ] as const;
  `);
  assert.deepEqual([...synthetic].sort(), ['alias-a', 'alpha', 'beta']);

  assert.throws(() => extractRegisteredCommands('export const OTHER = [];'), /COMMANDS/);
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
    'pnpm exec afk another-unknown && afk reconcile',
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
      { line: 11, command: 'reconcile', source: 'fenced' },
      { line: 15, command: 'subshell-unknown', source: 'fenced' },
    ],
  );

  const registered = new Set(['run', 'reconcile']);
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

test('catches invalid legacy command combinations such as afk loop --max-concurrent while allowing afk schedule --max-concurrent', () => {
  const markdown = [
    'Inline invalid: `afk loop --max-concurrent`.',
    'Inline equals: `afk loop --max-concurrent=4`.',
    'Inline subcommand: `afk loop start --poll-interval 5 --max-concurrent 2`.',
    'Inline removed agent flag: `afk loop --agent codex`.',
    'Valid negative guidance: Do not pass `--max-concurrent` to `afk loop` (separate tokens).',
    'Valid loop usage: `afk loop --daemon` and `afk loop status`.',
    'Valid schedule usage: `afk schedule --parent github:org/repo#1 --max-concurrent 4`.',
    '',
    '```bash',
    'afk loop \\',
    '  --poll-interval 5 \\',
    '  --max-concurrent 2',
    '```',
  ].join('\n');

  const invocations = extractAfkCommandInvocations(markdown, 'skills/afk-scheduler/SKILL.md');
  const violations = validateCommandInvocations(invocations, new Set(['loop', 'schedule']));

  assert.deepEqual(
    violations.map(item => ({ line: item.line, command: item.command })),
    [
      { line: 1, command: 'loop' },
      { line: 2, command: 'loop' },
      { line: 3, command: 'loop' },
      { line: 4, command: 'loop' },
      { line: 10, command: 'loop' },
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
    "export const COMMANDS = [{ names: ['run', 'loop', 'schedule'] }];\n",
  );
  writeFileSync(join(dir, 'docs/guides/skills.md'), 'Use `afk run --backlog-id 1`.\n');
  writeFileSync(join(dir, 'docs/guides/skills.zh.md'), '使用 `afk schedule --parent org/repo#1 --max-concurrent 2`。\n');
  writeFileSync(join(dir, 'skills/sample/SKILL.md'), 'Valid `afk loop --daemon`.\n');

  const okOut = execFileSync(process.execPath, [scriptPath, dir], { encoding: 'utf8' });
  assert.match(okOut, /checked 3 files \(3 invocations\), 0 invalid/);

  writeFileSync(join(dir, 'skills/sample/SKILL.md'), 'Line 1\nBroken `afk loop --max-concurrent 2`\n');
  const failRun = spawnSync(process.execPath, [scriptPath, dir], { encoding: 'utf8' });
  assert.equal(failRun.status, 1);
  assert.match(failRun.stderr, /skills\/sample\/SKILL\.md:2/);
  assert.match(failRun.stderr, /--max-concurrent/);

  rmSync(join(dir, 'skills/sample/SKILL.md'));
  assert.throws(() => checkSkillCommands(dir), /Found 0 skills\/\*\/SKILL\.md/);
});
