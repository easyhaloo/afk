import { describe, expect, it, vi } from 'vitest';
import type { PrdProjectConfig } from '../../domain/backlog/prd-config.js';
import type { PrdEntryCheckReport } from '../../domain/backlog/prd-entry-contract.js';
import type {
  PrdIntegrationRequestRecord,
  PrdLifecycleState,
  PrdLocalE2eConfig,
} from '../../domain/backlog/prd-lifecycle.js';
import type { StagingEnvironmentConfig } from '../../domain/environment/deployment.js';
import * as executionExports from '../../execution.js';
import { logger } from '../../infrastructure/io/index.js';
import { PluginRuntime } from '../plugins/runtime.js';
import type { ScheduleResult } from '../runners/scheduler.js';
import type { PrdStatusReport } from './prd-converge.js';
import { runPrdLifecycle, type PrdRunDependencies, type PrdRunPhaseEvent } from './prd-run.js';

const PRD_ID = 'github:acme/prd#27';

const LOCAL_CONFIG: PrdLocalE2eConfig = {
  startCommand: ['node', 'server.js'],
  verificationCommands: [['pnpm', 'test:e2e']],
};

const STAGING_CONFIG: StagingEnvironmentConfig = {
  environmentName: 'staging-main',
  shared: true,
  recipes: [
    {
      project: 'acme/api',
      mode: 'pipeline-deploy',
      deployment: { provider: 'k8s', environment: 'staging-main' },
    },
  ],
  verificationCommands: [['pnpm', 'test:staging']],
};

function makeStatus(
  state: PrdLifecycleState,
  overrides: Partial<PrdStatusReport> = {},
): PrdStatusReport {
  return {
    prdId: PRD_ID,
    state,
    baselineBranch: 'prd/27',
    e2eMode: 'local',
    e2eReworkCycle: 0,
    maxE2eReworkCycles: 3,
    sliceCounts: {
      total: 1,
      integrated: 0,
      done: 0,
      blocked: 0,
      active: 1,
    },
    coverageMatrix: [],
    integrationRequests: [],
    pendingSliceIds: [],
    ...overrides,
  };
}

function makeEntryReport(canExecuteSlices: boolean, reasonMessage?: string): PrdEntryCheckReport {
  return {
    prdId: PRD_ID,
    passed: canExecuteSlices,
    canExecuteSlices,
    baselineBranch: 'prd/27',
    prdFrIds: ['FR-001'],
    prdAcIds: ['AC-001'],
    uncoveredFrIds: canExecuteSlices ? [] : ['FR-001'],
    danglingTraceIds: [],
    sliceDorViolations: [],
    e2eDeclarationStatus: 'valid',
    checks: [
      {
        check: 'decomposition_coverage',
        status: canExecuteSlices ? 'passed' : 'failed',
        message: canExecuteSlices ? 'All FR IDs covered' : (reasonMessage ?? 'Uncovered PRD functional requirements: FR-001'),
      },
    ],
  };
}

function makeScheduleResult(
  executions: ScheduleResult['executions'] = [],
  overrides: Partial<ScheduleResult> = {},
): ScheduleResult {
  return {
    parent: PRD_ID,
    baselineBranch: 'prd/27',
    capacity: 2,
    executions,
    waiting: [],
    stopped: false,
    ...overrides,
  };
}

describe('runPrdLifecycle', () => {
  it('re-exports prd-run and prd-config symbols from execution entrypoint', () => {
    expect(typeof executionExports.runPrdLifecycle).toBe('function');
    expect(typeof executionExports.loadPrdProjectConfig).toBe('function');
    expect(typeof executionExports.parsePrdProjectConfig).toBe('function');
    expect(typeof executionExports.detectDefaultPrdConfig).toBe('function');
    expect(typeof executionExports.renderPrdConfigYaml).toBe('function');
    expect(typeof executionExports.inspectPrdConfig).toBe('function');
  });

  it('executes the full local happy path to awaiting_merge and delivers under watch', async () => {
    let state: PrdLifecycleState = 'approved';
    let pendingSliceIds = ['github:acme/api#28'];
    let integratedCount = 0;
    let integrationRequests: PrdIntegrationRequestRecord[] = [];
    let closeChecks = 0;

    const projectConfig: PrdProjectConfig = {
      e2eMode: 'local',
      integrationBranch: 'develop',
      maxConcurrent: 2,
      pollIntervalMs: 25,
      local: LOCAL_CONFIG,
    };

    const loadConfig = vi.fn(async () => projectConfig);
    const getStatus = vi.fn(async () =>
      makeStatus(state, {
        pendingSliceIds: [...pendingSliceIds],
        integrationRequests: [...integrationRequests],
        coverageMatrix: [
          {
            requirementId: 'FR-001',
            sliceIds: ['github:acme/api#28'],
            completedSliceIds: integratedCount > 0 ? ['github:acme/api#28'] : [],
            covered: true,
            allIntegratedOrDone: integratedCount > 0,
          },
          {
            requirementId: 'AC-001',
            sliceIds: ['github:acme/api#28'],
            completedSliceIds: integratedCount > 0 ? ['github:acme/api#28'] : [],
            covered: true,
            allIntegratedOrDone: integratedCount > 0,
          },
        ],
        sliceCounts: {
          total: 1,
          integrated: integratedCount,
          done: state === 'delivered' ? 1 : 0,
          blocked: 0,
          active: pendingSliceIds.length,
        },
      }),
    );
    const checkEntry = vi.fn(async () => makeEntryReport(true));
    const schedule = vi.fn(async () => {
      state = 'executing';
      pendingSliceIds = [];
      integratedCount = 1;
      return makeScheduleResult([{ workItemId: 'github:acme/api#28', executionId: 'exec-1', status: 'integrated' }]);
    });
    const converge = vi.fn(async () => {
      state = 'verifying_local';
      return {
        prdId: PRD_ID,
        converged: true,
        state: 'verifying_local' as const,
        baselineBranch: 'prd/27',
        syncedProjects: ['github:acme/api'],
        conflictSliceIds: [],
        evaluation: {
          readyToConverge: true,
          nextState: 'verifying_local' as const,
          e2eMode: 'local' as const,
          pendingSliceIds: [],
          uncoveredFrIds: [],
          danglingTraceIds: [],
          coverageMatrix: [],
          targetProjects: ['github:acme/api'],
        },
      };
    });
    const verifyLocal = vi.fn(async () => {
      state = 'awaiting_merge';
      return {
        prdId: PRD_ID,
        passed: true,
        state: 'awaiting_merge' as const,
        e2eReworkCycle: 0,
        checks: [{ command: ['pnpm', 'test:e2e'], passed: true, exitCode: 0 }],
        reworkSliceIds: [],
        cleanedUp: true,
        reportSummary: 'Local E2E passed',
      };
    });
    const publish = vi.fn(async () => {
      integrationRequests = [
        {
          projectKey: 'github:acme/api',
          changeId: '99',
          url: 'https://github.com/acme/api/pull/99',
          sourceBranch: 'prd/27',
          targetBranch: 'develop',
          state: 'open',
        },
      ];
      return { prdId: PRD_ID, state: 'awaiting_merge' as const, requests: integrationRequests };
    });
    const notify = vi.fn(async () => {
      throw new Error('notification transport unavailable');
    });
    const close = vi.fn(async () => {
      closeChecks += 1;
      if (closeChecks < 2) {
        return {
          prdId: PRD_ID,
          delivered: false,
          closed: false,
          retroTriggered: false,
          state: 'awaiting_merge' as const,
          transitionedSliceIds: [],
          pendingProjects: ['github:acme/api'],
        };
      }
      state = 'delivered';
      return {
        prdId: PRD_ID,
        delivered: true,
        closed: true,
        retroTriggered: true,
        state: 'delivered' as const,
        transitionedSliceIds: ['github:acme/api#28'],
        pendingProjects: [],
      };
    });
    const sleep = vi.fn(async () => undefined);

    const phases: PrdRunPhaseEvent[] = [];
    const deps: PrdRunDependencies = {
      loadConfig,
      getStatus,
      checkEntry,
      schedule,
      converge,
      verifyLocal,
      publish,
      close,
      notify,
      sleep,
    };

    const nonWatchResult = await runPrdLifecycle(
      { prdId: PRD_ID, onPhase: event => phases.push(event) },
      deps,
    );

    expect(nonWatchResult.finalState).toBe('awaiting_merge');
    expect(nonWatchResult.awaitingMerge).toBe(true);
    expect(nonWatchResult.delivered).toBe(false);
    expect(nonWatchResult.blocked).toBe(false);
    expect(nonWatchResult.integrationRequests).toEqual(integrationRequests);
    expect(phases.map(p => p.phase)).toEqual([
      'check',
      'schedule',
      'converge',
      'verify_local',
      'publish',
      'awaiting_merge',
    ]);
    expect(checkEntry).toHaveBeenCalledWith({
      prdId: PRD_ID,
      e2eConfig: { mode: 'local', localConfigured: true, stagingConfigured: false },
    });
    expect(schedule).toHaveBeenCalledWith(
      expect.objectContaining({
        parent: PRD_ID,
        maxConcurrent: 2,
        pollIntervalMs: 25,
        watch: false,
        enforcePrdEntryContract: true,
      }),
    );
    expect(converge).toHaveBeenCalledWith(
      expect.objectContaining({ prdId: PRD_ID, integrationBranch: 'develop' }),
    );
    expect(publish).toHaveBeenCalledWith({ prdId: PRD_ID, integrationBranch: 'develop' });
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining(PRD_ID),
        body: expect.stringContaining('https://github.com/acme/api/pull/99'),
      }),
    );
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining('FR/AC coverage: 2/2 covered'),
      }),
    );
    expect(close).not.toHaveBeenCalled();

    // Resume with watch=true from awaiting_merge until delivered.
    const watchResult = await runPrdLifecycle(
      { prdId: PRD_ID, watch: true, triggerRetro: true },
      deps,
    );
    expect(watchResult.finalState).toBe('delivered');
    expect(watchResult.delivered).toBe(true);
    expect(watchResult.awaitingMerge).toBe(false);
    expect(watchResult.blocked).toBe(false);
    expect(watchResult.transitionedSliceIds).toEqual(['github:acme/api#28']);
    expect(watchResult.retroTriggered).toBe(true);
    expect(close).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledWith({ prdId: PRD_ID, triggerRetro: true });
    expect(sleep).toHaveBeenCalledWith(25, undefined);
    // Should not republish or re-notify when integrationRequests already exist.
    expect(publish).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('automatically re-runs schedule -> converge -> verifyLocal on E2E rework loop', async () => {
    let state: PrdLifecycleState = 'verifying_local';
    let pendingSliceIds: string[] = [];
    let verifyAttempt = 0;

    const deps: PrdRunDependencies = {
      loadConfig: async () => ({ e2eMode: 'local', local: LOCAL_CONFIG }),
      getStatus: async () =>
        makeStatus(state, {
          pendingSliceIds: [...pendingSliceIds],
          sliceCounts: {
            total: verifyAttempt > 0 ? 2 : 1,
            integrated: verifyAttempt > 0 && pendingSliceIds.length === 0 ? 2 : 1,
            done: 0,
            blocked: 0,
            active: pendingSliceIds.length,
          },
        }),
      schedule: vi.fn(async () => {
        pendingSliceIds = [];
        return makeScheduleResult([{ workItemId: 'github:acme/api#30', executionId: 'exec-rework', status: 'integrated' }]);
      }),
      converge: vi.fn(async () => {
        state = 'verifying_local';
        return {
          prdId: PRD_ID,
          converged: true,
          state: 'verifying_local',
          baselineBranch: 'prd/27',
          syncedProjects: ['github:acme/api'],
          conflictSliceIds: [],
          evaluation: {
            readyToConverge: true,
            nextState: 'verifying_local',
            e2eMode: 'local',
            pendingSliceIds: [],
            uncoveredFrIds: [],
            danglingTraceIds: [],
            coverageMatrix: [],
            targetProjects: ['github:acme/api'],
          },
        };
      }),
      verifyLocal: vi.fn(async () => {
        verifyAttempt += 1;
        if (verifyAttempt === 1) {
          state = 'executing';
          pendingSliceIds = ['github:acme/api#30'];
          return {
            prdId: PRD_ID,
            passed: false,
            state: 'executing',
            failureClass: 'work',
            e2eReworkCycle: 1,
            checks: [{ command: ['pnpm', 'test:e2e'], passed: false, exitCode: 1 }],
            reworkSliceIds: ['github:acme/api#30'],
            cleanedUp: true,
            reportSummary: 'Local E2E failed; routed to executing (rework cycle 1/3)',
          };
        }
        state = 'awaiting_merge';
        return {
          prdId: PRD_ID,
          passed: true,
          state: 'awaiting_merge',
          e2eReworkCycle: 1,
          checks: [{ command: ['pnpm', 'test:e2e'], passed: true, exitCode: 0 }],
          reworkSliceIds: [],
          cleanedUp: true,
          reportSummary: 'Local E2E passed on cycle 1',
        };
      }),
      publish: vi.fn(async () => ({
        prdId: PRD_ID,
        state: 'awaiting_merge',
        requests: [
          {
            projectKey: 'github:acme/api',
            changeId: '100',
            url: 'https://github.com/acme/api/pull/100',
            sourceBranch: 'prd/27',
            targetBranch: 'main',
            state: 'open',
          },
        ],
      })),
    };

    const result = await runPrdLifecycle({ prdId: PRD_ID }, deps);

    expect(result.finalState).toBe('awaiting_merge');
    expect(result.awaitingMerge).toBe(true);
    expect(result.blocked).toBe(false);
    expect(verifyAttempt).toBe(2);
    expect(deps.schedule).toHaveBeenCalledTimes(1);
    expect(deps.converge).toHaveBeenCalledTimes(1);
    expect(result.steps.map(s => `${s.phase}:${s.outcome}`)).toEqual([
      'verify_local:rework',
      'schedule:passed',
      'converge:passed',
      'verify_local:passed',
      'publish:passed',
      'awaiting_merge:awaiting_merge',
    ]);
  });

  it('handles staging contention (queued -> sleep -> retry -> passed -> awaiting_merge) and non-watch pause', async () => {
    let state: PrdLifecycleState = 'awaiting_staging';
    let attempt = 0;

    const sleep = vi.fn(async () => undefined);
    const verifyStaging = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        return {
          prdId: PRD_ID,
          status: 'queued' as const,
          state: 'awaiting_staging' as const,
          e2eReworkCycle: 0,
          envRetryCount: 0,
          snapshots: [],
          deployedProjects: [],
          restoredIntegrationBaseline: false,
          interferenceDetected: false,
          checks: [],
          reworkSliceIds: [],
          waitReason: "staging environment 'staging-main' occupied by github:acme/prd#12",
          reportSummary: 'Staging E2E queued',
        };
      }
      state = 'awaiting_merge';
      return {
        prdId: PRD_ID,
        status: 'passed' as const,
        state: 'awaiting_merge' as const,
        e2eReworkCycle: 0,
        envRetryCount: 0,
        snapshots: [],
        deployedProjects: ['acme/api'],
        restoredIntegrationBaseline: true,
        interferenceDetected: false,
        checks: [{ command: ['pnpm', 'test:staging'], passed: true, exitCode: 0 }],
        reworkSliceIds: [],
        reportSummary: 'Staging E2E passed',
      };
    });

    const publish = vi.fn(async () => ({
      prdId: PRD_ID,
      state: 'awaiting_merge' as const,
      requests: [
        {
          projectKey: 'github:acme/api',
          changeId: '101',
          sourceBranch: 'prd/27',
          targetBranch: 'main',
          state: 'open' as const,
        },
      ],
    }));
    const close = vi.fn(async () => {
      state = 'delivered';
      return {
        prdId: PRD_ID,
        delivered: true,
        closed: true,
        retroTriggered: false,
        state: 'delivered' as const,
        transitionedSliceIds: ['github:acme/api#28'],
        pendingProjects: [],
      };
    });

    // Without watch, queued staging returns immediately without blocking.
    const nonWatchResult = await runPrdLifecycle(
      {
        prdId: PRD_ID,
        config: { e2eMode: 'staging', staging: STAGING_CONFIG },
        watch: false,
      },
      {
        getStatus: async () => makeStatus(state, { e2eMode: 'staging' }),
        verifyStaging,
        publish,
        sleep,
      },
    );
    expect(nonWatchResult.finalState).toBe('awaiting_staging');
    expect(nonWatchResult.blocked).toBe(false);
    expect(nonWatchResult.awaitingMerge).toBe(false);
    expect(nonWatchResult.reason).toContain('occupied by github:acme/prd#12');
    expect(sleep).not.toHaveBeenCalled();

    // Reset attempt and test watch=true retry -> passed -> awaiting_merge -> delivered.
    attempt = 0;
    state = 'awaiting_staging';
    const watchResult = await runPrdLifecycle(
      {
        prdId: PRD_ID,
        config: { e2eMode: 'staging', staging: STAGING_CONFIG },
        watch: true,
        pollIntervalMs: 50,
      },
      {
        getStatus: async () => makeStatus(state, { e2eMode: 'staging' }),
        verifyStaging,
        publish,
        close,
        sleep,
      },
    );
    expect(watchResult.finalState).toBe('delivered');
    expect(watchResult.delivered).toBe(true);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(50, undefined);
    expect(watchResult.steps.map(s => `${s.phase}:${s.outcome}`)).toEqual([
      'verify_staging:queued',
      'verify_staging:passed',
      'publish:passed',
      'close:delivered',
    ]);
  });

  it('stops cleanly on entry check failure, stalled scheduling, missing config, and blocked states', async () => {
    // 1. Entry check failure
    const entryBlocked = await runPrdLifecycle(
      { prdId: PRD_ID, config: { e2eMode: 'local', local: LOCAL_CONFIG } },
      {
        getStatus: async () => makeStatus('decomposed', { pendingSliceIds: ['github:acme/api#28'] }),
        checkEntry: async () => makeEntryReport(false, 'PRD authorization marker is missing'),
      },
    );
    expect(entryBlocked.blocked).toBe(true);
    expect(entryBlocked.finalState).toBe('decomposed');
    expect(entryBlocked.iterations).toBe(1);
    expect(entryBlocked.reason).toContain('PRD authorization marker is missing');

    // 2. Stalled schedule (slices still pending with no progress)
    const schedule = vi.fn(async () => makeScheduleResult());
    const stalled = await runPrdLifecycle(
      { prdId: PRD_ID, config: { e2eMode: 'local', local: LOCAL_CONFIG } },
      {
        getStatus: async () => makeStatus('executing', { pendingSliceIds: ['github:acme/api#28'] }),
        schedule,
      },
    );
    expect(stalled.blocked).toBe(true);
    expect(stalled.finalState).toBe('executing');
    expect(stalled.iterations).toBe(1);
    expect(stalled.reason).toBe('Slices still pending and waiting on human or blocked');
    expect(schedule).toHaveBeenCalledTimes(1);

    // 3. Missing local E2E configuration
    const missingLocal = await runPrdLifecycle(
      { prdId: PRD_ID, config: { e2eMode: 'local' } },
      { getStatus: async () => makeStatus('verifying_local') },
    );
    expect(missingLocal.blocked).toBe(true);
    expect(missingLocal.finalState).toBe('verifying_local');
    expect(missingLocal.reason).toBe('Missing local E2E configuration in .afk/prd.yml');

    // 4. Missing staging E2E configuration
    const missingStaging = await runPrdLifecycle(
      { prdId: PRD_ID, config: { e2eMode: 'staging' } },
      { getStatus: async () => makeStatus('awaiting_staging', { e2eMode: 'staging' }) },
    );
    expect(missingStaging.blocked).toBe(true);
    expect(missingStaging.finalState).toBe('awaiting_staging');
    expect(missingStaging.reason).toBe('Missing staging E2E configuration in .afk/prd.yml');

    // 5. Already blocked PRD
    const alreadyBlocked = await runPrdLifecycle(
      { prdId: PRD_ID, config: {} },
      { getStatus: async () => makeStatus('blocked', { waitReason: 'e2e_rework_budget_exhausted' }) },
    );
    expect(alreadyBlocked.blocked).toBe(true);
    expect(alreadyBlocked.finalState).toBe('blocked');
    expect(alreadyBlocked.iterations).toBe(1);
    expect(alreadyBlocked.reason).toBe('e2e_rework_budget_exhausted');

    // 6. Converge blocked by unsatisfied preconditions (must not loop until maxIterations)
    const convergePreconditionFailed = await runPrdLifecycle(
      { prdId: PRD_ID, config: { e2eMode: 'local', local: LOCAL_CONFIG }, maxIterations: 5 },
      {
        getStatus: async () => makeStatus('executing', { pendingSliceIds: [] }),
        converge: vi.fn(async () => ({
          prdId: PRD_ID,
          converged: false,
          state: 'executing',
          baselineBranch: 'prd/27',
          syncedProjects: [],
          conflictSliceIds: [],
          evaluation: {
            readyToConverge: false,
            blockedReason: 'uncovered PRD functional requirements: FR-002',
            pendingSliceIds: [],
            uncoveredFrIds: ['FR-002'],
            danglingTraceIds: [],
            coverageMatrix: [],
            targetProjects: ['github:acme/api'],
          },
        })),
      },
    );
    expect(convergePreconditionFailed.blocked).toBe(true);
    expect(convergePreconditionFailed.iterations).toBe(1);
    expect(convergePreconditionFailed.reason).toContain('FR-002');
  });

  it('handles baseline merge conflict rework and AbortSignal cleanly', async () => {
    let state: PrdLifecycleState = 'executing';
    let pendingSliceIds: string[] = [];
    let convergeCalls = 0;

    const conflictResult = await runPrdLifecycle(
      { prdId: PRD_ID, config: { e2eMode: 'local', local: LOCAL_CONFIG } },
      {
        getStatus: async () => makeStatus(state, { pendingSliceIds: [...pendingSliceIds] }),
        schedule: vi.fn(async () => {
          pendingSliceIds = [];
          return makeScheduleResult([{ workItemId: 'github:acme/api#31', executionId: 'exec-c', status: 'integrated' }]);
        }),
        converge: vi.fn(async () => {
          convergeCalls += 1;
          if (convergeCalls === 1) {
            state = 'executing';
            pendingSliceIds = ['github:acme/api#31'];
            return {
              prdId: PRD_ID,
              converged: false,
              state: 'executing',
              baselineBranch: 'prd/27',
              syncedProjects: [],
              conflictSliceIds: ['github:acme/api#31'],
              evaluation: {
                readyToConverge: true,
                nextState: 'verifying_local',
                e2eMode: 'local',
                blockedReason: 'Baseline sync conflict in github:acme/api',
                pendingSliceIds: [],
                uncoveredFrIds: [],
                danglingTraceIds: [],
                coverageMatrix: [],
                targetProjects: ['github:acme/api'],
              },
            };
          }
          state = 'verifying_local';
          return {
            prdId: PRD_ID,
            converged: true,
            state: 'verifying_local',
            baselineBranch: 'prd/27',
            syncedProjects: ['github:acme/api'],
            conflictSliceIds: [],
            evaluation: {
              readyToConverge: true,
              nextState: 'verifying_local',
              e2eMode: 'local',
              pendingSliceIds: [],
              uncoveredFrIds: [],
              danglingTraceIds: [],
              coverageMatrix: [],
              targetProjects: ['github:acme/api'],
            },
          };
        }),
        verifyLocal: vi.fn(async () => {
          state = 'awaiting_merge';
          return {
            prdId: PRD_ID,
            passed: true,
            state: 'awaiting_merge',
            e2eReworkCycle: 0,
            checks: [{ command: ['pnpm', 'test:e2e'], passed: true, exitCode: 0 }],
            reworkSliceIds: [],
            cleanedUp: true,
            reportSummary: 'Local E2E passed',
          };
        }),
        publish: vi.fn(async () => ({
          prdId: PRD_ID,
          state: 'awaiting_merge',
          requests: [
            {
              projectKey: 'github:acme/api',
              changeId: '102',
              sourceBranch: 'prd/27',
              targetBranch: 'main',
              state: 'open',
            },
          ],
        })),
      },
    );

    expect(conflictResult.finalState).toBe('awaiting_merge');
    expect(conflictResult.awaitingMerge).toBe(true);
    expect(convergeCalls).toBe(2);

    // AbortSignal cancels cleanly during watch polling.
    const controller = new AbortController();
    const aborted = await runPrdLifecycle(
      {
        prdId: PRD_ID,
        config: { e2eMode: 'staging', staging: STAGING_CONFIG },
        watch: true,
        signal: controller.signal,
      },
      {
        getStatus: async () => makeStatus('awaiting_staging', { e2eMode: 'staging' }),
        verifyStaging: async () => ({
          prdId: PRD_ID,
          status: 'queued',
          state: 'awaiting_staging',
          e2eReworkCycle: 0,
          envRetryCount: 0,
          snapshots: [],
          deployedProjects: [],
          restoredIntegrationBaseline: false,
          interferenceDetected: false,
          checks: [],
          reworkSliceIds: [],
          waitReason: 'queued',
          reportSummary: 'queued',
        }),
        sleep: async (_ms, signal) => {
          controller.abort();
          if (signal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
        },
      },
    );
    expect(aborted.delivered).toBe(false);
    expect(aborted.blocked).toBe(false);
    expect(aborted.reason).toBe('PRD orchestration aborted');
  });

  it('handles staging rework, requeued -> blocked escalation, delivered shortcut, config merge, and maxIterations cap', async () => {
    // 1. Already delivered PRD returns immediately
    const delivered = await runPrdLifecycle(
      { prdId: PRD_ID, config: {} },
      { getStatus: async () => makeStatus('delivered') },
    );
    expect(delivered.delivered).toBe(true);
    expect(delivered.finalState).toBe('delivered');
    expect(delivered.iterations).toBe(1);

    // 2. Staging rework -> schedule -> converge -> staging requeued -> blocked, with merged config
    let state: PrdLifecycleState = 'staging';
    let pendingSliceIds: string[] = [];
    let stagingCall = 0;

    const sleep = vi.fn(async () => undefined);
    const verifyStaging = vi.fn(async () => {
      stagingCall += 1;
      if (stagingCall === 1) {
        state = 'executing';
        pendingSliceIds = ['github:acme/api#32'];
        return {
          prdId: PRD_ID,
          status: 'rework' as const,
          state: 'executing' as const,
          failureClass: 'work' as const,
          e2eReworkCycle: 1,
          envRetryCount: 0,
          snapshots: [],
          deployedProjects: ['acme/api'],
          restoredIntegrationBaseline: true,
          interferenceDetected: false,
          checks: [{ command: ['pnpm', 'test:staging'], passed: false, exitCode: 1 }],
          reworkSliceIds: ['github:acme/api#32'],
          reportSummary: 'Staging E2E failed; routed to executing',
        };
      }
      if (stagingCall === 2) {
        state = 'awaiting_staging';
        return {
          prdId: PRD_ID,
          status: 'requeued' as const,
          state: 'awaiting_staging' as const,
          failureClass: 'environment' as const,
          e2eReworkCycle: 1,
          envRetryCount: 1,
          snapshots: [],
          deployedProjects: [],
          restoredIntegrationBaseline: true,
          interferenceDetected: true,
          checks: [],
          reworkSliceIds: [],
          waitReason: 'Staging environment interference detected (retry 1/2)',
          reportSummary: 'Staging E2E requeued',
        };
      }
      state = 'blocked';
      return {
        prdId: PRD_ID,
        status: 'blocked' as const,
        state: 'blocked' as const,
        failureClass: 'environment' as const,
        e2eReworkCycle: 1,
        envRetryCount: 2,
        snapshots: [],
        deployedProjects: [],
        restoredIntegrationBaseline: true,
        interferenceDetected: true,
        checks: [],
        reworkSliceIds: [],
        waitReason: 'staging_env_retry_budget_exhausted',
        reportSummary: 'Staging E2E blocked after exhausting environment retries',
      };
    });

    const stagingFlow = await runPrdLifecycle(
      {
        prdId: PRD_ID,
        watch: true,
        config: { integrationBranch: 'release', pollIntervalMs: 15 },
      },
      {
        loadConfig: async () => ({
          e2eMode: 'staging',
          integrationBranch: 'main',
          pollIntervalMs: 500,
          staging: STAGING_CONFIG,
        }),
        getStatus: async () => makeStatus(state, { e2eMode: 'staging', pendingSliceIds: [...pendingSliceIds] }),
        schedule: vi.fn(async () => {
          pendingSliceIds = [];
          return makeScheduleResult([{ workItemId: 'github:acme/api#32', executionId: 'exec-sr', status: 'integrated' }]);
        }),
        converge: vi.fn(async () => {
          state = 'awaiting_staging';
          return {
            prdId: PRD_ID,
            converged: true,
            state: 'awaiting_staging',
            baselineBranch: 'prd/27',
            syncedProjects: ['github:acme/api'],
            conflictSliceIds: [],
            evaluation: {
              readyToConverge: true,
              nextState: 'awaiting_staging',
              e2eMode: 'staging',
              pendingSliceIds: [],
              uncoveredFrIds: [],
              danglingTraceIds: [],
              coverageMatrix: [],
              targetProjects: ['github:acme/api'],
            },
          };
        }),
        verifyStaging,
        sleep,
      },
    );

    expect(stagingFlow.blocked).toBe(true);
    expect(stagingFlow.finalState).toBe('blocked');
    expect(stagingFlow.reason).toContain('exhausting environment retries');
    expect(sleep).toHaveBeenCalledWith(15, undefined);
    expect(stagingFlow.steps.map(s => `${s.phase}:${s.outcome}`)).toEqual([
      'verify_staging:rework',
      'schedule:passed',
      'converge:passed',
      'verify_staging:requeued',
      'verify_staging:blocked',
    ]);

    // 3. Stops cleanly when maxIterations is exhausted during watch polling
    const capped = await runPrdLifecycle(
      {
        prdId: PRD_ID,
        config: { e2eMode: 'staging', staging: STAGING_CONFIG },
        watch: true,
        maxIterations: 2,
        pollIntervalMs: 10,
      },
      {
        getStatus: async () => makeStatus('awaiting_staging', { e2eMode: 'staging' }),
        verifyStaging: async () => ({
          prdId: PRD_ID,
          status: 'queued',
          state: 'awaiting_staging',
          e2eReworkCycle: 0,
          envRetryCount: 0,
          snapshots: [],
          deployedProjects: [],
          restoredIntegrationBaseline: false,
          interferenceDetected: false,
          checks: [],
          reworkSliceIds: [],
          waitReason: 'still occupied',
          reportSummary: 'queued',
        }),
        sleep: async () => undefined,
      },
    );
    expect(capped.blocked).toBe(true);
    expect(capped.iterations).toBe(2);
    expect(capped.reason).toBe('PRD lifecycle did not finish within 2 iteration(s)');
  });

  it('includes FR/AC coverage summary and multi-repo MR URLs in awaiting_merge notify payload', async () => {
    const notify = vi.fn(async () => undefined);
    const publish = vi.fn(async () => ({
      prdId: PRD_ID,
      state: 'awaiting_merge' as const,
      requests: [
        {
          projectKey: 'gitlab:acme/api',
          changeId: '51',
          url: 'https://gitlab.example.test/acme/api/-/merge_requests/51',
          sourceBranch: 'prd/27',
          targetBranch: 'main',
          state: 'open' as const,
        },
        {
          projectKey: 'gitlab:acme/web',
          changeId: '52',
          url: 'https://gitlab.example.test/acme/web/-/merge_requests/52',
          sourceBranch: 'prd/27',
          targetBranch: 'main',
          state: 'open' as const,
        },
      ],
    }));

    const result = await runPrdLifecycle(
      { prdId: PRD_ID, config: { e2eMode: 'staging', staging: STAGING_CONFIG } },
      {
        getStatus: async () =>
          makeStatus('awaiting_merge', {
            e2eMode: 'staging',
            e2eReworkCycle: 1,
            maxE2eReworkCycles: 3,
            coverageMatrix: [
              {
                requirementId: 'FR-001',
                sliceIds: ['gitlab:acme/api#28'],
                completedSliceIds: ['gitlab:acme/api#28'],
                covered: true,
                allIntegratedOrDone: true,
              },
              {
                requirementId: 'FR-002',
                sliceIds: ['gitlab:acme/web#29'],
                completedSliceIds: ['gitlab:acme/web#29'],
                covered: true,
                allIntegratedOrDone: true,
              },
              {
                requirementId: 'AC-001',
                sliceIds: [],
                completedSliceIds: [],
                covered: false,
                allIntegratedOrDone: false,
              },
            ],
          }),
        publish,
        notify,
      },
    );

    expect(result.finalState).toBe('awaiting_merge');
    expect(result.awaitingMerge).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
    const payload = notify.mock.calls[0][0];
    expect(payload.title).toContain(PRD_ID);
    expect(payload.title).toContain('2 integration request(s)');
    expect(payload.body).toContain('FR/AC coverage: 2/3 covered (2/3 integrated/done)');
    expect(payload.body).toContain('Uncovered requirements: AC-001');
    expect(payload.body).toContain('E2E verification: staging (rework cycle 1/3)');
    expect(payload.body).toContain('https://gitlab.example.test/acme/api/-/merge_requests/51');
    expect(payload.body).toContain('https://gitlab.example.test/acme/web/-/merge_requests/52');
  });

  it('forwards pluginRuntime to scheduleWorkItems and dispatches awaiting_merge notifications through PluginRuntime', async () => {
    const runtime = new PluginRuntime();
    const notifyMock = vi.fn(async () => ({ delivered: true, channel: 'slack' }));
    await runtime.activate({
      manifest: {
        id: 'test.prd-notifier',
        version: '0.1.0',
        apiVersion: 1,
        provides: ['notification.provider'],
        trusted: true,
      },
      activate(context) {
        context.registerNotificationProvider('notification.slack', {
          id: 'notification.slack',
          capabilities: { 'direct-message': false, 'channel-post': true, mention: false },
          notify: notifyMock,
        });
      },
    });

    let state: PrdLifecycleState = 'executing';
    let pendingSliceIds = ['github:acme/api#28'];
    const schedule = vi.fn(async () => {
      state = 'awaiting_merge';
      pendingSliceIds = [];
      return makeScheduleResult([{ workItemId: 'github:acme/api#28', executionId: 'exec-1', status: 'integrated' }]);
    });
    const publish = vi.fn(async () => ({
      prdId: PRD_ID,
      state: 'awaiting_merge' as const,
      requests: [
        {
          projectKey: 'github:acme/api',
          changeId: '77',
          url: 'https://github.com/acme/api/pull/77',
          sourceBranch: 'prd/27',
          targetBranch: 'main',
          state: 'open' as const,
        },
      ],
    }));

    try {
      const result = await runPrdLifecycle(
        {
          prdId: PRD_ID,
          config: { e2eMode: 'local', local: LOCAL_CONFIG },
          pluginRuntime: runtime,
        },
        {
          getStatus: async () => makeStatus(state, { pendingSliceIds: [...pendingSliceIds] }),
          schedule,
          publish,
        },
      );

      expect(result.finalState).toBe('awaiting_merge');
      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({ parent: PRD_ID }),
        expect.objectContaining({
          plugins: runtime,
          agentProviderRegistry: expect.anything(),
        }),
      );
      expect(notifyMock).toHaveBeenCalledTimes(1);
      expect(notifyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: expect.stringContaining(PRD_ID),
          body: expect.stringContaining('https://github.com/acme/api/pull/77'),
        }),
        undefined,
      );
    } finally {
      await runtime.dispose();
    }
  });

  it('falls back cleanly to logger.info when pluginRuntime has no delivering notification provider', async () => {
    const emptyRuntime = new PluginRuntime();
    const infoSpy = vi.spyOn(logger, 'info');

    const result = await runPrdLifecycle(
      {
        prdId: PRD_ID,
        config: { e2eMode: 'local', local: LOCAL_CONFIG },
        pluginRuntime: emptyRuntime,
      },
      {
        getStatus: async () => makeStatus('awaiting_merge'),
        publish: async () => ({
          prdId: PRD_ID,
          state: 'awaiting_merge' as const,
          requests: [
            {
              projectKey: 'github:acme/api',
              changeId: '88',
              sourceBranch: 'prd/27',
              targetBranch: 'main',
              state: 'open' as const,
            },
          ],
        }),
      },
    );

    expect(result.finalState).toBe('awaiting_merge');
    expect(result.blocked).toBe(false);
    expect(infoSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        prdId: PRD_ID,
        title: expect.stringContaining(PRD_ID),
      }),
      expect.stringContaining(PRD_ID),
    );
    infoSpy.mockRestore();
  });

  it('continues polling awaiting_merge beyond DEFAULT_MAX_ITERATIONS (20) when watch=true and maxIterations is omitted, then delivers on merge', async () => {
    let closeCalls = 0;
    const sleep = vi.fn(async () => {});
    const integrationRequests: PrdIntegrationRequestRecord[] = [
      {
        projectKey: 'github:acme/api',
        changeId: '99',
        sourceBranch: 'prd/27',
        targetBranch: 'main',
        state: 'open',
      },
    ];

    const result = await runPrdLifecycle(
      {
        prdId: PRD_ID,
        watch: true,
        pollIntervalMs: 10,
        config: { e2eMode: 'local', local: LOCAL_CONFIG },
      },
      {
        getStatus: async () =>
          makeStatus('awaiting_merge', {
            integrationRequests,
          }),
        close: async () => {
          closeCalls += 1;
          if (closeCalls <= 25) {
            return {
              prdId: PRD_ID,
              state: 'awaiting_merge' as const,
              delivered: false,
              pendingProjects: ['github:acme/api'],
              transitionedSliceIds: [],
              retroTriggered: false,
            };
          }
          return {
            prdId: PRD_ID,
            state: 'delivered' as const,
            delivered: true,
            pendingProjects: [],
            transitionedSliceIds: ['github:acme/api#28'],
            retroTriggered: false,
          };
        },
        sleep,
      },
    );

    expect(closeCalls).toBe(26);
    expect(sleep).toHaveBeenCalledTimes(25);
    expect(result.delivered).toBe(true);
    expect(result.blocked).toBe(false);
    expect(result.finalState).toBe('delivered');
    expect(result.iterations).toBe(26);
    expect(result.transitionedSliceIds).toEqual(['github:acme/api#28']);
  });
});
