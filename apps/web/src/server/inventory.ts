import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { InventoryItem, InventoryPage, InventoryProject, InventoryRun } from '@afk/application';
import { TaskRuntimeStore, type TaskRuntimeRecord } from '@afk/runtime/application/runtime/task-runtime';
import { executionWorkspacePath, workspaceDataDirectory } from '@afk/runtime/infrastructure/workspace';
import { localStoragePaths, requireNodeSqlite, SqliteInventoryStore } from '@afk/runtime/storage';
import { redact } from './redact.js';
import type { Run, Snapshot, TaskDetails } from '../model.js';

const namespacePattern = /^[a-f\d]{64}$/;
const platforms = ['github', 'gitlab', 'geelib'] as const;
const noSyncTime = '';

type RawRun = InventoryRun | TaskRuntimeRecord;

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export async function inventoryNamespace(): Promise<string | undefined> {
  const directory = localStoragePaths().inventory;
  const configured = process.env.AFK_INVENTORY_NAMESPACE;
  if (configured !== undefined) {
    if (!namespacePattern.test(configured)) throw new Error('AFK_INVENTORY_NAMESPACE 必须是 64 位小写十六进制库名。');
    return configured;
  }
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (isMissing(error)) return [];
    throw error;
  });
  const namespaces = entries.filter(entry => entry.isFile() && entry.name.endsWith('.sqlite'))
    .map(entry => entry.name.slice(0, -7)).filter(namespace => namespacePattern.test(namespace));
  if (namespaces.length > 1) throw new Error('AFK_INVENTORY_NAMESPACE 未设置，本机有多个账号镜像。');
  return namespaces[0];
}

async function withInventory<T>(read: (store: SqliteInventoryStore) => Promise<T>): Promise<T | undefined> {
  const namespaceKey = await inventoryNamespace();
  if (namespaceKey === undefined) return undefined;
  const databasePath = join(localStoragePaths().inventory, `${namespaceKey}.sqlite`);
  const file = await lstat(databasePath).catch(error => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (!file?.isFile()) return undefined;

  // The default store opener creates and migrates databases. Inject a read-only handle.
  const { DatabaseSync } = requireNodeSqlite<typeof import('node:sqlite')>(createRequire(import.meta.url));
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    database.exec('BEGIN');
    const identity = database.prepare('SELECT namespace_key, namespace_kind FROM inventory_meta WHERE singleton = 1').get();
    if (identity?.namespace_key !== namespaceKey || identity.namespace_kind !== 'authenticated') {
      throw new Error('本机 inventory 的账号命名空间与库名不符。');
    }
    return await read(new SqliteInventoryStore({ database, databasePath, namespaceKey }));
  } finally {
    database.close();
  }
}

async function readPages<T>(page: (cursor: string | undefined) => Promise<InventoryPage<T>>) {
  const items: T[] = [];
  let cursor: string | undefined;
  let lastSuccessAt: number | undefined;
  let partial = false;
  do {
    const result = await page(cursor);
    partial ||= !result.complete || result.diagnostics.length > 0;
    items.push(...result.items);
    lastSuccessAt = result.lastSuccessAt;
    cursor = result.nextCursor;
  } while (cursor !== undefined);
  return { items, lastSuccessAt, partial };
}

function projectId(project: InventoryProject): string {
  return `${project.platform}:${project.projectKey}`;
}

function isDate(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function runId(run: RawRun): string {
  return 'runId' in run ? run.runId : run.id;
}

function projectRun(taskId: string, run: RawRun): Run {
  const branch = 'runId' in run ? run.branch : run.workingBranch;
  return {
    id: runId(run), taskId, status: run.status, startedAt: run.startedAt,
    ...(isDate(run.completedAt) ? { completedAt: run.completedAt } : {}),
    ...(typeof branch === 'string' ? { branch } : {}),
  };
}

async function readLocalJson(file: string): Promise<unknown> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) return undefined;
      return JSON.parse(await handle.readFile('utf8')) as unknown;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof SyntaxError || isMissing(error) || (error as NodeJS.ErrnoException).code === 'ELOOP') return undefined;
    throw error;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isDesktopRun(value: unknown, workspace: string): value is InventoryRun {
  return isObject(value) && typeof value.id === 'string' && value.id.length > 0 && !('runId' in value)
    && (value.status === 'starting' || value.status === 'running' || value.status === 'completed' || value.status === 'failed')
    && isDate(value.startedAt) && value.workspacePath === workspace;
}

async function desktopRuns(item: InventoryItem, directories?: Set<string>): Promise<InventoryRun[]> {
  const workspace = executionWorkspacePath(item.id);
  const directory = workspaceDataDirectory(workspace);
  if (directories && !directories.has(directory)) return [];
  if (!(await lstat(directory).catch(error => {
    if (isMissing(error)) return undefined;
    throw error;
  }))?.isDirectory()) return [];
  const metadata = await readLocalJson(join(directory, 'workspace.json'));
  if (!isObject(metadata) || metadata.taskId !== item.id || metadata.root !== workspace) return [];
  const runs = await readLocalJson(join(directory, 'work-item-runs.json'));
  return Array.isArray(runs) ? runs.filter(run => isDesktopRun(run, workspace)) : [];
}

function runtimeOwner(run: TaskRuntimeRecord): string | undefined {
  // Older CLI records stored a provider-local issue number alongside the canonical providerRef.
  if (/^[1-9]\d*$/.test(run.backlogId)) {
    return run.providerRef?.endsWith(`#${run.backlogId}`) ? run.providerRef : undefined;
  }
  if (run.providerRef === undefined || run.providerRef === run.backlogId) return run.backlogId;
}

async function runtimeRuns(): Promise<Map<string, TaskRuntimeRecord[]>> {
  const store = new TaskRuntimeStore();
  const [active, archived] = await Promise.all([store.listActive(), store.listArchive()]);
  const byRun = new Map<string, { taskId: string; run: TaskRuntimeRecord } | undefined>();
  // An archival record may coexist briefly with the live one during completion.
  for (const run of [...active, ...archived]) {
    if (!run.runId || !['running', 'completed', 'blocked', 'failed'].includes(run.status)) continue;
    const taskId = runtimeOwner(run);
    if (!taskId || (byRun.has(run.runId) && byRun.get(run.runId)?.taskId !== taskId)) {
      byRun.set(run.runId, undefined);
      continue;
    }
    byRun.set(run.runId, { taskId, run });
  }
  const byTask = new Map<string, TaskRuntimeRecord[]>();
  for (const entry of byRun.values()) {
    if (!entry) continue;
    const runs = byTask.get(entry.taskId) ?? [];
    runs.push(entry.run);
    byTask.set(entry.taskId, runs);
  }
  return byTask;
}

function runsForItem(item: InventoryItem, desktop: InventoryRun[], runtime: TaskRuntimeRecord[] = []): Map<string, RawRun> {
  const runs = new Map<string, RawRun>(runtime.map(run => [run.runId, run]));
  for (const run of item.runs ?? []) runs.set(run.id, run);
  for (const run of desktop) runs.set(run.id, run);
  return runs;
}

export async function readInventory(): Promise<Snapshot> {
  const empty = { projects: [], tasks: [], runs: [], updatedAt: noSyncTime };
  let inventory;
  try {
    inventory = await withInventory(async store => {
      const { items, lastSuccessAt, partial } = await readPages(cursor => store.query({ cursor, limit: 200 }));
      // The repository cursor uses projectKey, which is only unique within its platform.
      const projects = await Promise.all(platforms.map(platform =>
        readPages(cursor => store.repositories({ platform, cursor, limit: 200 }))));
      return { items, partial, projects: projects.flatMap(page => page.items), lastSuccessAt };
    });
  } catch (error) {
    return { ...empty, warning: error instanceof Error && error.message.startsWith('AFK_INVENTORY_NAMESPACE')
      ? error.message : '无法读取本机 AFK inventory，请检查账号镜像和 AFK_INVENTORY_NAMESPACE。' };
  }
  if (!inventory) return { ...empty, warning: '找不到本机 AFK inventory 镜像。' };

  const runtimeByTask = await runtimeRuns();
  const workspaces = dirname(workspaceDataDirectory('.'));
  const directories = new Set((await readdir(workspaces, { withFileTypes: true }).catch(error => {
    if (isMissing(error)) return [];
    throw error;
  })).filter(entry => entry.isDirectory()).map(entry => join(workspaces, entry.name)));
  const runs: Run[] = [];
  for (const item of inventory.items) {
    for (const run of runsForItem(item, await desktopRuns(item, directories), runtimeByTask.get(item.id)).values()) {
      runs.push(projectRun(item.id, run));
    }
  }
  return {
    projects: inventory.projects.map(project => ({ id: projectId(project), name: project.name, platform: project.platform })),
    tasks: inventory.items.map(item => ({
      id: item.id, title: item.title, projectId: projectId(item.project), issueNumber: item.issueNumber,
      state: item.state ?? '', dependsOn: item.dependsOn,
      ...(item.parentId === undefined ? {} : { parentId: item.parentId }),
      ...(item.kind === 'prd' ? { kind: item.kind } : {}),
    })),
    runs,
    ...(inventory.partial && { warning: '部分仓库尚未同步完整，任务、依赖和统计可能有缺失。' }),
    updatedAt: inventory.lastSuccessAt === undefined ? noSyncTime : new Date(inventory.lastSuccessAt).toISOString(),
  };
}

export async function taskDetails(taskId: string): Promise<TaskDetails | undefined> {
  const item = await withInventory(store => store.get(taskId));
  if (!item || item.id !== taskId) return undefined;
  return {
    description: redact(item.description ?? ''), executionMode: item.executionMode,
    eligible: item.kind !== 'prd' && item.executionEligible,
  };
}

/** Server-only lookup. Callers must project the internal records before sending them to a browser. */
export async function resolveRun(taskId: string, requestedRunId: string): Promise<{ item: InventoryItem; run: InventoryRun } | undefined> {
  if (!taskId || !requestedRunId) return undefined;
  const item = await withInventory(store => store.get(taskId));
  if (!item || item.id !== taskId) return undefined;
  const desktop = await desktopRuns(item);
  const localRun = runsForItem(item, desktop).get(requestedRunId);
  const run = localRun ?? (await runtimeRuns()).get(taskId)?.find(run => run.runId === requestedRunId);
  if (run === undefined) return undefined;
  if (!('runId' in run)) return { item, run };
  return { item, run: {
    id: run.runId, status: run.status === 'blocked' ? 'failed' : run.status, startedAt: run.startedAt,
    ...(isDate(run.completedAt) ? { completedAt: run.completedAt } : {}),
    ...(typeof run.branch === 'string' ? { workingBranch: run.branch } : {}),
  } };
}
