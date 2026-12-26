import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { simpleGit } from 'simple-git';
import type { BacklogItem, BacklogProvider, BacklogState } from '../../domain/backlog/index.js';
import { prdBaselineForParent } from '../../domain/backlog/prd-baseline.js';
import type { PrdE2eDeclaration } from '../../domain/backlog/prd-entry-contract.js';
import {
  buildBaselineConflictSliceDraft,
  DEFAULT_MAX_ENV_RETRIES,
  DEFAULT_MAX_E2E_REWORK_CYCLES,
  evaluatePrdConvergence,
  parsePrdLifecycleRecord,
  upsertPrdLifecycleBlock,
  type PrdConvergenceEvaluation,
  type PrdCoverageEntry,
  type PrdIntegrationRequestRecord,
  type PrdLifecycleRecord,
  type PrdLifecycleState,
} from '../../domain/backlog/prd-lifecycle.js';
import type { TrackerProvider } from '../../domain/tracker/types.js';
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
import { createGlobalWorkItemCatalogs, createTracker } from '../../infrastructure/provider/tracker-provider-factory.js';
import { resolveRemoteTarget } from '../../infrastructure/tracker/resolver.js';
import { projectKey as trackerStoreProjectKey, readTrackerStore } from '../../infrastructure/tracker/store.js';
import { createDefaultPrdRetroTrigger } from '../learning/retro-service.js';
import { scheduledDescendants, type ScheduleInventory } from '../runners/scheduler.js';

export interface PrdStatusSliceCounts {
  total: number;
  integrated: number;
  done: number;
  blocked: number;
  active: number;
}

export interface PrdStatusReport {
  prdId: string;
  state: PrdLifecycleState;
  baselineBranch?: string;
  e2eMode?: 'local' | 'staging';
  e2eReworkCycle: number;
  maxE2eReworkCycles: number;
  waitReason?: string;
  sliceCounts: PrdStatusSliceCounts;
  coverageMatrix: PrdCoverageEntry[];
  integrationRequests: PrdIntegrationRequestRecord[];
  pendingSliceIds: string[];
}

export interface PrdBaselineSyncInput {
  projectKey: string;
  baselineBranch: string;
  integrationBranch: string;
}

export interface PrdBaselineSyncResult {
  synced: boolean;
  conflictFiles?: string[];
  headSha?: string;
  integrationBranch: string;
}

export type PrdBaselineSyncPort = (input: PrdBaselineSyncInput) => Promise<PrdBaselineSyncResult>;

export interface PrdBaselineConflictSliceInput {
  prdId: string;
  projectKey: string;
  baselineBranch: string;
  integrationBranch: string;
  conflictFiles: string[];
  title: string;
  description: string;
  parentId: string;
  executionMode: 'afk';
}

export type PrdCreateReworkSlicePort = (input: PrdBaselineConflictSliceInput) => Promise<{ id: string } | string>;

export interface PrdEnsureIntegrationChangeRequestInput {
  prdId: string;
  projectKey: string;
  sourceBranch: string;
  targetBranch: string;
  title: string;
  body: string;
  coverageSummary: string;
}

export type PrdEnsureIntegrationChangeRequestPort = (
  input: PrdEnsureIntegrationChangeRequestInput,
) => Promise<PrdIntegrationRequestRecord>;

export type PrdGetChangeRequestStatePort = (
  request: PrdIntegrationRequestRecord,
) => Promise<'open' | 'merged' | 'closed' | PrdIntegrationRequestRecord>;

export type PrdTransitionBacklogPort = (
  id: string,
  state: BacklogState,
  details?: { reason?: string; changeId?: string },
) => Promise<void>;

export type PrdApplyDescriptionPort = (id: string, description: string) => Promise<void>;

export interface PrdConvergeDependencies {
  inventory?: () => Promise<ScheduleInventory>;
  backlog?: Partial<Pick<BacklogProvider, 'get' | 'list' | 'create' | 'applyDescription' | 'transition'>>;
  applyDescription?: PrdApplyDescriptionPort;
  transitionBacklog?: PrdTransitionBacklogPort;
  createReworkSlice?: PrdCreateReworkSlicePort;
  syncBaseline?: PrdBaselineSyncPort;
  ensureIntegrationChangeRequest?: PrdEnsureIntegrationChangeRequestPort;
  getChangeRequestState?: PrdGetChangeRequestStatePort;
  now?: () => Date;
}

export interface PrdStatusOptions {
  prdId: string;
  e2eConfig?: PrdE2eDeclaration;
}

export interface PrdConvergeBaselineOptions {
  prdId: string;
  e2eConfig?: PrdE2eDeclaration;
  integrationBranch?: string;
}

export interface PrdConvergeBaselineResult {
  prdId: string;
  converged: boolean;
  state: PrdLifecycleState;
  baselineBranch: string;
  syncedProjects: string[];
  conflictSliceIds: string[];
  evaluation: PrdConvergenceEvaluation;
}

export interface PrdPublishIntegrationRequestsOptions {
  prdId: string;
  integrationBranch?: string;
}

export interface PrdPublishIntegrationRequestsResult {
  prdId: string;
  state: PrdLifecycleState;
  requests: PrdIntegrationRequestRecord[];
}

export interface PrdReconcileDeliveryOptions {
  prdId: string;
}

export interface PrdReconcileDeliveryResult {
  prdId: string;
  delivered: boolean;
  state: PrdLifecycleState;
  transitionedSliceIds: string[];
  pendingProjects: string[];
}

export interface PrdCloseDeliveryOptions {
  prdId: string;
  triggerRetro?: boolean;
}

export type PrdCloseIssuePort = (prdId: string, summary: string) => Promise<void>;

export interface PrdRetroTriggerInput {
  prdId: string;
  transitionedSliceIds: string[];
}

export interface PrdRetroTriggerResult {
  triggered: boolean;
  summary?: string;
}

export type PrdTriggerRetroPort = (input: PrdRetroTriggerInput) => Promise<PrdRetroTriggerResult>;

export interface PrdCloseDependencies extends PrdConvergeDependencies {
  closePrdIssue?: PrdCloseIssuePort;
  triggerRetro?: PrdTriggerRetroPort;
  retroEventStoreRoot?: string;
  retroWorkspaceRoot?: string;
}

export interface PrdCloseDeliveryResult {
  prdId: string;
  delivered: boolean;
  closed: boolean;
  retroTriggered: boolean;
  state: PrdLifecycleState;
  transitionedSliceIds: string[];
  pendingProjects: string[];
  retroSummary?: string;
}

interface LoadedPrdContext {
  parsed: ParsedWorkItemId;
  prd: GlobalWorkItem;
  slices: GlobalWorkItem[];
}

function normalizeWorkItemId(rawId: string, fallbackScope: WorkItemScope): WorkItemId {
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

function backlogItemToGlobalWorkItem(item: BacklogItem, fallbackScope: WorkItemScope): GlobalWorkItem {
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

async function readScheduleInventory(parsed: ParsedWorkItemId, deps: PrdConvergeDependencies): Promise<ScheduleInventory> {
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

async function loadPrdContext(prdIdInput: string, deps: PrdConvergeDependencies): Promise<LoadedPrdContext> {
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

function deriveDefaultPrdState(slices: readonly GlobalWorkItem[]): PrdLifecycleState {
  if (slices.length === 0) return 'approved';
  if (slices.some(slice => slice.state === 'blocked')) return 'blocked';
  if (
    slices.some(
      slice =>
        slice.state === 'in_progress' ||
        slice.state === 'rework' ||
        slice.state === 'verification' ||
        slice.state === 'merge_ready' ||
        slice.state === 'integrated' ||
        slice.state === 'done',
    )
  ) {
    return 'executing';
  }
  return 'decomposed';
}

function resolveBaselineBranchSafe(prd: GlobalWorkItem): string | undefined {
  try {
    return prdBaselineForParent(prd);
  } catch {
    return undefined;
  }
}

function requireBaselineBranch(prd: GlobalWorkItem): string {
  const branch = prdBaselineForParent(prd);
  if (!branch) {
    throw new Error(`PRD ${prd.id} does not have a valid baseline branch`);
  }
  return branch;
}

function canonicalProjectOf(projectKey: string, fallbackPlatform: WorkItemPlatform) {
  const hasPlatform = projectKey.includes(':') && parseProjectPrefixIsPlatform(projectKey);
  return parseCanonicalProject(hasPlatform ? projectKey : `${fallbackPlatform}:${projectKey}`);
}

function parseProjectPrefixIsPlatform(value: string): boolean {
  const prefix = value.slice(0, value.indexOf(':'));
  return prefix === 'github' || prefix === 'gitlab' || prefix === 'geelib';
}

function sliceProjectIdentity(slice: GlobalWorkItem): string {
  if (slice.project?.platform && slice.project?.projectKey) {
    return `${slice.project.platform}:${slice.project.projectKey}`;
  }
  const parsed = parseWorkItemId(slice.id);
  return `${parsed.platform}:${parsed.projectKey}`;
}

function resolveIntegrationBranchForProject(
  slices: readonly GlobalWorkItem[],
  projectKey: string,
  explicitBranch: string | undefined,
  fallbackPlatform: WorkItemPlatform,
): string {
  const explicit = explicitBranch?.trim();
  if (explicit) return explicit;

  const target = canonicalProjectOf(projectKey, fallbackPlatform);
  const canonicalTarget = `${target.platform}:${target.projectKey}`;
  for (const slice of slices) {
    if (sliceProjectIdentity(slice) === canonicalTarget && slice.project?.defaultBranch?.trim()) {
      return slice.project.defaultBranch.trim();
    }
  }
  return 'main';
}

function hasCustomExecutionHooks(deps: PrdConvergeDependencies): boolean {
  return Boolean(
    deps.inventory ||
      deps.backlog ||
      deps.applyDescription ||
      deps.transitionBacklog ||
      deps.createReworkSlice ||
      deps.syncBaseline ||
      deps.ensureIntegrationChangeRequest ||
      deps.getChangeRequestState,
  );
}

function createProviderCache() {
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

function resolveApplyDescription(
  deps: PrdConvergeDependencies,
  getProvider: (workItemId: string) => Promise<BacklogProvider>,
): PrdApplyDescriptionPort {
  if (deps.applyDescription) return deps.applyDescription;
  if (deps.backlog?.applyDescription) {
    const apply = deps.backlog.applyDescription.bind(deps.backlog);
    return (id, description) => apply(id, description);
  }
  return async (id, description) => {
    const provider = await getProvider(id);
    await provider.applyDescription(id, description);
  };
}

function resolveTransitionBacklog(
  deps: PrdConvergeDependencies,
  getProvider: (workItemId: string) => Promise<BacklogProvider>,
): PrdTransitionBacklogPort {
  if (deps.transitionBacklog) return deps.transitionBacklog;
  if (deps.backlog?.transition) {
    const transition = deps.backlog.transition.bind(deps.backlog);
    return (id, state, details) => transition(id, state, details);
  }
  return async (id, state, details) => {
    const provider = await getProvider(id);
    await provider.transition(id, state, details);
  };
}

async function resolveTrackerForProject(
  projectKey: string,
  fallbackPlatform: WorkItemPlatform,
  cache: Map<string, Promise<TrackerProvider>>,
): Promise<TrackerProvider> {
  const canonical = canonicalProjectOf(projectKey, fallbackPlatform);
  const key = `${canonical.platform}:${canonical.projectKey}`;
  let pending = cache.get(key);
  if (!pending) {
    pending = createTracker(canonical.projectId, undefined, canonical.platform, canonical.host);
    cache.set(key, pending);
  }
  return pending;
}

async function findLocalCheckoutForProject(projectKey: string, fallbackPlatform: WorkItemPlatform): Promise<string | undefined> {
  const canonical = canonicalProjectOf(projectKey, fallbackPlatform);
  if (canonical.platform !== 'geelib') {
    const store = readTrackerStore();
    const key = trackerStoreProjectKey(canonical.platform, canonical.projectId, canonical.host);
    const recorded = store.projects[key];
    if (recorded?.paths.length) {
      return recorded.paths[0];
    }
    const cwdTarget = await resolveRemoteTarget(process.cwd());
    if (
      cwdTarget &&
      cwdTarget.platform === canonical.platform &&
      cwdTarget.projectId === canonical.projectId &&
      (!canonical.host || !cwdTarget.host || cwdTarget.host === canonical.host)
    ) {
      return process.cwd();
    }
  }
  return undefined;
}

async function defaultSyncBaseline(
  input: PrdBaselineSyncInput,
  fallbackPlatform: WorkItemPlatform,
): Promise<PrdBaselineSyncResult> {
  const repoPath = await findLocalCheckoutForProject(input.projectKey, fallbackPlatform);
  if (!repoPath) {
    throw new Error(
      `Cannot sync baseline '${input.baselineBranch}' for ${input.projectKey}: no local repository checkout found (inject syncBaseline or associate a checkout via 'afk backlog associate')`,
    );
  }

  const repoGit = simpleGit(repoPath);
  await repoGit.fetch('origin');

  const worktreeDir = await mkdtemp(join(tmpdir(), 'afk-prd-sync-'));
  let worktreeAdded = false;
  try {
    await repoGit.raw(['worktree', 'add', '--detach', worktreeDir, `origin/${input.baselineBranch}`]);
    worktreeAdded = true;
    const wtGit = simpleGit(worktreeDir);
    let mergeError: unknown;
    try {
      await wtGit.raw(['merge', '--no-edit', `origin/${input.integrationBranch}`]);
    } catch (error) {
      mergeError = error;
    }
    const unresolvedRaw = await wtGit.raw(['diff', '--name-only', '--diff-filter=U']).catch(() => '');
    const conflictFiles = unresolvedRaw
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
    if (conflictFiles.length > 0) {
      await wtGit.raw(['merge', '--abort']).catch(() => undefined);
      return {
        synced: false,
        conflictFiles,
        integrationBranch: input.integrationBranch,
      };
    }
    if (mergeError) {
      throw mergeError;
    }

    await wtGit.raw(['push', 'origin', `HEAD:refs/heads/${input.baselineBranch}`]);
    const headSha = (await wtGit.revparse(['HEAD'])).trim();
    return {
      synced: true,
      ...(headSha ? { headSha } : {}),
      integrationBranch: input.integrationBranch,
    };
  } finally {
    if (worktreeAdded) {
      await repoGit.raw(['worktree', 'remove', '--force', worktreeDir]).catch(() => undefined);
    }
    await rm(worktreeDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function normalizeChangeState(state: 'opened' | 'open' | 'merged' | 'closed'): 'open' | 'merged' | 'closed' {
  return state === 'opened' ? 'open' : state;
}

function buildCoverageSummary(coverageMatrix: readonly PrdCoverageEntry[]): string {
  if (coverageMatrix.length === 0) {
    return '- No FR/AC requirements recorded in PRD.';
  }
  return coverageMatrix
    .map(entry => {
      const slicesText = entry.sliceIds.length > 0 ? entry.sliceIds.join(', ') : '(none)';
      const status = entry.allIntegratedOrDone
        ? 'integrated/done'
        : entry.covered
          ? 'pending'
          : 'uncovered';
      return `- \`${entry.requirementId}\`: ${status} (${slicesText})`;
    })
    .join('\n');
}

function buildIntegrationChangeRequestBody(input: {
  prd: GlobalWorkItem;
  baselineBranch: string;
  targetBranch: string;
  coverageSummary: string;
  e2eMode?: 'local' | 'staging';
  e2eReworkCycle: number;
}): string {
  const lines = [
    `## PRD Baseline Integration: ${input.prd.title}`,
    '',
    `- **PRD:** \`${input.prd.id}\``,
    `- **Baseline Branch:** \`${input.baselineBranch}\` -> \`${input.targetBranch}\``,
  ];
  if (input.e2eMode) {
    lines.push(`- **E2E Mode:** \`${input.e2eMode}\` (rework cycle ${input.e2eReworkCycle})`);
  }
  lines.push('', '### FR/AC Coverage Summary', '', input.coverageSummary, '', `Refs ${input.prd.id}`);
  return lines.join('\n');
}

function buildLifecycleRecord(input: {
  prdId: string;
  state: PrdLifecycleState;
  e2eMode?: 'local' | 'staging';
  existing?: PrdLifecycleRecord;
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
    e2eReworkCycle: input.existing?.e2eReworkCycle ?? 0,
    maxE2eReworkCycles: input.existing?.maxE2eReworkCycles ?? DEFAULT_MAX_E2E_REWORK_CYCLES,
    envRetryCount: input.existing?.envRetryCount ?? 0,
    maxEnvRetries: input.existing?.maxEnvRetries ?? DEFAULT_MAX_ENV_RETRIES,
    ...(input.waitReason !== undefined ? { waitReason: input.waitReason } : {}),
    ...(input.lastError !== undefined ? { lastError: input.lastError } : {}),
    integrationRequests: input.integrationRequests ?? input.existing?.integrationRequests ?? [],
    updatedAt: input.updatedAt,
  };
}

/**
 * Project the current aggregate PRD status report from provider inventory,
 * lifecycle metadata block, slice states, and convergence evaluation (ADR-0039/0044).
 */
export async function getPrdStatus(
  options: PrdStatusOptions,
  deps: PrdConvergeDependencies = {},
): Promise<PrdStatusReport> {
  const { parsed, prd, slices } = await loadPrdContext(options.prdId, deps);
  const record = parsePrdLifecycleRecord(prd.description ?? '');
  const evaluation = evaluatePrdConvergence({
    prd,
    slices,
    e2eConfig: options.e2eConfig,
  });

  const state = record?.state ?? deriveDefaultPrdState(slices);
  const baselineBranch = resolveBaselineBranchSafe(prd);
  const e2eMode = record?.e2eMode ?? evaluation.e2eMode;
  const e2eReworkCycle = record?.e2eReworkCycle ?? 0;
  const maxE2eReworkCycles = record?.maxE2eReworkCycles ?? DEFAULT_MAX_E2E_REWORK_CYCLES;
  const waitReason = record?.waitReason;

  const integrated = slices.filter(slice => slice.state === 'integrated').length;
  const done = slices.filter(slice => slice.state === 'done').length;
  const blocked = slices.filter(slice => slice.state === 'blocked').length;
  const active = slices.length - integrated - done - blocked;

  return {
    prdId: parsed.id,
    state,
    ...(baselineBranch !== undefined ? { baselineBranch } : {}),
    ...(e2eMode !== undefined ? { e2eMode } : {}),
    e2eReworkCycle,
    maxE2eReworkCycles,
    ...(waitReason !== undefined ? { waitReason } : {}),
    sliceCounts: {
      total: slices.length,
      integrated,
      done,
      blocked,
      active,
    },
    coverageMatrix: evaluation.coverageMatrix,
    integrationRequests: record?.integrationRequests ?? [],
    pendingSliceIds: evaluation.pendingSliceIds,
  };
}

/**
 * Evaluate PRD convergence readiness, sync each target repository's baseline branch
 * with its integration branch, and advance the PRD to `verifying_local` / `awaiting_staging`
 * or route merge conflicts back to `executing` with a conflict-resolution slice.
 */
export async function convergePrdBaseline(
  options: PrdConvergeBaselineOptions,
  deps: PrdConvergeDependencies = {},
): Promise<PrdConvergeBaselineResult> {
  const { parsed, prd, slices } = await loadPrdContext(options.prdId, deps);
  const canonicalId = parsed.id;
  const baselineBranch = requireBaselineBranch(prd);
  const existingRecord = parsePrdLifecycleRecord(prd.description ?? '');
  const evaluation = evaluatePrdConvergence({
    prd,
    slices,
    e2eConfig: options.e2eConfig,
  });

  if (!evaluation.readyToConverge || !evaluation.nextState) {
    const nonConvergedState: PrdLifecycleState = slices.some(slice => slice.state === 'blocked')
      ? 'blocked'
      : existingRecord?.state === 'blocked'
        ? 'blocked'
        : existingRecord?.state && existingRecord.state !== 'verifying_local' && existingRecord.state !== 'awaiting_staging'
          ? existingRecord.state
          : deriveDefaultPrdState(slices);

    return {
      prdId: canonicalId,
      converged: false,
      state: nonConvergedState,
      baselineBranch,
      syncedProjects: [],
      conflictSliceIds: [],
      evaluation,
    };
  }

  const getProvider = createProviderCache();
  const applyDescription = resolveApplyDescription(deps, getProvider);
  const syncBaseline: PrdBaselineSyncPort =
    deps.syncBaseline ?? (input => defaultSyncBaseline(input, parsed.platform));
  const createSlice = resolveConflictSliceCreator(deps, parsed.platform);
  const timestamp = (deps.now ?? (() => new Date()))().toISOString();

  const syncedProjects: string[] = [];
  const conflictSliceIds: string[] = [];
  const conflictMessages: string[] = [];

  for (const projectKey of evaluation.targetProjects) {
    const integrationBranch = resolveIntegrationBranchForProject(
      slices,
      projectKey,
      options.integrationBranch,
      parsed.platform,
    );
    const syncResult = await syncBaseline({
      projectKey,
      baselineBranch,
      integrationBranch,
    });

    if (syncResult.synced) {
      syncedProjects.push(projectKey);
      continue;
    }

    const conflictFiles = syncResult.conflictFiles ?? [];
    const resolvedIntegration = syncResult.integrationBranch || integrationBranch;
    const draft = buildBaselineConflictSliceDraft({
      prdId: canonicalId,
      projectKey,
      baselineBranch,
      integrationBranch: resolvedIntegration,
      conflictFiles,
    });

    if (createSlice) {
      const created = await createSlice({
        prdId: canonicalId,
        projectKey,
        baselineBranch,
        integrationBranch: resolvedIntegration,
        conflictFiles,
        title: draft.title,
        description: draft.description,
        parentId: canonicalId,
        executionMode: 'afk',
      });
      conflictSliceIds.push(typeof created === 'string' ? created : created.id);
    }

    const fileSuffix = conflictFiles.length > 0 ? `: ${conflictFiles.join(', ')}` : '';
    conflictMessages.push(
      `Baseline sync conflict in ${projectKey} (${resolvedIntegration} -> ${baselineBranch})${fileSuffix}`,
    );
  }

  if (conflictMessages.length > 0) {
    const errorMessage = conflictMessages.join('; ');
    const nextRecord = buildLifecycleRecord({
      prdId: canonicalId,
      state: 'executing',
      e2eMode: evaluation.e2eMode,
      existing: existingRecord,
      waitReason: errorMessage,
      lastError: errorMessage,
      updatedAt: timestamp,
    });
    await applyDescription(canonicalId, upsertPrdLifecycleBlock(prd.description ?? '', nextRecord));

    return {
      prdId: canonicalId,
      converged: false,
      state: 'executing',
      baselineBranch,
      syncedProjects,
      conflictSliceIds,
      evaluation,
    };
  }

  const nextState = evaluation.nextState;
  const nextRecord = buildLifecycleRecord({
    prdId: canonicalId,
    state: nextState,
    e2eMode: evaluation.e2eMode,
    existing: existingRecord,
    updatedAt: timestamp,
  });
  await applyDescription(canonicalId, upsertPrdLifecycleBlock(prd.description ?? '', nextRecord));

  return {
    prdId: canonicalId,
    converged: true,
    state: nextState,
    baselineBranch,
    syncedProjects,
    conflictSliceIds: [],
    evaluation,
  };
}

function resolveConflictSliceCreator(
  deps: PrdConvergeDependencies,
  fallbackPlatform: WorkItemPlatform,
): PrdCreateReworkSlicePort | undefined {
  if (deps.createReworkSlice) return deps.createReworkSlice;
  if (deps.backlog?.create) {
    const create = deps.backlog.create.bind(deps.backlog);
    return input =>
      create({
        title: input.title,
        description: input.description,
        parentId: input.parentId,
        executionMode: input.executionMode,
      });
  }
  if (!hasCustomExecutionHooks(deps)) {
    return async input => {
      const canonical = canonicalProjectOf(input.projectKey, fallbackPlatform);
      const { providers } = await assembleProviders({
        platform: canonical.platform,
        projectKey: canonical.projectKey,
        providerHost: canonical.host,
      });
      return providers.backlog.create({
        title: input.title,
        description: input.description,
        parentId: input.parentId,
        executionMode: input.executionMode,
      });
    };
  }
  return undefined;
}

/**
 * Create or reuse `prd/<n> -> <integrationBranch>` ChangeRequests across all target
 * repositories, attach a FR/AC coverage summary body, and park the PRD in `awaiting_merge`.
 */
export async function publishPrdIntegrationRequests(
  options: PrdPublishIntegrationRequestsOptions,
  deps: PrdConvergeDependencies = {},
): Promise<PrdPublishIntegrationRequestsResult> {
  const { parsed, prd, slices } = await loadPrdContext(options.prdId, deps);
  const canonicalId = parsed.id;
  const baselineBranch = requireBaselineBranch(prd);
  const existingRecord = parsePrdLifecycleRecord(prd.description ?? '');
  const evaluation = evaluatePrdConvergence({ prd, slices });

  if (evaluation.targetProjects.length === 0) {
    throw new Error(`PRD ${canonicalId} has no target repositories to publish integration requests for`);
  }

  const getProvider = createProviderCache();
  const applyDescription = resolveApplyDescription(deps, getProvider);
  const trackerCache = new Map<string, Promise<TrackerProvider>>();
  const ensureRequest: PrdEnsureIntegrationChangeRequestPort =
    deps.ensureIntegrationChangeRequest ??
    (async input => {
      const tracker = await resolveTrackerForProject(input.projectKey, parsed.platform, trackerCache);
      const mrs = await tracker.listMRs({ state: 'all' });
      const existing =
        mrs.find(
          mr =>
            mr.sourceBranch === input.sourceBranch &&
            mr.targetBranch === input.targetBranch &&
            mr.state === 'opened',
        ) ??
        mrs.find(
          mr =>
            mr.sourceBranch === input.sourceBranch &&
            mr.targetBranch === input.targetBranch &&
            mr.state === 'merged',
        );

      if (existing) {
        const fresh = await tracker.getMR(existing.id);
        if (fresh.state === 'opened' && tracker.updateMR) {
          await tracker.updateMR(fresh.id, { description: input.body });
        }
        return {
          projectKey: input.projectKey,
          changeId: String(fresh.id),
          ...(fresh.url ? { url: fresh.url } : {}),
          sourceBranch: fresh.sourceBranch,
          targetBranch: fresh.targetBranch,
          state: normalizeChangeState(fresh.state),
        };
      }

      const createdId = await tracker.createMR({
        title: input.title,
        description: input.body,
        sourceBranch: input.sourceBranch,
        targetBranch: input.targetBranch,
      });
      const created = await tracker.getMR(createdId);
      return {
        projectKey: input.projectKey,
        changeId: String(created.id),
        ...(created.url ? { url: created.url } : {}),
        sourceBranch: created.sourceBranch,
        targetBranch: created.targetBranch,
        state: normalizeChangeState(created.state),
      };
    });

  const coverageSummary = buildCoverageSummary(evaluation.coverageMatrix);
  const e2eMode = existingRecord?.e2eMode ?? evaluation.e2eMode;
  const e2eReworkCycle = existingRecord?.e2eReworkCycle ?? 0;

  const requests: PrdIntegrationRequestRecord[] = [];
  for (const projectKey of evaluation.targetProjects) {
    const targetBranch = resolveIntegrationBranchForProject(
      slices,
      projectKey,
      options.integrationBranch,
      parsed.platform,
    );
    const body = buildIntegrationChangeRequestBody({
      prd,
      baselineBranch,
      targetBranch,
      coverageSummary,
      e2eMode,
      e2eReworkCycle,
    });
    const title = `PRD ${canonicalId}: ${prd.title} (${baselineBranch} -> ${targetBranch})`;
    const request = await ensureRequest({
      prdId: canonicalId,
      projectKey,
      sourceBranch: baselineBranch,
      targetBranch,
      title,
      body,
      coverageSummary,
    });
    requests.push(request);
  }

  const timestamp = (deps.now ?? (() => new Date()))().toISOString();
  const nextRecord = buildLifecycleRecord({
    prdId: canonicalId,
    state: 'awaiting_merge',
    e2eMode,
    existing: existingRecord,
    integrationRequests: requests,
    updatedAt: timestamp,
  });
  await applyDescription(canonicalId, upsertPrdLifecycleBlock(prd.description ?? '', nextRecord));

  return {
    prdId: canonicalId,
    state: 'awaiting_merge',
    requests,
  };
}

/**
 * Reconcile published `prd/<n> -> <integrationBranch>` ChangeRequests. Once every
 * request is merged, batch-transition all `integrated` descendant slices to `done`
 * and advance the PRD aggregate lifecycle state to `delivered`.
 */
async function reconcilePrdDeliveryWithContext(
  options: PrdReconcileDeliveryOptions,
  deps: PrdConvergeDependencies = {},
): Promise<{ result: PrdReconcileDeliveryResult; sliceIds: string[] }> {
  const { parsed, prd, slices } = await loadPrdContext(options.prdId, deps);
  const canonicalId = parsed.id;
  const sliceIds = slices.map(slice => slice.id);
  const record = parsePrdLifecycleRecord(prd.description ?? '');

  if (!record || record.integrationRequests.length === 0) {
    throw new Error(`PRD ${canonicalId} has no published integration requests to reconcile`);
  }

  const trackerCache = new Map<string, Promise<TrackerProvider>>();
  const useDefaultTracker = !hasCustomExecutionHooks(deps);
  const readChangeState: PrdGetChangeRequestStatePort =
    deps.getChangeRequestState ??
    (async request => {
      if (!useDefaultTracker || request.state === 'merged') {
        return request.state;
      }
      const tracker = await resolveTrackerForProject(request.projectKey, parsed.platform, trackerCache);
      const mr = await tracker.getMR(Number(request.changeId));
      return {
        ...request,
        ...(mr.url ? { url: mr.url } : {}),
        state: normalizeChangeState(mr.state),
      };
    });

  const updatedRequests: PrdIntegrationRequestRecord[] = [];
  let requestsChanged = false;
  for (const request of record.integrationRequests) {
    const resolved = await readChangeState(request);
    const updated: PrdIntegrationRequestRecord =
      typeof resolved === 'string' ? { ...request, state: resolved } : resolved;
    if (updated.state !== request.state || updated.url !== request.url) {
      requestsChanged = true;
    }
    updatedRequests.push(updated);
  }

  const pendingProjects = updatedRequests
    .filter(request => request.state !== 'merged')
    .map(request => request.projectKey);

  const getProvider = createProviderCache();
  const applyDescription = resolveApplyDescription(deps, getProvider);
  const transitionBacklog = resolveTransitionBacklog(deps, getProvider);
  const timestamp = (deps.now ?? (() => new Date()))().toISOString();

  if (pendingProjects.length > 0) {
    const canPersistPartialProgress = Boolean(deps.applyDescription || deps.backlog?.applyDescription || useDefaultTracker);
    if ((requestsChanged || record.state !== 'awaiting_merge') && canPersistPartialProgress) {
      const nextRecord = buildLifecycleRecord({
        prdId: canonicalId,
        state: 'awaiting_merge',
        existing: record,
        integrationRequests: updatedRequests,
        updatedAt: timestamp,
      });
      await applyDescription(canonicalId, upsertPrdLifecycleBlock(prd.description ?? '', nextRecord));
    }

    return {
      result: {
        prdId: canonicalId,
        delivered: false,
        state: 'awaiting_merge',
        transitionedSliceIds: [],
        pendingProjects,
      },
      sliceIds,
    };
  }

  const transitionedSliceIds: string[] = [];
  for (const slice of slices) {
    if (slice.state !== 'integrated') continue;
    await transitionBacklog(slice.id, 'done', {
      reason: `PRD ${canonicalId} integration requests merged; reconciled to delivered`,
    });
    transitionedSliceIds.push(slice.id);
  }

  const deliveredRecord = buildLifecycleRecord({
    prdId: canonicalId,
    state: 'delivered',
    existing: record,
    integrationRequests: updatedRequests,
    updatedAt: timestamp,
  });
  await applyDescription(canonicalId, upsertPrdLifecycleBlock(prd.description ?? '', deliveredRecord));

  return {
    result: {
      prdId: canonicalId,
      delivered: true,
      state: 'delivered',
      transitionedSliceIds,
      pendingProjects: [],
    },
    sliceIds,
  };
}

/**
 * Reconcile published `prd/<n> -> <integrationBranch>` ChangeRequests. Once every
 * request is merged, batch-transition all `integrated` descendant slices to `done`
 * and advance the PRD aggregate lifecycle state to `delivered`.
 */
export async function reconcilePrdDelivery(
  options: PrdReconcileDeliveryOptions,
  deps: PrdConvergeDependencies = {},
): Promise<PrdReconcileDeliveryResult> {
  const { result } = await reconcilePrdDeliveryWithContext(options, deps);
  return result;
}

/**
 * Close out PRD delivery once all published integration requests are merged:
 * reconcile slice and PRD state to `delivered`, close the PRD issue when a
 * closer or default tracker supports it, and optionally trigger a retrospective hook.
 */
export async function closePrdDelivery(
  options: PrdCloseDeliveryOptions,
  deps: PrdCloseDependencies = {},
): Promise<PrdCloseDeliveryResult> {
  const { result: reconciled, sliceIds } = await reconcilePrdDeliveryWithContext({ prdId: options.prdId }, deps);
  if (!reconciled.delivered) {
    return {
      prdId: reconciled.prdId,
      delivered: false,
      closed: false,
      retroTriggered: false,
      state: reconciled.state,
      transitionedSliceIds: [],
      pendingProjects: reconciled.pendingProjects,
    };
  }

  const summary = reconciled.transitionedSliceIds.length > 0
    ? `PRD ${reconciled.prdId} delivered; transitioned slices to done: ${reconciled.transitionedSliceIds.join(', ')}`
    : `PRD ${reconciled.prdId} delivered; all integration requests merged`;

  let closed = false;
  if (deps.closePrdIssue) {
    await deps.closePrdIssue(reconciled.prdId, summary);
    closed = true;
  } else if (!hasCustomExecutionHooks(deps)) {
    const parsed = parseWorkItemId(reconciled.prdId);
    const trackerCache = new Map<string, Promise<TrackerProvider>>();
    try {
      const tracker = await resolveTrackerForProject(parsed.projectKey, parsed.platform, trackerCache);
      await tracker.updateIssue(parsed.issueNumber, { state: 'closed' });
      await tracker.addComment(parsed.issueNumber, summary).catch(() => undefined);
      closed = true;
    } catch {
      closed = false;
    }
  }

  let retroTriggered = false;
  let retroSummary: string | undefined;
  if (options.triggerRetro) {
    if (deps.triggerRetro) {
      const retro = await deps.triggerRetro({
        prdId: reconciled.prdId,
        transitionedSliceIds: reconciled.transitionedSliceIds,
      });
      retroTriggered = retro.triggered;
      retroSummary = retro.summary;
    } else {
      const defaultTrigger = createDefaultPrdRetroTrigger({
        ...(deps.retroEventStoreRoot !== undefined ? { eventStoreRoot: deps.retroEventStoreRoot } : {}),
        ...(deps.retroWorkspaceRoot !== undefined ? { workspaceRoot: deps.retroWorkspaceRoot } : {}),
      });
      const retro = await defaultTrigger({
        prdId: reconciled.prdId,
        transitionedSliceIds: reconciled.transitionedSliceIds,
        sliceIds,
      });
      retroTriggered = retro.triggered;
      retroSummary = retro.summary;
    }
  }

  return {
    prdId: reconciled.prdId,
    delivered: true,
    closed,
    retroTriggered,
    state: reconciled.state,
    transitionedSliceIds: reconciled.transitionedSliceIds,
    pendingProjects: reconciled.pendingProjects,
    ...(retroSummary !== undefined ? { retroSummary } : {}),
  };
}
