import { setTimeout as delay } from 'node:timers/promises';
import { loadPrdProjectConfig, type PrdProjectConfig } from '../../domain/backlog/prd-config.js';
import {
  formatPrdEntryContractFailure,
  type PrdE2eDeclaration,
  type PrdEntryCheckReport,
} from '../../domain/backlog/prd-entry-contract.js';
import type {
  PrdCoverageEntry,
  PrdIntegrationRequestRecord,
  PrdLifecycleState,
} from '../../domain/backlog/prd-lifecycle.js';
import type { AgentProviderRegistry } from '../../domain/agents/index.js';
import { logger } from '../../infrastructure/io/index.js';
import type { PluginRuntime } from '../plugins/runtime.js';
import { scheduleWorkItems, type ScheduleOptions, type ScheduleResult } from '../runners/scheduler.js';
import { checkPrdEntryContract, type PrdCheckOptions } from './prd-check.js';
import {
  closePrdDelivery,
  convergePrdBaseline,
  getPrdStatus,
  publishPrdIntegrationRequests,
  type PrdCloseDeliveryOptions,
  type PrdCloseDeliveryResult,
  type PrdConvergeBaselineOptions,
  type PrdConvergeBaselineResult,
  type PrdPublishIntegrationRequestsOptions,
  type PrdPublishIntegrationRequestsResult,
  type PrdStatusOptions,
  type PrdStatusReport,
} from './prd-converge.js';
import { runPrdLocalE2e, type PrdLocalE2eOptions, type PrdLocalE2eResult } from './prd-local-e2e.js';
import { runPrdStagingE2e, type PrdStagingE2eOptions, type PrdStagingE2eResult } from './prd-staging-e2e.js';

const DEFAULT_MAX_ITERATIONS = 20;
const DEFAULT_POLL_INTERVAL_MS = 5000;

export type PrdRunPhase =
  | 'check'
  | 'schedule'
  | 'converge'
  | 'verify_local'
  | 'verify_staging'
  | 'publish'
  | 'awaiting_merge'
  | 'close';

export type PrdRunOutcome =
  | 'passed'
  | 'rework'
  | 'queued'
  | 'requeued'
  | 'awaiting_merge'
  | 'delivered'
  | 'blocked';

export interface PrdRunPhaseEvent {
  iteration: number;
  phase: PrdRunPhase;
  state: PrdLifecycleState;
  message: string;
}

export interface PrdRunStepRecord {
  iteration: number;
  phase: PrdRunPhase;
  outcome: PrdRunOutcome;
  detail: string;
}

export interface PrdRunOptions {
  prdId: string;
  configPath?: string;
  workspaceRoot?: string;
  config?: PrdProjectConfig;
  pluginRuntime?: PluginRuntime;
  watch?: boolean;
  maxConcurrent?: number;
  pollIntervalMs?: number;
  maxIterations?: number;
  triggerRetro?: boolean;
  signal?: AbortSignal;
  onPhase?: (event: PrdRunPhaseEvent) => void;
}

export interface PrdRunResult {
  prdId: string;
  finalState: PrdLifecycleState;
  delivered: boolean;
  awaitingMerge: boolean;
  blocked: boolean;
  iterations: number;
  steps: PrdRunStepRecord[];
  integrationRequests: PrdIntegrationRequestRecord[];
  transitionedSliceIds: string[];
  retroTriggered: boolean;
  reason?: string;
}

export interface PrdRunNotificationMessage {
  title: string;
  body: string;
}

export interface PrdScheduleDependencies {
  plugins?: PluginRuntime;
  agentProviderRegistry?: AgentProviderRegistry;
}

export interface PrdRunDependencies {
  loadConfig?: (input?: { configPath?: string; workspaceRoot?: string }) => Promise<PrdProjectConfig | undefined>;
  checkEntry?: (options: PrdCheckOptions) => Promise<PrdEntryCheckReport>;
  getStatus?: (options: PrdStatusOptions) => Promise<PrdStatusReport>;
  schedule?: (options: ScheduleOptions, dependencies?: PrdScheduleDependencies) => Promise<ScheduleResult>;
  converge?: (options: PrdConvergeBaselineOptions) => Promise<PrdConvergeBaselineResult>;
  verifyLocal?: (options: PrdLocalE2eOptions) => Promise<PrdLocalE2eResult>;
  verifyStaging?: (options: PrdStagingE2eOptions) => Promise<PrdStagingE2eResult>;
  publish?: (options: PrdPublishIntegrationRequestsOptions) => Promise<PrdPublishIntegrationRequestsResult>;
  close?: (options: PrdCloseDeliveryOptions) => Promise<PrdCloseDeliveryResult>;
  notify?: (message: PrdRunNotificationMessage) => Promise<void>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

interface ResolvedPorts {
  loadConfig: NonNullable<PrdRunDependencies['loadConfig']>;
  checkEntry: NonNullable<PrdRunDependencies['checkEntry']>;
  getStatus: NonNullable<PrdRunDependencies['getStatus']>;
  schedule: NonNullable<PrdRunDependencies['schedule']>;
  converge: NonNullable<PrdRunDependencies['converge']>;
  verifyLocal: NonNullable<PrdRunDependencies['verifyLocal']>;
  verifyStaging: NonNullable<PrdRunDependencies['verifyStaging']>;
  publish: NonNullable<PrdRunDependencies['publish']>;
  close: NonNullable<PrdRunDependencies['close']>;
  notify?: PrdRunDependencies['notify'];
  sleep: NonNullable<PrdRunDependencies['sleep']>;
}

async function notifyWithPluginRuntime(
  pluginRuntime: PluginRuntime,
  message: PrdRunNotificationMessage,
  prdId: string,
  signal?: AbortSignal,
): Promise<void> {
  const providerNames = typeof pluginRuntime.listProviders === 'function'
    ? pluginRuntime.listProviders('notification.provider')
    : [];

  let delivered = false;
  for (const providerName of providerNames) {
    const provider = typeof pluginRuntime.getNotificationProvider === 'function'
      ? pluginRuntime.getNotificationProvider(providerName)
      : undefined;
    if (!provider) continue;
    try {
      const receipt = await provider.notify(
        { title: message.title, body: message.body },
        signal ? { signal } : undefined,
      );
      if (receipt === undefined || receipt.delivered) {
        delivered = true;
      } else {
        logger.warn(
          { prdId, provider: providerName, channel: receipt.channel, error: receipt.error },
          'PRD notification provider did not deliver',
        );
      }
    } catch (error) {
      logger.warn({ prdId, provider: providerName, error }, 'PRD notification provider threw an error');
    }
  }

  if (!delivered) {
    logger.info({ prdId, title: message.title, body: message.body }, message.title);
  }
}

function resolvePorts(deps: PrdRunDependencies, options: PrdRunOptions): ResolvedPorts {
  const notify = deps.notify ?? (
    options.pluginRuntime
      ? (message: PrdRunNotificationMessage) =>
          notifyWithPluginRuntime(options.pluginRuntime!, message, options.prdId, options.signal)
      : undefined
  );

  return {
    loadConfig: deps.loadConfig ?? loadPrdProjectConfig,
    checkEntry: deps.checkEntry ?? (checkOptions => checkPrdEntryContract(checkOptions)),
    getStatus: deps.getStatus ?? (statusOptions => getPrdStatus(statusOptions)),
    schedule: deps.schedule ?? ((scheduleOptions, scheduleDeps) => scheduleWorkItems(scheduleOptions, scheduleDeps)),
    converge: deps.converge ?? (convergeOptions => convergePrdBaseline(convergeOptions)),
    verifyLocal: deps.verifyLocal ?? (localOptions => runPrdLocalE2e(localOptions)),
    verifyStaging: deps.verifyStaging ?? (stagingOptions => runPrdStagingE2e(stagingOptions)),
    publish: deps.publish ?? (publishOptions => publishPrdIntegrationRequests(publishOptions)),
    close:
      deps.close ??
      (closeOptions =>
        closePrdDelivery(
          closeOptions,
          options.workspaceRoot !== undefined ? { retroWorkspaceRoot: options.workspaceRoot } : undefined,
        )),
    notify,
    sleep: deps.sleep ?? ((ms, signal) => delay(ms, undefined, { signal })),
  };
}

function mergePrdProjectConfig(
  base: PrdProjectConfig | undefined,
  override: PrdProjectConfig | undefined,
): PrdProjectConfig | undefined {
  if (!base && !override) return undefined;
  if (!base) return override;
  if (!override) return base;
  return {
    ...base,
    ...override,
    ...(base.local || override.local
      ? { local: override.local ? { ...base.local, ...override.local } : base.local }
      : {}),
    ...(base.staging || override.staging
      ? { staging: override.staging ? { ...base.staging, ...override.staging } : base.staging }
      : {}),
  };
}

async function resolveProjectConfig(
  options: PrdRunOptions,
  deps: PrdRunDependencies,
  loadConfig: ResolvedPorts['loadConfig'],
): Promise<PrdProjectConfig | undefined> {
  const shouldLoadFromSource =
    deps.loadConfig !== undefined ||
    options.configPath !== undefined ||
    options.workspaceRoot !== undefined ||
    options.config === undefined;

  if (!shouldLoadFromSource) {
    return options.config;
  }

  const loaded = await loadConfig({
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
    ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
  });
  return mergePrdProjectConfig(loaded, options.config);
}

function buildPrdE2eDeclaration(config: PrdProjectConfig | undefined): PrdE2eDeclaration | undefined {
  if (!config?.e2eMode) return undefined;
  return {
    mode: config.e2eMode,
    localConfigured: config.local !== undefined,
    stagingConfigured: config.staging !== undefined,
  };
}

function didScheduleMakeProgress(before: PrdStatusReport, after: PrdStatusReport): boolean {
  if (after.pendingSliceIds.length < before.pendingSliceIds.length) {
    return true;
  }
  const beforeSet = new Set(before.pendingSliceIds);
  if (after.pendingSliceIds.some(id => !beforeSet.has(id))) {
    return true;
  }
  return (
    after.sliceCounts.integrated > before.sliceCounts.integrated ||
    after.sliceCounts.done > before.sliceCounts.done
  );
}

function formatEntryFailure(report: PrdEntryCheckReport): string {
  const hasStructuredArrays =
    Array.isArray(report.checks) &&
    Array.isArray(report.uncoveredFrIds) &&
    Array.isArray(report.danglingTraceIds) &&
    Array.isArray(report.sliceDorViolations);
  if (hasStructuredArrays) {
    return formatPrdEntryContractFailure(report);
  }
  const failedChecks = (report.checks ?? []).filter(item => item.status === 'failed');
  if (failedChecks.length > 0) {
    return `PRD entry contract failed for ${report.prdId}: ${failedChecks.map(item => item.message).join('; ')}`;
  }
  return `PRD entry contract failed for ${report.prdId}`;
}

function formatMergeCoverageSummary(coverageMatrix: readonly PrdCoverageEntry[]): string[] {
  const totalCount = coverageMatrix.length;
  if (totalCount === 0) {
    return ['FR/AC coverage: 0/0 covered (no FR/AC requirements recorded)'];
  }
  const coveredCount = coverageMatrix.filter(entry => entry.covered).length;
  const integratedCount = coverageMatrix.filter(entry => entry.allIntegratedOrDone).length;
  const lines = [
    `FR/AC coverage: ${coveredCount}/${totalCount} covered (${integratedCount}/${totalCount} integrated/done)`,
  ];
  const uncoveredIds = coverageMatrix
    .filter(entry => !entry.covered)
    .map(entry => entry.requirementId);
  if (uncoveredIds.length > 0) {
    lines.push(`Uncovered requirements: ${uncoveredIds.join(', ')}`);
  }
  return lines;
}

function buildMergeNotification(
  prdId: string,
  requests: readonly PrdIntegrationRequestRecord[],
  status: Pick<PrdStatusReport, 'coverageMatrix' | 'e2eMode' | 'e2eReworkCycle' | 'maxE2eReworkCycles'>,
): PrdRunNotificationMessage {
  const title = `PRD ${prdId} ready for merge (${requests.length} integration request(s))`;
  const coverageLines = formatMergeCoverageSummary(status.coverageMatrix ?? []);
  const verificationLines = status.e2eMode
    ? [`E2E verification: ${status.e2eMode} (rework cycle ${status.e2eReworkCycle}/${status.maxE2eReworkCycles})`]
    : [];
  const requestLines =
    requests.length > 0
      ? requests.map(request => {
          const mrLink = request.url ? ` — ${request.url}` : '';
          return `- ${request.projectKey} [${request.state}] #${request.changeId}: ${request.sourceBranch} -> ${request.targetBranch}${mrLink}`;
        })
      : ['- No integration requests recorded.'];
  return {
    title,
    body: [
      `Integration requests for ${prdId} are ready for review and merge:`,
      ...coverageLines,
      ...verificationLines,
      `Integration MRs (${requests.length}):`,
      ...requestLines,
    ].join('\n'),
  };
}

async function sleepWithSignal(
  sleep: ResolvedPorts['sleep'],
  ms: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (signal?.aborted) return false;
  try {
    await sleep(ms, signal);
    return !signal?.aborted;
  } catch (error) {
    if (signal?.aborted) return false;
    throw error;
  }
}

function buildResult(input: {
  prdId: string;
  finalState: PrdLifecycleState;
  delivered?: boolean;
  awaitingMerge?: boolean;
  blocked?: boolean;
  iterations: number;
  steps: PrdRunStepRecord[];
  integrationRequests?: PrdIntegrationRequestRecord[];
  transitionedSliceIds?: string[];
  retroTriggered?: boolean;
  reason?: string;
}): PrdRunResult {
  return {
    prdId: input.prdId,
    finalState: input.finalState,
    delivered: input.delivered ?? false,
    awaitingMerge: input.awaitingMerge ?? false,
    blocked: input.blocked ?? false,
    iterations: input.iterations,
    steps: input.steps,
    integrationRequests: input.integrationRequests ?? [],
    transitionedSliceIds: input.transitionedSliceIds ?? [],
    retroTriggered: input.retroTriggered ?? false,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  };
}

/**
 * Orchestrate the end-to-end PRD lifecycle loop (`check -> schedule -> converge ->
 * verify_local / verify_staging -> publish -> awaiting_merge -> close`), supporting
 * automatic E2E/conflict rework cycles, staging queue retries, and optional `--watch`
 * merge reconciliation.
 */
export async function runPrdLifecycle(
  options: PrdRunOptions,
  deps: PrdRunDependencies = {},
): Promise<PrdRunResult> {
  if (!options.prdId || !options.prdId.trim()) {
    throw new Error('prdId must be a non-empty work item ID');
  }

  const ports = resolvePorts(deps, options);
  const steps: PrdRunStepRecord[] = [];
  let lastStatus: PrdStatusReport | undefined;

  const abortResult = (
    iterations: number,
    overrideState?: PrdLifecycleState,
    overrideRequests?: PrdIntegrationRequestRecord[],
  ): PrdRunResult => {
    const finalState = overrideState ?? lastStatus?.state ?? 'blocked';
    return buildResult({
      prdId: lastStatus?.prdId ?? options.prdId,
      finalState,
      awaitingMerge: finalState === 'awaiting_merge',
      blocked: finalState === 'blocked',
      iterations,
      steps,
      integrationRequests: overrideRequests ?? lastStatus?.integrationRequests ?? [],
      reason: 'PRD orchestration aborted',
    });
  };

  if (options.signal?.aborted) {
    return abortResult(0);
  }

  const config = await resolveProjectConfig(options, deps, ports.loadConfig);
  const maxIterations = options.maxIterations ?? config?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  if (!Number.isSafeInteger(maxIterations) || maxIterations < 1) {
    throw new Error('maxIterations must be a positive integer');
  }
  const unlimitedExternalWait = options.watch === true && options.maxIterations === undefined;
  const pollIntervalMs = options.pollIntervalMs ?? config?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new Error('pollIntervalMs must be a positive number');
  }
  const maxConcurrent = options.maxConcurrent ?? config?.maxConcurrent;
  const integrationBranch = config?.integrationBranch;
  const e2eConfig = buildPrdE2eDeclaration(config);

  const emitPhase = (iteration: number, phase: PrdRunPhase, state: PrdLifecycleState, message: string): void => {
    options.onPhase?.({ iteration, phase, state, message });
  };

  const recordStep = (iteration: number, phase: PrdRunPhase, outcome: PrdRunOutcome, detail: string): void => {
    steps.push({ iteration, phase, outcome, detail });
  };

  const runExecutingPhase = async (
    iteration: number,
    initialStatus: PrdStatusReport,
  ): Promise<{ done: true; result: PrdRunResult } | { done: false }> => {
    let current = initialStatus;
    const prdId = current.prdId;

    if (current.pendingSliceIds.length > 0) {
      emitPhase(
        iteration,
        'schedule',
        'executing',
        `Scheduling ${current.pendingSliceIds.length} pending slice(s) for ${prdId}`,
      );
      const scheduleOptions: ScheduleOptions = {
        parent: prdId,
        ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
        pollIntervalMs,
        watch: false,
        enforcePrdEntryContract: true,
        ...(e2eConfig ? { e2eConfig } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      };
      const scheduleDeps: PrdScheduleDependencies | undefined = options.pluginRuntime
        ? {
            plugins: options.pluginRuntime,
            ...(typeof options.pluginRuntime.getAgentProviderRegistry === 'function'
              ? { agentProviderRegistry: options.pluginRuntime.getAgentProviderRegistry() }
              : {}),
          }
        : undefined;
      const scheduleResult = scheduleDeps
        ? await ports.schedule(scheduleOptions, scheduleDeps)
        : await ports.schedule(scheduleOptions);
      if (options.signal?.aborted || scheduleResult.stopped) {
        return { done: true, result: abortResult(iteration, current.state) };
      }

      const afterSchedule = await ports.getStatus({
        prdId,
        ...(e2eConfig ? { e2eConfig } : {}),
      });
      lastStatus = afterSchedule;
      if (options.signal?.aborted) {
        return { done: true, result: abortResult(iteration, afterSchedule.state) };
      }

      if (afterSchedule.state === 'blocked') {
        const reason = afterSchedule.waitReason ?? 'PRD is blocked';
        recordStep(iteration, 'schedule', 'blocked', reason);
        return {
          done: true,
          result: buildResult({
            prdId,
            finalState: 'blocked',
            blocked: true,
            iterations: iteration,
            steps,
            integrationRequests: afterSchedule.integrationRequests,
            reason,
          }),
        };
      }

      if (afterSchedule.pendingSliceIds.length > 0) {
        if (!didScheduleMakeProgress(current, afterSchedule)) {
          const reason = 'Slices still pending and waiting on human or blocked';
          recordStep(iteration, 'schedule', 'blocked', reason);
          return {
            done: true,
            result: buildResult({
              prdId,
              finalState: 'executing',
              blocked: true,
              iterations: iteration,
              steps,
              integrationRequests: afterSchedule.integrationRequests,
              reason,
            }),
          };
        }

        recordStep(
          iteration,
          'schedule',
          'passed',
          `Scheduled wave for ${prdId}; ${afterSchedule.pendingSliceIds.length} slice(s) remaining`,
        );
        return { done: false };
      }

      recordStep(iteration, 'schedule', 'passed', `All pending slices completed for ${prdId}`);
      if (
        afterSchedule.state !== 'executing' &&
        afterSchedule.state !== 'decomposed' &&
        afterSchedule.state !== 'approved'
      ) {
        return { done: false };
      }
      current = afterSchedule;
    }

    emitPhase(iteration, 'converge', 'executing', `Converging baseline branch for ${prdId}`);
    const convergeResult = await ports.converge({
      prdId,
      ...(e2eConfig ? { e2eConfig } : {}),
      ...(integrationBranch !== undefined ? { integrationBranch } : {}),
    });
    if (options.signal?.aborted) {
      return { done: true, result: abortResult(iteration, convergeResult.state) };
    }

    if (convergeResult.converged) {
      recordStep(
        iteration,
        'converge',
        'passed',
        `Baseline '${convergeResult.baselineBranch}' converged; PRD moved to ${convergeResult.state}`,
      );
      return { done: false };
    }

    const conflictRework =
      convergeResult.state === 'executing' &&
      (convergeResult.conflictSliceIds.length > 0 || convergeResult.evaluation.readyToConverge);
    if (conflictRework) {
      recordStep(
        iteration,
        'converge',
        'rework',
        convergeResult.evaluation.blockedReason ??
          `Baseline sync conflict created ${convergeResult.conflictSliceIds.length} rework slice(s)`,
      );
      return { done: false };
    }

    const reason =
      convergeResult.evaluation.blockedReason ??
      `PRD ${prdId} could not converge baseline (${convergeResult.state})`;
    recordStep(iteration, 'converge', 'blocked', reason);
    return {
      done: true,
      result: buildResult({
        prdId,
        finalState: convergeResult.state,
        blocked: true,
        iterations: iteration,
        steps,
        integrationRequests: current.integrationRequests,
        reason,
      }),
    };
  };

  let activeIterations = 0;
  let iteration = 0;
  while (activeIterations < maxIterations) {
    iteration += 1;
    let consumeIteration = true;
    if (options.signal?.aborted) {
      return abortResult(iteration - 1);
    }

    const status = await ports.getStatus({
      prdId: options.prdId,
      ...(e2eConfig ? { e2eConfig } : {}),
    });
    lastStatus = status;
    if (options.signal?.aborted) {
      return abortResult(iteration, status.state);
    }

    const prdId = status.prdId;

    switch (status.state) {
      case 'delivered': {
        const message = `PRD ${prdId} is already delivered`;
        emitPhase(iteration, 'close', 'delivered', message);
        recordStep(iteration, 'close', 'delivered', message);
        return buildResult({
          prdId,
          finalState: 'delivered',
          delivered: true,
          iterations: iteration,
          steps,
          integrationRequests: status.integrationRequests,
        });
      }

      case 'blocked': {
        const reason = status.waitReason ?? 'PRD is blocked';
        emitPhase(iteration, 'check', 'blocked', reason);
        recordStep(iteration, 'check', 'blocked', reason);
        return buildResult({
          prdId,
          finalState: 'blocked',
          blocked: true,
          iterations: iteration,
          steps,
          integrationRequests: status.integrationRequests,
          reason,
        });
      }

      case 'approved':
      case 'decomposed': {
        emitPhase(iteration, 'check', status.state, `Checking PRD entry contract for ${prdId}`);
        const report = await ports.checkEntry({
          prdId,
          ...(e2eConfig ? { e2eConfig } : {}),
        });
        if (options.signal?.aborted) {
          return abortResult(iteration, status.state);
        }
        if (!report.canExecuteSlices) {
          const reason = formatEntryFailure(report);
          recordStep(iteration, 'check', 'blocked', reason);
          return buildResult({
            prdId,
            finalState: status.state,
            blocked: true,
            iterations: iteration,
            steps,
            integrationRequests: status.integrationRequests,
            reason,
          });
        }
        recordStep(iteration, 'check', 'passed', `Entry contract passed for ${prdId}`);
        const outcome = await runExecutingPhase(iteration, status);
        if (outcome.done) return outcome.result;
        break;
      }

      case 'executing': {
        const outcome = await runExecutingPhase(iteration, status);
        if (outcome.done) return outcome.result;
        break;
      }

      case 'verifying_local': {
        if (!config?.local) {
          const reason = 'Missing local E2E configuration in .afk/prd.yml';
          emitPhase(iteration, 'verify_local', 'verifying_local', reason);
          recordStep(iteration, 'verify_local', 'blocked', reason);
          return buildResult({
            prdId,
            finalState: 'verifying_local',
            blocked: true,
            iterations: iteration,
            steps,
            integrationRequests: status.integrationRequests,
            reason,
          });
        }
        emitPhase(iteration, 'verify_local', 'verifying_local', `Running local E2E verification for ${prdId}`);
        const localResult = await ports.verifyLocal({
          prdId,
          config: config.local,
          ...(options.workspaceRoot !== undefined ? { worktreePath: options.workspaceRoot } : {}),
        });
        if (options.signal?.aborted) {
          return abortResult(iteration, localResult.state);
        }
        if (localResult.passed) {
          recordStep(iteration, 'verify_local', 'passed', localResult.reportSummary);
          break;
        }
        if (localResult.state === 'executing') {
          recordStep(iteration, 'verify_local', 'rework', localResult.reportSummary);
          break;
        }
        recordStep(iteration, 'verify_local', 'blocked', localResult.reportSummary);
        return buildResult({
          prdId,
          finalState: 'blocked',
          blocked: true,
          iterations: iteration,
          steps,
          integrationRequests: status.integrationRequests,
          reason: localResult.reportSummary,
        });
      }

      case 'awaiting_staging':
      case 'staging': {
        if (!config?.staging) {
          const reason = 'Missing staging E2E configuration in .afk/prd.yml';
          emitPhase(iteration, 'verify_staging', status.state, reason);
          recordStep(iteration, 'verify_staging', 'blocked', reason);
          return buildResult({
            prdId,
            finalState: status.state,
            blocked: true,
            iterations: iteration,
            steps,
            integrationRequests: status.integrationRequests,
            reason,
          });
        }
        emitPhase(iteration, 'verify_staging', status.state, `Running staging E2E verification for ${prdId}`);
        const stagingResult = await ports.verifyStaging({
          prdId,
          config: config.staging,
        });
        if (options.signal?.aborted) {
          return abortResult(iteration, stagingResult.state);
        }
        if (stagingResult.status === 'passed') {
          recordStep(iteration, 'verify_staging', 'passed', stagingResult.reportSummary);
          break;
        }
        if (stagingResult.status === 'queued' || stagingResult.status === 'requeued') {
          const reason = stagingResult.waitReason ?? stagingResult.reportSummary;
          recordStep(iteration, 'verify_staging', stagingResult.status, reason);
          if (options.watch) {
            // External staging queue polling in --watch mode does not consume active rework budget.
            if (unlimitedExternalWait) {
              consumeIteration = false;
            }
            const awake = await sleepWithSignal(ports.sleep, pollIntervalMs, options.signal);
            if (!awake) {
              return abortResult(iteration, 'awaiting_staging');
            }
            break;
          }
          return buildResult({
            prdId,
            finalState: 'awaiting_staging',
            iterations: iteration,
            steps,
            integrationRequests: status.integrationRequests,
            reason: stagingResult.waitReason ?? stagingResult.reportSummary,
          });
        }
        if (stagingResult.status === 'rework') {
          recordStep(iteration, 'verify_staging', 'rework', stagingResult.reportSummary);
          break;
        }
        recordStep(iteration, 'verify_staging', 'blocked', stagingResult.reportSummary);
        return buildResult({
          prdId,
          finalState: 'blocked',
          blocked: true,
          iterations: iteration,
          steps,
          integrationRequests: status.integrationRequests,
          reason: stagingResult.reportSummary,
        });
      }

      case 'awaiting_merge': {
        let integrationRequests = status.integrationRequests;
        if (integrationRequests.length === 0) {
          emitPhase(iteration, 'publish', 'awaiting_merge', `Publishing integration requests for ${prdId}`);
          const publishResult = await ports.publish({
            prdId,
            ...(integrationBranch !== undefined ? { integrationBranch } : {}),
          });
          if (options.signal?.aborted) {
            return abortResult(iteration, 'awaiting_merge', publishResult.requests);
          }
          integrationRequests = publishResult.requests;
          recordStep(
            iteration,
            'publish',
            'passed',
            `Published ${integrationRequests.length} integration request(s) for ${prdId}`,
          );
          if (ports.notify) {
            try {
              await ports.notify(buildMergeNotification(prdId, integrationRequests, status));
            } catch (error) {
              logger.warn({ error, prdId }, 'PRD awaiting_merge notification failed');
            }
          }
        }

        if (!options.watch) {
          const message = `PRD ${prdId} awaiting merge (${integrationRequests.length} integration request(s))`;
          emitPhase(iteration, 'awaiting_merge', 'awaiting_merge', message);
          recordStep(iteration, 'awaiting_merge', 'awaiting_merge', message);
          return buildResult({
            prdId,
            finalState: 'awaiting_merge',
            awaitingMerge: true,
            iterations: iteration,
            steps,
            integrationRequests,
          });
        }

        emitPhase(iteration, 'close', 'awaiting_merge', `Checking merge status and closing ${prdId}`);
        const closeResult = await ports.close({
          prdId,
          ...(options.triggerRetro !== undefined ? { triggerRetro: options.triggerRetro } : {}),
        });
        if (options.signal?.aborted) {
          return abortResult(iteration, 'awaiting_merge', integrationRequests);
        }
        if (closeResult.delivered) {
          recordStep(iteration, 'close', 'delivered', `PRD ${prdId} delivered`);
          return buildResult({
            prdId,
            finalState: 'delivered',
            delivered: true,
            iterations: iteration,
            steps,
            integrationRequests,
            transitionedSliceIds: closeResult.transitionedSliceIds,
            retroTriggered: closeResult.retroTriggered,
          });
        }

        const pendingDetail =
          closeResult.pendingProjects.length > 0
            ? `Awaiting merge in: ${closeResult.pendingProjects.join(', ')}`
            : 'Awaiting integration request merge';
        recordStep(iteration, 'awaiting_merge', 'awaiting_merge', pendingDetail);
        // External merge polling in --watch mode does not consume active execution budget.
        if (unlimitedExternalWait) {
          consumeIteration = false;
        }
        const awake = await sleepWithSignal(ports.sleep, pollIntervalMs, options.signal);
        if (!awake) {
          return abortResult(iteration, 'awaiting_merge', integrationRequests);
        }
        break;
      }
    }

    if (consumeIteration) {
      activeIterations += 1;
    }
  }

  return buildResult({
    prdId: lastStatus?.prdId ?? options.prdId,
    finalState: lastStatus?.state ?? 'blocked',
    awaitingMerge: lastStatus?.state === 'awaiting_merge',
    blocked: true,
    iterations: iteration,
    steps,
    integrationRequests: lastStatus?.integrationRequests ?? [],
    reason: `PRD lifecycle did not finish within ${maxIterations} iteration(s)`,
  });
}
