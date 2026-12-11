import { createServer } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import type { BacklogItem } from '../../domain/backlog/index.js';
import {
  buildPrdAuthorizationRecord,
  parsePrdAuthorizationRecord,
  upsertPrdAuthorizationBlock,
} from '../../domain/backlog/prd-authorization.js';
import { computePrdBodyDigest } from '../../domain/backlog/prd-entry-contract.js';
import {
  buildE2eReworkSliceDraft,
  DEFAULT_MAX_ENV_RETRIES,
  DEFAULT_MAX_E2E_REWORK_CYCLES,
  parsePrdLifecycleRecord,
  upsertPrdLifecycleBlock,
  type PrdLifecycleRecord,
  type PrdLocalE2eConfig,
} from '../../domain/backlog/prd-lifecycle.js';
import { parseWorkItemId } from '../../domain/work-item/identity.js';
import type { GlobalWorkItem } from '../../domain/work-item/types.js';
import * as executionExports from '../../execution.js';
import { runPrdLocalE2e } from './prd-local-e2e.js';

const PRD_ID = 'github:acme/prd#27';
const BASE_PRD_BODY = [
  '# PRD: Local E2E Convergence',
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
    title: 'Local E2E Convergence',
    description: upsertPrdAuthorizationBlock(description, auth),
    ...overrides,
  });
}

function makeLifecycleRecord(overrides: Partial<PrdLifecycleRecord> = {}): PrdLifecycleRecord {
  return {
    version: 1,
    prdId: PRD_ID,
    state: 'verifying_local',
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

const baseConfig: PrdLocalE2eConfig = {
  isolate: true,
  startCommand: ['pnpm', 'start:test'],
  healthUrl: 'http://127.0.0.1:4000/health',
  healthTimeoutMs: 5000,
  verificationCommands: [
    ['pnpm', 'test:e2e:api'],
    ['pnpm', 'test:e2e:web'],
  ],
  env: [{ key: 'NODE_ENV', value: 'test' }],
};

async function reserveEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate ephemeral port')));
        return;
      }
      const port = address.port;
      server.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

describe('runPrdLocalE2e', () => {
  it('advances PRD to awaiting_merge on passing local E2E, stops service, tears down isolate, and clears stale error fields', async () => {
    const priorLifecycle = makeLifecycleRecord({
      state: 'verifying_local',
      e2eReworkCycle: 1,
      waitReason: 'Prior rework cycle',
      lastError: 'Previous check timed out',
    });
    const prd = makeAuthorizedPrd(upsertPrdLifecycleBlock(BASE_PRD_BODY, priorLifecycle));
    const originalDigest = computePrdBodyDigest(prd.description ?? '');
    const apiSlice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001'], acs: ['AC-001'] }, { state: 'integrated' });
    const webSlice = makeSlice('github:acme/web#29', prd.id, { frs: ['FR-002'], acs: ['AC-002'] }, { state: 'done' });

    const callOrder: string[] = [];
    const isolate = {
      up: vi.fn(async (worktreePath: string) => {
        callOrder.push(`isolate.up:${worktreePath}`);
      }),
      down: vi.fn(async (worktreePath: string) => {
        callOrder.push(`isolate.down:${worktreePath}`);
      }),
    };
    const stopService = vi.fn(async () => {
      callOrder.push('service.stop');
    });
    const startService = vi.fn(async () => {
      callOrder.push('service.start');
      return { stop: stopService };
    });
    const runVerification = vi.fn(async ({ command }: { command: string[] }) => {
      callOrder.push(`verify:${command.join(' ')}`);
      return { command, passed: true, exitCode: 0, output: 'ok' };
    });

    let savedDescription = '';
    const applyDescription = vi.fn(async (_id: string, description: string) => {
      savedDescription = description;
    });

    const result = await runPrdLocalE2e(
      {
        prdId: PRD_ID,
        config: baseConfig,
        worktreePath: '/tmp/worktree-27',
      },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        applyDescription,
        isolate,
        startService,
        runVerification,
        now: () => new Date('2026-12-11T08:30:00.000Z'),
      },
    );

    expect(result).toEqual({
      prdId: PRD_ID,
      passed: true,
      state: 'awaiting_merge',
      e2eReworkCycle: 1,
      checks: [
        { command: ['pnpm', 'test:e2e:api'], passed: true, exitCode: 0, output: 'ok' },
        { command: ['pnpm', 'test:e2e:web'], passed: true, exitCode: 0, output: 'ok' },
      ],
      reworkSliceIds: [],
      cleanedUp: true,
      reportSummary: expect.stringContaining('awaiting_merge'),
    });

    expect(callOrder).toEqual([
      'isolate.up:/tmp/worktree-27',
      'service.start',
      'verify:pnpm test:e2e:api',
      'verify:pnpm test:e2e:web',
      'service.stop',
      'isolate.down:/tmp/worktree-27',
    ]);

    expect(applyDescription).toHaveBeenCalledTimes(1);
    const persisted = parsePrdLifecycleRecord(savedDescription);
    expect(persisted).toEqual({
      version: 1,
      prdId: PRD_ID,
      state: 'awaiting_merge',
      e2eMode: 'local',
      e2eReworkCycle: 1,
      maxE2eReworkCycles: DEFAULT_MAX_E2E_REWORK_CYCLES,
      envRetryCount: 0,
      maxEnvRetries: DEFAULT_MAX_ENV_RETRIES,
      integrationRequests: [],
      updatedAt: '2026-12-11T08:30:00.000Z',
    });
    expect(persisted?.waitReason).toBeUndefined();
    expect(persisted?.lastError).toBeUndefined();
    expect(parsePrdAuthorizationRecord(savedDescription)?.status).toBe('authorized');
    expect(computePrdBodyDigest(savedDescription)).toBe(originalDigest);
  });

  it('marks PRD blocked with environment failureClass on service startup failure without creating rework slice or incrementing cycle', async () => {
    const priorLifecycle = makeLifecycleRecord({ state: 'verifying_local', e2eReworkCycle: 1 });
    const prd = makeAuthorizedPrd(upsertPrdLifecycleBlock(BASE_PRD_BODY, priorLifecycle));
    const slice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001', 'FR-002'] }, { state: 'integrated' });

    const isolate = {
      up: vi.fn(async () => undefined),
      down: vi.fn(async () => undefined),
    };
    const startService = vi.fn(async () => {
      throw new Error('Health check timed out at http://127.0.0.1:4000/health');
    });
    const runVerification = vi.fn();
    const createReworkSlice = vi.fn();

    let savedDescription = '';
    const result = await runPrdLocalE2e(
      {
        prdId: PRD_ID,
        config: baseConfig,
        worktreePath: '/tmp/worktree-27',
      },
      {
        inventory: async () => ({ items: [prd, slice], diagnostics: [] }),
        applyDescription: async (_id, description) => {
          savedDescription = description;
        },
        createReworkSlice,
        isolate,
        startService,
        runVerification,
        now: () => new Date('2026-12-11T08:35:00.000Z'),
      },
    );

    expect(result).toEqual({
      prdId: PRD_ID,
      passed: false,
      state: 'blocked',
      failureClass: 'environment',
      e2eReworkCycle: 1,
      checks: [],
      reworkSliceIds: [],
      cleanedUp: true,
      reportSummary: expect.stringContaining('Health check timed out'),
    });

    expect(runVerification).not.toHaveBeenCalled();
    expect(createReworkSlice).not.toHaveBeenCalled();
    expect(isolate.up).toHaveBeenCalledWith('/tmp/worktree-27');
    expect(isolate.down).toHaveBeenCalledWith('/tmp/worktree-27');

    const persisted = parsePrdLifecycleRecord(savedDescription);
    expect(persisted?.state).toBe('blocked');
    expect(persisted?.e2eReworkCycle).toBe(1);
    expect(persisted?.waitReason).toBe('local_e2e_environment_failure');
    expect(persisted?.lastError).toContain('Health check timed out');
  });

  it('marks PRD blocked with environment failureClass if isolate.up throws and still attempts isolate.down', async () => {
    const prd = makeAuthorizedPrd();
    const slice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001', 'FR-002'] }, { state: 'integrated' });

    const isolate = {
      up: vi.fn(async () => {
        throw new Error('docker compose up failed');
      }),
      down: vi.fn(async () => undefined),
    };
    const startService = vi.fn();

    let savedDescription = '';
    const result = await runPrdLocalE2e(
      { prdId: PRD_ID, config: baseConfig, worktreePath: '/tmp/worktree-27' },
      {
        inventory: async () => ({ items: [prd, slice], diagnostics: [] }),
        applyDescription: async (_id, description) => {
          savedDescription = description;
        },
        isolate,
        startService,
      },
    );

    expect(result.passed).toBe(false);
    expect(result.state).toBe('blocked');
    expect(result.failureClass).toBe('environment');
    expect(result.e2eReworkCycle).toBe(0);
    expect(result.cleanedUp).toBe(true);
    expect(startService).not.toHaveBeenCalled();
    expect(isolate.down).toHaveBeenCalledWith('/tmp/worktree-27');
    expect(parsePrdLifecycleRecord(savedDescription)?.waitReason).toBe('local_e2e_environment_failure');
  });

  it('creates a rework slice, increments e2eReworkCycle, returns PRD to executing, and cleans up on work failure within budget', async () => {
    const prd = makeAuthorizedPrd();
    const apiSlice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001', 'FR-002'] }, { state: 'integrated' });

    const isolate = {
      up: vi.fn(async () => undefined),
      down: vi.fn(async () => undefined),
    };
    const stopService = vi.fn(async () => undefined);
    const startService = vi.fn(async () => ({ stop: stopService }));
    const runVerification = vi
      .fn()
      .mockResolvedValueOnce({
        command: ['pnpm', 'test:e2e:api'],
        passed: true,
        exitCode: 0,
        output: 'api ok',
      })
      .mockResolvedValueOnce({
        command: ['pnpm', 'test:e2e:web'],
        passed: false,
        exitCode: 1,
        output: 'AssertionError: expected 201 to equal 500',
        error: 'Verification command exited with code 1',
      });

    const createReworkSlice = vi.fn(async () => ({ id: 'github:acme/api#99' }));
    let savedDescription = '';

    const result = await runPrdLocalE2e(
      {
        prdId: PRD_ID,
        config: baseConfig,
        worktreePath: '/tmp/worktree-27',
      },
      {
        inventory: async () => ({ items: [prd, apiSlice], diagnostics: [] }),
        applyDescription: async (_id, description) => {
          savedDescription = description;
        },
        createReworkSlice,
        isolate,
        startService,
        runVerification,
        now: () => new Date('2026-12-11T08:40:00.000Z'),
      },
    );

    expect(result).toEqual({
      prdId: PRD_ID,
      passed: false,
      state: 'executing',
      failureClass: 'work',
      e2eReworkCycle: 1,
      checks: [
        { command: ['pnpm', 'test:e2e:api'], passed: true, exitCode: 0, output: 'api ok' },
        {
          command: ['pnpm', 'test:e2e:web'],
          passed: false,
          exitCode: 1,
          output: 'AssertionError: expected 201 to equal 500',
          error: 'Verification command exited with code 1',
        },
      ],
      reworkSliceIds: ['github:acme/api#99'],
      cleanedUp: true,
      reportSummary: expect.stringContaining('rework cycle 1/3'),
    });

    expect(createReworkSlice).toHaveBeenCalledTimes(1);
    expect(createReworkSlice).toHaveBeenCalledWith(
      expect.objectContaining({
        prdId: PRD_ID,
        mode: 'local',
        cycle: 1,
        projectKey: 'github:acme/api',
        parentId: PRD_ID,
        executionMode: 'afk',
        failedChecks: [
          {
            name: 'pnpm test:e2e:web',
            message: 'Verification command exited with code 1',
            evidence: 'AssertionError: expected 201 to equal 500',
          },
        ],
      }),
    );
    expect(createReworkSlice.mock.calls[0][0].description).toContain('## E2E Failure Evidence');
    expect(createReworkSlice.mock.calls[0][0].description).toContain('-- test --');

    expect(stopService).toHaveBeenCalledTimes(1);
    expect(isolate.down).toHaveBeenCalledWith('/tmp/worktree-27');

    const persisted = parsePrdLifecycleRecord(savedDescription);
    expect(persisted?.state).toBe('executing');
    expect(persisted?.e2eReworkCycle).toBe(1);
    expect(persisted?.lastError).toContain('pnpm test:e2e:web');
  });

  it('supports backlog.create fallback and createReworkSlice=false option on work failure', async () => {
    const prdBacklogItem: BacklogItem = {
      id: PRD_ID,
      issueNumber: 27,
      kind: 'prd',
      title: 'Local E2E Convergence',
      description: BASE_PRD_BODY,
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
      description: '## Traceability\n- Requirements: FR-001, FR-002',
      dependsOn: [],
      state: 'integrated',
      executionMode: 'afk',
      tags: [],
      branchName: 'afk/28',
      providerRef: 'github:acme/api#28',
    };

    const backlogCreate = vi.fn(async input => ({
      ...sliceBacklogItem,
      id: 'github:acme/api#105',
      issueNumber: 105,
      title: input.title,
      description: input.description,
    }));
    const backlogApplyDescription = vi.fn(async () => undefined);

    const createdViaBacklog = await runPrdLocalE2e(
      {
        prdId: PRD_ID,
        config: { ...baseConfig, isolate: false },
      },
      {
        backlog: {
          list: async () => [prdBacklogItem, sliceBacklogItem],
          create: backlogCreate,
          applyDescription: backlogApplyDescription,
        },
        startService: async () => ({ stop: async () => undefined }),
        runVerification: async ({ command }) => ({ command, passed: false, exitCode: 1 }),
      },
    );

    expect(createdViaBacklog.reworkSliceIds).toEqual(['github:acme/api#105']);
    expect(backlogCreate).toHaveBeenCalledTimes(1);
    expect(backlogApplyDescription).toHaveBeenCalledTimes(1);

    const skippedSlice = await runPrdLocalE2e(
      {
        prdId: PRD_ID,
        config: { ...baseConfig, isolate: false },
        createReworkSlice: false,
      },
      {
        backlog: {
          list: async () => [prdBacklogItem, sliceBacklogItem],
          create: backlogCreate,
          applyDescription: backlogApplyDescription,
        },
        startService: async () => ({ stop: async () => undefined }),
        runVerification: async ({ command }) => ({ command, passed: false, exitCode: 1 }),
      },
    );

    expect(skippedSlice.reworkSliceIds).toEqual([]);
    expect(skippedSlice.e2eReworkCycle).toBe(1);
    expect(backlogCreate).toHaveBeenCalledTimes(1);
  });

  it('blocks PRD with e2e_rework_budget_exhausted and creates no rework slice when e2eReworkCycle >= maxE2eReworkCycles', async () => {
    const exhaustedRecord = makeLifecycleRecord({
      state: 'verifying_local',
      e2eReworkCycle: 3,
      maxE2eReworkCycles: 3,
    });
    const prd = makeAuthorizedPrd(upsertPrdLifecycleBlock(BASE_PRD_BODY, exhaustedRecord));
    const apiSlice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001'] }, { state: 'integrated' });
    const webSlice = makeSlice('github:acme/web#29', prd.id, { frs: ['FR-002'] }, { state: 'done' });

    const stopService = vi.fn(async () => undefined);
    const isolate = {
      up: vi.fn(async () => undefined),
      down: vi.fn(async () => undefined),
    };
    const createReworkSlice = vi.fn();
    let savedDescription = '';

    const result = await runPrdLocalE2e(
      {
        prdId: PRD_ID,
        config: baseConfig,
        worktreePath: '/tmp/worktree-27',
      },
      {
        inventory: async () => ({ items: [prd, apiSlice, webSlice], diagnostics: [] }),
        applyDescription: async (_id, description) => {
          savedDescription = description;
        },
        createReworkSlice,
        isolate,
        startService: async () => ({ stop: stopService }),
        runVerification: async ({ command }) => ({
          command,
          passed: false,
          exitCode: 1,
          error: 'Still failing',
        }),
        now: () => new Date('2026-12-11T08:45:00.000Z'),
      },
    );

    expect(result).toEqual({
      prdId: PRD_ID,
      passed: false,
      state: 'blocked',
      failureClass: 'work',
      e2eReworkCycle: 3,
      checks: [
        { command: ['pnpm', 'test:e2e:api'], passed: false, exitCode: 1, error: 'Still failing' },
        { command: ['pnpm', 'test:e2e:web'], passed: false, exitCode: 1, error: 'Still failing' },
      ],
      reworkSliceIds: [],
      cleanedUp: true,
      reportSummary: expect.stringContaining('exhausted its E2E rework budget'),
    });

    expect(createReworkSlice).not.toHaveBeenCalled();
    expect(stopService).toHaveBeenCalledTimes(1);
    expect(isolate.down).toHaveBeenCalledWith('/tmp/worktree-27');

    const persisted = parsePrdLifecycleRecord(savedDescription);
    expect(persisted?.state).toBe('blocked');
    expect(persisted?.e2eReworkCycle).toBe(3);
    expect(persisted?.waitReason).toBe('e2e_rework_budget_exhausted');
    expect(persisted?.lastError).toContain('3/3');
  });

  it('rejects precondition failures (pending slices, uncovered FRs, e2eMode=staging, invalid commands) before starting services', async () => {
    const startService = vi.fn();
    const isolate = { up: vi.fn(), down: vi.fn() };

    // Pending slice precondition failure
    const localPrd = makeAuthorizedPrd();
    const pendingSlice = makeSlice('github:acme/api#28', localPrd.id, { frs: ['FR-001', 'FR-002'] }, { state: 'in_progress' });
    await expect(
      runPrdLocalE2e(
        { prdId: PRD_ID, config: baseConfig },
        {
          inventory: async () => ({ items: [localPrd, pendingSlice], diagnostics: [] }),
          isolate,
          startService,
        },
      ),
    ).rejects.toThrow(/not ready for local E2E/);

    // Staging E2E mode declared in PRD body
    const stagingPrd = makeAuthorizedPrd(BASE_PRD_BODY.replace('E2E Mode: local', 'E2E Mode: staging'));
    const doneSlice = makeSlice('github:acme/api#28', stagingPrd.id, { frs: ['FR-001', 'FR-002'] }, { state: 'integrated' });
    await expect(
      runPrdLocalE2e(
        { prdId: PRD_ID, config: baseConfig },
        {
          inventory: async () => ({ items: [stagingPrd, doneSlice], diagnostics: [] }),
          isolate,
          startService,
        },
      ),
    ).rejects.toThrow(/'staging'/);

    // Staging E2E mode persisted in lifecycle record when body omits mode
    const noModePrd = makeAuthorizedPrd(
      upsertPrdLifecycleBlock(
        BASE_PRD_BODY.replace('E2E Mode: local', ''),
        makeLifecycleRecord({ e2eMode: 'staging' }),
      ),
    );
    await expect(
      runPrdLocalE2e(
        { prdId: PRD_ID, config: baseConfig },
        {
          inventory: async () => ({ items: [noModePrd, doneSlice], diagnostics: [] }),
          isolate,
          startService,
        },
      ),
    ).rejects.toThrow(/'staging'/);

    // Invalid config commands
    await expect(
      runPrdLocalE2e(
        { prdId: PRD_ID, config: { ...baseConfig, startCommand: [] } },
        {
          inventory: async () => ({ items: [localPrd, doneSlice], diagnostics: [] }),
          isolate,
          startService,
        },
      ),
    ).rejects.toThrow(/startCommand/);

    await expect(
      runPrdLocalE2e(
        { prdId: PRD_ID, config: { ...baseConfig, verificationCommands: [] } },
        {
          inventory: async () => ({ items: [localPrd, doneSlice], diagnostics: [] }),
          isolate,
          startService,
        },
      ),
    ).rejects.toThrow(/verificationCommand/);

    expect(isolate.up).not.toHaveBeenCalled();
    expect(startService).not.toHaveBeenCalled();
  });

  it('reports cleanedUp=false if service stop or isolate.down throws without masking outcome', async () => {
    const prd = makeAuthorizedPrd();
    const slice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001', 'FR-002'] }, { state: 'integrated' });

    const result = await runPrdLocalE2e(
      { prdId: PRD_ID, config: baseConfig, worktreePath: '/tmp/worktree-27' },
      {
        inventory: async () => ({ items: [prd, slice], diagnostics: [] }),
        applyDescription: async () => undefined,
        isolate: {
          up: async () => undefined,
          down: async () => {
            throw new Error('docker down failed');
          },
        },
        startService: async () => ({
          stop: async () => {
            throw new Error('process stop failed');
          },
        }),
        runVerification: async ({ command }) => ({ command, passed: true, exitCode: 0 }),
      },
    );

    expect(result.passed).toBe(true);
    expect(result.state).toBe('awaiting_merge');
    expect(result.cleanedUp).toBe(false);
    expect(result.reportSummary).toContain('service stop failed');
    expect(result.reportSummary).toContain('isolate down failed');
  });

  it('runs default Node service spawner with health polling and default verification command runner', async () => {
    const prd = makeAuthorizedPrd();
    const slice = makeSlice('github:acme/api#28', prd.id, { frs: ['FR-001', 'FR-002'] }, { state: 'integrated' });
    const port = await reserveEphemeralPort();

    const serverScript = [
      "const http = require('node:http');",
      'let ready = false;',
      'setTimeout(() => { ready = true; }, 120);',
      'const server = http.createServer((req, res) => {',
      "  if (req.url === '/health') {",
      '    res.statusCode = ready ? 200 : 503;',
      "    res.end(ready ? 'ok' : 'booting');",
      '    return;',
      '  }',
      '  res.statusCode = 404;',
      '  res.end();',
      '});',
      `server.listen(${port}, '127.0.0.1');`,
      "process.on('SIGTERM', () => server.close(() => process.exit(0)));",
    ].join(' ');

    const passingResult = await runPrdLocalE2e(
      {
        prdId: PRD_ID,
        config: {
          isolate: false,
          startCommand: [process.execPath, '-e', serverScript],
          healthUrl: `http://127.0.0.1:${port}/health`,
          healthTimeoutMs: 4000,
          verificationCommands: [
            [
              process.execPath,
              '-e',
              `fetch('http://127.0.0.1:${port}/health').then(async r => { console.log(await r.text()); process.exit(r.ok ? 0 : 1); })`,
            ],
          ],
        },
        worktreePath: process.cwd(),
      },
      {
        inventory: async () => ({ items: [prd, slice], diagnostics: [] }),
        applyDescription: async () => undefined,
      },
    );

    expect(passingResult.passed).toBe(true);
    expect(passingResult.state).toBe('awaiting_merge');
    expect(passingResult.cleanedUp).toBe(true);
    expect(passingResult.checks).toEqual([
      {
        command: expect.any(Array),
        passed: true,
        exitCode: 0,
        output: 'ok',
      },
    ]);

    const failingPort = await reserveEphemeralPort();
    const failingEnvResult = await runPrdLocalE2e(
      {
        prdId: PRD_ID,
        config: {
          isolate: false,
          startCommand: [process.execPath, '-e', 'console.error("startup crashed"); process.exit(2);'],
          healthUrl: `http://127.0.0.1:${failingPort}/health`,
          healthTimeoutMs: 1000,
          verificationCommands: [[process.execPath, '-e', 'process.exit(0)']],
        },
        worktreePath: process.cwd(),
      },
      {
        inventory: async () => ({ items: [prd, slice], diagnostics: [] }),
        applyDescription: async () => undefined,
      },
    );

    expect(failingEnvResult.passed).toBe(false);
    expect(failingEnvResult.state).toBe('blocked');
    expect(failingEnvResult.failureClass).toBe('environment');
    expect(failingEnvResult.reportSummary).toContain('startup crashed');
    expect(failingEnvResult.cleanedUp).toBe(true);
  });

  it('re-exports runPrdLocalE2e and buildE2eReworkSliceDraft from @afk/runtime/execution', () => {
    expect(executionExports.runPrdLocalE2e).toBe(runPrdLocalE2e);
    expect(executionExports.buildE2eReworkSliceDraft).toBe(buildE2eReworkSliceDraft);
  });
});
