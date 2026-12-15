import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { buildPrdAuthorizationRecord, upsertPrdAuthorizationBlock } from '../../packages/runtime/src/domain/backlog/prd-authorization.js';
import { loadPrdProjectConfig } from '../../packages/runtime/src/domain/backlog/prd-config.js';
import { parseWorkItemId } from '../../packages/runtime/src/domain/work-item/identity.js';
import type { GlobalWorkItem } from '../../packages/runtime/src/domain/work-item/types.js';
import { runPrdLocalE2e } from '../../packages/runtime/src/application/workflows/prd-local-e2e.js';

const execute = promisify(execFile);
const directories: string[] = [];
const repositoryRoot = resolve(import.meta.dirname, '../..');

async function runGit(args: string[], cwd?: string): Promise<string> {
  const result = await execute('git', args, {
    ...(cwd ? { cwd } : {}),
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });
  return result.stdout;
}

function workItem(rawId: string, overrides: Partial<GlobalWorkItem> = {}): GlobalWorkItem {
  const parsed = parseWorkItemId(rawId);
  return {
    id: parsed.id,
    issueNumber: parsed.issueNumber,
    project: {
      platform: parsed.platform,
      projectKey: parsed.projectKey,
      name: parsed.projectKey.split('/').at(-1) ?? parsed.projectKey,
    },
    title: parsed.id,
    managed: true,
    executionEligible: overrides.kind !== 'prd',
    executionMode: overrides.kind === 'prd' ? 'hitl' : 'afk',
    dependsOn: [],
    tags: [],
    branchName: `afk/${parsed.issueNumber}`,
    providerRef: parsed.id,
    ...overrides,
  };
}

function prdDescription(): string {
  const body = [
    '# PRD: Local closed loop',
    '',
    '## Functional Requirements',
    '| ID | Requirement | Acceptance Criteria |',
    '|---|---|---|',
    '| FR-001 | Serve health | AC-001: Health endpoint responds |',
    '',
    'E2E Mode: local',
  ].join('\n');
  return upsertPrdAuthorizationBlock(body, buildPrdAuthorizationRecord({
    prdId: 'github:local/prd#1',
    description: body,
    now: new Date('2026-12-14T00:00:00.000Z'),
  }));
}

async function createBareWorktree(): Promise<{ bare: string; worktree: string }> {
  const root = await mkdtemp(join(tmpdir(), 'afk-prd-local-'));
  directories.push(root);
  const seed = join(root, 'seed');
  const bare = join(root, 'repository.git');
  const worktree = join(root, 'worktree');
  await runGit(['init', seed]);
  await runGit(['config', 'user.email', 'afk-e2e@example.invalid'], seed);
  await runGit(['config', 'user.name', 'AFK E2E'], seed);
  await writeFile(join(seed, 'package.json'), JSON.stringify({
    name: 'prd-local-closed-loop-fixture',
    private: true,
    scripts: { start: 'node server.mjs', test: 'node verify.mjs' },
  }, null, 2) + '\n');
  await writeFile(join(seed, 'package-lock.json'), '{"name":"prd-local-closed-loop-fixture","lockfileVersion":3,"requires":true,"packages":{}}\n');
  await writeFile(join(seed, 'server.mjs'), [
    "import { createServer } from 'node:http';",
    'const server = createServer((request, response) => {',
    "  response.writeHead(request.url === '/health' ? 200 : 404, { 'content-type': 'text/plain' });",
    "  response.end(request.url === '/health' ? 'ok' : 'missing');",
    '});',
    'server.listen(Number(process.env.PORT), \'127.0.0.1\');',
  ].join('\n') + '\n');
  await writeFile(join(seed, 'verify.mjs'), [
    "const response = await fetch(`http://127.0.0.1:${process.env.PORT}/health`);",
    "if (!response.ok) process.exit(1);",
    "console.log('verification passed');",
  ].join('\n') + '\n');
  await runGit(['add', '.'], seed);
  await runGit(['commit', '-m', 'fixture'], seed);
  await runGit(['clone', '--bare', seed, bare]);
  await runGit(['--git-dir', bare, 'worktree', 'add', worktree, 'HEAD']);
  return { bare, worktree: await realpath(worktree) };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

it('runs a real local PRD closed loop from CLI config generation through service health and cleanup', async () => {
  const { bare, worktree } = await createBareWorktree();
  const tsx = join(repositoryRoot, 'node_modules/.bin/tsx');
  const cli = join(repositoryRoot, 'apps/cli/src/index.ts');
  const init = await execute(tsx, [cli, 'prd', 'init', '--mode', 'local', '--json'], {
    cwd: worktree,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });
  const initResult = JSON.parse(init.stdout) as { path: string; e2eMode: string; created: boolean };

  expect(initResult).toMatchObject({
    path: join(worktree, '.afk/prd.yml'),
    e2eMode: 'local',
    created: true,
  });
  expect(await readFile(initResult.path, 'utf8')).toContain('e2eMode: local');

  const loaded = await loadPrdProjectConfig({ workspaceRoot: worktree });
  expect(loaded?.e2eMode).toBe('local');
  expect(loaded?.local?.startCommand).toEqual(['npm', 'start']);
  expect(loaded?.local?.verificationCommands).toEqual([['npm', 'test']]);

  const port = 38000 + Math.floor(Math.random() * 1000);
  const prdId = 'github:local/prd#1';
  const prd = workItem(prdId, { kind: 'prd', title: 'Local closed loop', description: prdDescription() });
  const slice = workItem('github:local/prd#2', {
    parentId: prd.id,
    state: 'integrated',
    description: [
      '## Traceability',
      '- Requirements: FR-001',
      '- Acceptance Criteria: AC-001',
    ].join('\n'),
  });
  const appliedDescriptions: string[] = [];
  const config = {
    ...loaded!.local!,
    isolate: false,
    healthUrl: `http://127.0.0.1:${port}/health`,
    healthTimeoutMs: 5000,
    env: [{ key: 'PORT', value: String(port) }],
  };

  const result = await runPrdLocalE2e(
    { prdId, config, worktreePath: worktree },
    {
      inventory: async () => ({ items: [prd, slice], diagnostics: [] }),
      applyDescription: async (_id, description) => {
        appliedDescriptions.push(description);
      },
    },
  );

  expect(result.passed).toBe(true);
  expect(result.state).toBe('awaiting_merge');
  expect(result.checks).toEqual([
    expect.objectContaining({ command: ['npm', 'test'], passed: true, exitCode: 0 }),
  ]);
  expect(result.cleanedUp).toBe(true);
  expect(appliedDescriptions.at(-1)).toContain('awaiting_merge');
  await runGit(['--git-dir', bare, 'worktree', 'list']);
});
