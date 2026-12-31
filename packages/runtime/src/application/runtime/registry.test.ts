import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { requireNodeSqlite } from '../../infrastructure/storage/sqlite.js';
import { AfkResourceRegistry, getAfkResourceRegistry, listActiveRunResources, workspaceRootForWorktree } from './registry.js';
import { AfkResourceRegistry as InfrastructureRegistry, getAfkResourceRegistry as getInfrastructureRegistry } from '../../infrastructure/runtime/resource-registry.js';

async function registryFixture() {
  const root = await mkdtemp(join(tmpdir(), 'afk-resources-'));
  return new AfkResourceRegistry({ databasePath: join(root, 'resources.sqlite') });
}

describe('AfkResourceRegistry', () => {
  it('shares the same registry implementation and singleton across layers', () => {
    expect(AfkResourceRegistry).toBe(InfrastructureRegistry);
    expect(getAfkResourceRegistry).toBe(getInfrastructureRegistry);
  });

  it('opens a legacy registry after a concurrent reader releases the WAL transition', async () => {
    const root = await mkdtemp(join(tmpdir(), 'afk-resource-registry-wal-'));
    const file = join(root, 'resources.sqlite');
    const { DatabaseSync } = requireNodeSqlite<typeof import('node:sqlite')>(createRequire(import.meta.url));
    const reader = new DatabaseSync(file);
    let released = false;
    try {
      reader.exec(`CREATE TABLE afk_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
        INSERT INTO afk_schema_migrations VALUES (1, 'legacy'); BEGIN;`);
      reader.prepare('SELECT * FROM afk_schema_migrations').get();
      const moduleUrl = new URL('../../infrastructure/runtime/resource-registry.ts', import.meta.url).href;
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
        const { AfkResourceRegistry } = await import(${JSON.stringify(moduleUrl)});
        const { createRequire } = await import('node:module');
        const { requireNodeSqlite } = await import(${JSON.stringify(new URL('../../infrastructure/storage/sqlite.ts', import.meta.url).href)});
        const { DatabaseSync } = requireNodeSqlite(createRequire(import.meta.url));
        const exec = DatabaseSync.prototype.exec;
        DatabaseSync.prototype.exec = function (sql) {
          try { return exec.call(this, sql); }
          catch (error) {
            if (sql.includes('PRAGMA journal_mode = WAL') && error.errcode === 5) process.send('wal-busy');
            throw error;
          }
        };
        new AfkResourceRegistry({ databasePath: process.argv[1] });
        process.disconnect();
      `, file], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      child.on('message', message => {
        if (!released && message === 'wal-busy') {
          reader.exec('ROLLBACK');
          released = true;
        }
      });
      const [code] = await once(child, 'close');
      expect(released).toBe(true);
      expect(code, stderr).toBe(0);
      expect(stderr).not.toContain('SQLite is an experimental feature');
      expect(reader.prepare('SELECT applied_at FROM afk_schema_migrations WHERE version = 1').get()?.applied_at).toBe('legacy');
      expect(reader.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
    } finally {
      reader.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retains registered resource metadata when reading it from storage', async () => {
    const registry = await registryFixture();
    registry.register({
      workspacePath: '/repo',
      worktreePath: '/repo/.worktrees/issue-42',
      kind: 'tmux',
      origin: 'local-sandbox',
      name: 'afk-42',
      metadata: { branch: 'feature', generation: 2, custom: { enabled: true } },
    });

    expect(registry.listActive('/repo')[0]?.metadata).toEqual({
      branch: 'feature', generation: 2, custom: { enabled: true },
    });
  });
  it('keeps resources isolated by AFK workspace and records only explicit identities', async () => {
    const registry = await registryFixture();
    registry.register({
      workspacePath: '/repo-a',
      worktreePath: '/repo-a/.worktrees/issue-42',
      runId: 'run-a',
      kind: 'tmux',
      origin: 'local-sandbox',
      name: 'afk-42',
      detail: 'interactive session',
    });
    registry.register({
      workspacePath: '/repo-b',
      worktreePath: '/repo-b/.worktrees/issue-7',
      runId: 'run-b',
      kind: 'container',
      origin: 'container-sandbox',
      engine: 'docker',
      name: 'afk-12345678',
      externalId: 'container-id',
    });

    expect(registry.listActive('/repo-a')).toEqual([
      expect.objectContaining({ name: 'afk-42', runId: 'run-a', kind: 'tmux', status: 'active' }),
    ]);
    expect(registry.listAllActive().map(resource => resource.name).sort()).toEqual(['afk-12345678', 'afk-42']);
    expect(registry.listActive('/repo-b')).toEqual([
      expect.objectContaining({ name: 'afk-12345678', engine: 'docker', externalId: 'container-id' }),
    ]);
  });

  it('upserts the same external resource and closes only the recorded worktree resources', async () => {
    const registry = await registryFixture();
    const resource = {
      workspacePath: '/repo',
      worktreePath: '/repo/.worktrees/issue-42',
      runId: 'run-42',
      kind: 'container' as const,
      origin: 'container-sandbox' as const,
      engine: 'podman' as const,
      name: 'afk-42-container',
      externalId: 'first-id',
    };
    registry.register(resource);
    registry.register({ ...resource, externalId: 'replacement-id', detail: 'recreated' });

    expect(registry.listActive('/repo')).toEqual([
      expect.objectContaining({ externalId: 'replacement-id', detail: 'recreated' }),
    ]);

    registry.closeActiveForWorktree('/repo', '/repo/.worktrees/issue-42', 'container-sandbox');
    expect(registry.listActive('/repo')).toEqual([]);
    expect(registry.listByRun('run-42')).toEqual([
      expect.objectContaining({ status: 'closed' }),
    ]);
  });

  it('derives the selected AFK workspace from its standard worktree directory', () => {
    expect(workspaceRootForWorktree('/Users/demo/project/.worktrees/issue-42')).toBe('/Users/demo/project');
    expect(workspaceRootForWorktree('/Users/demo/project')).toBe('/Users/demo/project');
  });

  it('lists only active local-sandbox tmux and container-sandbox container resources in read-only mode', async () => {
    const registry = await registryFixture();
    registry.register({
      workspacePath: '/repo',
      worktreePath: '/repo/.worktrees/issue-1',
      runId: 'run-1',
      kind: 'tmux',
      origin: 'local-sandbox',
      name: 'afk-1',
      metadata: { tmuxPaneId: '%1' },
    });
    registry.register({
      workspacePath: '/repo',
      worktreePath: '/repo/.worktrees/issue-1',
      runId: 'run-1',
      kind: 'container',
      origin: 'container-sandbox',
      engine: 'docker',
      name: 'afk-c1',
      externalId: 'abcd1234abcd1234',
    });
    registry.register({
      workspacePath: '/repo',
      worktreePath: '/repo/.worktrees/issue-1',
      runId: 'run-1',
      kind: 'isolate-service',
      origin: 'isolate',
      name: 'db',
    });
    registry.register({
      workspacePath: '/repo',
      worktreePath: '/repo/.worktrees/issue-1',
      runId: 'run-1',
      kind: 'tmux',
      origin: 'local-sandbox',
      name: 'afk-closed',
    });
    registry.markClosed({
      workspacePath: '/repo',
      worktreePath: '/repo/.worktrees/issue-1',
      kind: 'tmux',
      origin: 'local-sandbox',
      name: 'afk-closed',
    });
    registry.register({
      workspacePath: '/repo',
      worktreePath: '/repo/.worktrees/issue-2',
      runId: 'run-2',
      kind: 'tmux',
      origin: 'local-sandbox',
      name: 'afk-2',
    });

    const resources = listActiveRunResources(registry.databasePath, 'run-1');
    expect(resources).toHaveLength(2);
    expect(resources).toEqual(expect.arrayContaining([
      {
        kind: 'tmux',
        name: 'afk-1',
        worktreePath: '/repo/.worktrees/issue-1',
        metadataJson: JSON.stringify({ tmuxPaneId: '%1' }),
      },
      {
        kind: 'container',
        name: 'afk-c1',
        engine: 'docker',
        externalId: 'abcd1234abcd1234',
        worktreePath: '/repo/.worktrees/issue-1',
        metadataJson: '{}',
      },
    ]));
  });
});
