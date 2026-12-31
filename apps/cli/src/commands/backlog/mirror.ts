import type { InventoryItem, InventoryProject, InventorySnapshot } from '@afk/application';
import { toGlobalWorkItems } from '@afk/runtime/application/work-item/inventory-items';
import type {
  GlobalWorkItem,
  GlobalWorkItemInventoryResult,
  InventoryDiagnostic,
  ProviderCatalog,
} from '@afk/runtime/domain/work-item/provider-types';
import { collectGlobalWorkItemInventory } from '@afk/runtime/infrastructure/provider/inventory';
import {
  createGlobalWorkItemCatalogs,
  resolveProviderAccountIdentities,
  type GlobalTrackerPlatform,
  type TrackerPlatform,
} from '@afk/runtime/infrastructure/provider/tracker-provider-factory';
import { recordTrackerActivity, trackerIdentityOf } from '@afk/runtime/infrastructure/tracker/store';
import { SqliteInventoryStore, verifiedInventoryNamespace } from '@afk/runtime/storage';

/**
 * Teach the local tracker index what an inventory found.
 *
 * An inventory touches every project the credentials reach, so it is the
 * cheapest way to learn which issues live where. Later commands resolve a
 * bare issue id through that index.
 */
export function recordInventory(items: readonly GlobalWorkItem[]): void {
  const groups = new Map<string, {
    platform: TrackerPlatform;
    project: string;
    host?: string;
    issues: Array<{ id: string; title?: string }>;
  }>();
  for (const item of items) {
    const identity = trackerIdentityOf(item.project);
    const key = `${item.project.platform}:${identity.host ?? ''}:${identity.project}`;
    const group = groups.get(key) ?? {
      platform: item.project.platform,
      project: identity.project,
      host: identity.host,
      issues: [] as Array<{ id: string; title?: string }>,
    };
    group.issues.push({ id: String(item.issueNumber), title: item.title });
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    recordTrackerActivity({ ...group, cwd: process.cwd() });
  }
}

/**
 * Publish the collected inventory to the local SQLite mirror.
 *
 * Publishing is best effort. The mirror is a cache, not the source of truth,
 * so a failure is reported as a diagnostic instead of aborting the command.
 *
 * The namespace identifies the whole account set. When an account cannot be
 * verified there is no stable user id for it, and a store opened for the
 * remaining accounts would be the wrong store for whichever account the
 * unverified one turns out to be — so nothing is published until every
 * account in the set is verified.
 */
export async function persistInventory(
  catalogs: readonly ProviderCatalog[],
  result: GlobalWorkItemInventoryResult,
  root?: string,
): Promise<InventoryDiagnostic[]> {
  const diagnostics: InventoryDiagnostic[] = [];
  const resolution = await resolveProviderAccountIdentities(catalogs);

  for (const [index, catalog] of catalogs.entries()) {
    const identity = resolution.identities[index];
    if (!identity) {
      const failure = resolution.failures.find(candidate => candidate.platform === catalog.platform && candidate.scopeKey === catalog.scopeKey
        && candidate.providerPluginId === catalog.providerPluginId && candidate.connectorId === catalog.connectorId);
      diagnostics.push({
        platform: catalog.platform,
        ...(catalog.providerPluginId ? { providerPluginId: catalog.providerPluginId } : {}),
        ...(catalog.connectorId ? { connectorId: catalog.connectorId } : {}),
        projectKey: catalog.scopeKey,
        code: 'inventory_identity_unverified',
        message: failure?.message ?? `Verified ${catalog.platform} account identity is unavailable for ${catalog.scopeKey}`,
        retryable: true,
      });
      continue;
    }

    const namespaceKey = verifiedInventoryNamespace([identity]);
    if (!namespaceKey) continue;
    const store = new SqliteInventoryStore({ root, namespaceKey });
    let current: ProviderCatalog | undefined = catalog;
    try {
      const projects = result.projects.filter(project => projectBelongsToCatalog(project, catalog));
      const projectKeys = new Set(projects.map(project => project.projectKey));
      const items = result.items.filter(item => projectBelongsToCatalog(item.project, catalog));
      const catalogDiagnostics = result.diagnostics.filter(diagnostic =>
        diagnostic.platform === catalog.platform
        && (!diagnostic.providerPluginId || diagnostic.providerPluginId === catalog.providerPluginId)
        && (!diagnostic.connectorId || diagnostic.connectorId === catalog.connectorId)
        && (!diagnostic.projectKey || diagnostic.projectKey === catalog.scopeKey || projectKeys.has(diagnostic.projectKey)));
      const snapshot: InventorySnapshot = {
        items: items as unknown as InventoryItem[],
        projects: projects as unknown as InventoryProject[],
        diagnostics: catalogDiagnostics,
        complete: result.complete && catalogDiagnostics.length === 0,
      };
      const attempt = await store.begin({ platform: catalog.platform, providerPluginId: catalog.providerPluginId, connectorId: catalog.connectorId, host: identity.host, kind: 'catalog' });
      await store.publish(attempt, snapshot);
    } catch (error) {
      diagnostics.push({
        platform: current.platform,
        ...(current.providerPluginId ? { providerPluginId: current.providerPluginId } : {}),
        ...(current.connectorId ? { connectorId: current.connectorId } : {}),
        projectKey: current.scopeKey,
        code: 'inventory_publish_failed',
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
      });
    } finally {
      store.close();
    }
  }
  return diagnostics;
}

function projectBelongsToCatalog(project: { platform: string; providerHost?: string; providerPluginId?: string; connectorId?: string }, catalog: ProviderCatalog): boolean {
  return project.platform === catalog.platform
    && (project.providerPluginId === undefined || project.providerPluginId === catalog.providerPluginId)
    && (project.connectorId === undefined || project.connectorId === catalog.connectorId)
    && (project.providerHost ?? catalog.scopeKey) === catalog.scopeKey;
}

/** Deterministic diagnostic sort key for inventory output. */
export function compareInventoryDiagnostics(left: InventoryDiagnostic, right: InventoryDiagnostic): number {
  return left.platform.localeCompare(right.platform)
    || left.projectKey.localeCompare(right.projectKey)
    || left.code.localeCompare(right.code);
}

/** Open every verified Connector mirror independently. */
async function openInventoryMirrors(): Promise<SqliteInventoryStore[]> {
  const catalogs = createGlobalWorkItemCatalogs('all');
  const resolution = await resolveProviderAccountIdentities(catalogs);
  const stores: SqliteInventoryStore[] = [];
  const namespaces = new Set<string>();
  for (const identity of resolution.identities) {
    const namespaceKey = verifiedInventoryNamespace(identity ? [identity] : []);
    if (namespaceKey && !namespaces.has(namespaceKey)) {
      namespaces.add(namespaceKey);
      stores.push(new SqliteInventoryStore({ namespaceKey }));
    }
  }
  return stores;
}

/**
 * The parent, its children and the dependencies they wait on, as the local
 * mirrors hold them.
 */
export async function readChildrenFromMirror(
  parentId: string,
): Promise<{ items: readonly GlobalWorkItem[]; lastSuccessAt?: number } | undefined> {
  const stores = await openInventoryMirrors();
  if (!stores.length) return undefined;
  try {
    const pages = await Promise.all(stores.map(async store => {
      const page = await store.query({ parentId });
      const parent = await store.get(parentId);
      const items = toGlobalWorkItems([...(parent ? [parent] : []), ...page.items]);
      const dependencyIds = new Set(items.flatMap(item => item.dependsOn.map(String)));
      const dependencies = await Promise.all([...dependencyIds].map(async id => store.get(id)));
      return { items: [...items, ...toGlobalWorkItems(dependencies.filter((item): item is NonNullable<typeof item> => item !== undefined))], lastSuccessAt: page.lastSuccessAt };
    }));
    const lastSuccessAt = pages.map(page => page.lastSuccessAt ?? 0).filter(Boolean);
    return { items: pages.flatMap(page => page.items), ...(lastSuccessAt.length ? { lastSuccessAt: Math.max(...lastSuccessAt) } : {}) };
  } finally {
    for (const store of stores) store.close();
  }
}

/**
 * Collect the work items again and publish them to the mirror.
 *
 * Publishing is best effort. The answer does not depend on the mirror being
 * writable, so a failed publish costs the cache but not the query.
 */
export async function collectWorkItems(): Promise<{ items: readonly GlobalWorkItem[] } | undefined> {
  const catalogs = createGlobalWorkItemCatalogs('all');
  const collected = await collectGlobalWorkItemInventory(catalogs);
  await persistInventory(catalogs, collected);
  return { items: collected.items };
}

/**
 * The work items every project of one platform the credentials reach, when
 * they can be collected completely.
 *
 * A PRD's slices live in the repositories the work touches, so a list that
 * covers one repository cannot answer what a PRD accumulates. An incomplete
 * collection is not an answer either: it would hide slices. A relationship
 * never crosses platforms, so the PRD's own platform is the one to collect.
 */
export async function collectGlobalSlices(platform: GlobalTrackerPlatform): Promise<{ items: readonly GlobalWorkItem[] } | undefined> {
  try {
    const collected = await collectGlobalWorkItemInventory(createGlobalWorkItemCatalogs(platform));
    return collected.complete ? { items: collected.items } : undefined;
  } catch {
    return undefined;
  }
}
