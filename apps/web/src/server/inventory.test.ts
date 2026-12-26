import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InventoryItem, InventoryProject, InventoryRun } from '@afk/application';
import { TaskRuntimeStore, type TaskRuntimeRecord } from '@afk/runtime/application/runtime/task-runtime';
import { executionWorkspacePath, workspaceDataDirectory } from '@afk/runtime/infrastructure/workspace';
import { localStoragePaths, SqliteInventoryStore } from '@afk/runtime/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalProjectMeta, classifyProjectKind, clearInventoryCache, readInventory, resolveRun, taskDetails } from './inventory.js';

let root: string;
const namespace = 'a'.repeat(64);
const otherNamespace = 'b'.repeat(64);
const projects = {
  github: { platform: 'github', projectKey: 'group/repo', name: 'GitHub repo', webUrl: 'https://secret.example' },
  gitlab: { platform: 'gitlab', projectKey: 'group/repo', name: 'GitLab repo' },
} satisfies Record<string, InventoryProject>;
const startedAt = '2026-12-10T10:00:00.000Z';
const completedAt = '2026-12-10T11:00:00.000Z';
const receipt: InventoryRun = { id: 'receipt', startedAt, completedAt, status: 'completed', workingBranch: 'afk/7', error: 'private-error' };

vi.mock('@afk/runtime/storage', async importOriginal => {
  const actual = await importOriginal<typeof import('@afk/runtime/storage')>();
  return { ...actual, localStoragePaths: (path = root) => actual.localStoragePaths(path) };
});

vi.mock('@afk/runtime/infrastructure/workspace', async importOriginal => {
  const actual = await importOriginal<typeof import('@afk/runtime/infrastructure/workspace')>();
  return {
    ...actual,
    executionWorkspacePath: (id: string) => actual.executionWorkspacePath(id, join(root, 'execution')),
    workspaceDataDirectory: (workspace: string) => join(root, 'workspaces', Buffer.from(workspace).toString('base64url')),
  };
});

vi.mock('@afk/runtime/application/runtime/task-runtime', async importOriginal => {
  const actual = await importOriginal<typeof import('@afk/runtime/application/runtime/task-runtime')>();
  return {
    ...actual,
    TaskRuntimeStore: class extends actual.TaskRuntimeStore {
      constructor() { super(join(root, 'runtime')); }
    },
  };
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'afk-web-inventory-'));
  vi.stubEnv('AFK_INVENTORY_NAMESPACE', '');
  delete process.env.AFK_INVENTORY_NAMESPACE;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

function task(project: InventoryProject, issueNumber: number, fields: Partial<InventoryItem> = {}): InventoryItem {
  const id = `${project.platform}:${project.projectKey}#${issueNumber}`;
  return {
    id, issueNumber, project, title: `Task ${issueNumber}`, managed: true, executionEligible: true,
    state: 'ready', executionMode: 'afk', dependsOn: [], tags: [], branchName: 'not-a-run-branch', providerRef: id,
    ...fields,
  };
}

async function publish(key: string, repos: InventoryProject[], items: InventoryItem[]) {
  const store = new SqliteInventoryStore({ root, namespaceKey: key });
  try {
    for (const platform of ['github', 'gitlab'] as const) {
      const attempt = await store.begin({ platform, host: platform, kind: 'catalog' });
      await store.publish(attempt, {
        projects: repos.filter(repo => repo.platform === platform), items: items.filter(item => item.project.platform === platform),
        diagnostics: [], complete: true,
      });
    }
    return { path: store.databasePath, lastSuccessAt: (await store.query()).lastSuccessAt };
  } finally {
    store.close();
  }
}

async function runtime(taskRun: Partial<TaskRuntimeRecord> & Pick<TaskRuntimeRecord, 'runId' | 'backlogId'>, archived = true) {
  const store = new TaskRuntimeStore();
  const directory = archived ? store.archivePath : store.activePath;
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${Buffer.from(taskRun.runId).toString('base64url')}.json`), JSON.stringify({
    status: archived ? 'completed' : 'running', phase: 'implementing', sandboxProvider: 'local', executionMode: 'interactive',
    agentProvider: 'codex', startedAt, heartbeatAt: completedAt, errorSummary: 'private-runtime-error',
    ...taskRun,
  }));
}

async function desktop(taskId: string, metadataTaskId = taskId) {
  const workspace = executionWorkspacePath(taskId);
  const directory = workspaceDataDirectory(workspace);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'workspace.json'), JSON.stringify({ taskId: metadataTaskId, root: workspace }));
  const run = { id: 'desktop', startedAt, status: 'running', workspacePath: workspace, error: 'private-desktop-error' };
  await writeFile(join(directory, 'work-item-runs.json'), JSON.stringify([run, { ...run, id: 'foreign-workspace', workspacePath: '/other' }]));
}

describe('local inventory adapter', () => {
  it('paginates the mirror and explicitly projects fields without rewriting the database', async () => {
    const parent = task(projects.github, 1, { kind: 'prd', state: undefined, executionEligible: false });
    const child = task(projects.gitlab, 7, { parentId: parent.id, dependsOn: [parent.id], runs: [receipt], description: 'private-task password=hidden' });
    const extra = Array.from({ length: 201 }, (_, i) => ({ ...projects.github, projectKey: `group/z${i}` }));
    const { path, lastSuccessAt } = await publish(namespace, [...Object.values(projects), ...extra], [
      parent, child, ...extra.map(repo => task(repo, 1)),
    ]);
    const before = await readFile(path);
    const snapshot = await readInventory();
    expect(snapshot.warning).toBeUndefined();
    expect(snapshot.updatedAt).toBe(new Date(lastSuccessAt!).toISOString());
    expect(snapshot.projects).toHaveLength(203);
    expect(snapshot.tasks).toHaveLength(203);
    expect(snapshot.projects).toContainEqual({
      id: 'github:github.com/group/repo',
      name: projects.github.name,
      platform: 'github',
      kind: 'repository',
      path: 'group/repo',
      namespace: 'group',
      webUrl: 'https://github.com/group/repo',
      taskCount: 1,
      issueCount: 1,
      pullCount: 0,
      connectorId: namespace,
      providerPluginId: 'tracker.github',
      sourceIds: [`${namespace}:github:group/repo`],
    });
    expect(snapshot.tasks).toContainEqual({ id: `${namespace}:${parent.id}`, title: parent.title, projectId: 'github:github.com/group/repo', issueNumber: 1, state: '', dependsOn: [], connectorId: namespace, providerPluginId: 'tracker.github', providerRef: parent.providerRef, kind: 'prd' });
    expect(snapshot.tasks).toContainEqual({ id: `${namespace}:${child.id}`, title: child.title, projectId: 'gitlab:gitlab.com/group/repo', issueNumber: 7, state: 'ready', dependsOn: [`${namespace}:${parent.id}`], connectorId: namespace, providerPluginId: 'tracker.gitlab', providerRef: child.providerRef, parentId: `${namespace}:${parent.id}` });
    expect(snapshot.runs).toEqual([{ id: 'receipt', taskId: `${namespace}:${child.id}`, startedAt, completedAt, status: 'completed', branch: 'afk/7' }]);
    expect(JSON.stringify(snapshot)).not.toContain('private-');
    expect(await taskDetails(`${namespace}:${child.id}`)).toEqual({ description: 'private-task password=[redacted]', executionMode: 'afk', eligible: true, connectorId: namespace, providerPluginId: 'tracker.gitlab', provider: 'gitlab', providerRef: child.providerRef });
    expect(await taskDetails(`${namespace}:${parent.id}`)).toMatchObject({ eligible: false, connectorId: namespace, providerPluginId: 'tracker.github' });
    expect(await resolveRun(`${namespace}:${child.id}`, receipt.id)).toMatchObject({ item: { id: child.id }, run: receipt });
    expect(await resolveRun(`${namespace}:${parent.id}`, receipt.id)).toBeUndefined();
    expect(await readFile(path)).toEqual(before);
  });

  it('projects provider web URLs into the web task snapshot', async () => {
    const item = task(projects.github, 42, { webUrl: 'https://github.com/group/repo/issues/42' });
    await publish(namespace, [projects.github], [item]);

    expect((await readInventory()).tasks).toContainEqual(expect.objectContaining({
      id: `${namespace}:${item.id}`,
      webUrl: item.webUrl,
    }));
  });

  it('reads desktop receipts and CLI runs when inventory run receipts are empty', async () => {
    const owner = task(projects.github, 7);
    const sameNumber = task(projects.gitlab, 7);
    await publish(namespace, Object.values(projects), [owner, sameNumber]);
    await runtime({ runId: 'canonical', backlogId: owner.id }, false);
    await runtime({ runId: 'legacy', backlogId: '7', providerRef: owner.id }, false);
    await runtime({ runId: 'legacy', backlogId: '7', providerRef: owner.id, completedAt, branch: 'actual-run-branch' });
    await runtime({ runId: 'blocked', backlogId: owner.id, status: 'blocked', completedAt });
    await runtime({ runId: 'conflict', backlogId: owner.id }, false);
    await runtime({ runId: 'conflict', backlogId: sameNumber.id });
    await runtime({ runId: 'wrong-number', backlogId: '8', providerRef: owner.id });
    await runtime({ runId: 'foreign', backlogId: '7', providerRef: 'github:other/repo#7' });
    await runtime({ runId: 'mismatched', backlogId: owner.id, providerRef: sameNumber.id });
    await runtime({ runId: 'unscoped', backlogId: '7' });
    await desktop(owner.id);
    await desktop(sameNumber.id, owner.id);

    const { runs } = await readInventory();
    expect(runs).toHaveLength(4);
    expect(runs).toContainEqual({ id: 'canonical', agent: 'codex', taskId: `${namespace}:${owner.id}`, startedAt, status: 'running' });
    expect(runs).toContainEqual({ id: 'legacy', agent: 'codex', taskId: `${namespace}:${owner.id}`, startedAt, status: 'completed', completedAt, branch: 'actual-run-branch' });
    expect(runs).toContainEqual({ id: 'desktop', taskId: `${namespace}:${owner.id}`, startedAt, status: 'running' });
    expect((await resolveRun(`${namespace}:${owner.id}`, 'legacy'))?.run).toEqual({ id: 'legacy', status: 'completed', startedAt, completedAt, workingBranch: 'actual-run-branch' });
    expect(runs).toContainEqual({ id: 'blocked', agent: 'codex', taskId: `${namespace}:${owner.id}`, startedAt, status: 'blocked', completedAt });
    expect((await resolveRun(`${namespace}:${owner.id}`, 'blocked'))?.run).toEqual({ id: 'blocked', status: 'failed', startedAt, completedAt });
    expect(await resolveRun(`${namespace}:${owner.id}`, 'desktop')).toMatchObject({ item: { id: owner.id }, run: { id: 'desktop', workspacePath: executionWorkspacePath(owner.id) } });
    for (const id of ['canonical', 'legacy', 'desktop']) expect(await resolveRun(`${namespace}:${sameNumber.id}`, id)).toBeUndefined();
    for (const id of ['foreign', 'mismatched', 'unscoped', 'foreign-workspace', 'conflict', 'wrong-number']) expect(await resolveRun(`${namespace}:${owner.id}`, id)).toBeUndefined();
  });

  it('keeps runtime records isolated when connectors expose the same canonical item id', async () => {
    const workProject = { ...projects.github, providerPluginId: 'tracker.github', connectorId: 'github-work' };
    const personalProject = { ...projects.github, providerPluginId: 'tracker.github', connectorId: 'github-personal' };
    const workItem = task(workProject, 7);
    const personalItem = task(personalProject, 7);
    await publish(namespace, [workProject], [workItem]);
    await publish(otherNamespace, [personalProject], [personalItem]);
    await runtime({ runId: 'work-run', backlogId: workItem.id, providerRef: workItem.providerRef, providerPluginId: 'tracker.github', connectorId: 'github-work' });
    await runtime({ runId: 'personal-run', backlogId: personalItem.id, providerRef: personalItem.providerRef, providerPluginId: 'tracker.github', connectorId: 'github-personal' });

    const snapshot = await readInventory();
    expect(snapshot.runs).toEqual(expect.arrayContaining([
      { id: 'work-run', agent: 'codex', taskId: `${namespace}:${workItem.id}`, startedAt, status: 'completed' },
      { id: 'personal-run', agent: 'codex', taskId: `${otherNamespace}:${personalItem.id}`, startedAt, status: 'completed' },
    ]));
    expect(await resolveRun(`${namespace}:${workItem.id}`, 'work-run')).toMatchObject({ item: { id: workItem.id }, run: { id: 'work-run', status: 'completed', startedAt } });
    expect(await resolveRun(`${otherNamespace}:${personalItem.id}`, 'personal-run')).toMatchObject({ item: { id: personalItem.id }, run: { id: 'personal-run', status: 'completed', startedAt } });
    expect(await resolveRun(`${namespace}:${workItem.id}`, 'personal-run')).toBeUndefined();
    expect(await resolveRun(`${otherNamespace}:${personalItem.id}`, 'work-run')).toBeUndefined();
  });

  it('rejects ambiguous runtime records consistently when two namespaces share the same owner key', async () => {
    const sharedProject = { ...projects.github, providerPluginId: 'tracker.github', connectorId: 'github-shared' };
    const first = task(sharedProject, 9);
    const second = task(sharedProject, 9);
    await publish(namespace, [sharedProject], [first]);
    await publish(otherNamespace, [sharedProject], [second]);
    await runtime({ runId: 'ambiguous-run', backlogId: first.id, providerRef: first.providerRef, providerPluginId: 'tracker.github', connectorId: 'github-shared' });

    const snapshot = await readInventory();
    expect(snapshot.runs).toEqual([]);
    expect(await resolveRun(`${namespace}:${first.id}`, 'ambiguous-run')).toBeUndefined();
    expect(await resolveRun(`${otherNamespace}:${second.id}`, 'ambiguous-run')).toBeUndefined();
  });

  it('returns a warning without creating a mirror or reading another account', async () => {
    expect(await readInventory()).toMatchObject({ projects: [], tasks: [], runs: [], warning: expect.any(String) });
    expect(await readdir(root)).toEqual([]);
    const selected = task(projects.github, 1);
    const excluded = task(projects.gitlab, 1);
    await publish(namespace, [projects.github], [selected]);
    await publish(otherNamespace, [projects.gitlab], [excluded]);
    await runtime({ runId: 'other-account', backlogId: excluded.id });
    expect(await readInventory()).toMatchObject({
      connectors: expect.arrayContaining([expect.objectContaining({ id: namespace }), expect.objectContaining({ id: otherNamespace })]),
      tasks: expect.arrayContaining([
        expect.objectContaining({ id: `${namespace}:${selected.id}`, connectorId: namespace }),
        expect.objectContaining({ id: `${otherNamespace}:${excluded.id}`, connectorId: otherNamespace }),
      ]),
    });
    expect(await resolveRun(`${otherNamespace}:${excluded.id}`, 'other-account')).toMatchObject({ item: { id: excluded.id } });
    vi.stubEnv('AFK_INVENTORY_NAMESPACE', namespace);
    expect(await readInventory()).toMatchObject({ connectors: [expect.objectContaining({ id: namespace })], tasks: [{ id: `${namespace}:${selected.id}` }], runs: [] });
    vi.stubEnv('AFK_INVENTORY_NAMESPACE', '../local-config');
    expect(await readInventory()).toMatchObject({ tasks: [], warning: expect.stringContaining('64') });
    expect((await readdir(localStoragePaths().inventory)).filter(name => name.endsWith('.sqlite'))).toHaveLength(2);
  });

  it('classifies code repositories separately from issue/project spaces and derives canonical metadata', () => {
    expect(classifyProjectKind('github', 'tracker.github')).toBe('repository');
    expect(classifyProjectKind('gitlab', 'tracker.gitlab')).toBe('repository');
    expect(classifyProjectKind('geelib')).toBe('space');
    expect(classifyProjectKind('jira', 'tracker.jira')).toBe('space');

    expect(canonicalProjectMeta({ platform: 'gitlab', projectKey: 'w.src.corp.qihoo.net/fang/services/llm-wiki' })).toEqual({
      id: 'gitlab:w.src.corp.qihoo.net/fang/services/llm-wiki',
      kind: 'repository',
      path: 'fang/services/llm-wiki',
      namespace: 'fang/services',
      host: 'w.src.corp.qihoo.net',
      webUrl: 'https://w.src.corp.qihoo.net/fang/services/llm-wiki',
      providerPluginId: 'tracker.gitlab',
    });

    expect(canonicalProjectMeta({ platform: 'geelib', projectKey: '6909' })).toEqual({
      id: 'geelib:6909',
      kind: 'space',
      path: '6909',
    });
  });

  it('merges duplicate repository projections across storage slices while keeping task ids isolated', async () => {
    const repo: InventoryProject = { platform: 'gitlab', projectKey: 'fang/services/llm-wiki', name: 'llm-wiki', providerHost: 'w.src.corp.qihoo.net' };
    const first = task(repo, 1);
    const second = task(repo, 2);
    await publish(namespace, [repo], [first]);
    await publish(otherNamespace, [repo], [second]);

    const snapshot = await readInventory();
    expect(snapshot.projects).toHaveLength(1);
    expect(snapshot.projects[0]).toMatchObject({
      id: 'gitlab:w.src.corp.qihoo.net/fang/services/llm-wiki',
      kind: 'repository',
      host: 'w.src.corp.qihoo.net',
      path: 'fang/services/llm-wiki',
      namespace: 'fang/services',
      taskCount: 2,
    });
    expect(snapshot.projects[0].sourceIds).toHaveLength(2);
    expect(snapshot.tasks.map(item => item.id).sort()).toEqual([`${namespace}:${first.id}`, `${otherNamespace}:${second.id}`].sort());
    expect(snapshot.tasks.every(item => item.projectId === 'gitlab:w.src.corp.qihoo.net/fang/services/llm-wiki')).toBe(true);
  });

  it('caches unchanged snapshots and invalidates when sqlite, runtime, or desktop files change or cache is disabled', async () => {
    clearInventoryCache();
    const item = task(projects.github, 10);
    await publish(namespace, [projects.github], [item]);

    const first = await readInventory();
    const second = await readInventory();
    expect(second).toBe(first);

    await runtime({ runId: 'run-after-cache', backlogId: item.id }, false);
    const afterRuntime = await readInventory();
    expect(afterRuntime).not.toBe(first);
    expect(afterRuntime.runs).toHaveLength(1);

    await desktop(item.id);
    const afterDesktop = await readInventory();
    expect(afterDesktop).not.toBe(afterRuntime);
    expect(afterDesktop.runs).toHaveLength(2);

    vi.stubEnv('AFK_WEB_DISABLE_INVENTORY_CACHE', '1');
    const uncached = await readInventory();
    expect(uncached).not.toBe(afterDesktop);
    expect(uncached).toEqual(afterDesktop);
  });
});
