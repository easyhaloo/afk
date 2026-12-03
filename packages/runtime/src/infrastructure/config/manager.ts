import { getGlabToken } from '../gitlab/glab-config.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { resolveWorkspaceRoot } from '../workspace.js';
import { load as loadYaml } from 'js-yaml';
import { createExecutionPlan, executionRef, type ExecutionPlan } from '../../domain/backlog/execution-plan.js';
import {
  assertCodexEndpoint,
  DEFAULT_CODEX_CONFIG,
  type CodexAuth,
  type CodexConfig,
  type CodexTransport,
} from '../../domain/agents/codex-runtime.js';

type ConfigObject = { [key: string]: unknown };

// ─── GitLab ───────────────────────────────────────────────────────────────────

export interface GitLabConfig {
  url: string;
  token: string;
}

// ─── Workflow ─────────────────────────────────────────────────────────────────

export interface WorkflowConfig {
  agentDefault: string;
  tmuxSession: string;
  completionTimeout: number;
  qaTimeout?: number;
  workflowHardTimeout: number;
  completionPoll: number;
  idleTimeout: number;
  acCheckTimeout: number;
  contextThreshold: number;
  promptTimeout: number;
  handoffTimeout: number;
  maxRetries: number;
  maxSelfIterations: number;
  maxQaReworkAttempts: number;
  targetBranch: string;
  trackerTargetBranch: string;
  defaultBaseRef?: string;
  repositoryOverrides?: Record<string, Partial<ExecutionPlan>>;
  maxHandoffs: number;
  /** Optional named AFK workflow template selected for executions. */
  template?: string;
  agents: {
    codex: CodexConfig;
  };
}

// ─── Scheduler ────────────────────────────────────────────────────────────────

export interface SchedulerConfig {
  maxConcurrent: number;
  pollInterval: number;
  requiredLabels: string[];
  excludeLabels: string[];
  waveNotify: boolean;
  updateDashboard: boolean;
}

// ─── Worktree ─────────────────────────────────────────────────────────────────

export interface WorktreeConfig {
  baseDir: string;
}

// ─── Resource reclamation (ADR-0038) ─────────────────────────────────────────

export interface ReclamationConfig {
  /** Dependency pool eviction budget in bytes. */
  dependencyPoolBudget: number;
  /** Heartbeat age beyond which a workspace counts as dead for reclamation. */
  workspaceReclaimGrace: number;
}

// ─── Defaults ─────────────────────────────────────────────────────────────────

export const DEFAULT_MAX_HANDOFFS = 10;

const DEFAULT_WORKFLOW: WorkflowConfig = {
  agentDefault: 'claude-code',
  tmuxSession: 'afk',
  completionTimeout: 7200 * 1000,
  qaTimeout: 60 * 60 * 1000,
  // The hard timeout is a watchdog that really kills the agent session, and
  // it covers the whole workflow — implementation *and* verification. It
  // therefore has to exceed completionTimeout + qaTimeout, or it cuts the
  // verification round short of the budget the verification round was
  // given. The idle timeout is what keeps a longer budget honest: a dead
  // agent is detected instead of waited out.
  workflowHardTimeout: 14400 * 1000,
  completionPoll: 5,
  idleTimeout: 1800 * 1000,
  acCheckTimeout: 180 * 1000,
  contextThreshold: 100_000,
  promptTimeout: 30_000,
  handoffTimeout: 60_000,
  maxRetries: 2,
  maxSelfIterations: 2,
  maxQaReworkAttempts: 3,
  targetBranch: 'main',
  trackerTargetBranch: 'main',
  defaultBaseRef: 'main',
  maxHandoffs: DEFAULT_MAX_HANDOFFS,
  agents: {
    codex: {
      ...DEFAULT_CODEX_CONFIG,
      appServer: { ...DEFAULT_CODEX_CONFIG.appServer },
    },
  },
};

const DEFAULT_SCHEDULER: SchedulerConfig = {
  maxConcurrent: 3,
  pollInterval: 60,
  requiredLabels: ['mode::afk', 'stage::ready-for-issues'],
  excludeLabels: ['stage::afk-in-progress', 'stage::qa', 'stage::done', 'mode::hitl'],
  waveNotify: true,
  updateDashboard: true,
};

const DEFAULT_WORKTREE: WorktreeConfig = {
  baseDir: join(resolveWorkspaceRoot(), 'worktrees'),
};

const DEFAULT_RECLAMATION: ReclamationConfig = {
  dependencyPoolBudget: 8 * 1024 ** 3,
  workspaceReclaimGrace: 24 * 60 * 60 * 1000,
};

/** Load the resource reclamation policy (ADR-0038). */
export function loadReclamationConfig(
  projectRoot = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): ReclamationConfig {
  const file = readProjectConfig(projectRoot);
  const dependencyPoolBudget = configNumber(file.dependencyPoolBudget)
    ?? parseIntEnv('AFK_DEPENDENCY_POOL_BUDGET', DEFAULT_RECLAMATION.dependencyPoolBudget, env);
  if (typeof dependencyPoolBudget !== 'number' || !Number.isSafeInteger(dependencyPoolBudget) || dependencyPoolBudget < 0) {
    throw new Error('dependencyPoolBudget must be a non-negative integer');
  }
  const workspaceReclaimGrace = configNumber(file.workspaceReclaimGrace)
    ?? parseEnvMs('AFK_WORKSPACE_RECLAIM_GRACE', DEFAULT_RECLAMATION.workspaceReclaimGrace, env);
  if (typeof workspaceReclaimGrace !== 'number' || !Number.isFinite(workspaceReclaimGrace) || workspaceReclaimGrace <= 0) {
    throw new Error('workspaceReclaimGrace must be a positive duration');
  }
  return { dependencyPoolBudget, workspaceReclaimGrace };
}

// ─── Loaders ──────────────────────────────────────────────────────────────────

function loadGitLabConfig(): GitLabConfig {
  let url = process.env.GITLAB_URL;
  let token = process.env.GITLAB_TOKEN;

  if (!token) {
    const glab = getGlabToken(url);
    if (glab) {
      url = url || (glab.apiHost.startsWith('http') ? glab.apiHost : `https://${glab.apiHost}`);
      token = glab.token;
    }
  }

  return {
    url: url || 'https://gitlab.com',
    token: token || '',
  };
}

export function loadWorkflowConfig(
  projectRoot = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): WorkflowConfig {
  const file = readProjectConfig(projectRoot);
  const maxHandoffs = file.maxHandoffs ?? Number(env.AFK_MAX_HANDOFFS?.trim() || DEFAULT_WORKFLOW.maxHandoffs);
  if (typeof maxHandoffs !== 'number' || !Number.isSafeInteger(maxHandoffs) || maxHandoffs < 0) {
    throw new Error('maxHandoffs must be a non-negative integer');
  }
  const maxQaReworkAttempts = file.maxQaReworkAttempts
    ?? Number(env.AFK_MAX_QA_REWORK_ATTEMPTS ?? DEFAULT_WORKFLOW.maxQaReworkAttempts);
  if (typeof maxQaReworkAttempts !== 'number' || !Number.isSafeInteger(maxQaReworkAttempts) || maxQaReworkAttempts < 1) {
    throw new Error('maxQaReworkAttempts must be a positive integer');
  }
  return {
    agentDefault: configString(file.agentDefault) ?? env.AFK_AGENT_DEFAULT ?? DEFAULT_WORKFLOW.agentDefault,
    tmuxSession: configString(file.tmuxSession) ?? env.AFK_TMUX_SESSION ?? DEFAULT_WORKFLOW.tmuxSession,
    completionTimeout: configNumber(file.completionTimeout) ?? parseEnvMs('AFK_COMPLETION_TIMEOUT', DEFAULT_WORKFLOW.completionTimeout, env),
    qaTimeout: configNumber(file.qaTimeout) ?? parseEnvMs('AFK_QA_TIMEOUT', DEFAULT_WORKFLOW.qaTimeout!, env),
    workflowHardTimeout: configNumber(file.workflowHardTimeout) ?? parseEnvMs('AFK_WORKFLOW_HARD_TIMEOUT', DEFAULT_WORKFLOW.workflowHardTimeout, env),
    completionPoll: configNumber(file.completionPoll) ?? parseSeconds('AFK_COMPLETION_POLL', DEFAULT_WORKFLOW.completionPoll, env),
    idleTimeout: configNumber(file.idleTimeout) ?? parseEnvMs('AFK_IDLE_TIMEOUT', DEFAULT_WORKFLOW.idleTimeout, env),
    acCheckTimeout: configNumber(file.acCheckTimeout) ?? parseEnvMs('AFK_AC_CHECK_TIMEOUT', DEFAULT_WORKFLOW.acCheckTimeout, env),
    contextThreshold: configNumber(file.contextThreshold) ?? parseIntEnv('AFK_CONTEXT_THRESHOLD', DEFAULT_WORKFLOW.contextThreshold, env),
    promptTimeout: configNumber(file.promptTimeout) ?? parseEnvMs('AFK_PROMPT_TIMEOUT', DEFAULT_WORKFLOW.promptTimeout, env),
    handoffTimeout: configNumber(file.handoffTimeout) ?? parseEnvMs('AFK_HANDOFF_TIMEOUT', DEFAULT_WORKFLOW.handoffTimeout, env),
    maxRetries: configNumber(file.maxRetries) ?? parseIntEnv('AFK_MAX_RETRIES', DEFAULT_WORKFLOW.maxRetries, env),
    maxSelfIterations: configNumber(file.maxSelfIterations) ?? parseIntEnv('AFK_MAX_SELF_ITERATIONS', DEFAULT_WORKFLOW.maxSelfIterations, env),
    maxQaReworkAttempts,
    targetBranch: configString(file.targetBranch) ?? env.AFK_TARGET_BRANCH ?? DEFAULT_WORKFLOW.targetBranch,
    trackerTargetBranch: configString(file.trackerTargetBranch) ?? env.AFK_TRACKER_TARGET_BRANCH ?? DEFAULT_WORKFLOW.trackerTargetBranch,
    defaultBaseRef: executionRef(configString(file.defaultBaseRef) ?? env.AFK_DEFAULT_BASE_REF
      ?? configString(file.trackerTargetBranch) ?? env.AFK_TRACKER_TARGET_BRANCH
      ?? configString(file.targetBranch) ?? env.AFK_TARGET_BRANCH ?? 'main', 'defaultBaseRef'),
    repositoryOverrides: parseRepositoryOverrides(file.repositories ?? file.repositoryOverrides),
    maxHandoffs,
    template: configString(file.template),
    agents: { codex: loadCodexConfig(file, env) },
  };
}

function parseRepositoryOverrides(value: unknown): WorkflowConfig['repositoryOverrides'] {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error('repositories must contain a project-keyed object');
  return Object.fromEntries(Object.entries(value).map(([key, override]) => {
    if (!isRecord(override)) throw new Error(`repository override ${key} must be an object`);
    const refs: Partial<ExecutionPlan> = Object.fromEntries(['baseRef', 'targetRef', 'sourceRef']
      .filter(name => override[name] !== undefined)
      .map(name => [name, executionRef(override[name], `${key}.${name}`)]));
    return [key, Object.freeze(refs)];
  }));
}

export function repositoryExecutionDefaults(
  config: Partial<WorkflowConfig>, projectKey?: string, repoRoot?: string, repositoryDefault?: string,
): ExecutionPlan {
  const override = projectKey ? config.repositoryOverrides?.[projectKey] : undefined;
  let local: Partial<ExecutionPlan> | undefined;
  const path = repoRoot && join(repoRoot, '.afk', 'project.yml');
  if (path && existsSync(path)) {
    const file: unknown = loadYaml(readFileSync(path, 'utf8'));
    local = parseRepositoryOverrides({ project: file })?.project;
  }
  return createExecutionPlan({
    baseRef: local?.baseRef ?? override?.baseRef ?? repositoryDefault ?? config.defaultBaseRef
      ?? config.trackerTargetBranch ?? config.targetBranch ?? 'main',
    targetRef: local?.targetRef ?? override?.targetRef,
    sourceRef: local?.sourceRef ?? override?.sourceRef,
  });
}

function loadSchedulerConfig(): SchedulerConfig {
  return {
    maxConcurrent: parseIntEnv('AFK_SCHEDULER_MAX_CONCURRENT', DEFAULT_SCHEDULER.maxConcurrent),
    pollInterval: parseIntEnv('AFK_SCHEDULER_POLL_INTERVAL', DEFAULT_SCHEDULER.pollInterval),
    requiredLabels: (process.env.AFK_SCHEDULER_REQUIRED_LABELS || DEFAULT_SCHEDULER.requiredLabels.join(',')).split(',').filter(Boolean),
    excludeLabels: (process.env.AFK_SCHEDULER_EXCLUDE_LABELS || DEFAULT_SCHEDULER.excludeLabels.join(',')).split(',').filter(Boolean),
    waveNotify: (process.env.AFK_SCHEDULER_WAVE_NOTIFY ?? String(DEFAULT_SCHEDULER.waveNotify)).toLowerCase() !== 'false',
    updateDashboard: (process.env.AFK_SCHEDULER_UPDATE_DASHBOARD ?? String(DEFAULT_SCHEDULER.updateDashboard)).toLowerCase() !== 'false',
  };
}

function loadWorktreeConfig(): WorktreeConfig {
  return {
    baseDir: process.env.AFK_WORKTREE_DIR || DEFAULT_WORKTREE.baseDir,
  };
}

function parseEnvMs(key: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const val = env[key];
  if (!val) return fallback;
  return parseInt(val, 10) || fallback;
}

function parseSeconds(key: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const val = env[key];
  if (!val) return fallback;
  const n = parseInt(val, 10);
  return (n || fallback) * 1000;
}

function parseIntEnv(key: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const val = env[key];
  if (!val) return fallback;
  return parseInt(val, 10) || fallback;
}

// ─── Lazy per-domain caches ───────────────────────────────────────────────────

let _gitlab: GitLabConfig | null = null;
let _workflow: WorkflowConfig | null = null;
let _scheduler: SchedulerConfig | null = null;
let _worktree: WorktreeConfig | null = null;

export function getGitLabConfig(): GitLabConfig {
  return _gitlab ??= loadGitLabConfig();
}

export function getWorkflowConfig(): WorkflowConfig {
  return _workflow ??= loadWorkflowConfig();
}

export function getSchedulerConfig(): SchedulerConfig {
  return _scheduler ??= loadSchedulerConfig();
}

export function getWorktreeConfig(): WorktreeConfig {
  return _worktree ??= loadWorktreeConfig();
}

function readProjectConfig(projectRoot: string): ConfigObject {
  const path = join(projectRoot, '.afk', 'config.yml');
  if (!existsSync(path)) return {};
  const parsed = loadYaml(readFileSync(path, 'utf8')) as unknown;
  if (parsed === undefined || parsed === null) return {};
  if (!isRecord(parsed)) throw new Error('.afk/config.yml must contain a YAML object');
  return parsed;
}

function loadCodexConfig(file: ConfigObject, env: NodeJS.ProcessEnv): CodexConfig {
  const agents = recordValue(file.agents);
  const codex = recordValue(agents.codex);
  const appServer = recordValue(codex.appServer);
  const transport = (configString(codex.transport) ?? env.AFK_CODEX_TRANSPORT ?? DEFAULT_CODEX_CONFIG.transport) as CodexTransport;
  const auth = (configString(codex.auth) ?? env.AFK_CODEX_AUTH ?? DEFAULT_CODEX_CONFIG.auth) as CodexAuth;
  const provider = configString(codex.provider) ?? env.AFK_CODEX_PROVIDER ?? DEFAULT_CODEX_CONFIG.provider;
  const endpoint = configString(appServer.endpoint) ?? env.AFK_CODEX_APP_SERVER;
  const authTokenEnv = configString(appServer.authTokenEnv) ?? env.AFK_CODEX_APP_SERVER_AUTH_ENV;
  const startupTimeoutMs = durationMs(appServer.startupTimeoutMs ?? appServer.startupTimeout)
    ?? durationMs(env.AFK_CODEX_APP_SERVER_STARTUP_TIMEOUT)
    ?? DEFAULT_CODEX_CONFIG.appServer.startupTimeoutMs;

  if (!['auto', 'exec', 'app-server'].includes(transport)) throw new Error(`Invalid Codex transport: ${transport}`);
  if (!['auto', 'chatgpt', 'api'].includes(auth)) throw new Error(`Invalid Codex auth mode: ${auth}`);
  if (endpoint) assertCodexEndpoint(endpoint);

  return {
    transport,
    auth,
    provider,
    ...optionalConfig('profile', configString(codex.profile) ?? env.AFK_CODEX_PROFILE),
    appServer: {
      ...optionalConfig('endpoint', endpoint),
      ...optionalConfig('authTokenEnv', authTokenEnv),
      startupTimeoutMs,
    },
  };
}

function durationMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const match = /^(\d+)(ms|s|m)?$/.exec(value.trim());
  if (!match) throw new Error(`Invalid duration: ${value}`);
  const amount = Number(match[1]);
  const factor = match[2] === 'm' ? 60_000 : match[2] === 's' ? 1_000 : 1;
  return amount * factor;
}

function configString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function configNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function configBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** A boolean environment variable: only an explicit true or false counts. */
function envBoolean(name: string, env: NodeJS.ProcessEnv = process.env): boolean | undefined {
  const value = env[name]?.trim().toLowerCase();
  if (value === 'true' || value === '1' || value === 'yes') return true;
  if (value === 'false' || value === '0' || value === 'no') return false;
  return undefined;
}

function recordValue(value: unknown): ConfigObject {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is ConfigObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalConfig<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return value === undefined ? {} : { [key]: value } as { [P in K]?: V };
}
