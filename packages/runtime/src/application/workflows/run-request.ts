import type { AgentProviderName, AgentRuntimeSelection, ExecutionMode } from '../../domain/agents/types.js';
import type { AgentProviderRegistry } from '../../domain/agents/registry.js';
import type { SandboxProviderName } from '../../infrastructure/sandbox/types.js';
import type { BranchStrategyConfig } from '../../domain/branches/types.js';
import { deriveBacklogBranchName } from '../../domain/backlog/index.js';
import { DEFAULT_MAX_HANDOFFS, getWorkflowConfig, type WorkflowConfig } from '../../infrastructure/config/manager.js';
import { resolveProjectContext, type ProjectContext } from '../project/context.js';
import { defaultAgentProviderRegistry, resolveAgentProviderName } from '../../domain/agents/index.js';
import type { CodexRuntimeOverrides } from '../../domain/agents/codex-runtime.js';
import { resolveRuntimeForProvider } from '../../domain/agents/runtime-binding.js';
import {
  readExecutionManifest,
  type ReadExecutionManifestDependencies,
  type ExecutionManifestPlatform,
  type ResolvedExecutionManifest,
  type ResolvedExecutionManifestRepository,
} from './execution-manifest.js';
import { resolveGitLabProjectKey } from '../../shared/gitlab-project.js';
import { parseWorkItemId, canonicalProjectKey } from '../../domain/work-item/identity.js';
import { executionWorkspacePath, executionManifestPath } from '../../infrastructure/workspace.js';
import { existsSync } from 'node:fs';
import { resolveTrackerTarget } from '../../infrastructure/tracker/target.js';
import { join } from 'node:path';
import { createExecutionPlan, type ExecutionPlan } from '../../domain/backlog/execution-plan.js';
import type { ProviderIdentity } from '../../domain/work-item/provider-types.js';

export type WorkflowRunRepository = ResolvedExecutionManifestRepository;

/** Canonical request for a single managed backlog execution. */
export interface WorkflowRunRequest {
  providerPluginId?: string;
  connectorId?: string;
  backlogId: string;
  workItemId?: string;
  observationRunId?: string;
  observationWorkItemId?: string;
  auditRequired?: boolean;
  repoRoot: string;
  workspaceRoot: string;
  projectName?: string;
  trackerPlatform?: ExecutionManifestPlatform;
  trackerProjectId?: string;
  /** The canonical project key of the provider project. */
  trackerProjectKey?: string;
  trackerHost?: string;
  originalCwd: string;
  session: string;
  targetBranch: string;
  baseBranch: string;
  /**
   * Legacy manifest baseline. The execution plan carries the separate
   * baseline, publication target, and optional migration source.
   */
  executionBaseBranch?: string;
  executionPlan?: ExecutionPlan;
  baseBranchExplicit?: boolean;
  maxRetries: number;
  hardTimeoutMs: number;
  completionTimeoutMs: number;
  /** How long the agent may stay silent before the run gives up on it. */
  idleTimeoutMs: number;
  maxHandoffs: number;
  contextHighTokens: number;
  provider: AgentProviderName;
  agentProvider: AgentProviderName;
  sandboxProvider: SandboxProviderName;
  executionMode: ExecutionMode;
  agentRuntime: AgentRuntimeSelection;
  branchStrategy: BranchStrategyConfig;
  repositories?: WorkflowRunRepository[];
  ext?: string[];
  extParams?: string[];
  template?: string;
}

export interface WorkflowRunCliInput {
  providerPluginId?: string;
  connectorId?: string;
  backlogId: string;
  workItemId?: string;
  observationRunId?: string;
  observationWorkItemId?: string;
  auditRequired?: boolean;
  session?: string;
  projectName?: string;
  repoRoot?: string;
  workspaceRoot?: string;
  targetBranch?: string;
  baseBranch?: string;
  /** Legacy manifest baseline; publication uses executionPlan.targetRef. */
  executionBaseBranch?: string;
  executionPlan?: ExecutionPlan;
  maxRetries?: number;
  hardTimeoutMs?: number;
  completionTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxHandoffs?: number;
  contextHighTokens?: number;
  sandboxProvider?: SandboxProviderName;
  agentProvider?: AgentProviderName;
  provider?: AgentProviderName;
  executionMode?: ExecutionMode | string;
  agentRuntime?: AgentRuntimeSelection;
  agentRuntimeOverrides?: CodexRuntimeOverrides;
  agentProviderRegistry?: AgentProviderRegistry;
  branchStrategy?: BranchStrategyConfig;
  executionManifestPath?: string;
  repositories?: WorkflowRunRepository[];
  trackerPlatform?: ExecutionManifestPlatform;
  trackerProjectId?: string;
  /** The canonical project key of the provider project. */
  trackerProjectKey?: string;
  trackerHost?: string;
  ext?: string[];
  extParams?: string[];
  template?: string;
}

const defaults = {
  targetBranch: 'main',
  baseBranch: 'main',
  maxRetries: 2,
  hardTimeoutMs: 14_400_000,
  completionTimeoutMs: 7_200_000,
  idleTimeoutMs: 1_800_000,
  contextHighTokens: 100_000,
  maxHandoffs: DEFAULT_MAX_HANDOFFS,
  sandboxProvider: 'local' as SandboxProviderName,
  agentProvider: 'claude-code' as AgentProviderName,
  executionMode: 'interactive' as ExecutionMode,
};

function executionMode(raw: ExecutionMode | string | undefined): ExecutionMode {
  if (raw === undefined) return defaults.executionMode;
  if (raw === 'interactive' || raw === 'batch') return raw;
  throw new Error(`invalid execution-mode: ${raw}; expected interactive or batch`);
}

function deriveBranchStrategy(backlogId: string, raw?: BranchStrategyConfig): BranchStrategyConfig {
  if (raw) return raw;
  return { type: 'named', branch: deriveBacklogBranchName(backlogId) };
}

export function validateObservationIdentity(input: {
  observationRunId?: string;
  observationWorkItemId?: string;
  auditRequired?: boolean;
}): void {
  if (input.observationRunId === undefined && input.observationWorkItemId === undefined && !input.auditRequired) return;
  if (!input.observationRunId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.observationRunId)) {
    throw new Error('observationRunId must be a safe, nonempty execution run ID');
  }
  if (!input.observationWorkItemId) throw new Error('observationWorkItemId is required with observationRunId');
  parseWorkItemId(input.observationWorkItemId);
}

/** Normalize CLI/config values into the one request consumed by the runner. */
export function resolveWorkflowRequest(
  input: WorkflowRunCliInput,
  config: Partial<WorkflowConfig> = getWorkflowConfig(),
  project?: ProjectContext,
  agentProviderRegistry = defaultAgentProviderRegistry,
): WorkflowRunRequest {
  const backlogId = input.backlogId?.trim();
  if (!backlogId) throw new Error('backlogId is required');
  validateObservationIdentity(input);
  const agentProvider = resolveAgentProviderName(
    input.agentProvider ?? input.provider ?? config.agentDefault ?? defaults.agentProvider,
    agentProviderRegistry,
  );
  const context = project ?? {
    repoRoot: input.repoRoot ?? process.cwd(),
    projectName: input.projectName,
    originalCwd: process.cwd(),
  };
  const mode = executionMode(input.executionMode);
  const sandboxProvider = input.sandboxProvider ?? defaults.sandboxProvider;
  return {
    ...(input.providerPluginId ? { providerPluginId: input.providerPluginId } : {}),
    ...(input.connectorId ? { connectorId: input.connectorId } : {}),
    backlogId,
    workItemId: input.workItemId,
    observationRunId: input.observationRunId,
    observationWorkItemId: input.observationWorkItemId,
    auditRequired: input.auditRequired,
    repoRoot: context.repoRoot,
    workspaceRoot: input.workspaceRoot ?? context.repoRoot,
    projectName: input.projectName ?? context.projectName,
    trackerPlatform: input.trackerPlatform,
    trackerProjectId: input.trackerProjectId,
    trackerProjectKey: input.trackerProjectKey,
    trackerHost: input.trackerHost,
    originalCwd: context.originalCwd,
    session: input.session ?? `afk-${input.workItemId ?? backlogId}`,
    targetBranch: input.targetBranch ?? config.targetBranch ?? defaults.targetBranch,
    baseBranch: input.baseBranch ?? config.trackerTargetBranch ?? config.targetBranch ?? defaults.baseBranch,
    ...(input.executionBaseBranch ? { executionBaseBranch: input.executionBaseBranch } : {}),
    ...(input.executionPlan ? { executionPlan: createExecutionPlan(input.executionPlan) } : {}),
    baseBranchExplicit: input.baseBranch !== undefined
      || ((input.branchStrategy?.type === 'named' || input.branchStrategy?.type === 'merge-to-head') && input.branchStrategy.baseBranch !== undefined),
    maxRetries: input.maxRetries ?? config.maxRetries ?? defaults.maxRetries,
    hardTimeoutMs: input.hardTimeoutMs ?? config.workflowHardTimeout ?? defaults.hardTimeoutMs,
    completionTimeoutMs: input.completionTimeoutMs ?? config.completionTimeout ?? defaults.completionTimeoutMs,
    idleTimeoutMs: input.idleTimeoutMs ?? config.idleTimeout ?? defaults.idleTimeoutMs,
    maxHandoffs: input.maxHandoffs ?? config.maxHandoffs ?? defaults.maxHandoffs,
    contextHighTokens: input.contextHighTokens ?? config.contextThreshold ?? defaults.contextHighTokens,
    provider: agentProvider,
    agentProvider,
    sandboxProvider,
    executionMode: mode,
    agentRuntime: resolveRuntimeForProvider({
      provider: agentProvider, runtime: input.agentRuntime, codex: config.agents?.codex,
      codexOverrides: input.agentRuntimeOverrides, preferLiveHandoff: mode === 'batch' && sandboxProvider === 'local',
    }) ?? { kind: 'default' },
    branchStrategy: deriveBranchStrategy(backlogId, input.branchStrategy),
    repositories: input.repositories,
    ext: input.ext,
    extParams: input.extParams,
    template: input.template ?? config.template,
  };
}

export async function resolveWorkflowRunRequest(
  input: WorkflowRunCliInput,
  config?: Partial<WorkflowConfig>,
  dependencies: ReadExecutionManifestDependencies = {},
): Promise<WorkflowRunRequest> {
  if (!input.executionManifestPath) {
    const canonical = input.workItemId ?? (input.backlogId.includes(':') ? input.backlogId : undefined);
    const target = canonical ? parseWorkItemId(canonical) : undefined;
    const resolved = target ? undefined : await resolveTrackerTarget({
      project: input.projectName, platform: input.trackerPlatform,
      cwd: input.repoRoot ?? dependencies.cwd, issueId: input.backlogId,
    });
    const platform = target?.platform ?? resolved!.platform;
    const projectKey = target?.projectKey ?? canonicalProjectKey(platform, resolved!.projectId, resolved?.host);
    const identity = target ?? parseWorkItemId(`${platform}:${projectKey}#${input.backlogId}`);
    const providerIdentity: ProviderIdentity = {
      ...(input.providerPluginId ? { providerPluginId: input.providerPluginId } : {}),
      ...(input.connectorId ? { connectorId: input.connectorId } : {}),
    };
    const managedManifest = executionManifestPath(identity.id, providerIdentity);
    if (existsSync(managedManifest)) return resolveWorkflowRunRequest({ ...input, executionManifestPath: managedManifest }, config, dependencies);
    const workspaceRoot = executionWorkspacePath(identity.id, undefined, providerIdentity);
    const name = projectKey.split('/').at(-1)!;
    const checkoutPath = `repositories/${name}`;
    const repoRoot = join(workspaceRoot, checkoutPath);
    const request = resolveWorkflowRequest({ ...input, backlogId: String(identity.issueNumber), workItemId: identity.id, workspaceRoot }, config, {
      repoRoot, projectName: projectKey, originalCwd: dependencies.cwd ?? process.cwd(),
    }, dependencies.agentProviderRegistry);
    const workingBranch = request.branchStrategy.type === 'named' || request.branchStrategy.type === 'existing'
      ? request.branchStrategy.branch : deriveBacklogBranchName(String(identity.issueNumber));
    const tracker = trackerContext({ platform, projectKey, providerHost: resolved?.host ?? input.trackerHost });
    return {
      ...request, trackerPlatform: platform, trackerProjectId: tracker.projectId, trackerProjectKey: projectKey, trackerHost: tracker.host,
      ...(input.providerPluginId ? { providerPluginId: input.providerPluginId } : {}),
      ...(input.connectorId ? { connectorId: input.connectorId } : {}),
      repositories: [{ platform, projectKey, name, checkoutPath, repoRoot, baseBranch: request.baseBranch, workingBranch, primary: true,
        ...(tracker.host ? { providerHost: tracker.host } : {}) }],
    };
  }
  const normalizedInput = applyExecutionManifest(input, await readExecutionManifest(input.executionManifestPath, input.backlogId, dependencies));
  const project = await resolveProjectContext({
    repoRoot: normalizedInput.repoRoot,
    projectName: normalizedInput.projectName,
    cwd: dependencies.cwd,
  });
  return resolveWorkflowRequest(normalizedInput, config, project, dependencies.agentProviderRegistry);
}

function applyExecutionManifest(
  input: WorkflowRunCliInput,
  manifest: ResolvedExecutionManifest,
): WorkflowRunCliInput {
  const primary = manifest.repositories.find(repository => repository.primary);
  if (!primary) throw new Error(`Invalid execution manifest at ${manifest.manifestPath}: primary repository is missing`);
  const branchStrategy: BranchStrategyConfig = {
    type: 'named',
    branch: manifest.workingBranch,
    baseBranch: primary.baseBranch,
  };
  rejectConflict('--project', input.projectName, primary.projectKey, manifest.manifestPath);
  rejectConflict('--base-branch', input.baseBranch, primary.baseBranch, manifest.manifestPath);
  rejectConflict('--target-branch', input.targetBranch, manifest.workingBranch, manifest.manifestPath);
  if (input.branchStrategy && !sameBranchStrategy(input.branchStrategy, branchStrategy)) {
    throw new Error(`branch strategy conflicts with execution manifest at ${manifest.manifestPath}`);
  }
  const tracker = trackerContext(manifest.tracker);
  return {
    ...input,
    backlogId: manifest.providerBacklogId,
    workItemId: manifest.workItemId,
    projectName: primary.projectKey,
    trackerPlatform: manifest.tracker.platform,
    trackerProjectId: tracker.projectId,
    trackerProjectKey: manifest.tracker.projectKey,
    trackerHost: tracker.host,
    ...(manifest.tracker.providerPluginId ? { providerPluginId: manifest.tracker.providerPluginId } : {}),
    ...(manifest.tracker.connectorId ? { connectorId: manifest.tracker.connectorId } : {}),
    repoRoot: primary.repoRoot,
    workspaceRoot: manifest.workspaceRoot,
    baseBranch: primary.baseBranch,
    executionBaseBranch: primary.baseBranch,
    executionPlan: createExecutionPlan({ baseRef: primary.baseBranch, targetRef: primary.targetBranch, sourceRef: primary.sourceBranch }),
    targetBranch: manifest.workingBranch,
    branchStrategy,
    repositories: manifest.repositories,
  };
}

function trackerContext(repository: ResolvedExecutionManifest['tracker']): { projectId: string; host?: string } {
  if (repository.platform === 'github') return { projectId: repository.projectKey };
  const { host, projectPath } = resolveGitLabProjectKey(repository.projectKey, repository.providerHost);
  return {
    projectId: repository.providerProjectId ?? projectPath,
    ...(repository.providerHost ? { host } : {}),
  };
}

function sameBranchStrategy(left: BranchStrategyConfig, right: BranchStrategyConfig): boolean {
  return left.type === 'named'
    && right.type === 'named'
    && left.branch === right.branch
    && left.baseBranch === right.baseBranch;
}

function rejectConflict(flag: string, explicitValue: string | undefined, manifestValue: string, manifestPath: string): void {
  if (explicitValue !== undefined && explicitValue !== manifestValue) {
    throw new Error(`${flag} conflicts with execution manifest at ${manifestPath}: expected '${manifestValue}', got '${explicitValue}'`);
  }
}
