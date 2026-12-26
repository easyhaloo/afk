import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { InventoryItem, InventoryScope, InventorySnapshot } from '@afk/application';
import { SqliteInventoryStore } from './inventory.js';
import { INVENTORY_SCHEMA } from './inventory-schema.js';
import { openSqlite } from './sqlite.js';

/**
 * The mirror as it looked before the role existed.
 *
 * The migration has to bring an existing mirror forward in place, so the test
 * needs a real version 1 database to migrate rather than a fresh one.
 */
const LEGACY_SCHEMA = INVENTORY_SCHEMA
  .replace(', kind TEXT,', ',')
  .replace('CREATE INDEX idx_items_kind ON work_items(kind);', '')
  .replace("role TEXT, platform TEXT, provider_plugin_id TEXT NOT NULL DEFAULT '', connector_id TEXT NOT NULL DEFAULT '', project_key TEXT", "role TEXT, platform TEXT, project_key TEXT");

const roots: string[] = [];
const stores: SqliteInventoryStore[] = [];
const scope: InventoryScope = { platform: 'github', host: 'github.com', kind: 'catalog' };
const project = { platform: 'github' as const, projectKey: 'acme/api', name: 'API', defaultBranch: 'main' };
function open(root = mkdtempSync(join(tmpdir(), 'afk-inventory-')), namespaceKey = 'a'.repeat(64)) {
  if (!roots.includes(root)) roots.push(root);
  const store = new SqliteInventoryStore({ root, namespaceKey });
  stores.push(store);
  return store;
}
function item(number = 1, overrides: Partial<InventoryItem> = {}): InventoryItem {
  return { id: `github:acme/api#${number}`, issueNumber: number, project, title: `仓库任务 ${number}`, managed: true,
    executionEligible: true, state: 'ready', executionMode: 'afk', dependsOn: [], tags: [], branchName: `feature/${number}`,
    providerRef: `github:acme/api#${number}`, ...overrides };
}
function snapshot(items: InventoryItem[], complete = true): InventorySnapshot {
  return { items, projects: [project], diagnostics: [], complete };
}
async function publish(store: SqliteInventoryStore, items: InventoryItem[], complete = true) {
  return store.publish(await store.begin({ ...scope, providerPluginId: items[0]?.project.providerPluginId, connectorId: items[0]?.project.connectorId }), {
    ...snapshot(items, complete),
    projects: items.map(item => item.project),
  });
}

/** The mirror as it looked before geelib: the platform CHECKs exclude it. */
const V2_SCHEMA = INVENTORY_SCHEMA
  .replaceAll("'github','gitlab','geelib'", "'github','gitlab'")
  .replace("role TEXT, platform TEXT, provider_plugin_id TEXT NOT NULL DEFAULT '', connector_id TEXT NOT NULL DEFAULT '', project_key TEXT", "role TEXT, platform TEXT, project_key TEXT");

describe('inventory geelib platform', () => {
  it('publishes a geelib mirror alongside the git platforms', async () => {
    const store = open();
    const geelibProject = { platform: 'geelib' as const, projectKey: '1843', name: '通用需求管理' };
    const geelibItem: InventoryItem = {
      ...item(1, { id: 'geelib:1843#322370', issueNumber: 322370, project: geelibProject, providerRef: 'geelib:1843#322370' }),
      branchName: 'afk/geelib-322370',
    };

    const ok = await store.publish(
      await store.begin({ platform: 'geelib', host: 'geelib.qihoo.net', kind: 'catalog' }),
      { items: [geelibItem], projects: [geelibProject], diagnostics: [], complete: true },
    );

    expect(ok).toBe(true);
    expect(await store.get('geelib:1843#322370')).toMatchObject({ id: 'geelib:1843#322370', title: '仓库任务 1' });
  });

  it('migrates a version-2 mirror in place, keeping its rows and accepting geelib', async () => {
    const root = mkdtempSync(join(tmpdir(), 'afk-inventory-migrate-'));
    roots.push(root);
    const databasePath = join(root, 'mirror.sqlite');
    const legacy = openSqlite({ file: databasePath, schema: V2_SCHEMA });
    legacy.prepare("INSERT INTO inventory_meta (singleton, namespace_key, namespace_kind, created_at_ms) VALUES (1, ?, 'authenticated', 1)").run('a'.repeat(64));
    legacy.prepare("INSERT INTO sync_scopes (id, platform, host_key, scope_kind, project_key) VALUES (1, 'github', 'github.com', 'issues', 'acme/api')").run();
    legacy.prepare("INSERT INTO repositories (id, platform, project_key, host_key, name, catalog_scope_id, observed_at_ms) VALUES (1, 'github', 'acme/api', 'github.com', 'API', 1, 1)").run();
    legacy.exec('PRAGMA user_version = 2');
    legacy.close();

    const store = new SqliteInventoryStore({ root, namespaceKey: 'a'.repeat(64), databasePath });
    await publish(store, [item()]);

    expect(await store.get('github:acme/api#1')).toMatchObject({ id: 'github:acme/api#1' });
    const geelibProject = { platform: 'geelib' as const, projectKey: '1843', name: '通用需求管理' };
    const ok = await store.publish(
      await store.begin({ platform: 'geelib', host: 'geelib.qihoo.net', kind: 'catalog' }),
      { items: [{ ...item(9, { id: 'geelib:1843#9', issueNumber: 9, project: geelibProject, providerRef: 'geelib:1843#9' }) }], projects: [geelibProject], diagnostics: [], complete: true },
    );
    expect(ok).toBe(true);
    expect(await store.get('geelib:1843#9')).toMatchObject({ id: 'geelib:1843#9' });
  });
});
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('normalized inventory', () => {
  it('round trips every relationship and optional array with original identities', async () => {
    const store = open();
    const full = item(1, {
      description: 'description', parentId: 'github:acme/other#99', dependsOn: ['github:acme/other#98'], tags: ['第二', 'first', '第二'],
      sources: [{ id: 'original-source', type: 'external', title: '来源', reference: 'external', role: 'request' }],
      repositories: [{ ...project, id: 'original-association', checkoutPath: 'api', baseBranch: 'develop', role: 'primary' }],
      executionPlan: [{ id: 'original-step', title: 'step', detail: 'detail', status: 'pending' }],
      runs: [{ id: 'original-run', status: 'completed', startedAt: '2026-10-22T00:00:00.000Z', completedAt: '2026-10-22T01:00:00.000Z',
        workflow: 'default', workingBranch: 'feature/1', repositories: [{ platform: 'github', projectKey: 'acme/api', name: 'API', checkoutPath: 'api', baseBranch: 'main' }], workspacePath: '/workspace', pid: 123 }],
      owner: 'operator', priority: 'P1', updatedAt: '2026-10-22T00:00:00.000Z',
    });
    await publish(store, [full, item(2, { sources: [], repositories: [], executionPlan: [], runs: [] }), item(3)]);
    expect(await store.get(full.id)).toEqual(full);
    expect(await open(roots[0]).get(full.id)).toEqual(full);
    expect(await store.get('github:acme/api#2')).toEqual(item(2, { sources: [], repositories: [], executionPlan: [], runs: [] }));
    expect(await store.get('github:acme/api#3')).toEqual(item(3));
    expect(await store.titles([full.id, 'github:acme/missing#9'])).toEqual([{ id: full.id, title: full.title }, { id: 'github:acme/missing#9' }]);
  });

  it('filters in SQL and treats Chinese, short text and FTS punctuation literally', async () => {
    const store = open();
    await publish(store, [item(1, { title: '中文搜索 "P0":_100%', tags: ['bug'] }), item(2, { state: 'done', executionEligible: false }),
      item(3, { sources: [{ id: 'gl', type: 'gitlab_issue', title: '外部', reference: 'gl', platform: 'gitlab' }] }), item(4, { sources: [] })]);
    for (const text of ['中文搜', '"P0"', ':_100%', '中文']) {
      expect((await store.query({ text })).items.map(entry => entry.id), text).toEqual(['github:acme/api#1']);
    }
    expect((await store.query({ state: 'done' })).items.map(entry => entry.id)).toEqual(['github:acme/api#2']);
    expect((await store.query({ tag: 'bug', platform: 'github' })).items.map(entry => entry.id)).toEqual(['github:acme/api#1']);
    expect((await store.query({ platform: 'gitlab' })).items.map(entry => entry.id)).toEqual(['github:acme/api#3']);
    expect((await store.query({ platform: 'github' })).items.map(entry => entry.id)).toEqual(['github:acme/api#1', 'github:acme/api#2']);
    expect((await store.repositories({ text: 'acme' })).items).toEqual([project]);
  });

  it('uses stable bounded cursors and rejects changed revisions or filters', async () => {
    const store = open();
    await publish(store, [item(1), item(2), item(3)]);
    const first = await store.query({ limit: 2 });
    expect(first.items.map(entry => entry.id)).toEqual(['github:acme/api#1', 'github:acme/api#2']);
    expect((await store.query({ limit: 2, cursor: first.nextCursor })).items.map(entry => entry.id)).toEqual(['github:acme/api#3']);
    await expect(store.query({ state: 'done', cursor: first.nextCursor })).rejects.toThrow(/cursor/i);
    await publish(store, [item(1), item(2), item(3), item(4)]);
    await expect(store.query({ cursor: first.nextCursor })).rejects.toThrow(/CURSOR_EXPIRED/);
    await expect(store.query({ limit: 201 })).rejects.toThrow(/limit/i);
    await expect(store.query({ cursor: 'invalid' })).rejects.toThrow(/cursor/i);
  });

  it('preserves old rows on partial/failure, hides only complete scope absences and discards stale attempts', async () => {
    const store = open();
    await publish(store, [item(1), item(2)]);
    await publish(store, [item(1, { title: 'partial' })], false);
    expect((await store.query()).items).toHaveLength(2);
    expect((await store.query()).complete).toBe(false);
    const old = await store.begin(scope);
    const current = await store.begin(scope);
    expect(await store.publish(old, snapshot([]))).toBe(false);
    expect(await store.fail(old, { platform: 'github', code: 'old', message: 'old', retryable: true })).toBe(false);
    expect(await store.publish(current, snapshot([item(2)]))).toBe(true);
    expect((await store.query()).items.map(entry => entry.id)).toEqual(['github:acme/api#2']);
    expect(await store.get('github:acme/api#1')).toBeDefined();
    await store.fail(await store.begin(scope), { platform: 'github', code: 'offline', message: 'offline', retryable: true });
    expect((await store.query()).items).toHaveLength(1);
    expect((await store.query()).diagnostics[0].code).toBe('offline');
  });

  it('answers which items belong to one parent', async () => {
    const store = open();
    await publish(store, [
      item(1, { parentId: 'github:acme/prd#7' }),
      item(2, { parentId: 'github:acme/prd#7' }),
      item(3, { parentId: 'github:acme/prd#8' }),
      item(4),
    ]);

    const children = await store.query({ parentId: 'github:acme/prd#7' });

    expect(children.items.map(entry => entry.id)).toEqual(['github:acme/api#1', 'github:acme/api#2']);
  });

  it('stores a PRD anchor with an empty state and reads it back without one', async () => {
    const store = open();
    const anchor = item(7, { kind: 'prd', state: undefined, executionEligible: false, executionMode: 'hitl' });
    await publish(store, [anchor, item(8)]);

    const stored = await store.get('github:acme/api#7');
    // The mirror keeps the state column NOT NULL, so an anchor is stored with
    // an empty state and the role in its own column.
    expect(stored).toMatchObject({ kind: 'prd', executionEligible: false });
    expect(stored?.state).toBeUndefined();
    expect((await store.query({ kind: 'prd' })).items.map(entry => entry.id)).toEqual(['github:acme/api#7']);
    expect((await store.query({ state: 'ready' })).items.map(entry => entry.id)).toEqual(['github:acme/api#8']);
  });

  it('migrates an existing mirror in place instead of rebuilding it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'afk-inventory-'));
    roots.push(root);
    const file = join(root, 'inventory.sqlite');
    const legacy = openSqlite({ file, schema: LEGACY_SCHEMA, version: 1 });
    legacy.prepare('INSERT INTO inventory_meta(singleton,namespace_key,namespace_kind,created_at_ms) VALUES (1,?,\'authenticated\',?)').run('a'.repeat(64), Date.now());
    legacy.prepare('INSERT INTO sync_scopes(platform,host_key,scope_kind,project_key) VALUES (\'github\',\'github.com\',\'catalog\',\'\')').run();
    legacy.prepare('INSERT INTO repositories(platform,project_key,host_key,name,default_branch,catalog_scope_id,observed_at_ms) VALUES (\'github\',\'acme/api\',\'github.com\',\'API\',\'main\',1,1)').run();
    legacy.prepare('INSERT INTO work_items(id,owner_repository_id,issue_number,origin_scope_id,title,managed,execution_eligible,state,execution_mode,branch_name,provider_ref,last_seen_seq,observed_at_ms) VALUES (\'github:acme/api#1\',1,1,1,\'kept\',1,1,\'ready\',\'afk\',\'feature/1\',\'github:acme/api#1\',1,1)').run();
    legacy.close();

    const store = new SqliteInventoryStore({ root, namespaceKey: 'a'.repeat(64), databasePath: file });
    stores.push(store);

    // The mirror is a cache: it is migrated forward, not thrown away.
    expect(store.databasePath).toBe(file);
    expect((await store.get('github:acme/api#1'))?.title).toBe('kept');
    const inspect = openSqlite({ file, schema: LEGACY_SCHEMA, version: 6 });
    const columns = inspect.prepare('SELECT name FROM pragma_table_info(\'work_items\')').all();
    const repoColumns = inspect.prepare('SELECT name FROM pragma_table_info(\'repositories\')').all();
    inspect.close();
    expect(columns.map(column => column.name)).toContain('kind');
    expect(repoColumns.map(column => column.name)).toEqual(expect.arrayContaining(['language', 'description', 'visibility', 'license', 'stars', 'forks', 'branch_count', 'provider_updated_at']));
  });

  it('keeps the same project and item identity isolated per connector mirror', async () => {
    const root = mkdtempSync(join(tmpdir(), 'afk-inventory-connectors-'));
    roots.push(root);
    const work = open(root, 'a'.repeat(64));
    const personal = open(root, 'b'.repeat(64));
    const workProject = {
      ...project,
      providerPluginId: 'tracker.github',
      connectorId: 'github-work',
    };
    const personalProject = {
      ...project,
      providerPluginId: 'tracker.github',
      connectorId: 'github-personal',
      name: 'API personal',
    };
    const workItem = item(1, { project: workProject, title: '工作账号任务', sources: [{
      id: 'linear:ENG-1', providerPluginId: 'tracker.linear', connectorId: 'linear-work', type: 'external',
      title: 'Linear source', reference: 'ENG-1', platform: 'github', projectKey: 'acme/api', issueNumber: 1,
    }] });
    const personalItem = item(1, { project: personalProject, title: '个人账号任务' });

    await publish(work, [workItem]);
    await publish(personal, [personalItem]);

    expect(await work.get(workItem.id)).toMatchObject({
      id: workItem.id,
      title: '工作账号任务',
      project: { connectorId: 'github-work', providerPluginId: 'tracker.github' },
      sources: [{ connectorId: 'linear-work', providerPluginId: 'tracker.linear', id: 'linear:ENG-1' }],
    });
    expect(await personal.get(personalItem.id)).toMatchObject({
      id: personalItem.id,
      title: '个人账号任务',
      project: { connectorId: 'github-personal', providerPluginId: 'tracker.github' },
    });
    expect((await work.repositories()).items).toEqual([
      expect.objectContaining({ connectorId: 'github-work', name: 'API' }),
    ]);
    expect((await personal.repositories()).items).toEqual([
      expect.objectContaining({ connectorId: 'github-personal', name: 'API personal' }),
    ]);
  });

  it('rolls back all changes when a later item is invalid', async () => {
    const store = open();
    await publish(store, [item(1)]);
    await expect(publish(store, [item(1, { title: 'changed' }), item(2, { title: '' })])).rejects.toThrow();
    expect((await store.get('github:acme/api#1'))?.title).toBe('仓库任务 1');
    expect(await store.get('github:acme/api#2')).toBeUndefined();
    await expect(publish(store, [item(1, { id: 'github:other/repo#1' })])).rejects.toThrow(/identity/i);
  });
});
