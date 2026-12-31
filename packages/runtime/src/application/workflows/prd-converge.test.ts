import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BacklogItem, BacklogState } from '../../domain/backlog/index.js';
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
  type PrdIntegrationRequestRecord,
  type PrdLifecycleRecord,
} from '../../domain/backlog/prd-lifecycle.js';
import { parseWorkItemId } from '../../domain/work-item/identity.js';
import type { GlobalWorkItem } from '../../domain/work-item/types.js';
import { JsonlEventStore } from '../../infrastructure/observability/jsonl-event-store.js';
import { executionWorkspacePath, workspaceDataDirectory } from '../../infrastructure/workspace.js';
import * as executionExports from '../../execution.js';
import {
  closePrdDelivery,
  convergePrdBaseline,
  getPrdStatus,
  publishPrdIntegrationRequests,
  reconcilePrdDelivery,
} from './prd-converge.js';

const analysisMocks = vi.hoisted(() => ({ executeAnalysis: vi.fn() }));
vi.mock('../learning/analysis-runner.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../learning/analysis-runner.js')>()),
  executeAnalysis: analysisMocks.executeAnalysis,
}));

const tempRoots: string[] = [];

afterEach(async () => {
  analysisMocks.executeAnalysis.mockReset();
  await Promise.all(tempRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

const PRD_ID = 'github:acme/prd#27';
const BASE_PRD_BODY = [
  '# PRD: Stateful Convergence Workflow',
  '',
  '## Functional Requirements',
  '| ID | Requirement | Acceptance Criteria |',
  '|---|---|---|',
  '| FR-001 | Expose checkout API | AC-001: POST /checkout returns 201 |',
  '| FR-002 | Render checkout UI | AC-002: Checkout view renders receipt |',
  '',
  'E2E Mode: local',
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

function makeAuthorizedPrd(description: string = BASE_PRD_BODY, overrides: Partial<GlobalWorkItem> = {}): GlobalWorkItem {
  const auth = buildPrdAuthorizationRecord({
    prdId: PRD_ID,
    description,
    now: new Date('2026-12-10T10:00:00.000Z'),
  });
  return makeWorkItem(PRD_ID, {
    kind: 'prd',
    title: 'Stateful Convergence Workflow',
    description: upsertPrdAuthorizationBlock(description, auth),
    ...overrides,
  });
}

function makeLifecycleRecord(overrides: Partial<PrdLifecycleRecord> = {}): PrdLifecycleRecord {
  return {
    version: 1,
    prdId: PRD_ID,
    state: 'executing',
    e2eMode: 'local',
    e2eReworkCycle: 0,
    maxE2eReworkCycles: DEFAULT_MAX_E2E_REWORK_CYCLES,
    envRetryCount: 0,
    maxEnvRetries: DEFAULT_MAX_ENV_RETRIES,
    integrationRequests: [],
    updatedAt: '2026-12-10T11:00:00.000Z',
    ...overrides,
  };
}

describe('getPrdStatus', () => {
  it('derives default lifecycle states from slices when no lifecycle block exists', async () => {
    const prd = makeAuthorizedPrd();

    const approvedReport = await getPrdStatus(
      { prdId: PRD_ID },
      { inventory: async () => ({ items: [prd], diagnostics: [] }) },
    );
    expect(approvedReport.state).toBe('approved');
    expect(approvedReport.sliceCounts).toEqual({
      total: 0,
      integrated: 0,
      done: 0,
      blocked: 0,
      active: 0,
    });

    const readyApi = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001'], acs: ['AC-001'] }, { state: 'ready' });
    const readyWeb = makeSlice('github:acme/web#29', prd.id, { frs: ['FR-002'], acs: ['AC-002'] }, { state: 'ready' });
    const decomposedReport = await getPrdStatus(
      { prdId: PRD_ID },
      { inventory: async () => ({ items: [prd, readyApi, readyWeb], diagnostics: [] }) },
    );
    expect(decomposedReport).toEqual({
      prdId: PRD_ID,
      state: 'decomposed',
      baselineBranch: 'prd/27',
      e2eMode: 'local',
      e2eReworkCycle: 0,
      maxE2eReworkCycles: DEFAULT_MAX_E2E_REWORK_CYCLES,
      sliceCounts: { total: 2, integrated: 0, done: 0, blocked: 0, active: 2 },
      coverageMatrix: expect.arrayContaining([
        expect.objectContaining({ requirementId: 'FR-001', covered: true, allIntegratedOrDone: false }),
        expect.objectContaining({ requirementId: 'FR-002', covered: true, allIntegratedOrDone: false }),
      ]),
      integrationRequests: [],
      pendingSliceIds: [readyApi.id, readyWeb.id],
    });

    for (const activeState of ['in_progress', 'rework', 'verification', 'merge_ready', 'integrated'] as const) {
      const executingReport = await getPrdStatus(
        { prdId: PRD_ID },
        {
          inventory: async () => ({
            items: [
              prd,
              makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001'] }, { state: activeState }),
              readyWeb,
            ],
            diagnostics: [],
          }),
        },
      );
      expect(executingReport.state).toBe('executing');
    }

    const blockedReport = await getPrdStatus(
      { prdId: PRD_ID },
      {
        inventory: async () => ({
          items: [
            prd,
            makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001'] }, { state: 'integrated' }),
            makeSlice('github:acme/web#29', prd.id, { frs: ['FR-002'] }, { state: 'blocked' }),
          ],
          diagnostics: [],
        }),
      },
    );
    expect(blockedReport.state).toBe('blocked');
    expect(blockedReport.sliceCounts).toEqual({
      total: 2,
      integrated: 1,
      done: 0,
      blocked: 1,
      active: 0,
    });
  });

  it('projects persisted lifecycle metadata, nested sub-PRD slices, custom baseline, and coverage', async () => {
    const baseDescription = [
      BASE_PRD_BODY,
      '',
      '## Baseline Branch',
      '- Baseline Ref: release/prd-27',
    ].join('\n');
    const lifecycle = makeLifecycleRecord({
      state: 'awaiting_staging',
      e2eMode: 'staging',
      e2eReworkCycle: 2,
      maxE2eReworkCycles: 4,
      waitReason: 'Held by staging lease #99 (queue position 1)',
      integrationRequests: [
        {
          projectKey: 'github:acme/api',
          changeId: '501',
          url: 'https://github.com/acme/api/pull/501',
          sourceBranch: 'release/prd-27',
          targetBranch: 'main',
          state: 'open',
        },
      ],
    });
    const prd = makeAuthorizedPrd(upsertPrdLifecycleBlock(baseDescription, lifecycle));
    const subGroup = makeWorkItem('github:acme/prd#30', { kind: 'prd', parentId: prd.id });
    const apiSlice = makeSlice('github:acme/api#28', subGroup.id, { frs: ['FR-001'], acs: ['AC-001'] }, { state: 'integrated' });
    const webSlice = makeSlice('github:acme/web#29', prd.id, { frs: ['FR-002'], acs: ['AC-002'] }, { state: 'done' });

    const report = await getPrdStatus(
      { prdId: PRD_ID },
      { inventory: async () => ({ items: [prd, subGroup, apiSlice, webSlice], diagnostics: [] }) },
    );

    expect(report).toEqual({
      prdId: PRD_ID,
      state: 'awaiting_staging',
      baselineBranch: 'release/prd-27',
      e2eMode: 'staging',
      e2eReworkCycle: 2,
      maxE2eReworkCycles: 4,
      waitReason: 'Held by staging lease #99 (queue position 1)',
      sliceCounts: { total: 2, integrated: 1, done: 1, blocked: 0, active: 0 },
      coverageMatrix: [
        {
          requirementId: 'FR-001',
          sliceIds: [apiSlice.id],
          completedSliceIds: [apiSlice.id],
          covered: true,
          allIntegratedOrDone: true,
        },
        {
          requirementId: 'FR-002',
          sliceIds: [webSlice.id],
          completedSliceIds: [webSlice.id],
          covered: true,
          allIntegratedOrDone: true,
        },
        {
          requirementId: 'AC-001',
          sliceIds: [apiSlice.id],
          completedSliceIds: [apiSlice.id],
          covered: true,
          allIntegratedOrDone: true,
        },
        {
          requirementId: 'AC-002',
          sliceIds: [webSlice.id],
          completedSliceIds: [webSlice.id],
          covered: true,
          allIntegratedOrDone: true,
        },
      ],
      integrationRequests: lifecycle.integrationRequests,
      pendingSliceIds: [],
    });
  });

  it('rejects missing PRDs or non-PRD work items', async () => {
    await expect(
      getPrdStatus({ prdId: PRD_ID }, { inventory: async () => ({ items: [], diagnostics: [] }) }),
    ).rejects.toThrow(/absent from inventory/);

    const nonPrd = makeWorkItem(PRD_ID, { state: 'ready' });
    await expect(
      getPrdStatus({ prdId: PRD_ID }, { inventory: async () => ({ items: [nonPrd], diagnostics: [] }) }),
    ).rejects.toThrow(/kind 'prd'/);
  });
});

describe('convergePrdBaseline', () => {
  it('returns converged=false without syncing when convergence preconditions fail', async () => {
    const prd = makeAuthorizedPrd();
    const pendingSlice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001', 'FR-002'] }, { state: 'in_progress' });
    const syncBaseline = vi.fn();
    const applyDescription = vi.fn();

    const result = await convergePrdBaseline(
      { prdId: PRD_ID },
      {
        inventory: async () => ({ items: [prd, pendingSlice], diagnostics: [] }),
        syncBaseline,
        applyDescription,
      },
    );

    expect(result.converged).toBe(false);
    expect(result.state).toBe('executing');
    expect(result.baselineBranch).toBe('prd/27');
    expect(result.syncedProjects).toEqual([]);
    expect(result.conflictSliceIds).toEqual([]);
    expect(result.evaluation.readyToConverge).toBe(false);
    expect(result.evaluation.pendingSliceIds).toEqual([pendingSlice.id]);
    expect(syncBaseline).not.toHaveBeenCalled();
    expect(applyDescription).not.toHaveBeenCalled();
  });

  it('syncs all target projects cleanly and transitions to verifying_local or awaiting_staging', async () => {
    const prdLocal = makeAuthorizedPrd();
    const originalDigest = computePrdBodyDigest(prdLocal.description ?? '');
    const apiSlice = makeSlice(
      'github:acme/api#28',
      prdLocal.id,
      { frs: ['FR-001'], acs: ['AC-001'] },
      {
        state: 'integrated',
        project: { platform: 'github', projectKey: 'acme/api', name: 'api', defaultBranch: 'master' },
      },
    );
    const webSlice = makeSlice(
      'github:acme/web#29',
      prdLocal.id,
      { frs: ['FR-002'], acs: ['AC-002'] },
      { state: 'done' },
    );

    let savedDescription = prdLocal.description ?? '';
    const applyDescription = vi.fn(async (_id: string, description: string) => {
      savedDescription = description;
    });
    const syncBaseline = vi.fn(async input => ({
      synced: true,
      headSha: 'abc123',
      integrationBranch: input.integrationBranch,
    }));

    const localResult = await convergePrdBaseline(
      { prdId: PRD_ID },
      {
        inventory: async () => ({ items: [prdLocal, apiSlice, webSlice], diagnostics: [] }),
        syncBaseline,
        applyDescription,
        now: () => new Date('2026-12-10T12:00:00.000Z'),
      },
    );

    expect(syncBaseline).toHaveBeenCalledTimes(2);
    expect(syncBaseline).toHaveBeenNthCalledWith(1, {
      projectKey: 'github:acme/api',
      baselineBranch: 'prd/27',
      integrationBranch: 'master',
    });
    expect(syncBaseline).toHaveBeenNthCalledWith(2, {
      projectKey: 'github:acme/web',
      baselineBranch: 'prd/27',
      integrationBranch: 'main',
    });

    expect(localResult).toMatchObject({
      prdId: PRD_ID,
      converged: true,
      state: 'verifying_local',
      baselineBranch: 'prd/27',
      syncedProjects: ['github:acme/api', 'github:acme/web'],
      conflictSliceIds: [],
    });
    expect(applyDescription).toHaveBeenCalledTimes(1);
    expect(parsePrdLifecycleRecord(savedDescription)).toEqual({
      version: 1,
      prdId: PRD_ID,
      state: 'verifying_local',
      e2eMode: 'local',
      e2eReworkCycle: 0,
      maxE2eReworkCycles: DEFAULT_MAX_E2E_REWORK_CYCLES,
      envRetryCount: 0,
      maxEnvRetries: DEFAULT_MAX_ENV_RETRIES,
      integrationRequests: [],
      updatedAt: '2026-12-10T12:00:00.000Z',
    });
    expect(parsePrdAuthorizationRecord(savedDescription)?.status).toBe('authorized');
    expect(computePrdBodyDigest(savedDescription)).toBe(originalDigest);

    // Also test awaiting_staging routing via e2eConfig override & integrationBranch override.
    const stagingPrdBody = BASE_PRD_BODY.replace('E2E Mode: local', '');
    const prdStaging = makeAuthorizedPrd(stagingPrdBody);
    let stagingSaved = '';
    const stagingResult = await convergePrdBaseline(
      {
        prdId: PRD_ID,
        e2eConfig: { mode: 'staging', stagingConfigured: true },
        integrationBranch: 'develop',
      },
      {
        inventory: async () => ({ items: [prdStaging, apiSlice, webSlice], diagnostics: [] }),
        syncBaseline: vi.fn(async input => ({ synced: true, integrationBranch: input.integrationBranch })),
        applyDescription: async (_id, description) => {
          stagingSaved = description;
        },
        now: () => new Date('2026-12-10T12:05:00.000Z'),
      },
    );

    expect(stagingResult.converged).toBe(true);
    expect(stagingResult.state).toBe('awaiting_staging');
    expect(parsePrdLifecycleRecord(stagingSaved)?.state).toBe('awaiting_staging');
    expect(parsePrdLifecycleRecord(stagingSaved)?.e2eMode).toBe('staging');
  });

  it('creates a conflict rework slice via createReworkSlice or backlog.create and returns PRD to executing on sync conflict', async () => {
    const prd = makeAuthorizedPrd();
    const apiSlice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001'], acs: ['AC-001'] }, { state: 'integrated' });
    const webSlice = makeSlice('github:acme/web#29', prd.id, { frs: ['FR-002'], acs: ['AC-002'] }, { state: 'integrated' });

    let savedDescription = '';
    const createReworkSlice = vi.fn(async () => ({ id: 'github:acme/web#99' }));
    const applyDescription = vi.fn(async (_id: string, description: string) => {
      savedDescription = description;
    });

    const result = await convergePrdBaseline(
      { prdId: PRD_ID, integrationBranch: 'main' },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        syncBaseline: async input =>
          input.projectKey === 'github:acme/web'
            ? { synced: false, conflictFiles: ['src/checkout.tsx', 'package.json'], integrationBranch: 'main' }
            : { synced: true, headSha: 'deadbeef', integrationBranch: 'main' },
        createReworkSlice,
        applyDescription,
        now: () => new Date('2026-12-10T12:10:00.000Z'),
      },
    );

    expect(result.converged).toBe(false);
    expect(result.state).toBe('executing');
    expect(result.syncedProjects).toEqual(['github:acme/api']);
    expect(result.conflictSliceIds).toEqual(['github:acme/web#99']);

    expect(createReworkSlice).toHaveBeenCalledTimes(1);
    expect(createReworkSlice).toHaveBeenCalledWith(
      expect.objectContaining({
        prdId: PRD_ID,
        projectKey: 'github:acme/web',
        baselineBranch: 'prd/27',
        integrationBranch: 'main',
        conflictFiles: ['src/checkout.tsx', 'package.json'],
        parentId: PRD_ID,
        executionMode: 'afk',
      }),
    );
    const createdInput = createReworkSlice.mock.calls[0][0];
    expect(createdInput.description).toContain('`src/checkout.tsx`');
    expect(createdInput.description).toContain('`package.json`');

    const persisted = parsePrdLifecycleRecord(savedDescription);
    expect(persisted?.state).toBe('executing');
    expect(persisted?.lastError).toContain('github:acme/web');
    expect(persisted?.lastError).toContain('src/checkout.tsx');
    expect(persisted?.waitReason).toContain('github:acme/web');

    // Verify backlog.create fallback when createReworkSlice is not supplied.
    let createdCounter = 100;
    const backlogCreate = vi.fn(async input => {
      const id = `github:acme/conflict#${createdCounter++}`;
      return {
        id,
        title: input.title,
        description: input.description,
        dependsOn: [],
        executionMode: 'afk' as const,
        tags: [],
        branchName: `afk/${createdCounter}`,
        providerRef: id,
      };
    });
    const backlogApplyDescription = vi.fn(async () => undefined);

    const fallbackResult = await convergePrdBaseline(
      { prdId: PRD_ID },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        syncBaseline: async input =>
          input.projectKey === 'github:acme/api'
            ? { synced: false, conflictFiles: ['src/server.ts'], integrationBranch: 'main' }
            : { synced: true, headSha: 'ok', integrationBranch: 'main' },
        backlog: {
          create: backlogCreate,
          applyDescription: backlogApplyDescription,
        },
      },
    );

    expect(backlogCreate).toHaveBeenCalledTimes(1);
    expect(backlogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        parentId: PRD_ID,
        executionMode: 'afk',
      }),
    );
    expect(fallbackResult.converged).toBe(false);
    expect(fallbackResult.state).toBe('executing');
    expect(fallbackResult.syncedProjects).toEqual(['github:acme/web']);
    expect(fallbackResult.conflictSliceIds).toEqual(['github:acme/conflict#100']);
    expect(backlogApplyDescription).toHaveBeenCalledTimes(1);

    // Also verify conflict handling succeeds cleanly when no rework slice creator is injected.
    const optionalApplyDescription = vi.fn(async () => undefined);
    const noCreatorResult = await convergePrdBaseline(
      { prdId: PRD_ID },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        syncBaseline: async () => ({
          synced: false,
          conflictFiles: [],
          integrationBranch: 'main',
        }),
        applyDescription: optionalApplyDescription,
      },
    );
    expect(noCreatorResult.converged).toBe(false);
    expect(noCreatorResult.state).toBe('executing');
    expect(noCreatorResult.conflictSliceIds).toEqual([]);
    expect(optionalApplyDescription).toHaveBeenCalledTimes(1);
  });
});

describe('publishPrdIntegrationRequests', () => {
  it('ensures integration change requests with coverage summary and sets state to awaiting_merge', async () => {
    const initialLifecycle = makeLifecycleRecord({
      state: 'verifying_local',
      e2eMode: 'local',
      e2eReworkCycle: 1,
    });
    const prd = makeAuthorizedPrd(upsertPrdLifecycleBlock(BASE_PRD_BODY, initialLifecycle));
    const apiSlice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001'], acs: ['AC-001'] }, { state: 'integrated' });
    const webSlice = makeSlice('github:acme/web#29', prd.id, { frs: ['FR-002'], acs: ['AC-002'] }, { state: 'integrated' });

    let savedDescription = '';
    const ensureIntegrationChangeRequest = vi.fn(async input => ({
      projectKey: input.projectKey,
      changeId: input.projectKey.endsWith('/api') ? '301' : '302',
      url: `https://github.com/${input.projectKey.replace('github:', '')}/pull/${input.projectKey.endsWith('/api') ? '301' : '302'}`,
      sourceBranch: input.sourceBranch,
      targetBranch: input.targetBranch,
      state: 'open' as const,
    }));

    const result = await publishPrdIntegrationRequests(
      { prdId: PRD_ID, integrationBranch: 'main' },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        ensureIntegrationChangeRequest,
        applyDescription: async (_id, description) => {
          savedDescription = description;
        },
        now: () => new Date('2026-12-10T13:00:00.000Z'),
      },
    );

    expect(ensureIntegrationChangeRequest).toHaveBeenCalledTimes(2);
    expect(ensureIntegrationChangeRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        prdId: PRD_ID,
        projectKey: 'github:acme/api',
        sourceBranch: 'prd/27',
        targetBranch: 'main',
      }),
    );
    const bodyArg = ensureIntegrationChangeRequest.mock.calls[0][0].body;
    expect(bodyArg).toContain('FR-001');
    expect(bodyArg).toContain('AC-001');
    expect(bodyArg).toContain(`Refs ${PRD_ID}`);

    expect(result).toEqual({
      prdId: PRD_ID,
      state: 'awaiting_merge',
      requests: [
        {
          projectKey: 'github:acme/api',
          changeId: '301',
          url: 'https://github.com/acme/api/pull/301',
          sourceBranch: 'prd/27',
          targetBranch: 'main',
          state: 'open',
        },
        {
          projectKey: 'github:acme/web',
          changeId: '302',
          url: 'https://github.com/acme/web/pull/302',
          sourceBranch: 'prd/27',
          targetBranch: 'main',
          state: 'open',
        },
      ],
    });

    const persisted = parsePrdLifecycleRecord(savedDescription);
    expect(persisted?.state).toBe('awaiting_merge');
    expect(persisted?.e2eReworkCycle).toBe(1);
    expect(persisted?.integrationRequests).toEqual(result.requests);
  });

  it('rejects publishing when the PRD has no target repositories', async () => {
    const prd = makeAuthorizedPrd();
    await expect(
      publishPrdIntegrationRequests(
        { prdId: PRD_ID },
        { inventory: async () => ({ items: [prd], diagnostics: [] }) },
      ),
    ).rejects.toThrow(/no target repositories/);
  });
});

describe('reconcilePrdDelivery', () => {
  const requests: PrdIntegrationRequestRecord[] = [
    {
      projectKey: 'github:acme/api',
      changeId: '301',
      url: 'https://github.com/acme/api/pull/301',
      sourceBranch: 'prd/27',
      targetBranch: 'main',
      state: 'open',
    },
    {
      projectKey: 'github:acme/web',
      changeId: '302',
      url: 'https://github.com/acme/web/pull/302',
      sourceBranch: 'prd/27',
      targetBranch: 'main',
      state: 'open',
    },
  ];

  it('keeps awaiting_merge and reports pendingProjects until all integration requests are merged', async () => {
    const lifecycle = makeLifecycleRecord({
      state: 'awaiting_merge',
      integrationRequests: requests,
    });
    const prd = makeAuthorizedPrd(upsertPrdLifecycleBlock(BASE_PRD_BODY, lifecycle));
    const apiSlice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001'] }, { state: 'integrated' });
    const webSlice = makeSlice('github:acme/web#29', prd.id, { frs: ['FR-002'] }, { state: 'integrated' });

    let savedDescription = prd.description ?? '';
    const transitionBacklog = vi.fn();
    const applyDescription = vi.fn(async (_id: string, description: string) => {
      savedDescription = description;
    });

    const result = await reconcilePrdDelivery(
      { prdId: PRD_ID },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        getChangeRequestState: async req => (req.projectKey === 'github:acme/api' ? 'merged' : 'open'),
        transitionBacklog,
        applyDescription,
        now: () => new Date('2026-12-10T14:00:00.000Z'),
      },
    );

    expect(result).toEqual({
      prdId: PRD_ID,
      delivered: false,
      state: 'awaiting_merge',
      transitionedSliceIds: [],
      pendingProjects: ['github:acme/web'],
    });
    expect(transitionBacklog).not.toHaveBeenCalled();
    expect(applyDescription).toHaveBeenCalledTimes(1);
    const persisted = parsePrdLifecycleRecord(savedDescription);
    expect(persisted?.state).toBe('awaiting_merge');
    expect(persisted?.integrationRequests.find(r => r.projectKey === 'github:acme/api')?.state).toBe('merged');
  });

  it('transitions PRD to delivered and batch-transitions only integrated slices to done when all requests are merged', async () => {
    const lifecycle = makeLifecycleRecord({
      state: 'awaiting_merge',
      waitReason: 'Awaiting integration merge',
      integrationRequests: requests,
    });
    const prd = makeAuthorizedPrd(upsertPrdLifecycleBlock(BASE_PRD_BODY, lifecycle));
    const integratedApi = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001'] }, { state: 'integrated' });
    const integratedWeb = makeSlice('github:acme/web#29', prd.id, { frs: ['FR-002'] }, { state: 'integrated' });
    const alreadyDone = makeSlice('github:acme/web#31', prd.id, { acs: ['AC-002'] }, { state: 'done' });

    let savedDescription = '';
    const transitioned: Array<{ id: string; state: BacklogState; reason?: string }> = [];
    const transitionBacklog = vi.fn(async (id: string, state: BacklogState, details?: { reason?: string }) => {
      transitioned.push({ id, state, reason: details?.reason });
    });

    const result = await reconcilePrdDelivery(
      { prdId: PRD_ID },
      {
        inventory: async () => ({ items: [prd, integratedApi, integratedWeb, alreadyDone], diagnostics: [] }),
        getChangeRequestState: async () => 'merged',
        transitionBacklog,
        applyDescription: async (_id, description) => {
          savedDescription = description;
        },
        now: () => new Date('2026-12-10T15:00:00.000Z'),
      },
    );

    expect(result).toEqual({
      prdId: PRD_ID,
      delivered: true,
      state: 'delivered',
      transitionedSliceIds: [integratedApi.id, integratedWeb.id],
      pendingProjects: [],
    });

    expect(transitionBacklog).toHaveBeenCalledTimes(2);
    expect(transitioned.map(entry => entry.id)).toEqual([integratedApi.id, integratedWeb.id]);
    expect(transitioned.every(entry => entry.state === 'done' && Boolean(entry.reason))).toBe(true);
    expect(transitioned.some(entry => entry.id === alreadyDone.id)).toBe(false);

    const persisted = parsePrdLifecycleRecord(savedDescription);
    expect(persisted).toEqual({
      version: 1,
      prdId: PRD_ID,
      state: 'delivered',
      e2eMode: 'local',
      e2eReworkCycle: 0,
      maxE2eReworkCycles: DEFAULT_MAX_E2E_REWORK_CYCLES,
      envRetryCount: 0,
      maxEnvRetries: DEFAULT_MAX_ENV_RETRIES,
      integrationRequests: requests.map(request => ({ ...request, state: 'merged' })),
      updatedAt: '2026-12-10T15:00:00.000Z',
    });
  });

  it('reads request states directly from record.integrationRequests when getChangeRequestState is omitted and supports backlog fallback', async () => {
    const mergedRequests = requests.map(request => ({ ...request, state: 'merged' as const }));
    const lifecycle = makeLifecycleRecord({
      state: 'awaiting_merge',
      integrationRequests: mergedRequests,
    });
    const prdBacklogItem: BacklogItem = {
      id: PRD_ID,
      issueNumber: 27,
      kind: 'prd',
      title: 'Stateful Convergence Workflow',
      description: upsertPrdLifecycleBlock(BASE_PRD_BODY, lifecycle),
      dependsOn: [],
      executionMode: 'hitl',
      tags: [],
      branchName: 'afk/27',
      providerRef: PRD_ID,
    };
    const sliceBacklogItem: BacklogItem = {
      id: 'github:acme/api#28',
      issueNumber: 28,
      parentId: PRD_ID,
      title: 'API slice',
      description: '## Traceability\n- Requirements: FR-001',
      dependsOn: [],
      state: 'integrated',
      executionMode: 'afk',
      tags: [],
      branchName: 'afk/28',
      providerRef: 'github:acme/api#28',
    };

    const transition = vi.fn(async () => undefined);
    const applyDescription = vi.fn(async () => undefined);

    const result = await reconcilePrdDelivery(
      { prdId: PRD_ID },
      {
        backlog: {
          list: async () => [prdBacklogItem, sliceBacklogItem],
          transition,
          applyDescription,
        },
      },
    );

    expect(result.delivered).toBe(true);
    expect(result.transitionedSliceIds).toEqual(['github:acme/api#28']);
    expect(transition).toHaveBeenCalledWith(
      'github:acme/api#28',
      'done',
      expect.objectContaining({ reason: expect.stringContaining(PRD_ID) }),
    );
    expect(applyDescription).toHaveBeenCalledTimes(1);
  });

  it('rejects reconciliation when no published integration requests exist', async () => {
    const prd = makeAuthorizedPrd();
    await expect(
      reconcilePrdDelivery(
        { prdId: PRD_ID },
        { inventory: async () => ({ items: [prd], diagnostics: [] }) },
      ),
    ).rejects.toThrow(/no published integration requests/);
  });

  it('re-exports PRD convergence workflows and lifecycle helpers from @afk/runtime/execution', () => {
    expect(executionExports.getPrdStatus).toBe(getPrdStatus);
    expect(executionExports.convergePrdBaseline).toBe(convergePrdBaseline);
    expect(executionExports.publishPrdIntegrationRequests).toBe(publishPrdIntegrationRequests);
    expect(executionExports.reconcilePrdDelivery).toBe(reconcilePrdDelivery);
    expect(executionExports.closePrdDelivery).toBe(closePrdDelivery);
    expect(executionExports.PRD_LIFECYCLE_STATES).toContain('delivered');
    expect(typeof executionExports.parsePrdLifecycleRecord).toBe('function');
    expect(typeof executionExports.evaluatePrdConvergence).toBe('function');
  });
});

describe('closePrdDelivery', () => {
  const requests: PrdIntegrationRequestRecord[] = [
    {
      projectKey: 'github:acme/api',
      changeId: '301',
      url: 'https://github.com/acme/api/pull/301',
      sourceBranch: 'prd/27',
      targetBranch: 'main',
      state: 'open',
    },
    {
      projectKey: 'github:acme/web',
      changeId: '302',
      url: 'https://github.com/acme/web/pull/302',
      sourceBranch: 'prd/27',
      targetBranch: 'main',
      state: 'open',
    },
  ];

  it('skips closing the PRD issue and triggering retro while integration requests are pending', async () => {
    const lifecycle = makeLifecycleRecord({
      state: 'awaiting_merge',
      integrationRequests: requests,
    });
    const prd = makeAuthorizedPrd(upsertPrdLifecycleBlock(BASE_PRD_BODY, lifecycle));
    const apiSlice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001'] }, { state: 'integrated' });
    const webSlice = makeSlice('github:acme/web#29', prd.id, { frs: ['FR-002'] }, { state: 'integrated' });

    const closePrdIssue = vi.fn(async () => undefined);
    const triggerRetro = vi.fn(async () => ({ triggered: true, summary: 'captured' }));
    const transitionBacklog = vi.fn(async () => undefined);
    const applyDescription = vi.fn(async () => undefined);

    const result = await closePrdDelivery(
      { prdId: PRD_ID, triggerRetro: true },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        getChangeRequestState: async req => (req.projectKey === 'github:acme/api' ? 'merged' : 'open'),
        transitionBacklog,
        applyDescription,
        closePrdIssue,
        triggerRetro,
      },
    );

    expect(result).toEqual({
      prdId: PRD_ID,
      delivered: false,
      closed: false,
      retroTriggered: false,
      state: 'awaiting_merge',
      transitionedSliceIds: [],
      pendingProjects: ['github:acme/web'],
    });
    expect(closePrdIssue).not.toHaveBeenCalled();
    expect(triggerRetro).not.toHaveBeenCalled();
    expect(transitionBacklog).not.toHaveBeenCalled();
  });

  it('closes the PRD issue and triggers retro hook once all integration requests are merged', async () => {
    const lifecycle = makeLifecycleRecord({
      state: 'awaiting_merge',
      integrationRequests: requests,
    });
    const prd = makeAuthorizedPrd(upsertPrdLifecycleBlock(BASE_PRD_BODY, lifecycle));
    const apiSlice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001'] }, { state: 'integrated' });
    const webSlice = makeSlice('github:acme/web#29', prd.id, { frs: ['FR-002'] }, { state: 'integrated' });

    const closePrdIssue = vi.fn(async () => undefined);
    const triggerRetro = vi.fn(async () => ({
      triggered: true,
      summary: 'Retrospective distilled 2 lessons',
    }));
    const transitionBacklog = vi.fn(async () => undefined);
    const applyDescription = vi.fn(async () => undefined);

    const result = await closePrdDelivery(
      { prdId: PRD_ID, triggerRetro: true },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        getChangeRequestState: async () => 'merged',
        transitionBacklog,
        applyDescription,
        closePrdIssue,
        triggerRetro,
        now: () => new Date('2026-12-10T16:00:00.000Z'),
      },
    );

    expect(result).toEqual({
      prdId: PRD_ID,
      delivered: true,
      closed: true,
      retroTriggered: true,
      state: 'delivered',
      transitionedSliceIds: [apiSlice.id, webSlice.id],
      pendingProjects: [],
      retroSummary: 'Retrospective distilled 2 lessons',
    });
    expect(closePrdIssue).toHaveBeenCalledTimes(1);
    expect(closePrdIssue).toHaveBeenCalledWith(PRD_ID, expect.stringContaining(apiSlice.id));
    expect(triggerRetro).toHaveBeenCalledTimes(1);
    expect(triggerRetro).toHaveBeenCalledWith({
      prdId: PRD_ID,
      transitionedSliceIds: [apiSlice.id, webSlice.id],
    });
  });

  it('returns closed=false and default retro guidance when closePrdIssue and triggerRetro hooks are omitted', async () => {
    const mergedRequests = requests.map(request => ({ ...request, state: 'merged' as const }));
    const lifecycle = makeLifecycleRecord({
      state: 'awaiting_merge',
      integrationRequests: mergedRequests,
    });
    const prd = makeAuthorizedPrd(upsertPrdLifecycleBlock(BASE_PRD_BODY, lifecycle));
    const apiSlice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001'] }, { state: 'integrated' });

    const result = await closePrdDelivery(
      { prdId: PRD_ID, triggerRetro: true },
      {
        inventory: async () => ({ items: [prd, apiSlice], diagnostics: [] }),
        transitionBacklog: vi.fn(async () => undefined),
        applyDescription: vi.fn(async () => undefined),
      },
    );

    expect(result).toEqual({
      prdId: PRD_ID,
      delivered: true,
      closed: false,
      retroTriggered: false,
      state: 'delivered',
      transitionedSliceIds: [apiSlice.id],
      pendingProjects: [],
      retroSummary: `No completed execution run found for PRD ${PRD_ID}`,
    });

    const withoutRetro = await closePrdDelivery(
      { prdId: PRD_ID },
      {
        inventory: async () => ({ items: [prd, apiSlice], diagnostics: [] }),
        transitionBacklog: vi.fn(async () => undefined),
        applyDescription: vi.fn(async () => undefined),
      },
    );

    expect(withoutRetro).toEqual({
      prdId: PRD_ID,
      delivered: true,
      closed: false,
      retroTriggered: false,
      state: 'delivered',
      transitionedSliceIds: [apiSlice.id],
      pendingProjects: [],
    });
    expect('retroSummary' in withoutRetro).toBe(false);
  });

  it('generates a retro report via the default trigger from the latest completed slice run', async () => {
    const root = await mkdtemp(join(tmpdir(), 'afk-prd-retro-ok-'));
    tempRoots.push(root);
    const eventRoot = join(root, 'events');
    const workspaceRoot = join(root, 'workspaces');

    const mergedRequests = requests.map(request => ({ ...request, state: 'merged' as const }));
    const lifecycle = makeLifecycleRecord({
      state: 'awaiting_merge',
      integrationRequests: mergedRequests,
    });
    const prd = makeAuthorizedPrd(upsertPrdLifecycleBlock(BASE_PRD_BODY, lifecycle));
    const apiSlice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001'] }, { state: 'integrated' });

    const sliceWorkspace = executionWorkspacePath(apiSlice.id, workspaceRoot);
    await mkdir(join(workspaceDataDirectory(sliceWorkspace), 'executions'), { recursive: true });
    await writeFile(join(workspaceDataDirectory(sliceWorkspace), 'executions', 'run-slice-28.jsonl'), '');

    const store = new JsonlEventStore({ root: eventRoot });
    await store.append([
      {
        id: 'evt-1',
        schemaVersion: 1,
        type: 'run.finished',
        occurredAt: '2026-12-10T15:00:00.000Z',
        context: {
          traceId: 'trace-28',
          runId: 'run-slice-28',
          workItemId: apiSlice.id,
          profileId: 'default',
          attempt: 1,
          actor: { kind: 'system', id: 'runner' },
        },
        correlationId: 'run-slice-28',
        data: { kind: 'run.finished', outcome: 'succeeded' },
      },
    ]);

    analysisMocks.executeAnalysis.mockResolvedValue({
      analysisRunId: 'retro-analysis-28',
      output: {
        type: 'goal_complete',
        report: { summary: 'Slice checkout retro summary', findings: [] },
      },
    });

    const result = await closePrdDelivery(
      { prdId: PRD_ID, triggerRetro: true },
      {
        inventory: async () => ({ items: [prd, apiSlice], diagnostics: [] }),
        transitionBacklog: vi.fn(async () => undefined),
        applyDescription: vi.fn(async () => undefined),
        retroEventStoreRoot: eventRoot,
        retroWorkspaceRoot: workspaceRoot,
      },
    );

    expect(result.delivered).toBe(true);
    expect(result.retroTriggered).toBe(true);
    expect(result.retroSummary).toContain('run-slice-28');
    expect(result.retroSummary).toContain('Slice checkout retro summary');
    expect(analysisMocks.executeAnalysis).toHaveBeenCalledTimes(1);
  });

  it('degrades gracefully with retroTriggered=false when default retro analysis fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'afk-prd-retro-fail-'));
    tempRoots.push(root);
    const eventRoot = join(root, 'events');
    const workspaceRoot = join(root, 'workspaces');

    const mergedRequests = requests.map(request => ({ ...request, state: 'merged' as const }));
    const lifecycle = makeLifecycleRecord({
      state: 'awaiting_merge',
      integrationRequests: mergedRequests,
    });
    const prd = makeAuthorizedPrd(upsertPrdLifecycleBlock(BASE_PRD_BODY, lifecycle));
    const apiSlice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001'] }, { state: 'integrated' });

    const sliceWorkspace = executionWorkspacePath(apiSlice.id, workspaceRoot);
    await mkdir(join(workspaceDataDirectory(sliceWorkspace), 'executions'), { recursive: true });
    await writeFile(join(workspaceDataDirectory(sliceWorkspace), 'executions', 'run-slice-28-fail.jsonl'), '');

    const store = new JsonlEventStore({ root: eventRoot });
    await store.append([
      {
        id: 'evt-1',
        schemaVersion: 1,
        type: 'run.finished',
        occurredAt: '2026-12-10T15:00:00.000Z',
        context: {
          traceId: 'trace-28-fail',
          runId: 'run-slice-28-fail',
          workItemId: apiSlice.id,
          profileId: 'default',
          attempt: 1,
          actor: { kind: 'system', id: 'runner' },
        },
        correlationId: 'run-slice-28-fail',
        data: { kind: 'run.finished', outcome: 'succeeded' },
      },
    ]);

    analysisMocks.executeAnalysis.mockRejectedValue(new Error('Claude CLI unavailable'));

    const result = await closePrdDelivery(
      { prdId: PRD_ID, triggerRetro: true },
      {
        inventory: async () => ({ items: [prd, apiSlice], diagnostics: [] }),
        transitionBacklog: vi.fn(async () => undefined),
        applyDescription: vi.fn(async () => undefined),
        retroEventStoreRoot: eventRoot,
        retroWorkspaceRoot: workspaceRoot,
      },
    );

    expect(result.delivered).toBe(true);
    expect(result.retroTriggered).toBe(false);
    expect(result.retroSummary).toContain('Retro analysis unavailable for run run-slice-28-fail');
    expect(result.retroSummary).toContain('Claude CLI unavailable');
  });
});
