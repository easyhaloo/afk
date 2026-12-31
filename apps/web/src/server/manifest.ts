import { execFile } from 'node:child_process';
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { canonicalProjectKey, parseCanonicalProject, parseWorkItemId } from '@afk/runtime/domain/work-item/identity';
import { createGlobalWorkItemCatalogs, resolveProviderAccountIdentities } from '@afk/runtime/infrastructure/provider/tracker-provider-factory';
import type { ProviderCatalog } from '@afk/runtime/domain/work-item/provider-types';
import { listPluginInventory } from '@afk/runtime/plugin-sdk';
import { afkDatabasePath, inventoryTablePrefix, listInventoryNamespaces, localStoragePaths, providerHost, requireNodeSqlite, verifiedInventoryNamespace } from '@afk/runtime/storage';
import type { PlanItem, Receipt } from '../chatTypes.js';
import { redact } from './redact.js';

const cli = fileURLToPath(new URL('../../../cli/dist/index.js', import.meta.url));
const invoke = promisify(execFile);
const command = 'backlog.sync.manifest';
const taskRef = /^T[1-9]\d*$/;
const keyPattern = /^[A-Za-z\d][A-Za-z\d._:-]{0,127}$/;
const namespacePattern = /^[a-f\d]{64}$/;

type ManifestItem = PlanItem & { executionMode: 'hitl' | 'afk'; kind?: 'prd' };
type Scope = { platform: 'github' | 'gitlab'; host: string };

function projectScope(project: string): Scope {
  const { platform, projectKey, projectId, host } = parseCanonicalProject(project);
  if (platform === 'geelib') throw new Error('Unsupported platform');
  const effectiveHost = platform === 'github' ? 'github.com' : providerHost(host ?? 'gitlab.com');
  if (canonicalProjectKey(platform, projectId, effectiveHost) !== projectKey
      || !projectId.split('/').every(segment => /^[a-z\d_.-]+$/i.test(segment))) {
    throw new Error('Invalid canonical project');
  }
  return { platform, host: effectiveHost };
}

function prepare(items: PlanItem[], executionMode: 'hitl' | 'afk' = 'hitl'): { manifest: ManifestItem[]; scope: Scope } {
  const mode: 'hitl' | 'afk' = executionMode === 'afk' ? 'afk' : 'hitl';
  const root = items.find(item => item.ref === 'P');
  if (!root) throw new Error('Missing P');
  const scope = projectScope(root.project);
  const inScope = (project: string) => {
    const target = projectScope(project);
    return target.platform === scope.platform && target.host === scope.host;
  };
  const refs = new Set(items.map(item => item.ref));
  if (refs.size !== items.length) throw new Error('Duplicate ref');
  const manifest = items.map(({ ref, project, title, description, dependsOn, parentId }) => {
    const parent = ref === 'P';
    if (!(parent ? parentId === undefined : taskRef.test(ref) && parentId === 'P')
        || !inScope(project) || !title.trim() || !description.trim() || !Array.isArray(dependsOn)) {
      throw new Error('Invalid manifest item');
    }
    for (const dependency of dependsOn) {
      if (refs.has(dependency)) continue;
      const { platform, projectKey } = parseWorkItemId(dependency);
      if (!inScope(`${platform}:${projectKey}`)) throw new Error('Unsupported dependency scope');
    }
    return {
      ref, project, title, description, dependsOn: [...dependsOn], executionMode: mode,
      ...(parent ? {} : { parentId: 'P' }),
      ...(parent && items.length > 1 ? { kind: 'prd' as const } : {}),
    };
  });
  return { manifest, scope };
}

async function ownsInventory(namespace: string): Promise<boolean> {
  const root = localStoragePaths().root;
  const unified = listInventoryNamespaces(root).includes(namespace);
  const path = unified ? afkDatabasePath(root) : join(localStoragePaths().inventory, `${namespace}.sqlite`);
  if (!(await lstat(path)).isFile()) return false;
  const { DatabaseSync } = requireNodeSqlite<typeof import('node:sqlite')>(createRequire(import.meta.url));
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const metaTable = unified ? `${inventoryTablePrefix(namespace)}inventory_meta` : 'inventory_meta';
    const meta = db.prepare(`SELECT namespace_key, namespace_kind FROM ${metaTable} WHERE singleton = 1`).get();
    return meta?.namespace_key === namespace && meta.namespace_kind === 'authenticated';
  } finally {
    db.close();
  }
}

function cliEnvironment(inheritConfiguredCredentials = false): NodeJS.ProcessEnv {
  if (inheritConfiguredCredentials) {
    const env = { ...process.env };
    // Never allow the child process to load arbitrary Node code or alter module
    // resolution. Provider credentials may still be referenced by plugins via
    // environment references and are intentionally kept out of argv/files.
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    return env;
  }
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['HOME', 'USERPROFILE', 'PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'SystemRoot', 'AFK_INVENTORY_NAMESPACE']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

async function verifiedWriteEnvironment(
  scope: Scope,
  requestedNamespace?: string,
  requestedConnectorId?: string,
  pluginCatalogs: readonly ProviderCatalog[] = [],
): Promise<NodeJS.ProcessEnv | undefined> {
  const namespace = requestedNamespace ?? process.env.AFK_INVENTORY_NAMESPACE;
  if (!namespace || !namespacePattern.test(namespace) || !await ownsInventory(namespace)) return undefined;

  if (requestedConnectorId) {
    const configured = await listPluginInventory().catch(() => []);
    const providerId = `tracker.${scope.platform}`;
    // An explicit connector is the safe multi-account path. The CLI receives
    // only this stable id and resolves its configured credential itself.
    const connector = configured.find(row => row.enabled && row.configuration !== 'invalid'
      && row.connectorId === requestedConnectorId && row.providerPluginId === providerId
      && (!row.providerHost || row.providerHost === scope.host));
    if (!connector) return undefined;
    const catalogs = createGlobalWorkItemCatalogs(scope.platform, undefined, pluginCatalogs)
      .filter(catalog => catalog.providerPluginId === providerId
        && catalog.connectorId === requestedConnectorId);
    if (catalogs.length !== 1 || !catalogs[0].getAccountIdentity) return undefined;
    const resolution = await resolveProviderAccountIdentities(catalogs);
    const identity = resolution.identities[0];
    if (resolution.failures.length || !identity
      || identity.platform !== scope.platform
      || providerHost(identity.host) !== scope.host
      || verifiedInventoryNamespace([identity]) !== namespace) return undefined;
    const env = cliEnvironment(true);
    env.AFK_INVENTORY_NAMESPACE = namespace;
    return env.AFK_INVENTORY_NAMESPACE === namespace ? env : undefined;
  }

  // Keep the legacy environment-based path for older callers. It remains
  // account-verified and never applies when a connector was explicitly chosen.
  const env = cliEnvironment();
  env.AFK_INVENTORY_NAMESPACE = namespace;
  if (env.AFK_INVENTORY_NAMESPACE !== namespace) return undefined;
  if (scope.platform === 'github') {
    const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
    if (!token?.trim()) return undefined;
    env.GITHUB_TOKEN = token;
  } else {
    const token = process.env.GITLAB_TOKEN;
    const url = process.env.GITLAB_URL ?? 'https://gitlab.com';
    if (!token?.trim() || (/^\w+:\/\//.test(url) && !/^https:\/\//i.test(url)) || providerHost(url) !== scope.host) return undefined;
    env.GITLAB_TOKEN = token;
    env.GITLAB_URL = `https://${scope.host}`;
  }

  const catalogs = createGlobalWorkItemCatalogs('all', undefined, pluginCatalogs);
  let timer: number | NodeJS.Timeout | undefined;
  try {
    const resolution = await Promise.race([
      resolveProviderAccountIdentities(catalogs),
      new Promise<undefined>(resolve => { timer = setTimeout(resolve, 12_000); }),
    ]);
    if (resolution && !resolution.failures.length
        && verifiedInventoryNamespace(resolution.identities) === namespace
        && resolution.identities.some(identity => identity?.platform === scope.platform && providerHost(identity.host) === scope.host)
        && process.env.AFK_INVENTORY_NAMESPACE === namespace) return env;
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function readReceipt(stdout: string, manifest: ManifestItem[], dryRun: boolean): Receipt {
  const envelope = object(JSON.parse(stdout));
  const data = object(envelope?.data);
  if (envelope?.kind !== command || envelope.ok !== true || data?.dryRun !== (dryRun ? true : undefined) || !Array.isArray(data?.records)) {
    throw new Error('Invalid CLI receipt');
  }
  const expected = new Map(manifest.map(item => [item.ref, item]));
  const found = new Map<string, Receipt['entries'][number]>();
  const ids = new Set<string>();
  let incomplete = false;
  for (const value of data.records as unknown[]) {
    const record = object(value);
    const item = object(record?.item);
    const ref = item?.ref;
    if (typeof ref !== 'string' || !record || !expected.has(ref) || found.has(ref) || record.project !== expected.get(ref)?.project) {
      incomplete = true;
      continue;
    }
    if (dryRun) {
      if (record.planned === true) found.set(ref, { ref, status: 'planned' });
      continue;
    }
    try {
      const { id, platform, projectKey } = parseWorkItemId(record.id);
      if (`${platform}:${projectKey}` !== record.project || redact(id) !== id || ids.has(id)) continue;
      found.set(ref, { ref, id, status: 'created' });
      ids.add(id);
    } catch {
      // Keep any other confirmed IDs in the receipt.
    }
  }
  if (incomplete || found.size !== expected.size) {
    if (dryRun) throw new Error('Incomplete CLI preview');
    return uncertain(manifest, found);
  }
  return dryRun
    ? { status: 'preview', text: 'AFK 已完成清单预检。实际写入权限在提交时判定。', entries: [...found.values()] }
    : { status: 'created', text: 'AFK 已确认清单中的工作项。', entries: [...found.values()] };
}

function failed(text: string, manifest: ManifestItem[] = []): Receipt {
  return { status: 'failed', text, entries: manifest.map(({ ref }) => ({ ref, status: 'not_started' })) };
}

function uncertain(manifest: ManifestItem[], found = new Map<string, Receipt['entries'][number]>()): Receipt {
  return {
    status: 'uncertain',
    text: 'AFK 未能确认全部写入结果，部分工作项或关系可能已写入。请先用原操作的幂等键核实结果。',
    entries: manifest.map(({ ref }) => found.get(ref) ?? { ref, status: 'uncertain' }),
  };
}

function launchRefused(error: unknown): boolean {
  const code = object(error)?.code;
  return code === 'ENOENT' || code === 'EACCES' || code === 'ENOEXEC';
}

/**
 * Only the API's explicit confirmation path may call this with dryRun: false.
 *
 * `@afk/runtime/backlog` and `@afk/application` do not currently export a full
 * `syncBacklogManifest` use case (the command handler lives in `apps/cli`), and
 * in-process `createManagementProviders` shares global `process.env` credentials.
 * Keeping the isolated CLI subprocess preserves `NODE_OPTIONS`/`NODE_PATH`
 * stripping, per-call credential scoping, `0o600` temp files, and `SIGKILL` timeouts.
 */
export async function syncManifest(
  items: PlanItem[],
  key: string,
  dryRun: boolean,
  namespace?: string,
  connectorId?: string,
  pluginCatalogs: readonly ProviderCatalog[] = [],
  executionMode: 'hitl' | 'afk' = 'hitl',
): Promise<Receipt> {
  let prepared: ReturnType<typeof prepare>;
  try {
    if (typeof dryRun !== 'boolean' || typeof key !== 'string' || !keyPattern.test(key)) throw new Error('Invalid operation');
    prepared = prepare(items, executionMode);
  } catch {
    return failed('清单格式、仓库或关系无效。父子与前置关系须在同一 GitHub 或 GitLab 实例内。');
  }
  const { manifest, scope } = prepared;
  let env: NodeJS.ProcessEnv | undefined;
  try {
    env = dryRun ? cliEnvironment() : await verifiedWriteEnvironment(scope, namespace, connectorId, pluginCatalogs);
  } catch {
    // Provider/config errors can include credentials. Use a fixed diagnostic.
  }
  if (!env) return failed('无法确认 AFK CLI 凭据与当前 inventory 账号一致，未启动写入。', manifest);

  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), 'afk-web-manifest-'));
    const path = join(directory, 'manifest.yml');
    // JSON is a YAML subset and round-trips arbitrary descriptions safely.
    await writeFile(path, JSON.stringify(manifest), { mode: 0o600, flag: 'wx' });
    try {
      const { stdout } = await invoke(process.execPath, [cli, 'backlog', 'sync', 'manifest', path,
        '--idempotency-key', key, '--json', ...(connectorId ? ['--connector', connectorId] : []), ...(dryRun ? ['--dry-run'] : [])], {
        cwd: directory, env, encoding: 'utf8', timeout: dryRun ? 15_000 : 120_000,
        killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
      });
      return readReceipt(stdout, manifest, dryRun);
    } catch (error) {
      if (launchRefused(error)) return failed('无法启动本地 AFK CLI。', manifest);
      return dryRun ? failed('AFK 清单预检失败，请检查清单和本地 CLI。', manifest) : uncertain(manifest);
    }
  } catch {
    return failed('无法准备本地 AFK 清单。', manifest);
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
