import type { BacklogExecutionMode, BacklogState } from '../backlog/index.js';
import type { GlobalWorkItem, ProviderIdentity, ProviderProjectRef, WorkItemPlatform } from './types.js';

export type { GlobalWorkItem, ProviderIdentity, ProviderProjectRef } from './types.js';

export interface ProviderIssue {
  issueNumber: number;
  title: string;
  description?: string;
  labels: string[];
  state: 'opened' | 'closed';
  webUrl?: string;
  updatedAt?: string;
}

/** Bind provider identity while preserving class methods and closures on a catalog. */
export function bindProviderCatalogIdentity(
  catalog: ProviderCatalog,
  identity: ProviderIdentity,
): ProviderCatalog {
  const descriptors = Object.getOwnPropertyDescriptors(catalog);
  for (const [key, value] of Object.entries(identity)) {
    if (value === undefined) continue;
    const current = descriptors[key];
    descriptors[key] = {
      ...(current ?? { enumerable: true, configurable: true, writable: true }),
      value,
    };
  }
  return Object.create(Object.getPrototypeOf(catalog), descriptors) as ProviderCatalog;
}

export interface ProviderCatalog {
  platform: WorkItemPlatform;
  /** Stable plugin implementation identity, such as tracker.github or tracker.jira. */
  providerPluginId?: string;
  /** Stable configured connector identity. */
  connectorId?: string;
  scopeKey: string;
  /**
   * Resolve the authenticated account behind this catalog. It is optional
   * because a catalog may be unable to verify its account; the resolver
   * reports that as a per-catalog failure instead of aborting the whole set.
   */
  getAccountIdentity?: () => Promise<ProviderAccountIdentity>;
  listProjects(): Promise<CatalogPageResult<ProviderProjectRef>>;
  listIssues(project: ProviderProjectRef): Promise<CatalogPageResult<ProviderIssue>>;
  getWorkItem?(projectPath: string, issueNumber: number): Promise<{ project: ProviderProjectRef; issue: ProviderIssue }>;
}

export interface ProviderAccountIdentity {
  platform: WorkItemPlatform;
  host: string;
  accountId: string;
  providerPluginId?: string;
  connectorId?: string;
}

export interface ProviderAccountIdentityFailure {
  platform: WorkItemPlatform;
  /** Stable plugin implementation identity, such as tracker.github or tracker.jira. */
  providerPluginId?: string;
  /** Stable configured connector identity. */
  connectorId?: string;
  scopeKey: string;
  message: string;
}

export type CatalogPageResult<T> = T[] | { items: T[]; error: unknown };

export interface InventoryDiagnostic {
  platform: WorkItemPlatform;
  providerPluginId?: string;
  connectorId?: string;
  projectKey: string;
  code: string;
  message: string;
  retryable: boolean;
}

export interface GlobalWorkItemInventoryResult {
  items: GlobalWorkItem[];
  projects: ProviderProjectRef[];
  diagnostics: InventoryDiagnostic[];
  complete: boolean;
}

export interface GlobalWorkItemInventoryFilters {
  state?: BacklogState;
  mode?: BacklogExecutionMode;
  /** Filter by role; `prd` selects the organizational anchors. */
  kind?: 'prd';
  tag?: string;
  project?: string;
}

export class ProviderCatalogError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'ProviderCatalogError';
  }
}
