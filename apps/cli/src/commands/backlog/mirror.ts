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
  const namespaceKey = verifiedInventoryNamespace(resolution.identities);
  if (!namespaceKey) {
    for (const failure of resolution.failures) {
      diagnostics.push({
        platform: failure.platform,
        projectKey: failure.scopeKey,
        code: 'inventory_identity_unverified',
        message: failure.message,
        retryable: true,
      });
    }
    return diagnostics;
  }
  const store = new SqliteInventoryStore({ root, namespaceKey });
  let current: ProviderCatalog | undefined;
  try {
    for (const [index, catalog] of catalogs.entries()) {
      current = catalog;
      const identity = resolution.identities[index];
      if (!identity) continue;
      const host = identity.host;
      const projects = result.projects.filter(project => project.platform === catalog.platform && (project.providerHost ?? catalog.scopeKey) === catalog.scopeKey);
      const projectKeys = new Set(projects.map(project => project.projectKey));
      const items = result.items.filter(item => item.project.platform === catalog.platform && (item.project.providerHost ?? catalog.scopeKey) === catalog.scopeKey);
      const catalogDiagnostics = result.diagnostics.filter(diagnostic =>
        diagnostic.platform === catalog.platform
        && (!diagnostic.projectKey || diagnostic.projectKey === catalog.scopeKey || projectKeys.has(diagnostic.projectKey)));
      const snapshot: InventorySnapshot = {
        items: items as unknown as InventoryItem[],
        projects: projects as unknown as InventoryProject[],
        diagnostics: catalogDiagnostics,
        complete: result.complete && catalogDiagnostics.length === 0,
      };
      const attempt = await store.begin({ platform: catalog.platform, host, kind: 'catalog' });
      await store.publish(attempt, snapshot);
    }
  } catch (error) {
    const scope = current ?? catalogs[0];
    diagnostics.push({
      platform: scope?.platform ?? 'gitlab',
      projectKey: scope?.scopeKey ?? '',
      code: 'inventory_publish_failed',
      message: error instanceof Error ? error.message : String(error),
      retryable: true,
    });
  } finally {
    store.close();
  }
  return diagnostics;
}

/** Deterministic diagnostic sort key for inventory output. */
export function compareInventoryDiagnostics(left: InventoryDiagnostic, right: InventoryDiagnostic): number {
  return left.platform.localeCompare(right.platform)
    || left.projectKey.localeCompare(right.projectKey)
    || left.code.localeCompare(right.code);
}

/**
 * Open the local mirror of the work item inventory.
 *
 * The mirror is stored per account set, so it can only be opened when every
 * account is verified. Without one the query falls back to the providers.
 */
async function openInventoryMirror(): Promise<SqliteInventoryStore | undefined> {
  const catalogs = createGlobalWorkItemCatalogs('all');
  const resolution = await resolveProviderAccountIdentities(catalogs);
  const namespaceKey = verifiedInventoryNamespace(resolution.identities);
  if (!namespaceKey) return undefined;
  return new SqliteInventoryStore({ namespaceKey });
}

/**
 * The parent, its children and the dependencies they wait on, as the local
 * mirror holds them.
 *
 * A dependency may live in another repository, so it is read as well: without
 * it a child looks blocked by work nobody can see.
 */
export async function readChildrenFromMirror(
  parentId: string,
): Promise<{ items: readonly GlobalWorkItem[]; lastSuccessAt?: number } | undefined> {
  const store = await openInventoryMirror();
  if (!store) return undefined;
  try {
    const page = await store.query({ parentId });
    const parent = await store.get(parentId);
    const items = toGlobalWorkItems([...(parent ? [parent] : []), ...page.items]);
    const dependencyIds = new Set(items.flatMap(item => item.dependsOn.map(String)));
    const dependencies = await Promise.all([...dependencyIds].map(async id => store.get(id)));
    const present = dependencies.filter((item): item is NonNullable<typeof item> => item !== undefined);
    return { items: [...items, ...toGlobalWorkItems(present)], lastSuccessAt: page.lastSuccessAt };
  } finally {
    store.close();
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
