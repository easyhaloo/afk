import type { BacklogItem, BacklogProvider } from '../../domain/backlog/index.js';
import {
  DEFAULT_MAX_ENV_RETRIES,
  DEFAULT_MAX_E2E_REWORK_CYCLES,
  type PrdIntegrationRequestRecord,
  type PrdLifecycleRecord,
  type PrdLifecycleState,
} from '../../domain/backlog/prd-lifecycle.js';
import {
  formatWorkItemId,
  parseCanonicalProject,
  parseWorkItemId,
  type ParsedWorkItemId,
  type WorkItemId,
  type WorkItemPlatform,
  type WorkItemScope,
} from '../../domain/work-item/identity.js';
import type { GlobalWorkItem } from '../../domain/work-item/types.js';
import { assembleProviders } from '../../infrastructure/provider/assembly.js';
import { collectGlobalWorkItemInventory } from '../../infrastructure/provider/inventory.js';
import { createGlobalWorkItemCatalogs } from '../../infrastructure/provider/tracker-provider-factory.js';
import { scheduledDescendants, type ScheduleInventory } from '../runners/scheduler.js';

export type PrdApplyDescriptionPort = (workItemId: string, description: string) => Promise<void>;

export interface PrdContextDependencies {
  inventory?: () => Promise<ScheduleInventory>;
  backlog?: {
    list?: () => Promise<BacklogItem[]>;
    get?: (id: string) => Promise<BacklogItem>;
    applyDescription?: (id: string, description: string) => Promise<unknown>;
  };
  applyDescription?: PrdApplyDescriptionPort;
}

export interface LoadedPrdContext {
  parsed: ParsedWorkItemId;
  prd: GlobalWorkItem;
  slices: GlobalWorkItem[];
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function normalizeWorkItemId(rawId: string, fallbackScope: WorkItemScope): WorkItemId {
  try {
    return parseWorkItemId(rawId).id;
  } catch {
    const issueNumber = Number(rawId);
    if (Number.isSafeInteger(issueNumber) && issueNumber > 0) {
      return formatWorkItemId({ ...fallbackScope, issueNumber });
    }
    throw new Error(`Invalid work item ID: ${rawId}`);
  }
}

export function backlogItemToGlobalWorkItem(item: BacklogItem, fallbackScope: WorkItemScope): GlobalWorkItem {
  const id = normalizeWorkItemId(item.id, fallbackScope);
  const parsed = parseWorkItemId(id);
  return {
    id,
    issueNumber: item.issueNumber ?? parsed.issueNumber,
    project: item.project ?? {
      platform: parsed.platform,
      projectKey: parsed.projectKey,
      name: parsed.projectKey.split('/').at(-1) ?? parsed.projectKey,
    },
    title: item.title,
    ...(item.description !== undefined ? { description: item.description } : {}),
    managed: item.managed ?? true,
    executionEligible: item.executionEligible ?? item.kind !== 'prd',
    ...(item.state !== undefined ? { state: item.state } : {}),
    ...(item.kind !== undefined ? { kind: item.kind } : {}),
    executionMode: item.executionMode,
    ...(item.parentId !== undefined ? { parentId: normalizeWorkItemId(item.parentId, fallbackScope) } : {}),
    dependsOn: item.dependsOn.map(dep => normalizeWorkItemId(dep, fallbackScope)),
    tags: [...item.tags],
    branchName: item.branchName,
    providerRef: item.providerRef,
    ...(item.webUrl !== undefined ? { webUrl: item.webUrl } : {}),
  };
}

export async function readScheduleInventory(
  parsed: ParsedWorkItemId,
  deps: PrdContextDependencies,
): Promise<ScheduleInventory> {
  if (deps.inventory) {
    return deps.inventory();
  }
  if (deps.backlog?.list) {
    const scope: WorkItemScope = { platform: parsed.platform, projectKey: parsed.projectKey };
    const listed = await deps.backlog.list();
    const items = listed.map(item => backlogItemToGlobalWorkItem(item, scope));
    if (!items.some(item => item.id === parsed.id) && deps.backlog.get) {
      try {
        const prdItem = await deps.backlog.get(parsed.id);
        items.push(backlogItemToGlobalWorkItem(prdItem, scope));
      } catch {
        // Leave absent so the standard missing-PRD diagnostic is raised below.
      }
    }
    return { items, diagnostics: [] };
  }
  const result = await collectGlobalWorkItemInventory(createGlobalWorkItemCatalogs(parsed.platform));
  return { items: result.items, diagnostics: result.diagnostics };
}

export async function loadPrdContext(
  prdIdInput: string,
  deps: PrdContextDependencies,
): Promise<LoadedPrdContext> {
  const parsed = parseWorkItemId(prdIdInput);
  const canonicalId = parsed.id;
  const inventory = await readScheduleInventory(parsed, deps);
  const prd = inventory.items.find(item => item.id === canonicalId);
  if (!prd) {
    const relevantDiagnostics = inventory.diagnostics
      .filter(diagnostic => diagnostic.projectKey === parsed.projectKey || diagnostic.code === 'project_list_failed')
      .map(diagnostic => diagnostic.message);
    const detail = relevantDiagnostics.length > 0 ? ` (${relevantDiagnostics.join('; ')})` : '';
    throw new Error(`PRD work item is absent from inventory: ${canonicalId}${detail}`);
  }
  if (prd.kind !== 'prd') {
    throw new Error(`Work item ${canonicalId} must have kind 'prd'`);
  }

  const descendants = scheduledDescendants(inventory.items, canonicalId);
  const slices = descendants.filter(item => item.kind !== 'prd');
  return { parsed, prd, slices };
}

export function parseProjectPrefixIsPlatform(value: string): boolean {
  const prefix = value.slice(0, value.indexOf(':'));
  return prefix === 'github' || prefix === 'gitlab' || prefix === 'geelib';
}

export function canonicalProjectOf(projectKey: string, fallbackPlatform: WorkItemPlatform) {
  const hasPlatform = projectKey.includes(':') && parseProjectPrefixIsPlatform(projectKey);
  return parseCanonicalProject(hasPlatform ? projectKey : `${fallbackPlatform}:${projectKey}`);
}

export function createProviderCache(): (workItemId: string) => Promise<BacklogProvider> {
  const cache = new Map<string, Promise<BacklogProvider>>();
  return (workItemId: string): Promise<BacklogProvider> => {
    const parsed = parseWorkItemId(workItemId);
    const key = `${parsed.platform}:${parsed.projectKey}`;
    let pending = cache.get(key);
    if (!pending) {
      pending = assembleProviders({ workItemId }).then(({ providers }) => providers.backlog);
      cache.set(key, pending);
    }
    return pending;
  };
}

export function resolveApplyDescription(
  deps: PrdContextDependencies,
  getProvider: (workItemId: string) => Promise<BacklogProvider>,
): PrdApplyDescriptionPort {
  if (deps.applyDescription) return deps.applyDescription;
  if (deps.backlog?.applyDescription) {
    const apply = deps.backlog.applyDescription.bind(deps.backlog);
    return async (id, description) => {
      await apply(id, description);
    };
  }
  return async (id, description) => {
    const provider = await getProvider(id);
    await provider.applyDescription(id, description);
  };
}

export function buildLifecycleRecord(input: {
  prdId: string;
  state: PrdLifecycleState;
  e2eMode?: 'local' | 'staging';
  existing?: PrdLifecycleRecord;
  e2eReworkCycle?: number;
  envRetryCount?: number;
  waitReason?: string;
  lastError?: string;
  integrationRequests?: PrdIntegrationRequestRecord[];
  updatedAt: string;
}): PrdLifecycleRecord {
  const e2eMode = input.e2eMode ?? input.existing?.e2eMode;
  return {
    version: 1,
    prdId: input.prdId,
    state: input.state,
    ...(e2eMode !== undefined ? { e2eMode } : {}),
    e2eReworkCycle: input.e2eReworkCycle ?? input.existing?.e2eReworkCycle ?? 0,
    maxE2eReworkCycles: input.existing?.maxE2eReworkCycles ?? DEFAULT_MAX_E2E_REWORK_CYCLES,
    envRetryCount: input.envRetryCount ?? input.existing?.envRetryCount ?? 0,
    maxEnvRetries: input.existing?.maxEnvRetries ?? DEFAULT_MAX_ENV_RETRIES,
    ...(input.waitReason !== undefined ? { waitReason: input.waitReason } : {}),
    ...(input.lastError !== undefined ? { lastError: input.lastError } : {}),
    integrationRequests: input.integrationRequests ?? input.existing?.integrationRequests ?? [],
    updatedAt: input.updatedAt,
  };
}
