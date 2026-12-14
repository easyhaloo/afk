import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildPrdAuthorizationRecord,
  parsePrdAuthorizationRecord,
  upsertPrdAuthorizationBlock,
} from '../../domain/backlog/prd-authorization.js';
import { computePrdBodyDigest } from '../../domain/backlog/prd-entry-contract.js';
import {
  DEFAULT_MAX_ENV_RETRIES,
  DEFAULT_MAX_E2E_REWORK_CYCLES,
  parsePrdLifecycleRecord,
  upsertPrdLifecycleBlock,
  type PrdLifecycleRecord,
  type PrdLifecycleState,
} from '../../domain/backlog/prd-lifecycle.js';
import {
  detectEnvironmentInterference,
  parseBuildArtifactsFromFileContent,
  type BuildProviderPort,
  type BuildStatusResult,
  type DeploymentProviderPort,
  type DeploymentStatusResult,
  type EnvironmentVersionSnapshot,
  type StagingEnvironmentConfig,
} from '../../domain/environment/deployment.js';
import { parseWorkItemId } from '../../domain/work-item/identity.js';
import type { GlobalWorkItem } from '../../domain/work-item/types.js';
import * as executionExports from '../../execution.js';
import { EnvironmentLeaseManager } from '../../infrastructure/environment/environment-lease.js';
import { runPrdStagingE2e } from './prd-staging-e2e.js';

const PRD_ID = 'github:acme/prd#42';
const BASE_PRD_BODY = [
  '# PRD: Staging E2E Convergence',
  '',
  '## Functional Requirements',
  '| ID | Requirement | Acceptance Criteria |',
  '|---|---|---|',
  '| FR-001 | Expose orders API | AC-001: POST /orders returns 201 |',
  '| FR-002 | Render checkout Web | AC-002: Checkout view renders receipt |',
  '',
  'E2E Mode: staging',
].join('\n');

function makeWorkItem(rawId: string, overrides: Partial<GlobalWorkItem> = {}): GlobalWorkItem {
  const parsed = parseWorkItemId(rawId);
  return {
    id: parsed.id,
    issueNumber: parsed.issueNumber,
    project: {
      platform: parsed.platform,
      projectKey: parsed.projectKey,
      name: parsed.projectKey.split('/').at(-1) ?? parsed.projectKey,
    },
    title: parsed.id,
    managed: true,
    executionEligible: overrides.kind !== 'prd',
    state: overrides.kind === 'prd' ? undefined : 'integrated',
    executionMode: overrides.kind === 'prd' ? 'hitl' : 'afk',
    dependsOn: [],
    tags: [],
    branchName: `afk/${parsed.issueNumber}`,
    providerRef: parsed.id,
    ...overrides,
  };
}

function makeSlice(
  rawId: string,
  parentId: GlobalWorkItem['id'],
  traces: { frs?: string[]; acs?: string[] },
  overrides: Partial<GlobalWorkItem> = {},
): GlobalWorkItem {
  const traceLines = [
    traces.frs?.length ? `- Requirements: ${traces.frs.join(', ')}` : '',
    traces.acs?.length ? `- Acceptance Criteria: ${traces.acs.join(', ')}` : '',
  ].filter(Boolean);

  return makeWorkItem(rawId, {
    parentId,
    description: [
      '## Acceptance Criteria',
      '- [x] Verified slice tests -- test -- pnpm test',
      '',
      '## Traceability',
      ...traceLines,
    ].join('\n'),
    ...overrides,
  });
}

function makeAuthorizedPrd(
  description: string = BASE_PRD_BODY,
  overrides: Partial<GlobalWorkItem> = {},
): GlobalWorkItem {
  const auth = buildPrdAuthorizationRecord({
    prdId: PRD_ID,
    description,
    now: new Date('2026-12-10T10:00:00.000Z'),
  });
  return makeWorkItem(PRD_ID, {
    kind: 'prd',
    title: 'Staging E2E Convergence',
    description: upsertPrdAuthorizationBlock(description, auth),
    ...overrides,
  });
}

function makeLifecycleRecord(overrides: Partial<PrdLifecycleRecord> = {}): PrdLifecycleRecord {
  return {
    version: 1,
    prdId: PRD_ID,
    state: 'awaiting_staging',
    e2eMode: 'staging',
    e2eReworkCycle: 0,
    maxE2eReworkCycles: DEFAULT_MAX_E2E_REWORK_CYCLES,
    envRetryCount: 0,
    maxEnvRetries: DEFAULT_MAX_ENV_RETRIES,
    integrationRequests: [],
    updatedAt: '2026-12-10T11:00:00.000Z',
    ...overrides,
  };
}

const multiRepoConfig: StagingEnvironmentConfig = {
  environmentName: 'staging-shared',
  shared: true,
  maxOccupancyMs: 60_000,
  baseUrl: 'https://staging.example.test',
  recipes: [
    {
      project: 'acme/api',
      mode: 'pipeline-deploy',
      deployment: {
        provider: 'argocd',
        environment: 'staging-shared',
        cluster: 'eu-west',
        namespace: 'staging',
        workload: 'api',
      },
    },
    {
      project: 'acme/web',
      mode: 'build-then-deploy',
      build: {
        provider: 'github-actions',
        job: 'build-web-image',
        artifactFile: 'artifacts.json',
      },
      deployment: {
        provider: 'argocd',
        environment: 'staging-shared',
        cluster: 'eu-west',
        namespace: 'staging',
        workload: 'web',
      },
    },
  ],
  verificationCommands: [
    ['pnpm', 'test:e2e:smoke'],
    ['pnpm', 'test:e2e:checkout'],
  ],
};

function makeBaselineSnapshots(): Map<string, EnvironmentVersionSnapshot> {
  return new Map([
    [
      'acme/api',
      {
        project: 'acme/api',
        provider: 'argocd',
        versionRef: 'main',
        digest: 'sha256:00001111api',
        capturedAt: '2026-12-11T07:00:00.000Z',
      },
    ],
    [
      'acme/web',
      {
        project: 'acme/web',
        provider: 'argocd',
        versionRef: 'main',
        digest: 'sha256:00001111web',
        capturedAt: '2026-12-11T07:00:00.000Z',
      },
    ],
  ]);
}

describe('runPrdStagingE2e', () => {
  const tempRoots: string[] = [];

  async function createLeaseManager(): Promise<EnvironmentLeaseManager> {
    const root = await mkdtemp(join(tmpdir(), 'afk-staging-e2e-'));
    tempRoots.push(root);
    return new EnvironmentLeaseManager(root);
  }

  afterEach(async () => {
    await Promise.all(tempRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  it('queues PRD in awaiting_staging without touching providers when staging lease is occupied', async () => {
    const leaseManager = await createLeaseManager();
    const holder = await leaseManager.acquire({
      environment: 'staging-shared',
      ownerId: 'github:acme/prd#19',
      ttlMs: 60_000,
      reason: 'prd-staging-e2e',
    });
    expect(holder.acquired).toBe(true);

    const prd = makeAuthorizedPrd();
    const apiSlice = makeSlice('github:acme/api#43', prd.id, { frs: ['FR-001'] }, { state: 'integrated' });
    const webSlice = makeSlice('github:acme/web#44', prd.id, { frs: ['FR-002'] }, { state: 'done' });

    const deploymentProvider: DeploymentProviderPort = {
      snapshot: vi.fn(),
      deploy: vi.fn(),
      status: vi.fn(),
      rollback: vi.fn(),
    };
    const buildProvider: BuildProviderPort = {
      build: vi.fn(),
      status: vi.fn(),
    };
    const runVerification = vi.fn();

    let savedDescription = '';
    const result = await runPrdStagingE2e(
      { prdId: PRD_ID, config: multiRepoConfig },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        applyDescription: async (_id, description) => {
          savedDescription = description;
        },
        leaseManager,
        buildProviders: new Map([['github-actions', buildProvider]]),
        deploymentProviders: new Map([['argocd', deploymentProvider]]),
        runVerification,
        now: () => new Date('2026-12-11T08:00:00.000Z'),
      },
    );

    expect(result).toEqual({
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
      waitReason: "staging environment 'staging-shared' occupied by github:acme/prd#19",
      reportSummary: expect.stringContaining('occupied by github:acme/prd#19'),
    });

    expect(deploymentProvider.snapshot).not.toHaveBeenCalled();
    expect(deploymentProvider.deploy).not.toHaveBeenCalled();
    expect(buildProvider.build).not.toHaveBeenCalled();
    expect(runVerification).not.toHaveBeenCalled();

    const persisted = parsePrdLifecycleRecord(savedDescription);
    expect(persisted?.state).toBe('awaiting_staging');
    expect(persisted?.waitReason).toBe("staging environment 'staging-shared' occupied by github:acme/prd#19");

    if (holder.acquired) await holder.handle.release();
  });

  it('executes multi-repo pipeline-deploy and build-then-deploy, passes E2E, restores baseline in reverse order, and releases lease', async () => {
    const leaseManager = await createLeaseManager();
    const prior = makeLifecycleRecord({
      state: 'awaiting_staging',
      e2eReworkCycle: 1,
      waitReason: 'Prior wait',
      lastError: 'Prior transient issue',
    });
    const prd = makeAuthorizedPrd(upsertPrdLifecycleBlock(BASE_PRD_BODY, prior));
    const originalDigest = computePrdBodyDigest(prd.description ?? '');
    const apiSlice = makeSlice('github:acme/api#43', prd.id, { frs: ['FR-001'], acs: ['AC-001'] });
    const webSlice = makeSlice('github:acme/web#44', prd.id, { frs: ['FR-002'], acs: ['AC-002'] }, { state: 'done' });

    const liveState = makeBaselineSnapshots();
    const callOrder: string[] = [];
    const persistedStates: PrdLifecycleState[] = [];
    let savedDescription = '';

    const buildStatusCalls = new Map<string, number>();
    const buildProvider: BuildProviderPort = {
      build: vi.fn(async input => {
        callOrder.push(`build:${input.project}:${input.ref}:${input.sha}`);
        return { buildId: 'build-web-1' };
      }),
      status: vi.fn(async (buildId: string): Promise<BuildStatusResult> => {
        const count = (buildStatusCalls.get(buildId) ?? 0) + 1;
        buildStatusCalls.set(buildId, count);
        if (count === 1) return { state: 'running' };
        return {
          state: 'succeeded',
          artifacts: [
            {
              name: 'web-image',
              image: 'ghcr.io/acme/web:prd-42',
              digest: 'sha256:abcdef1234567890',
            },
          ],
        };
      }),
    };

    const deployStatusCalls = new Map<string, number>();
    const deploymentProvider: DeploymentProviderPort = {
      snapshot: vi.fn(async ({ project }) => {
        callOrder.push(`snapshot:${project}`);
        return { ...liveState.get(project)! };
      }),
      deploy: vi.fn(async input => {
        callOrder.push(`deploy:${input.project}:${input.sha}:${input.artifacts?.[0]?.digest ?? 'pipeline'}`);
        const digest = input.artifacts?.[0]?.digest ?? `sha256:pipeline-${input.project.replace('/', '-')}`;
        liveState.set(input.project, {
          project: input.project,
          provider: input.recipe.deployment.provider,
          versionRef: input.sha,
          digest,
          capturedAt: '2026-12-11T08:05:00.000Z',
        });
        return { deploymentId: `dep-${input.project}` };
      }),
      status: vi.fn(async (deploymentId: string): Promise<DeploymentStatusResult> => {
        const count = (deployStatusCalls.get(deploymentId) ?? 0) + 1;
        deployStatusCalls.set(deploymentId, count);
        if (count === 1) return { state: 'running' };
        return { state: 'succeeded', url: 'https://staging.example.test' };
      }),
      rollback: vi.fn(async ({ project, snapshot }) => {
        callOrder.push(`rollback:${project}:${snapshot.versionRef}:${snapshot.digest}`);
        liveState.set(project, { ...snapshot });
        return { restored: true };
      }),
    };

    const runVerification = vi.fn(async ({ command, environment, baseUrl }) => {
      callOrder.push(`verify:${environment}:${baseUrl}:${command.join(' ')}`);
      return { command, passed: true, exitCode: 0, output: 'ok' };
    });

    const result = await runPrdStagingE2e(
      {
        prdId: PRD_ID,
        config: multiRepoConfig,
        sha: 'deadbeef42',
      },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        applyDescription: async (_id, description) => {
          savedDescription = description;
          const record = parsePrdLifecycleRecord(description);
          if (record) persistedStates.push(record.state);
        },
        leaseManager,
        buildProviders: { 'github-actions': buildProvider },
        deploymentProviders: { argocd: deploymentProvider },
        runVerification,
        pollIntervalMs: 1,
        now: () => new Date('2026-12-11T08:10:00.000Z'),
      },
    );

    expect(result).toEqual({
      prdId: PRD_ID,
      status: 'passed',
      state: 'awaiting_merge',
      e2eReworkCycle: 1,
      envRetryCount: 0,
      snapshots: [
        {
          project: 'acme/api',
          provider: 'argocd',
          versionRef: 'main',
          digest: 'sha256:00001111api',
          capturedAt: '2026-12-11T07:00:00.000Z',
        },
        {
          project: 'acme/web',
          provider: 'argocd',
          versionRef: 'main',
          digest: 'sha256:00001111web',
          capturedAt: '2026-12-11T07:00:00.000Z',
        },
      ],
      deployedProjects: ['acme/api', 'acme/web'],
      restoredIntegrationBaseline: true,
      interferenceDetected: false,
      checks: [
        { command: ['pnpm', 'test:e2e:smoke'], passed: true, exitCode: 0, output: 'ok' },
        { command: ['pnpm', 'test:e2e:checkout'], passed: true, exitCode: 0, output: 'ok' },
      ],
      reworkSliceIds: [],
      reportSummary: expect.stringContaining('awaiting_merge'),
    });

    expect(persistedStates).toEqual(['staging', 'awaiting_merge']);
    expect(callOrder).toEqual([
      'snapshot:acme/api',
      'snapshot:acme/web',
      'deploy:acme/api:deadbeef42:pipeline',
      'snapshot:acme/api',
      'build:acme/web:prd/42:deadbeef42',
      'deploy:acme/web:deadbeef42:sha256:abcdef1234567890',
      'snapshot:acme/web',
      'snapshot:acme/api',
      'snapshot:acme/web',
      'verify:staging-shared:https://staging.example.test:pnpm test:e2e:smoke',
      'verify:staging-shared:https://staging.example.test:pnpm test:e2e:checkout',
      'snapshot:acme/api',
      'snapshot:acme/web',
      'rollback:acme/web:main:sha256:00001111web',
      'rollback:acme/api:main:sha256:00001111api',
    ]);

    const finalRecord = parsePrdLifecycleRecord(savedDescription);
    expect(finalRecord?.state).toBe('awaiting_merge');
    expect(finalRecord?.waitReason).toBeUndefined();
    expect(finalRecord?.lastError).toBeUndefined();
    expect(parsePrdAuthorizationRecord(savedDescription)?.status).toBe('authorized');
    expect(computePrdBodyDigest(savedDescription)).toBe(originalDigest);

    // Lease was released cleanly.
    expect((await leaseManager.inspect('staging-shared')).leased).toBe(false);
  });

  it('rolls back already-deployed repo #1 on mid-deploy failure for repo #2 and requeues within maxEnvRetries', async () => {
    const leaseManager = await createLeaseManager();
    const prd = makeAuthorizedPrd();
    const apiSlice = makeSlice('github:acme/api#43', prd.id, { frs: ['FR-001'] });
    const webSlice = makeSlice('github:acme/web#44', prd.id, { frs: ['FR-002'] });

    const baseline = makeBaselineSnapshots();
    const rollbackCalls: string[] = [];
    const deploymentProvider: DeploymentProviderPort = {
      snapshot: vi.fn(async ({ project }) => ({ ...baseline.get(project)! })),
      deploy: vi.fn(async ({ project }) => ({ deploymentId: `dep-${project}` })),
      status: vi.fn(async (deploymentId: string): Promise<DeploymentStatusResult> => {
        if (deploymentId === 'dep-acme/web') {
          return { state: 'failed', error: 'ImagePullBackOff on staging pod' };
        }
        return { state: 'succeeded' };
      }),
      rollback: vi.fn(async ({ project }) => {
        rollbackCalls.push(project);
        return { restored: true };
      }),
    };

    const buildProvider: BuildProviderPort = {
      build: vi.fn(async () => ({ buildId: 'build-web-1' })),
      status: vi.fn(async (): Promise<BuildStatusResult> => ({
        state: 'succeeded',
        artifacts: [{ name: 'web', image: 'ghcr.io/acme/web:42', digest: 'sha256:123456' }],
      })),
    };

    const runVerification = vi.fn();
    let savedDescription = '';

    const result = await runPrdStagingE2e(
      { prdId: PRD_ID, config: multiRepoConfig, sha: 'sha-mid-fail' },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        applyDescription: async (_id, description) => {
          savedDescription = description;
        },
        leaseManager,
        buildProviders: new Map([['github-actions', buildProvider]]),
        deploymentProviders: new Map([['argocd', deploymentProvider]]),
        runVerification,
        pollIntervalMs: 1,
      },
    );

    expect(result.status).toBe('requeued');
    expect(result.state).toBe('awaiting_staging');
    expect(result.failureClass).toBe('environment');
    expect(result.envRetryCount).toBe(1);
    expect(result.deployedProjects).toEqual(['acme/api']);
    expect(result.restoredIntegrationBaseline).toBe(true);
    expect(rollbackCalls).toEqual(['acme/api']);
    expect(runVerification).not.toHaveBeenCalled();

    const persisted = parsePrdLifecycleRecord(savedDescription);
    expect(persisted?.state).toBe('awaiting_staging');
    expect(persisted?.envRetryCount).toBe(1);
    expect(persisted?.lastError).toContain('ImagePullBackOff');
    expect((await leaseManager.inspect('staging-shared')).leased).toBe(false);
  });

  it('detects external interference during E2E, restores baseline, increments envRetryCount, and creates no rework slice', async () => {
    const leaseManager = await createLeaseManager();
    const prd = makeAuthorizedPrd();
    const apiSlice = makeSlice('github:acme/api#43', prd.id, { frs: ['FR-001'] });
    const webSlice = makeSlice('github:acme/web#44', prd.id, { frs: ['FR-002'] });

    const liveState = makeBaselineSnapshots();
    const rollbackOrder: string[] = [];

    const buildProvider: BuildProviderPort = {
      build: vi.fn(async () => ({ buildId: 'build-web-1' })),
      status: vi.fn(async (): Promise<BuildStatusResult> => ({
        state: 'succeeded',
        artifacts: [{ name: 'web', image: 'ghcr.io/acme/web:42', digest: 'sha256:bbbb22221111' }],
      })),
    };

    const deploymentProvider: DeploymentProviderPort = {
      snapshot: vi.fn(async ({ project }) => ({ ...liveState.get(project)! })),
      deploy: vi.fn(async ({ project, sha, artifacts, recipe }) => {
        liveState.set(project, {
          project,
          provider: recipe.deployment.provider,
          versionRef: sha,
          digest: artifacts?.[0]?.digest ?? 'sha256:aaaa11111111',
          capturedAt: '2026-12-11T08:05:00.000Z',
        });
        return { deploymentId: `dep-${project}` };
      }),
      status: vi.fn(async (): Promise<DeploymentStatusResult> => ({ state: 'succeeded' })),
      rollback: vi.fn(async ({ project, snapshot }) => {
        rollbackOrder.push(project);
        liveState.set(project, { ...snapshot });
        return { restored: true };
      }),
    };

    const createReworkSlice = vi.fn();
    const runVerification = vi.fn(async ({ command }: { command: string[] }) => {
      // Simulate external out-of-band deployment overwriting acme/api while tests run,
      // even causing an E2E failure — interference detection must classify this as environment.
      liveState.set('acme/api', {
        project: 'acme/api',
        provider: 'argocd',
        versionRef: 'prd/999',
        digest: 'sha256:ffff99999999',
        capturedAt: '2026-12-11T08:06:00.000Z',
      });
      return { command, passed: false, exitCode: 1, error: 'Unexpected 404 from overwritten api' };
    });

    let savedDescription = '';
    const result = await runPrdStagingE2e(
      { prdId: PRD_ID, config: multiRepoConfig, sha: 'sha-prd-42' },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        applyDescription: async (_id, description) => {
          savedDescription = description;
        },
        createReworkSlice,
        leaseManager,
        buildProviders: new Map([['github-actions', buildProvider]]),
        deploymentProviders: new Map([['argocd', deploymentProvider]]),
        runVerification,
        pollIntervalMs: 1,
      },
    );

    expect(result.status).toBe('requeued');
    expect(result.state).toBe('awaiting_staging');
    expect(result.failureClass).toBe('environment');
    expect(result.interferenceDetected).toBe(true);
    expect(result.restoredIntegrationBaseline).toBe(true);
    expect(result.envRetryCount).toBe(1);
    expect(result.e2eReworkCycle).toBe(0);
    expect(result.reworkSliceIds).toEqual([]);
    expect(rollbackOrder).toEqual(['acme/web', 'acme/api']);
    expect(createReworkSlice).not.toHaveBeenCalled();

    const persisted = parsePrdLifecycleRecord(savedDescription);
    expect(persisted?.state).toBe('awaiting_staging');
    expect(persisted?.envRetryCount).toBe(1);
    expect(persisted?.e2eReworkCycle).toBe(0);
    expect(persisted?.lastError).toContain('sha256:ffff99999999');
    expect((await leaseManager.inspect('staging-shared')).leased).toBe(false);
  });

  it('routes functional E2E work failures to executing with a rework slice, and blocks when rework budget is exhausted', async () => {
    const leaseManager = await createLeaseManager();
    const prd = makeAuthorizedPrd();
    const apiSlice = makeSlice('github:acme/api#43', prd.id, { frs: ['FR-001', 'FR-002'] });

    const singleRepoConfig: StagingEnvironmentConfig = {
      ...multiRepoConfig,
      recipes: [multiRepoConfig.recipes[0]],
    };

    const liveState = makeBaselineSnapshots();
    const deploymentProvider: DeploymentProviderPort = {
      snapshot: vi.fn(async ({ project }) => ({ ...liveState.get(project)! })),
      deploy: vi.fn(async ({ project, sha, recipe }) => {
        liveState.set(project, {
          project,
          provider: recipe.deployment.provider,
          versionRef: sha,
          digest: 'sha256:deployed42',
          capturedAt: '2026-12-11T08:05:00.000Z',
        });
        return { deploymentId: `dep-${project}` };
      }),
      status: vi.fn(async (): Promise<DeploymentStatusResult> => ({ state: 'succeeded' })),
      rollback: vi.fn(async ({ project, snapshot }) => {
        liveState.set(project, { ...snapshot });
        return { restored: true };
      }),
    };

    const createReworkSlice = vi.fn(async () => ({ id: 'github:acme/api#201' }));
    let savedDescription = '';

    const reworkResult = await runPrdStagingE2e(
      { prdId: PRD_ID, config: singleRepoConfig, sha: 'sha-prd-42' },
      {
        inventory: async () => ({ items: [prd, apiSlice], diagnostics: [] }),
        applyDescription: async (_id, description) => {
          savedDescription = description;
        },
        createReworkSlice,
        leaseManager,
        deploymentProviders: new Map([['argocd', deploymentProvider]]),
        runVerification: vi.fn(async ({ command }) => ({
          command,
          passed: command[1] === 'test:e2e:smoke',
          exitCode: command[1] === 'test:e2e:smoke' ? 0 : 1,
          output: command[1] === 'test:e2e:smoke' ? 'smoke ok' : 'AssertionError: expected 201 got 500',
          ...(command[1] === 'test:e2e:smoke' ? {} : { error: 'Verification command exited with code 1' }),
        })),
        pollIntervalMs: 1,
      },
    );

    expect(reworkResult.status).toBe('rework');
    expect(reworkResult.state).toBe('executing');
    expect(reworkResult.failureClass).toBe('work');
    expect(reworkResult.e2eReworkCycle).toBe(1);
    expect(reworkResult.restoredIntegrationBaseline).toBe(true);
    expect(reworkResult.interferenceDetected).toBe(false);
    expect(reworkResult.reworkSliceIds).toEqual(['github:acme/api#201']);
    expect(createReworkSlice).toHaveBeenCalledWith(
      expect.objectContaining({
        prdId: PRD_ID,
        mode: 'staging',
        cycle: 1,
        projectKey: 'github:acme/api',
        parentId: PRD_ID,
        executionMode: 'afk',
      }),
    );

    const persisted = parsePrdLifecycleRecord(savedDescription);
    expect(persisted?.state).toBe('executing');
    expect(persisted?.e2eReworkCycle).toBe(1);
    expect((await leaseManager.inspect('staging-shared')).leased).toBe(false);

    // Exhausted budget path
    const exhaustedPrd = makeAuthorizedPrd(
      upsertPrdLifecycleBlock(
        BASE_PRD_BODY,
        makeLifecycleRecord({
          state: 'awaiting_staging',
          e2eReworkCycle: 3,
          maxE2eReworkCycles: 3,
        }),
      ),
    );
    const exhaustedCreateSlice = vi.fn();
    let blockedDescription = '';

    const blockedResult = await runPrdStagingE2e(
      { prdId: PRD_ID, config: singleRepoConfig, sha: 'sha-prd-42' },
      {
        inventory: async () => ({ items: [exhaustedPrd, apiSlice], diagnostics: [] }),
        applyDescription: async (_id, description) => {
          blockedDescription = description;
        },
        createReworkSlice: exhaustedCreateSlice,
        leaseManager,
        deploymentProviders: new Map([['argocd', deploymentProvider]]),
        runVerification: vi.fn(async ({ command }) => ({
          command,
          passed: false,
          exitCode: 1,
          error: 'Still failing',
        })),
        pollIntervalMs: 1,
      },
    );

    expect(blockedResult.status).toBe('blocked');
    expect(blockedResult.state).toBe('blocked');
    expect(blockedResult.failureClass).toBe('work');
    expect(blockedResult.e2eReworkCycle).toBe(3);
    expect(blockedResult.reworkSliceIds).toEqual([]);
    expect(blockedResult.waitReason).toBe('e2e_rework_budget_exhausted');
    expect(blockedResult.restoredIntegrationBaseline).toBe(true);
    expect(exhaustedCreateSlice).not.toHaveBeenCalled();
    expect(parsePrdLifecycleRecord(blockedDescription)?.waitReason).toBe('e2e_rework_budget_exhausted');
  });

  it('blocks PRD with staging_restore_failed when integration baseline rollback fails', async () => {
    const leaseManager = await createLeaseManager();
    const prd = makeAuthorizedPrd();
    const apiSlice = makeSlice('github:acme/api#43', prd.id, { frs: ['FR-001'] });
    const webSlice = makeSlice('github:acme/web#44', prd.id, { frs: ['FR-002'] });

    const liveState = makeBaselineSnapshots();
    const buildProvider: BuildProviderPort = {
      build: vi.fn(async () => ({ buildId: 'build-web-1' })),
      status: vi.fn(async (): Promise<BuildStatusResult> => ({
        state: 'succeeded',
        artifacts: [{ name: 'web', image: 'ghcr.io/acme/web:42', digest: 'sha256:bbbb22223333' }],
      })),
    };
    const deploymentProvider: DeploymentProviderPort = {
      snapshot: vi.fn(async ({ project }) => ({ ...liveState.get(project)! })),
      deploy: vi.fn(async ({ project, sha, artifacts, recipe }) => {
        liveState.set(project, {
          project,
          provider: recipe.deployment.provider,
          versionRef: sha,
          digest: artifacts?.[0]?.digest ?? 'sha256:aaaa22223333',
          capturedAt: '2026-12-11T08:05:00.000Z',
        });
        return { deploymentId: `dep-${project}` };
      }),
      status: vi.fn(async (): Promise<DeploymentStatusResult> => ({ state: 'succeeded' })),
      rollback: vi.fn(async ({ project }) => {
        if (project === 'acme/web') {
          return { restored: false, error: 'ArgoCD sync timeout during rollback' };
        }
        return { restored: true };
      }),
    };

    let savedDescription = '';
    const result = await runPrdStagingE2e(
      { prdId: PRD_ID, config: multiRepoConfig, sha: 'sha-prd-42' },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        applyDescription: async (_id, description) => {
          savedDescription = description;
        },
        leaseManager,
        buildProviders: new Map([['github-actions', buildProvider]]),
        deploymentProviders: new Map([['argocd', deploymentProvider]]),
        runVerification: vi.fn(async ({ command }) => ({ command, passed: true, exitCode: 0 })),
        pollIntervalMs: 1,
      },
    );

    expect(result.status).toBe('blocked');
    expect(result.state).toBe('blocked');
    expect(result.failureClass).toBe('environment');
    expect(result.restoredIntegrationBaseline).toBe(false);
    expect(result.waitReason).toBe('staging_restore_failed');
    expect(result.reportSummary).toContain('ArgoCD sync timeout during rollback');
    // Still attempted to roll back repo #1 even after repo #2 rollback failed.
    expect(deploymentProvider.rollback).toHaveBeenCalledTimes(2);

    const persisted = parsePrdLifecycleRecord(savedDescription);
    expect(persisted?.state).toBe('blocked');
    expect(persisted?.waitReason).toBe('staging_restore_failed');
    expect((await leaseManager.inspect('staging-shared')).leased).toBe(false);
  });

  it('handles build work failure vs build environment failure and exhausts maxEnvRetries into blocked', async () => {
    const leaseManager = await createLeaseManager();
    const prd = makeAuthorizedPrd();
    const apiSlice = makeSlice('github:acme/api#43', prd.id, { frs: ['FR-001'] });
    const webSlice = makeSlice('github:acme/web#44', prd.id, { frs: ['FR-002'] });

    const baseline = makeBaselineSnapshots();
    const deploymentProvider: DeploymentProviderPort = {
      snapshot: vi.fn(async ({ project }) => ({ ...baseline.get(project)! })),
      deploy: vi.fn(async ({ project }) => ({ deploymentId: `dep-${project}` })),
      status: vi.fn(async (): Promise<DeploymentStatusResult> => ({ state: 'succeeded' })),
      rollback: vi.fn(async () => ({ restored: true })),
    };

    const createReworkSlice = vi.fn(async () => ({ id: 'github:acme/web#301' }));
    const buildWorkFailure = await runPrdStagingE2e(
      { prdId: PRD_ID, config: multiRepoConfig, sha: 'sha-build-fail' },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        applyDescription: async () => undefined,
        createReworkSlice,
        leaseManager,
        buildProviders: new Map<string, BuildProviderPort>([
          [
            'github-actions',
            {
              build: vi.fn(async () => ({ buildId: 'build-web-fail' })),
              status: vi.fn(async (): Promise<BuildStatusResult> => ({
                state: 'failed',
                failureClass: 'work',
                error: 'TypeScript compilation failed in src/checkout.tsx',
              })),
            },
          ],
        ]),
        deploymentProviders: new Map([['argocd', deploymentProvider]]),
        pollIntervalMs: 1,
      },
    );

    expect(buildWorkFailure.status).toBe('rework');
    expect(buildWorkFailure.state).toBe('executing');
    expect(buildWorkFailure.failureClass).toBe('work');
    expect(buildWorkFailure.restoredIntegrationBaseline).toBe(true);
    expect(buildWorkFailure.reworkSliceIds).toEqual(['github:acme/web#301']);
    expect(createReworkSlice).toHaveBeenCalledWith(
      expect.objectContaining({
        projectKey: 'github:acme/web',
        mode: 'staging',
      }),
    );

    // Exhausted envRetryCount on pre-deploy snapshot failure -> blocked
    const exhaustedEnvPrd = makeAuthorizedPrd(
      upsertPrdLifecycleBlock(
        BASE_PRD_BODY,
        makeLifecycleRecord({ envRetryCount: 2, maxEnvRetries: 2 }),
      ),
    );
    const blockedEnv = await runPrdStagingE2e(
      { prdId: PRD_ID, config: multiRepoConfig },
      {
        inventory: async () => ({ items: [exhaustedEnvPrd, apiSlice, webSlice], diagnostics: [] }),
        applyDescription: async () => undefined,
        leaseManager,
        buildProviders: new Map<string, BuildProviderPort>([
          [
            'github-actions',
            {
              build: vi.fn(),
              status: vi.fn(),
            },
          ],
        ]),
        deploymentProviders: new Map<string, DeploymentProviderPort>([
          [
            'argocd',
            {
              snapshot: vi.fn(async () => {
                throw new Error('ArgoCD API unreachable');
              }),
              deploy: vi.fn(),
              status: vi.fn(),
              rollback: vi.fn(),
            },
          ],
        ]),
      },
    );

    expect(blockedEnv.status).toBe('blocked');
    expect(blockedEnv.state).toBe('blocked');
    expect(blockedEnv.failureClass).toBe('environment');
    expect(blockedEnv.envRetryCount).toBe(2);
    expect(blockedEnv.waitReason).toBe('staging_env_retry_budget_exhausted');
    expect((await leaseManager.inspect('staging-shared')).leased).toBe(false);
  });

  it('validates preconditions and provider configuration before acquiring lease', async () => {
    const leaseManager = await createLeaseManager();
    const acquireSpy = vi.spyOn(leaseManager, 'acquire');

    const localPrd = makeAuthorizedPrd(BASE_PRD_BODY.replace('E2E Mode: staging', 'E2E Mode: local'));
    const slice = makeSlice('github:acme/api#43', localPrd.id, { frs: ['FR-001', 'FR-002'] });

    await expect(
      runPrdStagingE2e(
        { prdId: PRD_ID, config: multiRepoConfig },
        {
          inventory: async () => ({ items: [localPrd, slice], diagnostics: [] }),
          leaseManager,
        },
      ),
    ).rejects.toThrow(/'local'/);

    const stagingPrd = makeAuthorizedPrd();
    await expect(
      runPrdStagingE2e(
        { prdId: PRD_ID, config: multiRepoConfig },
        {
          inventory: async () => ({ items: [stagingPrd, slice], diagnostics: [] }),
          leaseManager,
        },
      ),
    ).rejects.toThrow(/missing deployment provider 'argocd'/);

    expect(acquireSpy).not.toHaveBeenCalled();
  });

  it('re-exports staging E2E, lease manager, artifact parser, and interference detector from @afk/runtime/execution', () => {
    expect(executionExports.runPrdStagingE2e).toBe(runPrdStagingE2e);
    expect(executionExports.EnvironmentLeaseManager).toBe(EnvironmentLeaseManager);
    expect(executionExports.parseBuildArtifactsFromFileContent).toBe(parseBuildArtifactsFromFileContent);
    expect(executionExports.detectEnvironmentInterference).toBe(detectEnvironmentInterference);
  });

  it('rejects mutable tag-only build artifacts without deploying repo #2 and rolls back repo #1', async () => {
    const leaseManager = await createLeaseManager();
    const prd = makeAuthorizedPrd();
    const apiSlice = makeSlice('github:acme/api#43', prd.id, { frs: ['FR-001'] });
    const webSlice = makeSlice('github:acme/web#44', prd.id, { frs: ['FR-002'] });

    const baseline = makeBaselineSnapshots();
    const deploySpy = vi.fn(async ({ project }: { project: string }) => ({ deploymentId: `dep-${project}` }));
    const rollbackSpy = vi.fn(async () => ({ restored: true }));

    const result = await runPrdStagingE2e(
      { prdId: PRD_ID, config: multiRepoConfig, sha: 'sha-mutable-artifact' },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        applyDescription: async () => undefined,
        leaseManager,
        buildProviders: new Map<string, BuildProviderPort>([
          [
            'github-actions',
            {
              build: vi.fn(async () => ({ buildId: 'build-web-tag-only' })),
              status: vi.fn(async (): Promise<BuildStatusResult> => ({
                state: 'succeeded',
                artifacts: [{ name: 'web', image: 'ghcr.io/acme/web:latest', digest: ':latest' }],
              })),
            },
          ],
        ]),
        deploymentProviders: new Map<string, DeploymentProviderPort>([
          [
            'argocd',
            {
              snapshot: vi.fn(async ({ project }) => ({ ...baseline.get(project)! })),
              deploy: deploySpy,
              status: vi.fn(async (): Promise<DeploymentStatusResult> => ({ state: 'succeeded' })),
              rollback: rollbackSpy,
            },
          ],
        ]),
        pollIntervalMs: 1,
      },
    );

    expect(result.status).toBe('requeued');
    expect(result.state).toBe('awaiting_staging');
    expect(result.failureClass).toBe('environment');
    expect(result.deployedProjects).toEqual(['acme/api']);
    expect(result.restoredIntegrationBaseline).toBe(true);
    expect(deploySpy).toHaveBeenCalledTimes(1);
    expect(rollbackSpy).toHaveBeenCalledTimes(1);
    expect(result.reportSummary).toContain('invalid or mutable digest');
    expect((await leaseManager.inspect('staging-shared')).leased).toBe(false);
  });

  it("resolves default 'ci-pipeline' and 'k8s' providers without manual lookup injection while allowing deps mocks", async () => {
    const leaseManager = await createLeaseManager();
    const holder = await leaseManager.acquire({
      environment: 'staging-default',
      ownerId: 'github:acme/prd#19',
      ttlMs: 60_000,
      reason: 'prd-staging-e2e',
    });
    expect(holder.acquired).toBe(true);

    const prd = makeAuthorizedPrd();
    const apiSlice = makeSlice('github:acme/api#43', prd.id, { frs: ['FR-001', 'FR-002'] });
    const defaultProviderConfig: StagingEnvironmentConfig = {
      environmentName: 'staging-default',
      shared: true,
      recipes: [
        {
          project: 'acme/api',
          mode: 'build-then-deploy',
          build: {
            provider: 'ci-pipeline',
            job: 'build-api',
            artifactFile: 'artifacts.json',
          },
          deployment: {
            provider: 'k8s',
            environment: 'staging-default',
            cluster: 'stg-cluster',
            namespace: 'acme-staging',
            workload: 'deployment/api',
          },
        },
      ],
      verificationCommands: [['pnpm', 'test:e2e:smoke']],
    };

    // Without buildProviders or deploymentProviders in deps, default factories resolve
    // 'ci-pipeline' and 'k8s' before acquiring the staging lease.
    const queuedResult = await runPrdStagingE2e(
      { prdId: PRD_ID, config: defaultProviderConfig },
      {
        inventory: async () => ({ items: [prd, apiSlice], diagnostics: [] }),
        applyDescription: async () => undefined,
        leaseManager,
      },
    );

    expect(queuedResult.status).toBe('queued');
    expect(queuedResult.state).toBe('awaiting_staging');
    expect(queuedResult.waitReason).toBe("staging environment 'staging-default' occupied by github:acme/prd#19");

    if (holder.acquired) await holder.handle.release();

    // Explicit deps mocks still override default provider lookup cleanly.
    const liveSnapshots = new Map<string, EnvironmentVersionSnapshot>([
      [
        'acme/api',
        {
          project: 'acme/api',
          provider: 'k8s',
          versionRef: 'main',
          digest: 'sha256:00001111api',
          capturedAt: '2026-12-11T07:00:00.000Z',
        },
      ],
    ]);
    const mockBuildProvider: BuildProviderPort = {
      build: vi.fn(async () => ({ buildId: 'ci-build-1' })),
      status: vi.fn(async (): Promise<BuildStatusResult> => ({
        state: 'succeeded',
        artifacts: [{ name: 'api', image: 'ghcr.io/acme/api:prd-42', digest: 'sha256:aaaa22223333' }],
      })),
    };
    const mockDeploymentProvider: DeploymentProviderPort = {
      snapshot: vi.fn(async ({ project }) => ({ ...liveSnapshots.get(project)! })),
      deploy: vi.fn(async ({ project, sha, artifacts }) => {
        liveSnapshots.set(project, {
          project,
          provider: 'k8s',
          versionRef: sha,
          ...(artifacts?.[0]?.digest !== undefined ? { digest: artifacts[0].digest } : {}),
          capturedAt: '2026-12-11T08:05:00.000Z',
        });
        return { deploymentId: 'k8s-dep-1' };
      }),
      status: vi.fn(async (): Promise<DeploymentStatusResult> => ({ state: 'succeeded' })),
      rollback: vi.fn(async ({ project, snapshot }) => {
        liveSnapshots.set(project, { ...snapshot });
        return { restored: true };
      }),
    };

    const passedResult = await runPrdStagingE2e(
      { prdId: PRD_ID, config: defaultProviderConfig, sha: 'sha-default-override' },
      {
        inventory: async () => ({ items: [prd, apiSlice], diagnostics: [] }),
        applyDescription: async () => undefined,
        leaseManager,
        buildProviders: { 'ci-pipeline': mockBuildProvider },
        deploymentProviders: { k8s: mockDeploymentProvider },
        runVerification: vi.fn(async ({ command }) => ({ command, passed: true, exitCode: 0 })),
        pollIntervalMs: 1,
      },
    );

    expect(passedResult.status).toBe('passed');
    expect(passedResult.state).toBe('awaiting_merge');
    expect(mockBuildProvider.build).toHaveBeenCalledTimes(1);
    expect(mockDeploymentProvider.deploy).toHaveBeenCalledTimes(1);
    expect((await leaseManager.inspect('staging-default')).leased).toBe(false);
  });
});
