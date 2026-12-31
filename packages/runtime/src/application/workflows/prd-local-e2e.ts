import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { BacklogItem, BacklogProvider } from '../../domain/backlog/index.js';
import {
  buildE2eReworkSliceDraft,
  evaluateE2eReworkBudget,
  evaluatePrdConvergence,
  parsePrdLifecycleRecord,
  upsertPrdLifecycleBlock,
  type PrdE2eFailedCheck,
  type PrdLifecycleRecord,
  type PrdLifecycleState,
  type PrdLocalE2eConfig,
} from '../../domain/backlog/prd-lifecycle.js';
import {
  parseWorkItemId,
  type ParsedWorkItemId,
  type WorkItemId,
  type WorkItemPlatform,
} from '../../domain/work-item/identity.js';
import type { GlobalWorkItem } from '../../domain/work-item/types.js';
import { assembleProviders } from '../../infrastructure/provider/assembly.js';
import { IsolateManager } from '../isolate.js';
import type { ScheduleInventory } from '../runners/scheduler.js';
import {
  buildLifecycleRecord,
  canonicalProjectOf,
  createProviderCache,
  errorMessage,
  loadPrdContext,
  resolveApplyDescription,
  type LoadedPrdContext,
  type PrdApplyDescriptionPort,
} from './prd-context.js';

const DEFAULT_HEALTH_TIMEOUT_MS = 30_000;
const HEALTH_POLL_INTERVAL_MS = 250;
const HEALTH_REQUEST_TIMEOUT_MS = 2_000;
const NO_HEALTH_URL_SETTLE_MS = 200;
const STOP_GRACE_MS = 3_000;
const FORCE_KILL_WAIT_MS = 1_000;
const MAX_CAPTURED_OUTPUT_CHARS = 16_384;

export interface PrdLocalE2eOptions {
  prdId: string;
  config: PrdLocalE2eConfig;
  worktreePath?: string;
  createReworkSlice?: boolean;
}

export interface PrdLocalE2eCheckResult {
  command: string[];
  passed: boolean;
  exitCode?: number;
  output?: string;
  error?: string;
}

export interface PrdLocalE2eResult {
  prdId: string;
  passed: boolean;
  state: PrdLifecycleState;
  failureClass?: 'work' | 'environment';
  e2eReworkCycle: number;
  checks: PrdLocalE2eCheckResult[];
  reworkSliceIds: string[];
  cleanedUp: boolean;
  reportSummary: string;
}

export interface PrdLocalE2eIsolatePort {
  up(worktreePath: string): Promise<void>;
  down(worktreePath: string): Promise<void>;
}

export interface PrdLocalE2eServiceHandle {
  stop: () => Promise<void>;
}

export interface PrdLocalE2eStartServiceInput {
  worktreePath: string;
  command: string[];
  env?: Array<{ key: string; value: string }>;
  healthUrl?: string;
  healthTimeoutMs?: number;
}

export type PrdLocalE2eStartServicePort = (
  input: PrdLocalE2eStartServiceInput,
) => Promise<PrdLocalE2eServiceHandle>;

export interface PrdLocalE2eRunVerificationInput {
  worktreePath: string;
  command: string[];
  env?: Array<{ key: string; value: string }>;
}

export type PrdLocalE2eRunVerificationPort = (
  input: PrdLocalE2eRunVerificationInput,
) => Promise<PrdLocalE2eCheckResult>;

export interface PrdLocalE2eReworkSliceInput {
  prdId: string;
  mode: 'local';
  cycle: number;
  failedChecks: PrdE2eFailedCheck[];
  projectKey?: string;
  title: string;
  description: string;
  parentId: string;
  executionMode: 'afk';
}

export type PrdLocalE2eCreateReworkSlicePort = (
  input: PrdLocalE2eReworkSliceInput,
) => Promise<{ id: string } | string>;

export interface PrdLocalE2eDependencies {
  inventory?: () => Promise<ScheduleInventory>;
  backlog?: Partial<Pick<BacklogProvider, 'get' | 'list' | 'create' | 'applyDescription'>>;
  applyDescription?: PrdApplyDescriptionPort;
  createReworkSlice?: PrdLocalE2eCreateReworkSlicePort;
  isolate?: PrdLocalE2eIsolatePort;
  startService?: PrdLocalE2eStartServicePort;
  runVerification?: PrdLocalE2eRunVerificationPort;
  now?: () => Date;
}

function hasCustomBacklogHooks(deps: PrdLocalE2eDependencies): boolean {
  return Boolean(deps.inventory || deps.backlog || deps.applyDescription || deps.createReworkSlice);
}

function resolveReworkSliceCreator(
  deps: PrdLocalE2eDependencies,
  fallbackPlatform: WorkItemPlatform,
): PrdLocalE2eCreateReworkSlicePort | undefined {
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
        ? canonicalProjectOf(input.projectKey, fallbackPlatform)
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

function signalChild(child: ChildProcess, detached: boolean, signal: NodeJS.Signals): void {
  if (detached && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to direct child signaling if process group signaling fails.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process may already have exited.
  }
}

async function terminateChildProcess(child: ChildProcess, detached: boolean): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise<void>(resolve => {
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (forceTimer) clearTimeout(forceTimer);
      child.off('close', finish);
      child.off('exit', finish);
      resolve();
    };

    child.once('close', finish);
    child.once('exit', finish);

    signalChild(child, detached, 'SIGTERM');

    graceTimer = setTimeout(() => {
      signalChild(child, detached, 'SIGKILL');
      forceTimer = setTimeout(finish, FORCE_KILL_WAIT_MS);
      forceTimer.unref();
    }, STOP_GRACE_MS);
    graceTimer.unref();
  });
}

function createDefaultIsolatePort(): PrdLocalE2eIsolatePort {
  const managers = new Map<string, IsolateManager>();
  return {
    async up(worktreePath: string): Promise<void> {
      const manager = new IsolateManager(worktreePath);
      managers.set(worktreePath, manager);
      await manager.up();
    },
    async down(worktreePath: string): Promise<void> {
      const manager = managers.get(worktreePath) ?? new IsolateManager(worktreePath);
      managers.delete(worktreePath);
      await manager.discard();
    },
  };
}

async function defaultStartService(
  input: PrdLocalE2eStartServiceInput,
): Promise<PrdLocalE2eServiceHandle> {
  const [bin, ...args] = input.command;
  const detached = process.platform !== 'win32';
  const child = spawn(bin, args, {
    cwd: input.worktreePath,
    env: buildProcessEnv(input.env),
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    detached,
  });

  const output = new BoundedOutputBuffer();
  child.stdout?.on('data', chunk => output.append(chunk));
  child.stderr?.on('data', chunk => output.append(chunk));

  let spawnError: Error | undefined;
  let exited = false;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;

  child.once('error', err => {
    spawnError = err;
  });
  child.once('close', (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
  });

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await terminateChildProcess(child, detached);
  };

  const exitDiagnostic = (): string => {
    const captured = output.read();
    const detail = captured ? `\n${captured}` : '';
    if (spawnError) {
      return `${spawnError.message}${detail}`;
    }
    return `process exited early with code ${exitCode ?? 'null'} signal ${exitSignal ?? 'none'}${detail}`;
  };

  if (input.healthUrl) {
    const timeoutMs = input.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    let lastHealthDiagnostic = 'no health response received';

    while (Date.now() < deadline) {
      if (spawnError || exited) {
        await stop();
        throw new Error(`Local E2E service failed before becoming healthy: ${exitDiagnostic()}`);
      }

      const remainingMs = Math.max(1, deadline - Date.now());
      try {
        const response = await fetch(input.healthUrl, {
          signal: AbortSignal.timeout(Math.min(HEALTH_REQUEST_TIMEOUT_MS, remainingMs)),
        });
        if (response.ok) {
          return { stop };
        }
        lastHealthDiagnostic = `HTTP ${response.status} ${response.statusText}`.trim();
      } catch (error) {
        lastHealthDiagnostic = errorMessage(error);
      }

      const sleepMs = Math.min(HEALTH_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now()));
      if (sleepMs > 0) {
        await delay(sleepMs);
      }
    }

    await stop();
    const captured = output.read();
    const detail = captured ? `\n${captured}` : '';
    throw new Error(
      `Local E2E service failed health check at ${input.healthUrl} within ${timeoutMs}ms (${lastHealthDiagnostic})${detail}`,
    );
  }

  await delay(NO_HEALTH_URL_SETTLE_MS);
  if (spawnError || (exited && exitCode !== 0)) {
    await stop();
    throw new Error(`Local E2E service failed to start: ${exitDiagnostic()}`);
  }

  return { stop };
}

async function defaultRunVerification(
  input: PrdLocalE2eRunVerificationInput,
): Promise<PrdLocalE2eCheckResult> {
  const [bin, ...args] = input.command;
  const child = spawn(bin, args, {
    cwd: input.worktreePath,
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

function validateConfig(canonicalId: string, config: PrdLocalE2eConfig): void {
  if (!Array.isArray(config.startCommand) || config.startCommand.length === 0 || !config.startCommand[0]?.trim()) {
    throw new Error(`PRD ${canonicalId} local E2E requires a non-empty startCommand`);
  }
  if (!Array.isArray(config.verificationCommands) || config.verificationCommands.length === 0) {
    throw new Error(`PRD ${canonicalId} local E2E requires at least one verificationCommand`);
  }
  if (config.verificationCommands.some(cmd => !Array.isArray(cmd) || cmd.length === 0 || !cmd[0]?.trim())) {
    throw new Error(`PRD ${canonicalId} local E2E verificationCommands must each contain a non-empty command`);
  }
  if (config.healthTimeoutMs !== undefined && (!Number.isFinite(config.healthTimeoutMs) || config.healthTimeoutMs <= 0)) {
    throw new Error(`PRD ${canonicalId} local E2E healthTimeoutMs must be a positive number`);
  }
}

/**
 * Execute local PRD-level E2E verification (`e2eMode: local`, ADR-0042):
 * validates convergence preconditions, optionally boots `IsolateManager`, starts the
 * local service under test, executes verification commands sequentially, and routes
 * outcomes to `awaiting_merge`, `executing` (with rework slice within budget), or
 * `blocked` while always tearing down started services and isolate containers.
 */
export async function runPrdLocalE2e(
  options: PrdLocalE2eOptions,
  deps: PrdLocalE2eDependencies = {},
): Promise<PrdLocalE2eResult> {
  const { parsed, prd, slices } = await loadPrdContext(options.prdId, deps);
  const canonicalId = parsed.id;
  validateConfig(canonicalId, options.config);

  const worktreePath = (options.worktreePath ?? process.cwd()).trim();
  if (!worktreePath) {
    throw new Error(`PRD ${canonicalId} local E2E requires a non-empty worktreePath`);
  }

  const existingRecord = parsePrdLifecycleRecord(prd.description ?? '');
  const rawEvaluation = evaluatePrdConvergence({ prd, slices });
  const declaredMode = rawEvaluation.e2eMode ?? existingRecord?.e2eMode;
  if (declaredMode === 'staging') {
    throw new Error(`PRD ${canonicalId} is configured for 'staging' E2E mode and cannot run local E2E`);
  }

  const evaluation = evaluatePrdConvergence({
    prd,
    slices,
    e2eConfig: { mode: declaredMode ?? 'local' },
  });

  if (
    !evaluation.readyToConverge ||
    evaluation.e2eMode !== 'local' ||
    evaluation.pendingSliceIds.length > 0 ||
    evaluation.uncoveredFrIds.length > 0
  ) {
    throw new Error(
      `PRD ${canonicalId} is not ready for local E2E: ${evaluation.blockedReason ?? 'convergence preconditions failed'}`,
    );
  }

  const getProvider = createProviderCache();
  const applyDescription = resolveApplyDescription(deps, getProvider);
  const createSlice = resolveReworkSliceCreator(deps, parsed.platform);
  const isolatePort = deps.isolate ?? createDefaultIsolatePort();
  const startServicePort = deps.startService ?? defaultStartService;
  const runVerificationPort = deps.runVerification ?? defaultRunVerification;
  const timestamp = (deps.now ?? (() => new Date()))().toISOString();

  let isolateStarted = false;
  let serviceHandle: PrdLocalE2eServiceHandle | undefined;
  let outcome: Omit<PrdLocalE2eResult, 'cleanedUp'> | undefined;
  const cleanupErrors: string[] = [];
  let cleanedUp = false;

  try {
    try {
      if (options.config.isolate) {
        isolateStarted = true;
        await isolatePort.up(worktreePath);
      }
      serviceHandle = await startServicePort({
        worktreePath,
        command: [...options.config.startCommand],
        ...(options.config.env ? { env: options.config.env } : {}),
        ...(options.config.healthUrl !== undefined ? { healthUrl: options.config.healthUrl } : {}),
        ...(options.config.healthTimeoutMs !== undefined
          ? { healthTimeoutMs: options.config.healthTimeoutMs }
          : {}),
      });
    } catch (error) {
      const message = errorMessage(error);
      const currentCycle = existingRecord?.e2eReworkCycle ?? 0;
      const nextRecord = buildLifecycleRecord({
        prdId: canonicalId,
        state: 'blocked',
        e2eMode: 'local',
        existing: existingRecord,
        e2eReworkCycle: currentCycle,
        waitReason: 'local_e2e_environment_failure',
        lastError: message,
        updatedAt: timestamp,
      });
      await applyDescription(canonicalId, upsertPrdLifecycleBlock(prd.description ?? '', nextRecord));
      outcome = {
        prdId: canonicalId,
        passed: false,
        state: 'blocked',
        failureClass: 'environment',
        e2eReworkCycle: currentCycle,
        checks: [],
        reworkSliceIds: [],
        reportSummary: `Local E2E environment failure for ${canonicalId}: ${message}`,
      };
    }

    if (!outcome) {
      const checks: PrdLocalE2eCheckResult[] = [];
      for (const command of options.config.verificationCommands) {
        const checkResult = await runVerificationPort({
          worktreePath,
          command: [...command],
          ...(options.config.env ? { env: options.config.env } : {}),
        });
        checks.push(checkResult);
      }

      const failedResults = checks.filter(check => !check.passed);
      if (failedResults.length === 0) {
        const currentCycle = existingRecord?.e2eReworkCycle ?? 0;
        const nextRecord = buildLifecycleRecord({
          prdId: canonicalId,
          state: 'awaiting_merge',
          e2eMode: 'local',
          existing: existingRecord,
          e2eReworkCycle: currentCycle,
          updatedAt: timestamp,
        });
        await applyDescription(canonicalId, upsertPrdLifecycleBlock(prd.description ?? '', nextRecord));
        outcome = {
          prdId: canonicalId,
          passed: true,
          state: 'awaiting_merge',
          e2eReworkCycle: currentCycle,
          checks,
          reworkSliceIds: [],
          reportSummary: `Local E2E passed for ${canonicalId} (${checks.length}/${checks.length} checks passed); PRD advanced to awaiting_merge.`,
        };
      } else {
        const currentRecord =
          existingRecord ??
          buildLifecycleRecord({
            prdId: canonicalId,
            state: 'verifying_local',
            e2eMode: 'local',
            updatedAt: timestamp,
          });
        const budget = evaluateE2eReworkBudget(currentRecord);
        const failedChecks: PrdE2eFailedCheck[] = failedResults.map(result => ({
          name: result.command.join(' '),
          message:
            result.error?.trim() ||
            (result.exitCode !== undefined
              ? `Verification command exited with code ${result.exitCode}`
              : 'Verification command failed'),
          ...(result.output?.trim() ? { evidence: result.output.trim() } : {}),
        }));
        const failedSummary = failedChecks.map(check => `${check.name}: ${check.message}`).join('; ');

        if (budget.allowed) {
          const reworkSliceIds: string[] = [];
          const projectKey = evaluation.targetProjects.length === 1 ? evaluation.targetProjects[0] : undefined;
          if (options.createReworkSlice !== false && createSlice) {
            const draft = buildE2eReworkSliceDraft({
              prdId: canonicalId,
              mode: 'local',
              cycle: budget.nextCycle,
              failedChecks,
              ...(projectKey ? { projectKey } : {}),
            });
            const created = await createSlice({
              prdId: canonicalId,
              mode: 'local',
              cycle: budget.nextCycle,
              failedChecks,
              ...(projectKey ? { projectKey } : {}),
              title: draft.title,
              description: draft.description,
              parentId: canonicalId,
              executionMode: 'afk',
            });
            reworkSliceIds.push(typeof created === 'string' ? created : created.id);
          }

          const nextRecord = buildLifecycleRecord({
            prdId: canonicalId,
            state: 'executing',
            e2eMode: 'local',
            existing: currentRecord,
            e2eReworkCycle: budget.nextCycle,
            waitReason: `Local E2E failed (cycle ${budget.nextCycle}/${currentRecord.maxE2eReworkCycles})`,
            lastError: failedSummary,
            updatedAt: timestamp,
          });
          await applyDescription(canonicalId, upsertPrdLifecycleBlock(prd.description ?? '', nextRecord));
          outcome = {
            prdId: canonicalId,
            passed: false,
            state: 'executing',
            failureClass: 'work',
            e2eReworkCycle: budget.nextCycle,
            checks,
            reworkSliceIds,
            reportSummary: `Local E2E failed (${failedResults.length}/${checks.length} checks failed) for ${canonicalId}; routed to executing (rework cycle ${budget.nextCycle}/${currentRecord.maxE2eReworkCycles}).`,
          };
        } else {
          const exhaustedReason =
            budget.reason ??
            `PRD ${canonicalId} exhausted E2E rework budget (${currentRecord.e2eReworkCycle}/${currentRecord.maxE2eReworkCycles})`;
          const nextRecord = buildLifecycleRecord({
            prdId: canonicalId,
            state: 'blocked',
            e2eMode: 'local',
            existing: currentRecord,
            e2eReworkCycle: currentRecord.e2eReworkCycle,
            waitReason: 'e2e_rework_budget_exhausted',
            lastError: `${exhaustedReason}; ${failedSummary}`,
            updatedAt: timestamp,
          });
          await applyDescription(canonicalId, upsertPrdLifecycleBlock(prd.description ?? '', nextRecord));
          outcome = {
            prdId: canonicalId,
            passed: false,
            state: 'blocked',
            failureClass: 'work',
            e2eReworkCycle: currentRecord.e2eReworkCycle,
            checks,
            reworkSliceIds: [],
            reportSummary: `${exhaustedReason}; PRD blocked.`,
          };
        }
      }
    }
  } finally {
    if (serviceHandle) {
      try {
        await serviceHandle.stop();
      } catch (error) {
        cleanupErrors.push(`service stop failed: ${errorMessage(error)}`);
      }
    }
    if (isolateStarted) {
      try {
        await isolatePort.down(worktreePath);
      } catch (error) {
        cleanupErrors.push(`isolate down failed: ${errorMessage(error)}`);
      }
    }
    cleanedUp = cleanupErrors.length === 0;
  }

  const reportSummary =
    cleanupErrors.length > 0
      ? `${outcome.reportSummary} Cleanup errors: ${cleanupErrors.join('; ')}`
      : outcome.reportSummary;

  return {
    ...outcome,
    cleanedUp,
    reportSummary,
  };
}
