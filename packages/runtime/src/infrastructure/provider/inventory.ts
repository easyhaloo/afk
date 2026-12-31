import { parseCanonicalProject, parseWorkItemId } from '../../domain/work-item/identity.js';
import type { GlobalWorkItem, ProviderIdentity, ProviderProjectRef } from '../../domain/work-item/types.js';
import { toGlobalWorkItem } from '../../domain/work-item/metadata.js';

import {
  type GlobalWorkItemInventoryFilters,
  ProviderCatalogError,
  type GlobalWorkItemInventoryResult,
  type InventoryDiagnostic,
  type ProviderCatalog,
} from '../../domain/work-item/provider-types.js';

export async function readWorkItemById(id: string, catalogs: readonly ProviderCatalog[], identity?: ProviderIdentity): Promise<GlobalWorkItem> {
  const parsed = parseWorkItemId(id);
  const target = parseCanonicalProject(`${parsed.platform}:${parsed.projectKey}`);
  const available = catalogs.filter(catalog => catalog.platform === target.platform && matchesProviderIdentity(catalog, identity));
  const scopeKey = target.host ?? (target.platform === 'gitlab' ? 'gitlab.com' : 'github.com');
  const scoped = available.filter(catalog => catalog.scopeKey === scopeKey);
  const platformCatalogs = scoped.length ? scoped : available;
  if (platformCatalogs.length === 0) throw new Error(`no provider connector matches work item ${id}`);
  const catalog = platformCatalogs.find(catalog => catalog.scopeKey === scopeKey);
  const identities = new Set(platformCatalogs.map(catalog => `${catalog.providerPluginId ?? ''}\0${catalog.connectorId ?? ''}`));
  if (!identity?.connectorId && identities.size > 1) {
    throw new Error(`work item ${id} matched multiple provider connectors; select a connector`);
  }
  if (catalog?.getWorkItem) {
    const { project, issue } = await catalog.getWorkItem(target.projectId, parsed.issueNumber);
    const item = toGlobalWorkItem({
      ...project,
      ...(catalog.providerPluginId && !project.providerPluginId ? { providerPluginId: catalog.providerPluginId } : {}),
      ...(catalog.connectorId && !project.connectorId ? { connectorId: catalog.connectorId } : {}),
    }, issue);
    if (item.id !== parsed.id) throw new Error(`provider returned a different work item for ${id}`);
    return item;
  }
  const inventory = await collectGlobalWorkItemInventory(platformCatalogs.filter(source => !source.getWorkItem));
  const item = inventory.items.find(candidate => candidate.id === parsed.id);
  if (!item) {
    const diagnostics = inventory.diagnostics.map(diagnostic => diagnostic.message).join('; ');
    throw new Error(`work item ${id} could not be read${diagnostics ? ` (${diagnostics})` : ''}`);
  }
  return item;
}

function matchesProviderIdentity(catalog: ProviderCatalog, identity?: ProviderIdentity): boolean {
  if (!identity) return true;
  return (identity.providerPluginId === undefined || catalog.providerPluginId === identity.providerPluginId)
    && (identity.connectorId === undefined || catalog.connectorId === identity.connectorId);
}

interface CatalogProject {
  catalog: ProviderCatalog;
  project: ProviderProjectRef;
}

export async function collectGlobalWorkItemInventory(
  catalogs: readonly ProviderCatalog[],
  concurrency = 4,
): Promise<GlobalWorkItemInventoryResult> {
  const diagnostics: InventoryDiagnostic[] = [];
  const discovered: CatalogProject[] = [];

  await mapLimit(catalogs, concurrency, async catalog => {
    try {
      const result = await catalog.listProjects();
      const projects = Array.isArray(result) ? result : result.items;
      discovered.push(...projects.map(project => ({
        catalog,
        project: {
          ...project,
          ...(catalog.providerPluginId && !project.providerPluginId ? { providerPluginId: catalog.providerPluginId } : {}),
          ...(catalog.connectorId && !project.connectorId ? { connectorId: catalog.connectorId } : {}),
        },
      })));
      if (!Array.isArray(result)) {
        diagnostics.push(toDiagnostic(catalog, catalog.scopeKey, 'project_list_failed', result.error));
      }
    } catch (error) {
      diagnostics.push(toDiagnostic(catalog, catalog.scopeKey, 'project_list_failed', error));
    }
  });

  const uniqueProjects = new Map<string, CatalogProject>();
  for (const entry of discovered) {
    const key = `${entry.project.platform}:${entry.project.providerHost ?? ''}:${entry.project.projectKey}:${entry.project.providerPluginId ?? entry.catalog.providerPluginId ?? ''}:${entry.project.connectorId ?? entry.catalog.connectorId ?? ''}`;
    if (!uniqueProjects.has(key)) uniqueProjects.set(key, entry);
  }
  const projectEntries = [...uniqueProjects.values()].sort((left, right) => compareProjects(left.project, right.project));
  const itemGroups = await mapLimit(projectEntries, concurrency, async ({ catalog, project }) => {
    try {
      const result = await catalog.listIssues(project);
      const issues = Array.isArray(result) ? result : result.items;
      if (!Array.isArray(result)) {
        diagnostics.push(toDiagnostic(catalog, project.projectKey, 'issue_list_failed', result.error));
      }
      return issues.map(issue => toGlobalWorkItem(project, issue));
    } catch (error) {
      diagnostics.push(toDiagnostic(catalog, project.projectKey, 'issue_list_failed', error));
      return [];
    }
  });
  const items = itemGroups.flat().sort(compareItems);

  diagnostics.sort((left, right) =>
    left.platform.localeCompare(right.platform)
    || left.projectKey.localeCompare(right.projectKey)
    || left.code.localeCompare(right.code));

  return {
    items,
    projects: projectEntries.map(entry => entry.project),
    diagnostics,
    complete: diagnostics.length === 0,
  };
}

export function filterGlobalWorkItemInventory(
  result: GlobalWorkItemInventoryResult,
  filters: GlobalWorkItemInventoryFilters,
): GlobalWorkItemInventoryResult {
  const matchesProject = (projectKey: string): boolean => filters.project === undefined || projectKey === filters.project;
  const diagnostics = result.diagnostics.filter(diagnostic =>
    matchesProject(diagnostic.projectKey)
    || (filters.project !== undefined && diagnostic.code === 'project_list_failed' && (
      diagnostic.platform === 'github' && diagnostic.projectKey === 'github.com'
      || diagnostic.platform === 'gitlab' && filters.project.startsWith(`${diagnostic.projectKey}/`)
    )));
  return {
    ...result,
    projects: result.projects.filter(project => matchesProject(project.projectKey)),
    diagnostics,
    complete: diagnostics.length === 0,
    items: result.items.filter(item =>
      matchesProject(item.project.projectKey)
      && (filters.state === undefined || item.state === filters.state)
      && (filters.kind === undefined || item.kind === filters.kind)
      && (filters.mode === undefined || item.executionMode === filters.mode)
      && (filters.tag === undefined || item.tags.includes(filters.tag))),
  };
}

function compareProjects(left: ProviderProjectRef, right: ProviderProjectRef): number {
  return left.platform.localeCompare(right.platform)
    || left.projectKey.localeCompare(right.projectKey);
}

function compareItems(left: GlobalWorkItem, right: GlobalWorkItem): number {
  return left.project.platform.localeCompare(right.project.platform)
    || left.project.projectKey.localeCompare(right.project.projectKey)
    || left.issueNumber - right.issueNumber;
}

function toDiagnostic(
  catalog: ProviderCatalog,
  projectKey: string,
  fallbackCode: string,
  error: unknown,
): InventoryDiagnostic {
  if (error instanceof ProviderCatalogError) {
    return { platform: catalog.platform, providerPluginId: catalog.providerPluginId, connectorId: catalog.connectorId, projectKey, code: error.code, message: error.message, retryable: error.retryable };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    platform: catalog.platform,
    ...(catalog.providerPluginId ? { providerPluginId: catalog.providerPluginId } : {}),
    ...(catalog.connectorId ? { connectorId: catalog.connectorId } : {}),
    projectKey,
    code: fallbackCode,
    message,
    retryable: isTransientFailure(message),
  };
}

/**
 * Whether a failure is worth trying again.
 *
 * The verdict decides what the caller does with the failure: a transient one
 * is retried, a permanent one is escalated to a person. Reading it off the
 * message is a guess, so the guess has to cover the failures that actually
 * happen — a dropped connection and a refused socket are as transient as a
 * 503, and they are what a provider that is merely unreachable looks like.
 */
function isTransientFailure(message: string): boolean {
  return /\b(408|425|429|5\d\d)\b|timeout|temporar/i.test(message)
    || /\b(fetch failed|socket hang up|network error|getaddrinfo)\b/i.test(message)
    || /\b(ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH)\b/.test(message);
}

async function mapLimit<T, R>(
  values: readonly T[],
  concurrency: number,
  worker: (value: T) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, Math.floor(concurrency));
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (nextIndex < values.length) {
      const index = nextIndex++;
      results[index] = await worker(values[index]);
    }
  }));
  return results;
}
