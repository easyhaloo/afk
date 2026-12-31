import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { InventoryItem, InventoryPage, InventoryProject, InventoryRun } from '@afk/application';
import { TaskRuntimeStore, type TaskRuntimeRecord } from '@afk/runtime/application/runtime/task-runtime';
import { executionWorkspacePath, workspaceDataDirectory } from '@afk/runtime/infrastructure/workspace';
import type { ProviderIdentity } from '@afk/runtime/domain/work-item/provider-types';
import { afkDatabasePath, listInventoryNamespaces, localStoragePaths, SqliteInventoryStore } from '@afk/runtime/storage';
import { listPluginInventory } from '@afk/runtime/plugin-sdk';
import { redact } from './redact.js';
import { mergeConnectors, readConfiguredConnectors } from './connectors.js';
import type { Connector, Project, ProjectKind, ProviderPlugin, Run, Snapshot, TaskDetails } from '../model.js';

const namespacePattern = /^[a-f\d]{64}$/;
const noSyncTime = '';

type RawRun = InventoryRun | TaskRuntimeRecord;
type InventorySlice = { namespace: string; items: InventoryItem[]; projects: InventoryProject[]; partial: boolean; lastSuccessAt?: number };
type SnapshotCacheEntry = { fingerprint: string; snapshot: Snapshot };
type SliceCacheEntry = { fingerprint: string; slice: InventorySlice | undefined };
type RuntimeCacheEntry = { fingerprint: string; byTask: Map<string, TaskRuntimeRecord[]> };
type DesktopRunsCacheEntry = { fingerprint: string; itemId: string; workspace: string; runs: InventoryRun[] };

let snapshotCache: SnapshotCacheEntry | undefined;
const sliceCache = new Map<string, SliceCacheEntry>();
const runtimeSnapshotCache = new Map<string, RuntimeCacheEntry>();
const desktopRunsCache = new Map<string, DesktopRunsCacheEntry>();

export function clearInventoryCache(): void {
  snapshotCache = undefined;
  sliceCache.clear();
  runtimeSnapshotCache.clear();
  desktopRunsCache.clear();
}

function isCacheDisabled(): boolean {
  return process.env.AFK_WEB_DISABLE_INVENTORY_CACHE === '1';
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function fileFingerprint(filePath: string): Promise<string> {
  const stats = await lstat(filePath).catch(error => (isMissing(error) ? undefined : Promise.reject(error)));
  if (!stats) return 'missing';
  return `${stats.ino}:${stats.mtimeMs}:${stats.size}`;
}

async function sqliteFingerprint(databasePath: string): Promise<string> {
  const [main, wal] = await Promise.all([
    fileFingerprint(databasePath),
    fileFingerprint(`${databasePath}-wal`),
  ]);
  return `${main}|${wal}`;
}

async function directoryFilesFingerprint(directory: string): Promise<string> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => (isMissing(error) ? [] : Promise.reject(error)));
  const files = entries.filter(entry => entry.isFile() && entry.name.endsWith('.json')).map(entry => entry.name).sort();
  if (files.length === 0) return 'empty';
  const stats = await Promise.all(files.map(async name => `${name}:${await fileFingerprint(join(directory, name))}`));
  return stats.join(';');
}

async function runtimeFingerprint(store: TaskRuntimeStore): Promise<string> {
  const [activeFp, archiveFp] = await Promise.all([
    directoryFilesFingerprint(store.activePath),
    directoryFilesFingerprint(store.archivePath),
  ]);
  return `${activeFp}#${archiveFp}`;
}

async function inventoryFiles(): Promise<string[]> {
  const root = localStoragePaths().root;
  const unified = listInventoryNamespaces(root);
  const directory = localStoragePaths().inventory;
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (isMissing(error)) return [];
    throw error;
  });
  const legacy = entries.filter(entry => entry.isFile() && entry.name.endsWith('.sqlite'))
    .map(entry => entry.name.slice(0, -7)).filter(namespace => namespacePattern.test(namespace));
  return [...new Set([...unified, ...legacy])].sort();
}

/** Compatibility selector for the single-namespace CLI and conversation path. */
export async function inventoryNamespace(): Promise<string | undefined> {
  const configured = process.env.AFK_INVENTORY_NAMESPACE;
  if (configured !== undefined) {
    if (!namespacePattern.test(configured)) throw new Error('AFK_INVENTORY_NAMESPACE 必须是 64 位小写十六进制库名。');
    return configured;
  }
  const namespaces = await inventoryFiles();
  if (namespaces.length > 1) throw new Error('AFK_INVENTORY_NAMESPACE 未设置，本机有多个账号镜像。');
  return namespaces[0];
}

/** Web reads every registered connector unless a legacy namespace is explicitly pinned. */
export async function inventoryNamespaces(): Promise<string[]> {
  const configured = process.env.AFK_INVENTORY_NAMESPACE;
  if (configured !== undefined) {
    const namespace = await inventoryNamespace();
    return namespace ? [namespace] : [];
  }
  return inventoryFiles();
}

async function withInventory<T>(namespaceKey: string, read: (store: SqliteInventoryStore) => Promise<T>): Promise<T | undefined> {
  const root = localStoragePaths().root;
  const unified = listInventoryNamespaces(root).includes(namespaceKey);
  if (unified) {
    const store = new SqliteInventoryStore({ root, namespaceKey });
    try {
      return await read(store);
    } finally {
      store.close();
    }
  }
  const databasePath = join(localStoragePaths().inventory, `${namespaceKey}.sqlite`);
  const file = await lstat(databasePath).catch(error => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (!file?.isFile()) return undefined;

  // Opening through the store lets its schema migrations run before reads. Older
  // mirrors may otherwise fail when a new projection column is queried.
  const store = new SqliteInventoryStore({ databasePath, namespaceKey });
  try {
    return await read(store);
  } finally {
    store.close();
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
    lastSuccessAt = lastSuccessAt === undefined ? result.lastSuccessAt : Math.max(lastSuccessAt, result.lastSuccessAt ?? 0);
    cursor = result.nextCursor;
  } while (cursor !== undefined);
  return { items, lastSuccessAt, partial };
}

function sourceId(namespace: string, id: string): string {
  return `${namespace}:${id}`;
}
function projectId(namespace: string, project: InventoryProject): string {
  return sourceId(namespace, `${project.platform}:${project.projectKey}`);
}
function taskId(namespace: string, id: string): string {
  return sourceId(namespace, id);
}
function splitSourceId(id: string): { namespace: string; id: string } | undefined {
  const match = id.match(/^([a-f\d]{64}):(.*)$/);
  return match && match[2] ? { namespace: match[1], id: match[2] } : undefined;
}

function providerPluginId(platform: string): string | undefined {
  return platform === 'github' || platform === 'gitlab' ? `tracker.${platform}` : undefined;
}

const REPOSITORY_PLATFORMS = new Set(['github', 'gitlab', 'gitea', 'bitbucket']);
const REPOSITORY_PLUGINS = new Set(['tracker.github', 'tracker.gitlab', 'tracker.gitea', 'tracker.bitbucket']);

export function classifyProjectKind(platform: string, pluginId?: string): ProjectKind {
  const normalized = platform.trim().toLowerCase();
  if (REPOSITORY_PLATFORMS.has(normalized)) return 'repository';
  if (pluginId && REPOSITORY_PLUGINS.has(pluginId.toLowerCase())) return 'repository';
  return 'space';
}

export function canonicalProjectMeta(project: Pick<InventoryProject, 'platform' | 'projectKey' | 'providerHost' | 'providerPluginId'>) {
  const platform = project.platform.trim().toLowerCase();
  const pluginId = project.providerPluginId ?? providerPluginId(platform);
  const kind = classifyProjectKind(platform, pluginId);
  const rawKey = project.projectKey.trim();
  const slash = rawKey.indexOf('/');
  const firstSegment = slash > 0 ? rawKey.slice(0, slash) : '';
  const looksLikeHost = kind === 'repository' && firstSegment.includes('.') && !firstSegment.startsWith('.');
  const rawHost = project.providerHost?.trim()
    || (looksLikeHost ? firstSegment : '')
    || (platform === 'github' ? 'github.com' : platform === 'gitlab' ? 'gitlab.com' : '');
  const cleanPath = looksLikeHost ? rawKey.slice(slash + 1) : rawKey;
  const hostLower = rawHost.toLowerCase();
  const isDefaultHost = hostLower === 'github.com' || hostLower === 'gitlab.com';
  const id = kind === 'repository' && hostLower
    ? `${platform}:${hostLower}/${cleanPath}`
    : `${platform}:${cleanPath}`;
  const namespace = kind === 'repository' && cleanPath.includes('/')
    ? cleanPath.slice(0, cleanPath.lastIndexOf('/'))
    : undefined;
  const webUrl = kind === 'repository' && rawHost && cleanPath && (platform === 'github' || platform === 'gitlab')
    ? `https://${rawHost}/${cleanPath}`
    : undefined;
  return {
    id,
    kind,
    path: cleanPath,
    ...(namespace ? { namespace } : {}),
    ...(isDefaultHost || !rawHost ? {} : { host: rawHost }),
    ...(webUrl ? { webUrl } : {}),
    ...(pluginId ? { providerPluginId: pluginId } : {}),
  };
}

function connectorFor(namespace: string, projects: InventoryProject[], items: InventoryItem[], lastSyncAt?: number, partial = false): Connector {
  const grouped = new Map<string, Connector['sources'][number]>();
  for (const project of projects) {
    const provider = project.platform;
    const host = project.providerHost ?? (provider === 'github' ? 'github.com' : undefined);
    const providerPlugin = project.providerPluginId ?? providerPluginId(provider);
    const connectorId = project.connectorId ?? namespace;
    const key = `${connectorId}:${providerPlugin ?? provider}:${host ?? ''}`;
    const source = grouped.get(key) ?? { provider, ...(providerPlugin ? { providerPluginId: providerPlugin } : {}), host, projectCount: 0, taskCount: 0 };
    source.projectCount += 1;
    grouped.set(key, source);
  }
  for (const item of items) {
    const provider = item.project.platform;
    const host = item.project.providerHost ?? (provider === 'github' ? 'github.com' : undefined);
    const providerPlugin = item.project.providerPluginId ?? providerPluginId(provider);
    const connectorId = item.project.connectorId ?? namespace;
    const key = `${connectorId}:${providerPlugin ?? provider}:${host ?? ''}`;
    const source = grouped.get(key) ?? { provider, ...(providerPlugin ? { providerPluginId: providerPlugin } : {}), host, projectCount: 0, taskCount: 0 };
    source.taskCount += 1;
    grouped.set(key, source);
  }
  const sources = [...grouped.values()];
  const first = sources[0];
  return {
    id: namespace,
    provider: first?.provider ?? 'inventory',
    ...(first?.providerPluginId ? { providerPluginId: first.providerPluginId } : {}),
    label: first ? `${first.provider} · ${first.host ?? '本地数据源'}` : `连接器 ${namespace.slice(0, 8)}`,
    namespace,
    ...(first?.host ? { host: first.host } : {}),
    status: partial ? 'partial' : 'ready',
    lastSyncAt: lastSyncAt === undefined ? noSyncTime : new Date(lastSyncAt).toISOString(),
    projectCount: projects.length,
    taskCount: items.length,
    sources,
  };
}
function isDate(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}
function runId(run: RawRun): string { return 'runId' in run ? run.runId : run.id; }
function projectRun(taskIdValue: string, run: RawRun): Run {
  const branch = 'runId' in run ? run.branch : run.workingBranch;
  return { id: runId(run), taskId: taskIdValue, status: run.status, startedAt: run.startedAt, ...(isDate(run.completedAt) ? { completedAt: run.completedAt } : {}), ...(typeof branch === 'string' ? { branch } : {}) };
}

async function readLocalJson(file: string): Promise<unknown> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) return undefined;
      return JSON.parse(await handle.readFile('utf8')) as unknown;
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof SyntaxError || isMissing(error) || (error as NodeJS.ErrnoException).code === 'ELOOP') return undefined;
    throw error;
  }
}
function isObject(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function isDesktopRun(value: unknown, workspace: string): value is InventoryRun {
  return isObject(value) && typeof value.id === 'string' && value.id.length > 0 && !('runId' in value)
    && (value.status === 'starting' || value.status === 'running' || value.status === 'completed' || value.status === 'failed')
    && isDate(value.startedAt) && value.workspacePath === workspace;
}
function workspaceIdentity(item: InventoryItem): ProviderIdentity | undefined {
  if (!item.project.connectorId) return undefined;
  return {
    ...(item.project.providerPluginId ? { providerPluginId: item.project.providerPluginId } : {}),
    connectorId: item.project.connectorId,
  };
}

async function desktopRuns(item: InventoryItem, directories?: Set<string>): Promise<InventoryRun[]> {
  if (directories && directories.size === 0) return [];
  const workspace = executionWorkspacePath(item.id, undefined, workspaceIdentity(item));
  const directory = workspaceDataDirectory(workspace);
  if (directories && !directories.has(directory)) return [];

  const wsJsonPath = join(directory, 'workspace.json');
  const runsJsonPath = join(directory, 'work-item-runs.json');
  if (!isCacheDisabled()) {
    const [wsFp, runsFp] = await Promise.all([fileFingerprint(wsJsonPath), fileFingerprint(runsJsonPath)]);
    if (wsFp === 'missing' || runsFp === 'missing') {
      desktopRunsCache.delete(directory);
      return [];
    }
    const fingerprint = `${wsFp}|${runsFp}`;
    const cached = desktopRunsCache.get(directory);
    if (cached && cached.fingerprint === fingerprint && cached.itemId === item.id && cached.workspace === workspace) {
      return cached.runs;
    }
    const metadata = await readLocalJson(wsJsonPath);
    if (!isObject(metadata) || metadata.taskId !== item.id || metadata.root !== workspace) {
      desktopRunsCache.set(directory, { fingerprint, itemId: item.id, workspace, runs: [] });
      return [];
    }
    const runs = await readLocalJson(runsJsonPath);
    const validRuns = Array.isArray(runs) ? runs.filter(run => isDesktopRun(run, workspace)) : [];
    desktopRunsCache.set(directory, { fingerprint, itemId: item.id, workspace, runs: validRuns });
    return validRuns;
  }

  if (!(await lstat(directory).catch(error => isMissing(error) ? undefined : Promise.reject(error)))?.isDirectory()) return [];
  const metadata = await readLocalJson(wsJsonPath);
  if (!isObject(metadata) || metadata.taskId !== item.id || metadata.root !== workspace) return [];
  const runs = await readLocalJson(runsJsonPath);
  return Array.isArray(runs) ? runs.filter(run => isDesktopRun(run, workspace)) : [];
}
function runtimeOwner(run: TaskRuntimeRecord): string | undefined {
  if (/^[1-9]\d*$/.test(run.backlogId)) return run.providerRef?.endsWith(`#${run.backlogId}`) ? run.providerRef : undefined;
  if (run.providerRef === undefined || run.providerRef === run.backlogId) return run.backlogId;
}
function runtimeKey(owner: string, providerPluginId?: string, connectorId?: string): string {
  return `${providerPluginId ?? ''}\0${connectorId ?? ''}\0${owner}`;
}
function runtimeKeyForItem(item: InventoryItem): string {
  return runtimeKey(item.id, item.project.providerPluginId, item.project.connectorId);
}
function countRuntimeKeys(items: readonly InventoryItem[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = runtimeKeyForItem(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}
async function runtimeRuns(): Promise<Map<string, TaskRuntimeRecord[]>> {
  const store = new TaskRuntimeStore();
  const cacheKey = `${store.activePath}\0${store.archivePath}`;
  let fingerprint: string | undefined;
  if (!isCacheDisabled()) {
    fingerprint = await runtimeFingerprint(store);
    const cached = runtimeSnapshotCache.get(cacheKey);
    if (cached && cached.fingerprint === fingerprint) {
      return cached.byTask;
    }
  }
  const [active, archived] = await Promise.all([store.listActive(), store.listArchive()]);
  const byRun = new Map<string, { key: string; run: TaskRuntimeRecord } | undefined>();
  for (const run of [...active, ...archived]) {
    if (!run.runId || !['running', 'completed', 'blocked', 'failed'].includes(run.status)) continue;
    const owner = runtimeOwner(run);
    if (!owner) continue;
    const identity = `${run.providerPluginId ?? ''}\0${run.connectorId ?? ''}`;
    const runKey = `${identity}\0${run.runId}`;
    const key = runtimeKey(owner, run.providerPluginId, run.connectorId);
    if (byRun.has(runKey) && byRun.get(runKey)?.key !== key) { byRun.set(runKey, undefined); continue; }
    byRun.set(runKey, { key, run });
  }
  const byTask = new Map<string, TaskRuntimeRecord[]>();
  for (const entry of byRun.values()) if (entry) byTask.set(entry.key, [...(byTask.get(entry.key) ?? []), entry.run]);
  if (fingerprint !== undefined) {
    runtimeSnapshotCache.set(cacheKey, { fingerprint, byTask });
  }
  return byTask;
}
function runsForItem(item: InventoryItem, desktop: InventoryRun[], runtime: TaskRuntimeRecord[] = []): Map<string, RawRun> {
  const runs = new Map<string, RawRun>(runtime.map(run => [run.runId, run]));
  for (const run of item.runs ?? []) runs.set(run.id, run);
  for (const run of desktop) runs.set(run.id, run);
  return runs;
}

async function readSlice(namespace: string): Promise<InventorySlice | undefined> {
  const root = localStoragePaths().root;
  const databasePath = listInventoryNamespaces(root).includes(namespace)
    ? afkDatabasePath(root)
    : join(localStoragePaths().inventory, `${namespace}.sqlite`);
  const load = () => withInventory(namespace, async store => {
    const { items, lastSuccessAt, partial } = await readPages(cursor => store.query({ cursor, limit: 200 }));
    const projects = await readPages(cursor => store.repositories({ cursor, limit: 200 }));
    return { namespace, items, partial: partial || projects.partial, projects: projects.items, lastSuccessAt };
  });
  if (isCacheDisabled()) return load();

  const fingerprint = await sqliteFingerprint(databasePath);
  const cacheKey = `${namespace}\0${databasePath}`;
  const cached = sliceCache.get(cacheKey);
  if (cached && cached.fingerprint === fingerprint) {
    return cached.slice;
  }
  const slice = await load();
  sliceCache.set(cacheKey, { fingerprint, slice });
  return slice;
}

function providerLabel(id: string): string {
  const name = id.replace(/^tracker\./, '');
  return name ? name[0].toUpperCase() + name.slice(1) : id;
}

async function providerPlugins(): Promise<ProviderPlugin[]> {
  try {
    return (await listPluginInventory())
      .filter(row => row.enabled && row.configuration !== 'invalid' && row.manifest
        && row.capabilities.some(capability => ['tracker.issue', 'tracker.provider', 'backlog.provider'].includes(capability)))
      .map(row => ({
        id: row.id,
        ...(row.connectorId ? { connectorId: row.connectorId } : {}),
        ...(row.providerPluginId ? { providerPluginId: row.providerPluginId } : {}),
        ...(row.providerHost ? { providerHost: row.providerHost } : {}),
        ...(row.providerRef ? { providerRef: row.providerRef } : {}),
        label: providerLabel(row.providerPluginId ?? row.id),
        capabilities: [...row.capabilities],
        configured: row.configuration === 'valid' || row.configuration === 'default',
      }));
  } catch {
    // Provider inventory is diagnostic metadata. A broken optional plugin must not hide local mirrors.
    return [];
  }
}


function configuredConnectorId(project: Pick<InventoryProject, 'platform' | 'providerPluginId' | 'connectorId' | 'projectKey' | 'providerHost' | 'providerProjectId'>, namespace: string, providers: readonly ProviderPlugin[]): string {
  if (project.connectorId) return project.connectorId;
  const pluginId = project.providerPluginId ?? providerPluginId(project.platform);
  if (!pluginId) return namespace;
  const matches = providers.filter(provider =>
    provider.providerPluginId === pluginId
    && (!provider.providerHost || provider.providerHost === (project.providerHost ?? (project.platform === 'github' ? 'github.com' : undefined)))
    && (!provider.providerRef || provider.providerRef === project.projectKey || provider.providerRef === project.providerProjectId));
  return matches.length === 1 && matches[0].connectorId ? matches[0].connectorId : namespace;
}

export async function readInventory(): Promise<Snapshot> {
  const configuredConnectors = readConfiguredConnectors();
  const empty = { connectors: mergeConnectors([], configuredConnectors), providers: [], projects: [], tasks: [], runs: [], updatedAt: noSyncTime };
  let namespaces: string[];
  try { namespaces = await inventoryNamespaces(); }
  catch (error) { return { ...empty, warning: error instanceof Error ? error.message : '无法发现连接器。' }; }
  if (!namespaces.length) return { ...empty, warning: '找不到本机连接器数据。请先配置一个数据源连接器。' };

  const workspaces = dirname(workspaceDataDirectory('.'));
  const directories = new Set((await readdir(workspaces, { withFileTypes: true }).catch(error => isMissing(error) ? [] : Promise.reject(error)))
    .filter(entry => entry.isDirectory()).map(entry => join(workspaces, entry.name)));
  const providers = await providerPlugins();

  let snapshotFingerprint: string | undefined;
  if (!isCacheDisabled()) {
    const root = localStoragePaths().root;
    const inventoryDir = localStoragePaths().inventory;
    const unifiedSet = new Set(listInventoryNamespaces(root));
    const runtimeStore = new TaskRuntimeStore();
    const sortedDirs = [...directories].sort();
    const [sliceFps, runtimeFp, workspaceFps] = await Promise.all([
      Promise.all(namespaces.map(async ns => `${ns}:${await sqliteFingerprint(unifiedSet.has(ns) ? afkDatabasePath(root) : join(inventoryDir, `${ns}.sqlite`))}`)),
      runtimeFingerprint(runtimeStore),
      Promise.all(sortedDirs.map(async dir => `${dir}:${await fileFingerprint(join(dir, 'workspace.json'))}:${await fileFingerprint(join(dir, 'work-item-runs.json'))}`)),
    ]);
    snapshotFingerprint = JSON.stringify({
      envNamespace: process.env.AFK_INVENTORY_NAMESPACE ?? '',
      inventoryDir,
      slices: sliceFps,
      runtime: runtimeFp,
      workspaces: workspaceFps,
      connectors: configuredConnectors,
      providers,
    });
    if (snapshotCache && snapshotCache.fingerprint === snapshotFingerprint) {
      return snapshotCache.snapshot;
    }
  }

  const slices = (await Promise.all(namespaces.map(namespace => readSlice(namespace)))).filter((slice): slice is InventorySlice => Boolean(slice));
  if (!slices.length) return { ...empty, warning: '找不到可读取的连接器数据。' };

  const runtime = await runtimeRuns();
  const runtimeKeyCounts = countRuntimeKeys(slices.flatMap(slice => slice.items));
  const rawConnectors = slices.map(slice => connectorFor(slice.namespace, slice.projects, slice.items, slice.lastSuccessAt, slice.partial));
  const connectors = mergeConnectors(rawConnectors, configuredConnectors);
  const projectsByCanonical = new Map<string, Project>();
  const sliceProjectToCanonical = new Map<string, string>();
  const branchesByCanonical = new Map<string, Set<string>>();
  const isPullItem = (webUrl?: string) => Boolean(webUrl && /(?:\/pull\/|\/-\/merge_requests\/)[1-9]\d*(?:[/?#]|$)/i.test(webUrl));
  const newerIso = (current: string | undefined, candidate: string | undefined): string | undefined => {
    if (!candidate) return current;
    const candidateMs = Date.parse(candidate);
    if (!Number.isFinite(candidateMs)) return current;
    if (!current) return candidate;
    const currentMs = Date.parse(current);
    return !Number.isFinite(currentMs) || candidateMs > currentMs ? candidate : current;
  };
  const mergeProjectMeta = (target: Project, source: InventoryProject) => {
    if (!target.defaultBranch && source.defaultBranch) target.defaultBranch = source.defaultBranch;
    if (!target.description && source.description) target.description = source.description;
    if (!target.language && source.language) target.language = source.language;
    if (!target.visibility && source.visibility) target.visibility = source.visibility;
    if (!target.license && source.license) target.license = source.license;
    if (target.stars === undefined && typeof source.stars === 'number') target.stars = source.stars;
    if (target.forks === undefined && typeof source.forks === 'number') target.forks = source.forks;
    if (target.branchCount === undefined && typeof source.branchCount === 'number') target.branchCount = source.branchCount;
    const updatedAt = newerIso(target.updatedAt, source.updatedAt);
    if (updatedAt) target.updatedAt = updatedAt;
  };
  const registerProject = (namespace: string, project: InventoryProject): string => {
    const sliceKey = projectId(namespace, project);
    const existingCanonical = sliceProjectToCanonical.get(sliceKey);
    if (existingCanonical) {
      const target = projectsByCanonical.get(existingCanonical);
      if (target) mergeProjectMeta(target, project);
      return existingCanonical;
    }
    const meta = canonicalProjectMeta(project);
    sliceProjectToCanonical.set(sliceKey, meta.id);
    const existing = projectsByCanonical.get(meta.id);
    if (existing) {
      if (!existing.sourceIds?.includes(sliceKey)) existing.sourceIds = [...(existing.sourceIds ?? []), sliceKey];
      mergeProjectMeta(existing, project);
      return meta.id;
    }
    const connectorId = configuredConnectorId(project, namespace, providers);
    const created: Project = {
      id: meta.id,
      name: project.name,
      platform: project.platform,
      kind: meta.kind,
      path: meta.path,
      ...(meta.namespace ? { namespace: meta.namespace } : {}),
      ...(meta.host ? { host: meta.host } : {}),
      ...(meta.webUrl ? { webUrl: meta.webUrl } : {}),
      taskCount: 0,
      issueCount: 0,
      pullCount: 0,
      connectorId,
      ...(meta.providerPluginId ? { providerPluginId: meta.providerPluginId } : {}),
      ...(project.providerHost ? { providerHost: project.providerHost } : {}),
      sourceIds: [sliceKey],
    };
    mergeProjectMeta(created, project);
    projectsByCanonical.set(meta.id, created);
    return meta.id;
  };
  for (const slice of slices) {
    for (const project of slice.projects) registerProject(slice.namespace, project);
  }
  const tasks: Snapshot['tasks'] = [];
  const runs: Run[] = [];
  for (const slice of slices) {
    const known = new Set(slice.items.map(item => item.id));
    for (const item of slice.items) {
      const publicId = taskId(slice.namespace, item.id);
      const canonicalProjectId = registerProject(slice.namespace, item.project);
      const canonicalProject = projectsByCanonical.get(canonicalProjectId);
      if (canonicalProject) {
        canonicalProject.taskCount = (canonicalProject.taskCount ?? 0) + 1;
        if (isPullItem(item.webUrl)) canonicalProject.pullCount = (canonicalProject.pullCount ?? 0) + 1;
        else canonicalProject.issueCount = (canonicalProject.issueCount ?? 0) + 1;
        const nextUpdated = newerIso(canonicalProject.updatedAt, item.updatedAt);
        if (nextUpdated) canonicalProject.updatedAt = nextUpdated;
      }
      const deps = item.dependsOn.map(dep => known.has(dep) ? taskId(slice.namespace, dep) : dep);
      const parentId = item.parentId && known.has(item.parentId) ? taskId(slice.namespace, item.parentId) : item.parentId;
      tasks.push({ id: publicId, title: item.title, projectId: canonicalProjectId, issueNumber: item.issueNumber, state: item.state ?? '', dependsOn: deps, connectorId: configuredConnectorId(item.project, slice.namespace, providers), ...(item.project.providerPluginId ?? providerPluginId(item.project.platform) ? { providerPluginId: item.project.providerPluginId ?? providerPluginId(item.project.platform) } : {}), providerRef: item.providerRef, ...(item.webUrl ? { webUrl: item.webUrl } : {}), ...(parentId === undefined ? {} : { parentId }), ...(item.kind === 'prd' ? { kind: item.kind } : {}) });
      const key = runtimeKeyForItem(item);
      const records = runtimeKeyCounts.get(key) === 1 ? runtime.get(key) : undefined;
      const agents = new Map(records?.map(record => [record.runId, record.agentProvider]));
      for (const run of runsForItem(item, await desktopRuns(item, directories), records).values()) {
        const projected = projectRun(publicId, run);
        const agent = agents.get(projected.id);
        if (typeof agent === 'string' && /^[a-z][a-z0-9._-]{0,48}$/i.test(agent)) projected.agent = agent;
        runs.push(projected);
        if (projected.branch) {
          const branchSet = branchesByCanonical.get(canonicalProjectId) ?? new Set<string>();
          branchSet.add(projected.branch);
          branchesByCanonical.set(canonicalProjectId, branchSet);
        }
        if (canonicalProject) {
          const nextUpdated = newerIso(canonicalProject.updatedAt, projected.completedAt ?? projected.startedAt);
          if (nextUpdated) canonicalProject.updatedAt = nextUpdated;
        }
      }
    }
  }
  for (const [canonicalId, branchSet] of branchesByCanonical) {
    const project = projectsByCanonical.get(canonicalId);
    if (project && branchSet.size > 0) project.activeBranchCount = branchSet.size;
  }
  const projects = [...projectsByCanonical.values()];
  const lastSync = slices.map(slice => slice.lastSuccessAt ?? 0).filter(Boolean);
  const snapshot: Snapshot = { connectors, providers, projects, tasks, runs, ...(slices.some(slice => slice.partial) && { warning: '部分连接器尚未同步完整，任务、依赖和统计可能有缺失。' }), updatedAt: lastSync.length ? new Date(Math.max(...lastSync)).toISOString() : noSyncTime };
  if (snapshotFingerprint !== undefined) {
    const postRoot = localStoragePaths().root;
    const postInventoryDir = localStoragePaths().inventory;
    const postUnified = new Set(listInventoryNamespaces(postRoot));
    const postSliceFps = await Promise.all(namespaces.map(async ns => `${ns}:${await sqliteFingerprint(postUnified.has(ns) ? afkDatabasePath(postRoot) : join(postInventoryDir, `${ns}.sqlite`))}`));
    snapshotCache = {
      fingerprint: JSON.stringify({ ...JSON.parse(snapshotFingerprint), slices: postSliceFps }),
      snapshot,
    };
  }
  return snapshot;
}

async function hasSiblingItem(namespace: string, selectedItem: InventoryItem): Promise<boolean> {
  const namespaces = await inventoryNamespaces();
  const candidates: InventoryItem[] = [selectedItem];
  for (const candidate of namespaces) {
    if (candidate === namespace) continue;
    const item = await withInventory(candidate, store => store.get(selectedItem.id));
    if (item?.id === selectedItem.id) candidates.push(item);
  }
  return (countRuntimeKeys(candidates).get(runtimeKeyForItem(selectedItem)) ?? 0) > 1;
}

async function findItem(publicTaskId: string): Promise<{ namespace: string; id: string; item: InventoryItem } | undefined> {
  const selected = splitSourceId(publicTaskId);
  if (!selected) return undefined;
  const item = await withInventory(selected.namespace, store => store.get(selected.id));
  return item && item.id === selected.id ? { ...selected, item } : undefined;
}

export async function taskDetails(taskId: string): Promise<TaskDetails | undefined> {
  const selected = await findItem(taskId);
  if (!selected) return undefined;
  const providers = await providerPlugins();
  return { description: redact(selected.item.description ?? ''), executionMode: selected.item.executionMode, eligible: selected.item.kind !== 'prd' && selected.item.executionEligible, connectorId: configuredConnectorId(selected.item.project, selected.namespace, providers), providerPluginId: selected.item.project.providerPluginId ?? providerPluginId(selected.item.project.platform), provider: selected.item.project.platform, providerRef: selected.item.providerRef };
}

export async function resolveRun(taskId: string, requestedRunId: string): Promise<{ item: InventoryItem; run: InventoryRun } | undefined> {
  if (!taskId || !requestedRunId) return undefined;
  const selected = await findItem(taskId);
  if (!selected) return undefined;
  const desktop = await desktopRuns(selected.item);
  const localRun = runsForItem(selected.item, desktop).get(requestedRunId);
  const runtime = await runtimeRuns();
  const ambiguous = await hasSiblingItem(selected.namespace, selected.item);
  const run = localRun ?? (!ambiguous ? runtime.get(runtimeKeyForItem(selected.item))?.find(candidate => candidate.runId === requestedRunId) : undefined);
  if (run === undefined) return undefined;
  if (!('runId' in run)) return { item: selected.item, run };
  return { item: selected.item, run: { id: run.runId, status: run.status === 'blocked' ? 'failed' : run.status, startedAt: run.startedAt, ...(isDate(run.completedAt) ? { completedAt: run.completedAt } : {}), ...(typeof run.branch === 'string' ? { workingBranch: run.branch } : {}) } };
}
