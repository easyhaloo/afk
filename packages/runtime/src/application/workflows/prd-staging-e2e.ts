import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { BacklogItem, BacklogProvider } from '../../domain/backlog/index.js';
import { prdBaselineForParent } from '../../domain/backlog/prd-baseline.js';
import {
  buildE2eReworkSliceDraft,
  DEFAULT_MAX_ENV_RETRIES,
  DEFAULT_MAX_E2E_REWORK_CYCLES,
  evaluateE2eReworkBudget,
  evaluatePrdConvergence,
  parsePrdLifecycleRecord,
  upsertPrdLifecycleBlock,
  type PrdE2eFailedCheck,
  type PrdLifecycleRecord,
  type PrdLifecycleState,
} from '../../domain/backlog/prd-lifecycle.js';
import {
  detectEnvironmentInterference,
  validateBuildArtifact,
  type BuildArtifact,
  type BuildProviderPort,
  type BuildStartInput,
  type DeploymentProviderPort,
  type DeploymentRecipe,
  type DeploymentStartInput,
  type EnvironmentVersionSnapshot,
  type StagingEnvironmentConfig,
} from '../../domain/environment/deployment.js';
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
import {
  EnvironmentLeaseManager,
  type EnvironmentLeaseAcquireInput,
  type EnvironmentLeaseAcquireResult,
  type EnvironmentLeaseHandle,
} from '../../infrastructure/environment/environment-lease.js';
import {
  createDefaultBuildProviders,
  createDefaultDeploymentProviders,
} from '../../infrastructure/environment/provider-factory.js';
import { assembleProviders } from '../../infrastructure/provider/assembly.js';
import { collectGlobalWorkItemInventory } from '../../infrastructure/provider/inventory.js';
import { createGlobalWorkItemCatalogs } from '../../infrastructure/provider/tracker-provider-factory.js';
import { scheduledDescendants, type ScheduleInventory } from '../runners/scheduler.js';
import type { PrdApplyDescriptionPort } from './prd-converge.js';
import type { PrdLocalE2eCheckResult } from './prd-local-e2e.js';

const DEFAULT_POLL_INTERVAL_MS = 100;
const DEFAULT_POLL_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_CAPTURED_OUTPUT_CHARS = 16_384;

export type PrdStagingE2eStatus = 'passed' | 'queued' | 'rework' | 'requeued' | 'blocked';

export interface PrdStagingE2eOptions {
  prdId: string;
  config: StagingEnvironmentConfig;
  sha?: string;
  createReworkSlice?: boolean;
}

export interface PrdStagingE2eResult {
  prdId: string;
  status: PrdStagingE2eStatus;
  state: PrdLifecycleState;
  failureClass?: 'work' | 'environment';
  e2eReworkCycle: number;
  envRetryCount: number;
  snapshots: EnvironmentVersionSnapshot[];
  deployedProjects: string[];
  restoredIntegrationBaseline: boolean;
  interferenceDetected: boolean;
  checks: PrdLocalE2eCheckResult[];
  reworkSliceIds: string[];
  waitReason?: string;
  reportSummary: string;
}

export interface PrdStagingE2eLeaseManagerPort {
  acquire(input: EnvironmentLeaseAcquireInput): Promise<EnvironmentLeaseAcquireResult>;
}

export type PrdStagingE2eBuildProviderLookup =
  | Map<string, BuildProviderPort>
  | { [provider: string]: BuildProviderPort | undefined }
  | ((provider: string) => BuildProviderPort | undefined | Promise<BuildProviderPort | undefined>);

export type PrdStagingE2eDeploymentProviderLookup =
  | Map<string, DeploymentProviderPort>
  | { [provider: string]: DeploymentProviderPort | undefined }
  | ((provider: string) => DeploymentProviderPort | undefined | Promise<DeploymentProviderPort | undefined>);

export interface PrdStagingE2eRunVerificationInput {
  command: string[];
  environment: string;
  baseUrl?: string;
  env?: Array<{ key: string; value: string }>;
  worktreePath?: string;
}

export type PrdStagingE2eRunVerificationPort = (
  input: PrdStagingE2eRunVerificationInput,
) => Promise<PrdLocalE2eCheckResult>;

export interface PrdStagingE2eReworkSliceInput {
  prdId: string;
  mode: 'staging';
  cycle: number;
  failedChecks: PrdE2eFailedCheck[];
  projectKey?: string;
  title: string;
  description: string;
  parentId: string;
  executionMode: 'afk';
}

export type PrdStagingE2eCreateReworkSlicePort = (
  input: PrdStagingE2eReworkSliceInput,
) => Promise<{ id: string } | string>;

export interface PrdStagingE2eDependencies {
  inventory?: () => Promise<ScheduleInventory>;
  backlog?: Partial<Pick<BacklogProvider, 'get' | 'list' | 'create' | 'applyDescription'>>;
  applyDescription?: PrdApplyDescriptionPort;
  createReworkSlice?: PrdStagingE2eCreateReworkSlicePort;
  leaseManager?: PrdStagingE2eLeaseManagerPort;
  buildProviders?: PrdStagingE2eBuildProviderLookup;
  deploymentProviders?: PrdStagingE2eDeploymentProviderLookup;
  runVerification?: PrdStagingE2eRunVerificationPort;
  now?: () => Date;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
}

interface LoadedPrdContext {
  parsed: ParsedWorkItemId;
  prd: GlobalWorkItem;
  slices: GlobalWorkItem[];
}

interface DeployedRecipeRecord {
  recipe: DeploymentRecipe;
  preSnapshot: EnvironmentVersionSnapshot;
}

interface PollTimingOptions {
  pollIntervalMs: number;
  pollTimeoutMs: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

async function readScheduleInventory(parsed: ParsedWorkItemId, deps: PrdStagingE2eDependencies): Promise<ScheduleInventory> {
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

async function loadPrdContext(prdIdInput: string, deps: PrdStagingE2eDependencies): Promise<LoadedPrdContext> {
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

function parseProjectPrefixIsPlatform(value: string): boolean {
  const prefix = value.slice(0, value.indexOf(':'));
  return prefix === 'github' || prefix === 'gitlab' || prefix === 'geelib';
}

function canonicalProjectOf(projectKey: string, fallbackPlatform: WorkItemPlatform) {
  const hasPlatform = projectKey.includes(':') && parseProjectPrefixIsPlatform(projectKey);
  return parseCanonicalProject(hasPlatform ? projectKey : `${fallbackPlatform}:${projectKey}`);
}

function tryCanonicalProjectOf(projectKey: string, fallbackPlatform: WorkItemPlatform) {
  try {
    return canonicalProjectOf(projectKey, fallbackPlatform);
  } catch {
    return undefined;
  }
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
  deps: PrdStagingE2eDependencies,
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

function hasCustomBacklogHooks(deps: PrdStagingE2eDependencies): boolean {
  return Boolean(deps.inventory || deps.backlog || deps.applyDescription || deps.createReworkSlice);
}

function resolveReworkSliceCreator(
  deps: PrdStagingE2eDependencies,
  fallbackPlatform: WorkItemPlatform,
): PrdStagingE2eCreateReworkSlicePort | undefined {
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
  if (!hasCustomBacklogHooks(deps)) {
    return async input => {
      const targetProject = input.projectKey
        ? tryCanonicalProjectOf(input.projectKey, fallbackPlatform)
        : undefined;
      const { providers } = targetProject
        ? await assembleProviders({
            platform: targetProject.platform,
            projectKey: targetProject.projectKey,
            providerHost: targetProject.host,
          })
        : await assembleProviders({ workItemId: input.prdId });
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

function buildLifecycleRecord(input: {
  prdId: string;
  state: PrdLifecycleState;
  existing?: PrdLifecycleRecord;
  e2eReworkCycle?: number;
  envRetryCount?: number;
  waitReason?: string;
  lastError?: string;
  updatedAt: string;
}): PrdLifecycleRecord {
  return {
    version: 1,
    prdId: input.prdId,
    state: input.state,
    e2eMode: 'staging',
    e2eReworkCycle: input.e2eReworkCycle ?? input.existing?.e2eReworkCycle ?? 0,
    maxE2eReworkCycles: input.existing?.maxE2eReworkCycles ?? DEFAULT_MAX_E2E_REWORK_CYCLES,
    envRetryCount: input.envRetryCount ?? input.existing?.envRetryCount ?? 0,
    maxEnvRetries: input.existing?.maxEnvRetries ?? DEFAULT_MAX_ENV_RETRIES,
    ...(input.waitReason !== undefined ? { waitReason: input.waitReason } : {}),
    ...(input.lastError !== undefined ? { lastError: input.lastError } : {}),
    integrationRequests: input.existing?.integrationRequests ?? [],
    updatedAt: input.updatedAt,
  };
}

function buildProcessEnv(entries?: ReadonlyArray<{ key: string; value: string }>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const entry of entries ?? []) {
    if (entry.key) {
      env[entry.key] = entry.value;
    }
  }
  return env;
}

class BoundedOutputBuffer {
  private text = '';
  private truncated = false;

  append(chunk: Buffer | string): void {
    const addition = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (!addition) return;
    const combined = this.text + addition;
    if (combined.length > MAX_CAPTURED_OUTPUT_CHARS) {
      this.text = combined.slice(-MAX_CAPTURED_OUTPUT_CHARS);
      this.truncated = true;
    } else {
      this.text = combined;
    }
  }

  read(): string {
    const trimmed = this.text.trim();
    if (!trimmed) return '';
    return this.truncated ? `...[truncated]\n${trimmed}` : trimmed;
  }
}

async function defaultRunVerification(
  input: PrdStagingE2eRunVerificationInput,
): Promise<PrdLocalE2eCheckResult> {
  const [bin, ...args] = input.command;
  const child = spawn(bin, args, {
    cwd: input.worktreePath ?? process.cwd(),
    env: buildProcessEnv(input.env),
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  });

  const output = new BoundedOutputBuffer();
  child.stdout?.on('data', chunk => output.append(chunk));
  child.stderr?.on('data', chunk => output.append(chunk));

  return new Promise<PrdLocalE2eCheckResult>(resolve => {
    let settled = false;

    const finish = (result: PrdLocalE2eCheckResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    child.once('error', err => {
      const captured = output.read();
      finish({
        command: [...input.command],
        passed: false,
        ...(captured ? { output: captured } : {}),
        error: err.message,
      });
    });

    child.once('close', (code, signal) => {
      const captured = output.read();
      if (code === 0) {
        finish({
          command: [...input.command],
          passed: true,
          exitCode: 0,
          ...(captured ? { output: captured } : {}),
        });
        return;
      }

      finish({
        command: [...input.command],
        passed: false,
        ...(typeof code === 'number' ? { exitCode: code } : {}),
        ...(captured ? { output: captured } : {}),
        error:
          typeof code === 'number'
            ? `Verification command exited with code ${code}`
            : `Verification command terminated by signal ${signal ?? 'unknown'}`,
      });
    });
  });
}

function validateConfig(canonicalId: string, config: StagingEnvironmentConfig): void {
  if (!config.environmentName || !config.environmentName.trim()) {
    throw new Error(`PRD ${canonicalId} staging E2E requires a non-empty environmentName`);
  }
  if (typeof config.shared !== 'boolean') {
    throw new Error(`PRD ${canonicalId} staging E2E requires boolean config.shared`);
  }
  if (config.maxOccupancyMs !== undefined && (!Number.isFinite(config.maxOccupancyMs) || config.maxOccupancyMs <= 0)) {
    throw new Error(`PRD ${canonicalId} staging E2E maxOccupancyMs must be a positive number`);
  }
  if (!Array.isArray(config.recipes) || config.recipes.length === 0) {
    throw new Error(`PRD ${canonicalId} staging E2E requires at least one deployment recipe`);
  }
  for (const [index, recipe] of config.recipes.entries()) {
    if (!recipe.project || !recipe.project.trim()) {
      throw new Error(`PRD ${canonicalId} staging recipe at index ${index} requires a non-empty project`);
    }
    if (recipe.mode !== 'pipeline-deploy' && recipe.mode !== 'build-then-deploy') {
      throw new Error(
        `PRD ${canonicalId} staging recipe '${recipe.project}' has invalid mode '${String(recipe.mode)}'`,
      );
    }
    if (!recipe.deployment?.provider?.trim() || !recipe.deployment?.environment?.trim()) {
      throw new Error(
        `PRD ${canonicalId} staging recipe '${recipe.project}' requires deployment.provider and deployment.environment`,
      );
    }
    if (recipe.mode === 'build-then-deploy' && !recipe.build?.provider?.trim()) {
      throw new Error(
        `PRD ${canonicalId} staging recipe '${recipe.project}' uses build-then-deploy and requires build.provider`,
      );
    }
  }
  if (!Array.isArray(config.verificationCommands) || config.verificationCommands.length === 0) {
    throw new Error(`PRD ${canonicalId} staging E2E requires at least one verificationCommand`);
  }
  if (config.verificationCommands.some(cmd => !Array.isArray(cmd) || cmd.length === 0 || !cmd[0]?.trim())) {
    throw new Error(`PRD ${canonicalId} staging E2E verificationCommands must each contain a non-empty command`);
  }
}

async function lookupProvider<T>(
  source: Map<string, T> | { [provider: string]: T | undefined } | ((provider: string) => T | undefined | Promise<T | undefined>) | undefined,
  providerName: string,
): Promise<T | undefined> {
  if (!source) return undefined;
  if (typeof source === 'function') {
    return source(providerName);
  }
  if (source instanceof Map) {
    return source.get(providerName);
  }
  return Object.prototype.hasOwnProperty.call(source, providerName) ? source[providerName] : undefined;
}

async function resolveConfiguredProviders(
  canonicalId: string,
  recipes: readonly DeploymentRecipe[],
  deps: PrdStagingE2eDependencies,
): Promise<{
  buildProviders: Map<string, BuildProviderPort>;
  deploymentProviders: Map<string, DeploymentProviderPort>;
}> {
  const buildProviders = new Map<string, BuildProviderPort>();
  const deploymentProviders = new Map<string, DeploymentProviderPort>();
  const buildLookup = deps.buildProviders ?? createDefaultBuildProviders();
  const deploymentLookup = deps.deploymentProviders ?? createDefaultDeploymentProviders();

  for (const recipe of recipes) {
    const deployName = recipe.deployment.provider.trim();
    if (!deploymentProviders.has(deployName)) {
      const provider = await lookupProvider(deploymentLookup, deployName);
      if (!provider) {
        throw new Error(
          `PRD ${canonicalId} staging E2E missing deployment provider '${deployName}' for project '${recipe.project}'`,
        );
      }
      deploymentProviders.set(deployName, provider);
    }

    if (recipe.mode === 'build-then-deploy') {
      const buildName = recipe.build!.provider.trim();
      if (!buildProviders.has(buildName)) {
        const provider = await lookupProvider(buildLookup, buildName);
        if (!provider) {
          throw new Error(
            `PRD ${canonicalId} staging E2E missing build provider '${buildName}' for project '${recipe.project}'`,
          );
        }
        buildProviders.set(buildName, provider);
      }
    }
  }

  return { buildProviders, deploymentProviders };
}

function resolveBuildRef(prd: GlobalWorkItem, parsed: ParsedWorkItemId): string {
  const baseline = prdBaselineForParent(prd);
  if (baseline) return baseline;
  return prd.branchName?.trim() || `prd/${parsed.issueNumber}`;
}

function resolveProjectKeyForRework(
  preferredProject: string | undefined,
  targetProjects: readonly string[],
): string | undefined {
  if (preferredProject) {
    const exact = targetProjects.find(project => project === preferredProject);
    if (exact) return exact;
    const suffixMatch = targetProjects.find(
      project => project.endsWith(`:${preferredProject}`) || project.endsWith(`/${preferredProject}`),
    );
    if (suffixMatch) return suffixMatch;
    return preferredProject;
  }
  if (targetProjects.length === 1) {
    return targetProjects[0];
  }
  return undefined;
}

async function runBuildAndPoll(
  provider: BuildProviderPort,
  input: BuildStartInput,
  timing: PollTimingOptions,
): Promise<{ ok: true; artifacts?: BuildArtifact[] } | { ok: false; failureClass: 'work' | 'environment'; error: string }> {
  try {
    const { buildId } = await provider.build(input);
    const deadline = Date.now() + timing.pollTimeoutMs;

    while (true) {
      const status = await provider.status(buildId);
      if (status.state === 'succeeded') {
        if (status.artifacts !== undefined) {
          const validated = status.artifacts.map((artifact, index) => validateBuildArtifact(artifact, index));
          return { ok: true, artifacts: validated };
        }
        return { ok: true };
      }
      if (status.state === 'failed') {
        return {
          ok: false,
          failureClass: status.failureClass === 'work' ? 'work' : 'environment',
          error: status.error?.trim() || `Build '${buildId}' failed for project '${input.project}'`,
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return {
          ok: false,
          failureClass: 'environment',
          error: `Build '${buildId}' timed out after ${timing.pollTimeoutMs}ms for project '${input.project}'`,
        };
      }
      await delay(Math.min(timing.pollIntervalMs, remaining));
    }
  } catch (error) {
    return {
      ok: false,
      failureClass: 'environment',
      error: errorMessage(error),
    };
  }
}

async function runDeployAndPoll(
  provider: DeploymentProviderPort,
  input: DeploymentStartInput,
  timing: PollTimingOptions,
): Promise<{ ok: true; url?: string } | { ok: false; error: string }> {
  try {
    const { deploymentId } = await provider.deploy(input);
    const deadline = Date.now() + timing.pollTimeoutMs;

    while (true) {
      const status = await provider.status(deploymentId);
      if (status.state === 'succeeded') {
        return { ok: true, ...(status.url !== undefined ? { url: status.url } : {}) };
      }
      if (status.state === 'failed') {
        return {
          ok: false,
          error: status.error?.trim() || `Deployment '${deploymentId}' failed for project '${input.project}'`,
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return {
          ok: false,
          error: `Deployment '${deploymentId}' timed out after ${timing.pollTimeoutMs}ms for project '${input.project}'`,
        };
      }
      await delay(Math.min(timing.pollIntervalMs, remaining));
    }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(error),
    };
  }
}

async function captureSnapshots(
  recipes: readonly DeploymentRecipe[],
  deploymentProviders: ReadonlyMap<string, DeploymentProviderPort>,
): Promise<{ ok: true; snapshots: EnvironmentVersionSnapshot[] } | { ok: false; snapshots: EnvironmentVersionSnapshot[]; error: string }> {
  const snapshots: EnvironmentVersionSnapshot[] = [];
  for (const recipe of recipes) {
    const provider = deploymentProviders.get(recipe.deployment.provider.trim());
    if (!provider) {
      return {
        ok: false,
        snapshots,
        error: `Missing deployment provider '${recipe.deployment.provider}' for project '${recipe.project}'`,
      };
    }
    try {
      const snapshot = await provider.snapshot({
        environment: recipe.deployment.environment,
        project: recipe.project,
        recipe,
      });
      snapshots.push(snapshot);
    } catch (error) {
      return {
        ok: false,
        snapshots,
        error: `Snapshot failed for '${recipe.project}': ${errorMessage(error)}`,
      };
    }
  }
  return { ok: true, snapshots };
}

async function restoreDeployedBaseline(
  deployedEntries: ReadonlyArray<DeployedRecipeRecord>,
  deploymentProviders: ReadonlyMap<string, DeploymentProviderPort>,
): Promise<{ restored: boolean; errors: string[] }> {
  const errors: string[] = [];
  for (let index = deployedEntries.length - 1; index >= 0; index--) {
    const entry = deployedEntries[index];
    const provider = deploymentProviders.get(entry.recipe.deployment.provider.trim());
    if (!provider) {
      errors.push(
        `Missing deployment provider '${entry.recipe.deployment.provider}' while restoring '${entry.recipe.project}'`,
      );
      continue;
    }
    try {
      const rollback = await provider.rollback({
        environment: entry.recipe.deployment.environment,
        project: entry.recipe.project,
        snapshot: entry.preSnapshot,
        recipe: entry.recipe,
      });
      if (!rollback.restored) {
        errors.push(
          `Failed to restore '${entry.recipe.project}': ${rollback.error?.trim() || 'rollback returned restored=false'}`,
        );
      }
    } catch (error) {
      errors.push(`Rollback threw for '${entry.recipe.project}': ${errorMessage(error)}`);
    }
  }
  return {
    restored: errors.length === 0,
    errors,
  };
}

function formatInterferenceDiffs(
  diffs: ReadonlyArray<{ project: string; expectedDigest?: string; actualDigest?: string; expectedRef: string; actualRef: string }>,
): string {
  return diffs
    .map(diff => {
      const expectedVersion = diff.expectedDigest ? `${diff.expectedRef}@${diff.expectedDigest}` : diff.expectedRef || '(none)';
      const actualVersion = diff.actualDigest ? `${diff.actualRef}@${diff.actualDigest}` : diff.actualRef || '(missing)';
      return `${diff.project}: expected ${expectedVersion}, observed ${actualVersion}`;
    })
    .join('; ');
}

function evaluateEnvRetryBudget(record: PrdLifecycleRecord): {
  allowed: boolean;
  nextRetryCount: number;
} {
  if (record.envRetryCount < record.maxEnvRetries) {
    return {
      allowed: true,
      nextRetryCount: record.envRetryCount + 1,
    };
  }
  return {
    allowed: false,
    nextRetryCount: record.envRetryCount,
  };
}

/**
 * Execute shared-staging PRD-level E2E verification (ADR-0042 / ADR-0043):
 * validates convergence preconditions, acquires an exclusive environment lease,
 * captures pre-deploy integration-line snapshots, executes ordered multi-repo
 * builds & deployments, detects concurrent interference before and after E2E
 * verification, and always restores the integration-line baseline before
 * releasing the environment lease.
 */
export async function runPrdStagingE2e(
  options: PrdStagingE2eOptions,
  deps: PrdStagingE2eDependencies = {},
): Promise<PrdStagingE2eResult> {
  const { parsed, prd, slices } = await loadPrdContext(options.prdId, deps);
  const canonicalId = parsed.id;
  validateConfig(canonicalId, options.config);

  const existingRecord = parsePrdLifecycleRecord(prd.description ?? '');
  const rawEvaluation = evaluatePrdConvergence({ prd, slices });
  const declaredMode = rawEvaluation.e2eMode ?? existingRecord?.e2eMode;
  if (declaredMode === 'local') {
    throw new Error(`PRD ${canonicalId} is configured for 'local' E2E mode and cannot run staging E2E`);
  }

  const evaluation = evaluatePrdConvergence({
    prd,
    slices,
    e2eConfig: { mode: declaredMode ?? 'staging', stagingConfigured: true },
  });

  if (
    !evaluation.readyToConverge ||
    evaluation.e2eMode !== 'staging' ||
    evaluation.pendingSliceIds.length > 0 ||
    evaluation.uncoveredFrIds.length > 0
  ) {
    throw new Error(
      `PRD ${canonicalId} is not ready for staging E2E: ${evaluation.blockedReason ?? 'convergence preconditions failed'}`,
    );
  }

  const { buildProviders, deploymentProviders } = await resolveConfiguredProviders(
    canonicalId,
    options.config.recipes,
    deps,
  );

  const getProvider = createProviderCache();
  const applyDescription = resolveApplyDescription(deps, getProvider);
  const createSlice = resolveReworkSliceCreator(deps, parsed.platform);
  const leaseManager = deps.leaseManager ?? new EnvironmentLeaseManager();
  const runVerificationPort = deps.runVerification ?? defaultRunVerification;
  const now = deps.now ?? (() => new Date());
  const pollTiming: PollTimingOptions = {
    pollIntervalMs: deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    pollTimeoutMs: deps.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS,
  };

  let currentDescription = prd.description ?? '';
  let currentRecord =
    existingRecord ??
    buildLifecycleRecord({
      prdId: canonicalId,
      state: 'awaiting_staging',
      updatedAt: now().toISOString(),
    });

  const persistState = async (patch: {
    state: PrdLifecycleState;
    e2eReworkCycle?: number;
    envRetryCount?: number;
    waitReason?: string;
    lastError?: string;
  }): Promise<void> => {
    const nextRecord = buildLifecycleRecord({
      prdId: canonicalId,
      state: patch.state,
      existing: currentRecord,
      e2eReworkCycle: patch.e2eReworkCycle,
      envRetryCount: patch.envRetryCount,
      waitReason: patch.waitReason,
      lastError: patch.lastError,
      updatedAt: now().toISOString(),
    });
    currentDescription = upsertPrdLifecycleBlock(currentDescription, nextRecord);
    currentRecord = nextRecord;
    await applyDescription(canonicalId, currentDescription);
  };

  const leaseAttempt = await leaseManager.acquire({
    environment: options.config.environmentName,
    ownerId: canonicalId,
    ...(options.config.maxOccupancyMs !== undefined ? { ttlMs: options.config.maxOccupancyMs } : {}),
    reason: 'prd-staging-e2e',
  });

  if (!leaseAttempt.acquired) {
    const holder = leaseAttempt.heldBy.ownerId ?? 'another PRD';
    const waitReason = `staging environment '${options.config.environmentName}' occupied by ${holder}`;
    await persistState({
      state: 'awaiting_staging',
      waitReason,
    });
    return {
      prdId: canonicalId,
      status: 'queued',
      state: 'awaiting_staging',
      e2eReworkCycle: currentRecord.e2eReworkCycle,
      envRetryCount: currentRecord.envRetryCount,
      snapshots: [],
      deployedProjects: [],
      restoredIntegrationBaseline: false,
      interferenceDetected: false,
      checks: [],
      reworkSliceIds: [],
      waitReason,
      reportSummary: `Staging E2E queued for ${canonicalId}: ${waitReason}.`,
    };
  }

  const lease: EnvironmentLeaseHandle = leaseAttempt.handle;
  const preDeploySnapshots: EnvironmentVersionSnapshot[] = [];
  const deployedEntries: DeployedRecipeRecord[] = [];
  const deployedProjects: string[] = [];
  const expectedSnapshots: EnvironmentVersionSnapshot[] = [];
  const checks: PrdLocalE2eCheckResult[] = [];
  let interferenceDetected = false;
  let outcome: PrdStagingE2eResult | undefined;
  let leaseReleaseError: string | undefined;

  const restoreAndFailOnCorruption = async (
    contextMessage: string,
  ): Promise<{ restored: boolean; failureOutcome?: PrdStagingE2eResult }> => {
    if (deployedEntries.length === 0) {
      return { restored: false };
    }
    const restore = await restoreDeployedBaseline(deployedEntries, deploymentProviders);
    if (restore.restored) {
      return { restored: true };
    }
    const restoreError = restore.errors.join('; ');
    const combinedError = contextMessage ? `${contextMessage}; ${restoreError}` : restoreError;
    await persistState({
      state: 'blocked',
      waitReason: 'staging_restore_failed',
      lastError: combinedError,
    });
    return {
      restored: false,
      failureOutcome: {
        prdId: canonicalId,
        status: 'blocked',
        state: 'blocked',
        failureClass: 'environment',
        e2eReworkCycle: currentRecord.e2eReworkCycle,
        envRetryCount: currentRecord.envRetryCount,
        snapshots: preDeploySnapshots,
        deployedProjects,
        restoredIntegrationBaseline: false,
        interferenceDetected,
        checks,
        reworkSliceIds: [],
        waitReason: 'staging_restore_failed',
        reportSummary: `Staging baseline restoration failed for ${canonicalId}: ${combinedError}.`,
      },
    };
  };

  const handleEnvironmentFailure = async (input: {
    error: string;
    waitReasonPrefix: string;
    restoredIntegrationBaseline: boolean;
  }): Promise<PrdStagingE2eResult> => {
    const budget = evaluateEnvRetryBudget(currentRecord);
    if (budget.allowed) {
      const waitReason = `${input.waitReasonPrefix} (retry ${budget.nextRetryCount}/${currentRecord.maxEnvRetries})`;
      await persistState({
        state: 'awaiting_staging',
        envRetryCount: budget.nextRetryCount,
        waitReason,
        lastError: input.error,
      });
      return {
        prdId: canonicalId,
        status: 'requeued',
        state: 'awaiting_staging',
        failureClass: 'environment',
        e2eReworkCycle: currentRecord.e2eReworkCycle,
        envRetryCount: budget.nextRetryCount,
        snapshots: preDeploySnapshots,
        deployedProjects,
        restoredIntegrationBaseline: input.restoredIntegrationBaseline,
        interferenceDetected,
        checks,
        reworkSliceIds: [],
        waitReason,
        reportSummary: `Staging E2E requeued for ${canonicalId} (${budget.nextRetryCount}/${currentRecord.maxEnvRetries} environment retries): ${input.error}.`,
      };
    }

    const waitReason = 'staging_env_retry_budget_exhausted';
    await persistState({
      state: 'blocked',
      waitReason,
      lastError: input.error,
    });
    return {
      prdId: canonicalId,
      status: 'blocked',
      state: 'blocked',
      failureClass: 'environment',
      e2eReworkCycle: currentRecord.e2eReworkCycle,
      envRetryCount: currentRecord.envRetryCount,
      snapshots: preDeploySnapshots,
      deployedProjects,
      restoredIntegrationBaseline: input.restoredIntegrationBaseline,
      interferenceDetected,
      checks,
      reworkSliceIds: [],
      waitReason,
      reportSummary: `Staging E2E blocked for ${canonicalId} after exhausting environment retries (${currentRecord.envRetryCount}/${currentRecord.maxEnvRetries}): ${input.error}.`,
    };
  };

  const handleWorkFailure = async (input: {
    failedChecks: PrdE2eFailedCheck[];
    preferredProject?: string;
    restoredIntegrationBaseline: boolean;
  }): Promise<PrdStagingE2eResult> => {
    const budget = evaluateE2eReworkBudget(currentRecord);
    const failedSummary = input.failedChecks.map(check => `${check.name}: ${check.message}`).join('; ');

    if (budget.allowed) {
      const reworkSliceIds: string[] = [];
      const projectKey = resolveProjectKeyForRework(input.preferredProject, evaluation.targetProjects);
      if (options.createReworkSlice !== false && createSlice) {
        const draft = buildE2eReworkSliceDraft({
          prdId: canonicalId,
          mode: 'staging',
          cycle: budget.nextCycle,
          failedChecks: input.failedChecks,
          ...(projectKey ? { projectKey } : {}),
        });
        const created = await createSlice({
          prdId: canonicalId,
          mode: 'staging',
          cycle: budget.nextCycle,
          failedChecks: input.failedChecks,
          ...(projectKey ? { projectKey } : {}),
          title: draft.title,
          description: draft.description,
          parentId: canonicalId,
          executionMode: 'afk',
        });
        reworkSliceIds.push(typeof created === 'string' ? created : created.id);
      }

      const waitReason = `Staging E2E failed (cycle ${budget.nextCycle}/${currentRecord.maxE2eReworkCycles})`;
      await persistState({
        state: 'executing',
        e2eReworkCycle: budget.nextCycle,
        waitReason,
        lastError: failedSummary,
      });

      return {
        prdId: canonicalId,
        status: 'rework',
        state: 'executing',
        failureClass: 'work',
        e2eReworkCycle: budget.nextCycle,
        envRetryCount: currentRecord.envRetryCount,
        snapshots: preDeploySnapshots,
        deployedProjects,
        restoredIntegrationBaseline: input.restoredIntegrationBaseline,
        interferenceDetected,
        checks,
        reworkSliceIds,
        waitReason,
        reportSummary: `Staging E2E failed for ${canonicalId}; routed to executing (rework cycle ${budget.nextCycle}/${currentRecord.maxE2eReworkCycles}).`,
      };
    }

    const exhaustedReason =
      budget.reason ??
      `PRD ${canonicalId} exhausted E2E rework budget (${currentRecord.e2eReworkCycle}/${currentRecord.maxE2eReworkCycles})`;
    const waitReason = 'e2e_rework_budget_exhausted';
    await persistState({
      state: 'blocked',
      waitReason,
      lastError: `${exhaustedReason}; ${failedSummary}`,
    });
    return {
      prdId: canonicalId,
      status: 'blocked',
      state: 'blocked',
      failureClass: 'work',
      e2eReworkCycle: currentRecord.e2eReworkCycle,
      envRetryCount: currentRecord.envRetryCount,
      snapshots: preDeploySnapshots,
      deployedProjects,
      restoredIntegrationBaseline: input.restoredIntegrationBaseline,
      interferenceDetected,
      checks,
      reworkSliceIds: [],
      waitReason,
      reportSummary: `${exhaustedReason}; PRD blocked.`,
    };
  };

  try {
    // 1. Capture pre-deploy snapshots for every recipe before touching staging.
    const preCapture = await captureSnapshots(options.config.recipes, deploymentProviders);
    preDeploySnapshots.push(...preCapture.snapshots);
    if (!preCapture.ok) {
      outcome = await handleEnvironmentFailure({
        error: preCapture.error,
        waitReasonPrefix: `Pre-deploy snapshot failed on '${options.config.environmentName}'`,
        restoredIntegrationBaseline: false,
      });
    }

    // 2. Persist active 'staging' lifecycle state.
    if (!outcome) {
      await persistState({ state: 'staging' });
    }

    // 3. Ordered multi-repo build and deployment.
    const buildRef = resolveBuildRef(prd, parsed);
    const deploySha = options.sha?.trim() || buildRef;

    if (!outcome) {
      for (let index = 0; index < options.config.recipes.length; index++) {
        const recipe = options.config.recipes[index];
        const preSnapshot = preDeploySnapshots[index];
        const deploymentProvider = deploymentProviders.get(recipe.deployment.provider.trim())!;

        let artifacts: BuildArtifact[] | undefined;
        if (recipe.mode === 'build-then-deploy') {
          const buildProvider = buildProviders.get(recipe.build!.provider.trim())!;
          const buildResult = await runBuildAndPoll(
            buildProvider,
            {
              project: recipe.project,
              ref: buildRef,
              sha: deploySha,
              ...(recipe.build?.job !== undefined ? { job: recipe.build.job } : {}),
              ...(recipe.build?.artifactFile !== undefined ? { artifactFile: recipe.build.artifactFile } : {}),
            },
            pollTiming,
          );

          if (!buildResult.ok) {
            const restoreCheck = await restoreAndFailOnCorruption(buildResult.error);
            if (restoreCheck.failureOutcome) {
              outcome = restoreCheck.failureOutcome;
            } else if (buildResult.failureClass === 'work') {
              outcome = await handleWorkFailure({
                failedChecks: [
                  {
                    name: recipe.build?.job ? `${recipe.project} (${recipe.build.job})` : recipe.project,
                    message: buildResult.error,
                    evidence: buildResult.error,
                  },
                ],
                preferredProject: recipe.project,
                restoredIntegrationBaseline: restoreCheck.restored,
              });
            } else {
              outcome = await handleEnvironmentFailure({
                error: buildResult.error,
                waitReasonPrefix: `Staging build failed for '${recipe.project}'`,
                restoredIntegrationBaseline: restoreCheck.restored,
              });
            }
            break;
          }
          artifacts = buildResult.artifacts;
        }

        const deployResult = await runDeployAndPoll(
          deploymentProvider,
          {
            environment: recipe.deployment.environment,
            project: recipe.project,
            sha: deploySha,
            ...(artifacts !== undefined ? { artifacts } : {}),
            recipe,
          },
          pollTiming,
        );

        if (!deployResult.ok) {
          const restoreCheck = await restoreAndFailOnCorruption(deployResult.error);
          outcome =
            restoreCheck.failureOutcome ??
            (await handleEnvironmentFailure({
              error: deployResult.error,
              waitReasonPrefix: `Staging deploy failed for '${recipe.project}'`,
              restoredIntegrationBaseline: restoreCheck.restored,
            }));
          break;
        }

        deployedEntries.push({ recipe, preSnapshot });
        deployedProjects.push(recipe.project);

        try {
          const postDeploySnapshot = await deploymentProvider.snapshot({
            environment: recipe.deployment.environment,
            project: recipe.project,
            recipe,
          });
          expectedSnapshots.push(postDeploySnapshot);
        } catch (error) {
          const message = `Post-deploy snapshot failed for '${recipe.project}': ${errorMessage(error)}`;
          const restoreCheck = await restoreAndFailOnCorruption(message);
          outcome =
            restoreCheck.failureOutcome ??
            (await handleEnvironmentFailure({
              error: message,
              waitReasonPrefix: `Post-deploy snapshot failed for '${recipe.project}'`,
              restoredIntegrationBaseline: restoreCheck.restored,
            }));
          break;
        }
      }
    }

    // 4. Pre-verification interference check.
    if (!outcome) {
      const preVerifyCapture = await captureSnapshots(options.config.recipes, deploymentProviders);
      if (!preVerifyCapture.ok) {
        const restoreCheck = await restoreAndFailOnCorruption(preVerifyCapture.error);
        outcome =
          restoreCheck.failureOutcome ??
          (await handleEnvironmentFailure({
            error: preVerifyCapture.error,
            waitReasonPrefix: `Pre-verification snapshot failed on '${options.config.environmentName}'`,
            restoredIntegrationBaseline: restoreCheck.restored,
          }));
      } else {
        const interference = detectEnvironmentInterference(expectedSnapshots, preVerifyCapture.snapshots);
        if (interference.interfered) {
          interferenceDetected = true;
          const diffMessage = `External staging interference detected before verification: ${formatInterferenceDiffs(interference.diffs)}`;
          const restoreCheck = await restoreAndFailOnCorruption(diffMessage);
          outcome =
            restoreCheck.failureOutcome ??
            (await handleEnvironmentFailure({
              error: diffMessage,
              waitReasonPrefix: `Staging environment interference detected on '${options.config.environmentName}'`,
              restoredIntegrationBaseline: restoreCheck.restored,
            }));
        }
      }
    }

    // 5. Execute E2E verification commands against staging.
    if (!outcome) {
      const verificationEnv: Array<{ key: string; value: string }> = [
        { key: 'AFK_STAGING_ENVIRONMENT', value: options.config.environmentName },
      ];
      if (options.config.baseUrl) {
        verificationEnv.push({ key: 'AFK_STAGING_BASE_URL', value: options.config.baseUrl });
        verificationEnv.push({ key: 'BASE_URL', value: options.config.baseUrl });
      }

      try {
        for (const command of options.config.verificationCommands) {
          const checkResult = await runVerificationPort({
            command: [...command],
            environment: options.config.environmentName,
            ...(options.config.baseUrl !== undefined ? { baseUrl: options.config.baseUrl } : {}),
            env: verificationEnv,
          });
          checks.push(checkResult);
        }
      } catch (error) {
        const message = `Verification runner failed: ${errorMessage(error)}`;
        const restoreCheck = await restoreAndFailOnCorruption(message);
        outcome =
          restoreCheck.failureOutcome ??
          (await handleEnvironmentFailure({
            error: message,
            waitReasonPrefix: `Staging verification runner failed on '${options.config.environmentName}'`,
            restoredIntegrationBaseline: restoreCheck.restored,
          }));
      }
    }

    // 6. Post-verification interference check (runs before interpreting failed checks).
    if (!outcome) {
      const postVerifyCapture = await captureSnapshots(options.config.recipes, deploymentProviders);
      if (!postVerifyCapture.ok) {
        const restoreCheck = await restoreAndFailOnCorruption(postVerifyCapture.error);
        outcome =
          restoreCheck.failureOutcome ??
          (await handleEnvironmentFailure({
            error: postVerifyCapture.error,
            waitReasonPrefix: `Post-verification snapshot failed on '${options.config.environmentName}'`,
            restoredIntegrationBaseline: restoreCheck.restored,
          }));
      } else {
        const interference = detectEnvironmentInterference(expectedSnapshots, postVerifyCapture.snapshots);
        if (interference.interfered) {
          interferenceDetected = true;
          const diffMessage = `External staging interference detected during verification: ${formatInterferenceDiffs(interference.diffs)}`;
          const restoreCheck = await restoreAndFailOnCorruption(diffMessage);
          outcome =
            restoreCheck.failureOutcome ??
            (await handleEnvironmentFailure({
              error: diffMessage,
              waitReasonPrefix: `Staging environment interference detected on '${options.config.environmentName}'`,
              restoredIntegrationBaseline: restoreCheck.restored,
            }));
        }
      }
    }

    // 7. Restore integration baseline and finalize PRD lifecycle state.
    if (!outcome) {
      const failedResults = checks.filter(check => !check.passed);
      const failureContext =
        failedResults.length > 0
          ? `Verification failed (${failedResults.length}/${checks.length} checks failed)`
          : '';
      const restoreCheck = await restoreAndFailOnCorruption(failureContext);
      if (restoreCheck.failureOutcome) {
        outcome = restoreCheck.failureOutcome;
      } else if (failedResults.length === 0) {
        await persistState({ state: 'awaiting_merge' });
        outcome = {
          prdId: canonicalId,
          status: 'passed',
          state: 'awaiting_merge',
          e2eReworkCycle: currentRecord.e2eReworkCycle,
          envRetryCount: currentRecord.envRetryCount,
          snapshots: preDeploySnapshots,
          deployedProjects,
          restoredIntegrationBaseline: restoreCheck.restored,
          interferenceDetected: false,
          checks,
          reworkSliceIds: [],
          reportSummary: `Staging E2E passed for ${canonicalId} (${checks.length}/${checks.length} checks passed); integration baseline restored and PRD advanced to awaiting_merge.`,
        };
      } else {
        const failedChecks: PrdE2eFailedCheck[] = failedResults.map(result => ({
          name: result.command.join(' '),
          message:
            result.error?.trim() ||
            (result.exitCode !== undefined
              ? `Verification command exited with code ${result.exitCode}`
              : 'Verification command failed'),
          ...(result.output?.trim() ? { evidence: result.output.trim() } : {}),
        }));
        outcome = await handleWorkFailure({
          failedChecks,
          preferredProject:
            options.config.recipes.length === 1 ? options.config.recipes[0].project : undefined,
          restoredIntegrationBaseline: restoreCheck.restored,
        });
      }
    }
  } finally {
    try {
      await lease.release();
    } catch (error) {
      leaseReleaseError = `Staging lease release failed: ${errorMessage(error)}`;
    }
  }

  if (leaseReleaseError) {
    return {
      ...outcome,
      reportSummary: `${outcome.reportSummary} ${leaseReleaseError}`,
    };
  }
  return outcome;
}
