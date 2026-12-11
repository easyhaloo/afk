import { describe, expect, it } from 'vitest';
import { parseThreeFieldAC } from '../tracker/ac.js';
import { parseWorkItemId } from '../work-item/identity.js';
import type { GlobalWorkItem } from '../work-item/types.js';
import { buildPrdAuthorizationRecord, parsePrdAuthorizationRecord, upsertPrdAuthorizationBlock } from './prd-authorization.js';
import { computePrdBodyDigest, evaluatePrdEntryContract } from './prd-entry-contract.js';
import { buildE2eReworkSliceDraft } from './prd-lifecycle.js';
import {
  buildBaselineConflictSliceDraft,
  DEFAULT_MAX_ENV_RETRIES,
  DEFAULT_MAX_E2E_REWORK_CYCLES,
  evaluateE2eReworkBudget,
  evaluatePrdConvergence,
  parsePrdLifecycleRecord,
  PRD_LIFECYCLE_STATES,
  upsertPrdLifecycleBlock,
  type PrdLifecycleRecord,
} from './index.js';

function makeWorkItem(
  rawId: string,
  overrides: Partial<GlobalWorkItem> = {},
): GlobalWorkItem {
  const parsed = parseWorkItemId(rawId);
  return {
    id: parsed.id,
    issueNumber: parsed.issueNumber,
    project: {
      platform: parsed.platform,
      projectKey: parsed.projectKey,
      name: parsed.projectKey,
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

const basePrdBody = [
  '# PRD: Multi-Repo Checkout Convergence',
  '',
  '## Functional Requirements',
  '| ID | Requirement | Acceptance Criteria |',
  '|---|---|---|',
  '| FR-001 | Create checkout order in API | AC-001: POST /orders returns 201 |',
  '| FR-002 | Render checkout summary in Web | AC-002: Summary page shows order total |',
].join('\n');

function makeSlice(
  rawId: string,
  prdId: GlobalWorkItem['id'],
  traces: { frs?: string[]; acs?: string[] },
  overrides: Partial<GlobalWorkItem> = {},
): GlobalWorkItem {
  const traceLines = [
    traces.frs?.length ? `- Requirements: ${traces.frs.join(', ')}` : '',
    traces.acs?.length ? `- Acceptance Criteria: ${traces.acs.join(', ')}` : '',
  ].filter(Boolean);

  return makeWorkItem(rawId, {
    parentId: prdId,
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

function makeLifecycleRecord(overrides: Partial<PrdLifecycleRecord> = {}): PrdLifecycleRecord {
  return {
    version: 1,
    prdId: 'github:acme/prd#10',
    state: 'executing',
    e2eMode: 'local',
    e2eReworkCycle: 0,
    maxE2eReworkCycles: DEFAULT_MAX_E2E_REWORK_CYCLES,
    envRetryCount: 0,
    maxEnvRetries: DEFAULT_MAX_ENV_RETRIES,
    integrationRequests: [],
    updatedAt: '2026-12-10T12:00:00.000Z',
    ...overrides,
  };
}

describe('prd-lifecycle state constants and persistence', () => {
  it('exports expected lifecycle states and default budgets', () => {
    expect(PRD_LIFECYCLE_STATES).toEqual([
      'approved',
      'decomposed',
      'executing',
      'verifying_local',
      'awaiting_staging',
      'staging',
      'awaiting_merge',
      'delivered',
      'blocked',
    ]);
    expect(DEFAULT_MAX_E2E_REWORK_CYCLES).toBe(3);
    expect(DEFAULT_MAX_ENV_RETRIES).toBe(2);
  });

  it('upserts and parses lifecycle blocks without altering PRD content, authorization, or fenced code samples', () => {
    const auth = buildPrdAuthorizationRecord({
      prdId: 'github:acme/prd#10',
      description: basePrdBody,
      now: new Date('2026-12-10T10:00:00.000Z'),
    });
    const prdWithSample = [
      upsertPrdAuthorizationBlock(basePrdBody, auth),
      '',
      '```markdown',
      '<!-- afk:prd-lifecycle {"version":1,"prdId":"github:acme/prd#999","state":"delivered","e2eReworkCycle":0,"maxE2eReworkCycles":3,"envRetryCount":0,"maxEnvRetries":2,"integrationRequests":[],"updatedAt":"2026-01-01T00:00:00.000Z"} -->',
      '```',
    ].join('\n');

    const baselineDigest = computePrdBodyDigest(prdWithSample);
    const initial = makeLifecycleRecord({
      state: 'executing',
      waitReason: 'Waiting on prd/10 --> main sync',
    });

    const appended = upsertPrdLifecycleBlock(prdWithSample, initial);
    expect(appended).toContain(basePrdBody);
    expect(parsePrdLifecycleRecord(appended)).toEqual(initial);
    expect(parsePrdAuthorizationRecord(appended)).toEqual(auth);
    expect(computePrdBodyDigest(appended)).toBe(baselineDigest);

    const updatedRecord = makeLifecycleRecord({
      state: 'awaiting_merge',
      e2eMode: 'staging',
      e2eReworkCycle: 1,
      envRetryCount: 1,
      lastError: 'Transient failure --> recovered',
      integrationRequests: [
        {
          projectKey: 'acme/api',
          changeId: '101',
          url: 'https://github.com/acme/api/pull/101',
          sourceBranch: 'prd/10',
          targetBranch: 'main',
          state: 'open',
        },
      ],
      updatedAt: '2026-12-10T13:00:00.000Z',
    });

    const replaced = upsertPrdLifecycleBlock(appended, updatedRecord);
    expect(replaced).toContain('"prdId":"github:acme/prd#999"');
    expect(parsePrdLifecycleRecord(replaced)).toEqual(updatedRecord);
    expect(parsePrdAuthorizationRecord(replaced)).toEqual(auth);
    expect(computePrdBodyDigest(replaced)).toBe(baselineDigest);
  });

  it('handles empty descriptions and deduplicates multiple external lifecycle markers on upsert', () => {
    const record = makeLifecycleRecord({ state: 'approved' });
    const fromEmpty = upsertPrdLifecycleBlock('   \n', record);
    expect(parsePrdLifecycleRecord(fromEmpty)).toEqual(record);

    const duplicated = `${fromEmpty}\n<!-- afk:prd-lifecycle {"invalid":true} -->\n`;
    expect(parsePrdLifecycleRecord(duplicated)).toBeUndefined();

    const repaired = upsertPrdLifecycleBlock(duplicated, record);
    expect(parsePrdLifecycleRecord(repaired)).toEqual(record);
  });

  it('fails closed on missing, code-fenced, malformed, duplicate, or invalid lifecycle blocks', () => {
    expect(parsePrdLifecycleRecord(basePrdBody)).toBeUndefined();
    expect(
      parsePrdLifecycleRecord(
        '```md\n<!-- afk:prd-lifecycle {"version":1,"prdId":"a#1","state":"approved","e2eReworkCycle":0,"maxE2eReworkCycles":3,"envRetryCount":0,"maxEnvRetries":2,"integrationRequests":[],"updatedAt":"2026-12-10T00:00:00Z"} -->\n```',
      ),
    ).toBeUndefined();
    expect(parsePrdLifecycleRecord('<!-- afk:prd-lifecycle   -->')).toBeUndefined();
    expect(parsePrdLifecycleRecord('<!-- afk:prd-lifecycle {bad-json} -->')).toBeUndefined();
    expect(parsePrdLifecycleRecord('<!-- afk:prd-lifecycle [] -->')).toBeUndefined();

    const valid = makeLifecycleRecord();
    const cases: Array<string> = [
      JSON.stringify({ ...valid, version: 2 }),
      JSON.stringify({ ...valid, prdId: '  ' }),
      JSON.stringify({ ...valid, state: 'unknown_state' }),
      JSON.stringify({ ...valid, e2eMode: 'prod' }),
      JSON.stringify({ ...valid, e2eReworkCycle: -1 }),
      JSON.stringify({ ...valid, maxE2eReworkCycles: 1.5 }),
      JSON.stringify({ ...valid, envRetryCount: '0' }),
      JSON.stringify({ ...valid, maxEnvRetries: -2 }),
      JSON.stringify({ ...valid, waitReason: 123 }),
      JSON.stringify({ ...valid, lastError: false }),
      JSON.stringify({ ...valid, updatedAt: '' }),
      JSON.stringify({ ...valid, integrationRequests: 'none' }),
      JSON.stringify({
        ...valid,
        integrationRequests: [
          {
            projectKey: 'acme/api',
            changeId: '10',
            sourceBranch: 'prd/10',
            targetBranch: 'main',
            state: 'pending',
          },
        ],
      }),
      JSON.stringify({
        ...valid,
        integrationRequests: [
          {
            projectKey: '',
            changeId: '10',
            sourceBranch: 'prd/10',
            targetBranch: 'main',
            state: 'open',
          },
        ],
      }),
    ];

    for (const payload of cases) {
      expect(parsePrdLifecycleRecord(`<!-- afk:prd-lifecycle ${payload} -->`)).toBeUndefined();
    }
  });
});

describe('evaluatePrdConvergence', () => {
  it('converges to verifying_local when all slices are integrated/done, FRs covered, and e2eMode=local', () => {
    const prd = makeWorkItem('github:acme/prd#10', {
      kind: 'prd',
      description: `${basePrdBody}\n\nE2E Mode: local`,
    });
    const sliceApi = makeSlice('github:acme/api#11', prd.id, { frs: ['FR-001'], acs: ['AC-001'] }, {
      state: 'integrated',
    });
    const sliceWeb = makeSlice('github:acme/web#12', prd.id, { frs: ['FR-002'], acs: ['AC-002'] }, {
      state: 'done',
    });

    const evaluation = evaluatePrdConvergence({
      prd,
      slices: [prd, sliceWeb, sliceApi],
    });

    expect(evaluation).toEqual({
      readyToConverge: true,
      nextState: 'verifying_local',
      e2eMode: 'local',
      pendingSliceIds: [],
      uncoveredFrIds: [],
      danglingTraceIds: [],
      coverageMatrix: [
        {
          requirementId: 'FR-001',
          sliceIds: [sliceApi.id],
          completedSliceIds: [sliceApi.id],
          covered: true,
          allIntegratedOrDone: true,
        },
        {
          requirementId: 'FR-002',
          sliceIds: [sliceWeb.id],
          completedSliceIds: [sliceWeb.id],
          covered: true,
          allIntegratedOrDone: true,
        },
        {
          requirementId: 'AC-001',
          sliceIds: [sliceApi.id],
          completedSliceIds: [sliceApi.id],
          covered: true,
          allIntegratedOrDone: true,
        },
        {
          requirementId: 'AC-002',
          sliceIds: [sliceWeb.id],
          completedSliceIds: [sliceWeb.id],
          covered: true,
          allIntegratedOrDone: true,
        },
      ],
      targetProjects: ['github:acme/api', 'github:acme/web'],
    });
  });

  it('converges to awaiting_staging when e2eConfig specifies staging', () => {
    const prd = makeWorkItem('github:acme/prd#10', {
      kind: 'prd',
      description: basePrdBody,
    });
    const slice1 = makeSlice('github:acme/api#11', prd.id, { frs: ['FR-001', 'FR-002'] }, {
      state: 'integrated',
    });

    const evaluation = evaluatePrdConvergence({
      prd,
      slices: [slice1],
      e2eConfig: { mode: 'staging', stagingConfigured: true },
    });

    expect(evaluation.readyToConverge).toBe(true);
    expect(evaluation.nextState).toBe('awaiting_staging');
    expect(evaluation.e2eMode).toBe('staging');
    expect(evaluation.targetProjects).toEqual(['github:acme/api']);
  });

  it('blocks convergence when any executable slice is neither integrated nor done', () => {
    const prd = makeWorkItem('github:acme/prd#10', {
      kind: 'prd',
      description: `${basePrdBody}\n\nE2E Mode: local`,
    });
    const doneSlice = makeSlice('github:acme/api#11', prd.id, { frs: ['FR-001'], acs: ['AC-001'] }, {
      state: 'integrated',
    });
    const pendingSlice = makeSlice('github:acme/web#12', prd.id, { frs: ['FR-002'], acs: ['AC-002'] }, {
      state: 'merge_ready',
    });

    const evaluation = evaluatePrdConvergence({
      prd,
      slices: [doneSlice, pendingSlice],
    });

    expect(evaluation.readyToConverge).toBe(false);
    expect(evaluation.nextState).toBeUndefined();
    expect(evaluation.e2eMode).toBe('local');
    expect(evaluation.pendingSliceIds).toEqual([pendingSlice.id]);
    expect(evaluation.blockedReason).toContain(pendingSlice.id);
    expect(evaluation.coverageMatrix.find(entry => entry.requirementId === 'FR-002')).toEqual({
      requirementId: 'FR-002',
      sliceIds: [pendingSlice.id],
      completedSliceIds: [],
      covered: true,
      allIntegratedOrDone: false,
    });
  });

  it('blocks convergence on uncovered FRs or dangling trace IDs', () => {
    const prd = makeWorkItem('github:acme/prd#10', {
      kind: 'prd',
      description: `${basePrdBody}\n\nE2E Mode: local`,
    });
    const slice = makeSlice('github:acme/api#11', prd.id, { frs: ['FR-001', 'FR-999'], acs: ['AC-999'] }, {
      state: 'integrated',
    });

    const evaluation = evaluatePrdConvergence({ prd, slices: [slice] });

    expect(evaluation.readyToConverge).toBe(false);
    expect(evaluation.uncoveredFrIds).toEqual(['FR-002']);
    expect(evaluation.danglingTraceIds).toEqual(['AC-999', 'FR-999']);
    expect(evaluation.blockedReason).toContain('FR-002');
    expect(evaluation.blockedReason).toContain('FR-999');
    expect(evaluation.coverageMatrix.find(entry => entry.requirementId === 'FR-002')).toEqual({
      requirementId: 'FR-002',
      sliceIds: [],
      completedSliceIds: [],
      covered: false,
      allIntegratedOrDone: false,
    });
  });

  it('blocks convergence with ADR-0041 deferral explanation when slices are ready but e2eMode is missing or invalid', () => {
    const prdMissingMode = makeWorkItem('github:acme/prd#10', {
      kind: 'prd',
      description: basePrdBody,
    });
    const slice = makeSlice('github:acme/api#11', prdMissingMode.id, { frs: ['FR-001', 'FR-002'] }, {
      state: 'integrated',
    });

    const missingEval = evaluatePrdConvergence({ prd: prdMissingMode, slices: [slice] });
    expect(missingEval.readyToConverge).toBe(false);
    expect(missingEval.nextState).toBeUndefined();
    expect(missingEval.e2eMode).toBeUndefined();
    expect(missingEval.blockedReason).toContain('e2eMode');
    expect(missingEval.blockedReason).toContain('ADR-0041');

    const prdInvalidMode = makeWorkItem('github:acme/prd#10', {
      kind: 'prd',
      description: `${basePrdBody}\n\nE2E Mode: production`,
    });
    const invalidEval = evaluatePrdConvergence({ prd: prdInvalidMode, slices: [slice] });
    expect(invalidEval.readyToConverge).toBe(false);
    expect(invalidEval.e2eMode).toBeUndefined();
    expect(invalidEval.blockedReason).toContain('production');

    const unconfiguredEval = evaluatePrdConvergence({
      prd: prdMissingMode,
      slices: [slice],
      e2eConfig: { mode: 'staging', stagingConfigured: false },
    });
    expect(unconfiguredEval.readyToConverge).toBe(false);
    expect(unconfiguredEval.e2eMode).toBe('staging');
    expect(unconfiguredEval.blockedReason).toContain('not configured');
  });

  it('blocks convergence when there are no executable slices or no FR IDs', () => {
    const prd = makeWorkItem('github:acme/prd#10', {
      kind: 'prd',
      description: `${basePrdBody}\n\nE2E Mode: local`,
    });
    const noSlices = evaluatePrdConvergence({ prd, slices: [] });
    expect(noSlices.readyToConverge).toBe(false);
    expect(noSlices.uncoveredFrIds).toEqual(['FR-001', 'FR-002']);
    expect(noSlices.blockedReason).toContain('no decomposed implementation slices');

    const prdNoFr = makeWorkItem('github:acme/prd#10', {
      kind: 'prd',
      description: '# PRD without IDs\n\nE2E Mode: local',
    });
    const dummySlice = makeWorkItem('github:acme/api#11', { parentId: prdNoFr.id, state: 'integrated' });
    const noFr = evaluatePrdConvergence({ prd: prdNoFr, slices: [dummySlice] });
    expect(noFr.readyToConverge).toBe(false);
    expect(noFr.blockedReason).toContain('FR-###');
  });
});

describe('evaluateE2eReworkBudget', () => {
  it('allows rework cycles below maxE2eReworkCycles and blocks when exhausted', () => {
    expect(evaluateE2eReworkBudget(makeLifecycleRecord({ e2eReworkCycle: 0, maxE2eReworkCycles: 3 }))).toEqual({
      allowed: true,
      nextCycle: 1,
    });
    expect(evaluateE2eReworkBudget(makeLifecycleRecord({ e2eReworkCycle: 2, maxE2eReworkCycles: 3 }))).toEqual({
      allowed: true,
      nextCycle: 3,
    });

    const exhausted = evaluateE2eReworkBudget(makeLifecycleRecord({ e2eReworkCycle: 3, maxE2eReworkCycles: 3 }));
    expect(exhausted.allowed).toBe(false);
    expect(exhausted.nextCycle).toBe(3);
    expect(exhausted.reason).toContain('3/3');
  });
});

describe('buildBaselineConflictSliceDraft', () => {
  it('creates a structured conflict-resolution slice draft with machine-checkable ACs', () => {
    const draft = buildBaselineConflictSliceDraft({
      prdId: 'github:acme/prd#10',
      projectKey: 'acme/api',
      baselineBranch: 'prd/10',
      integrationBranch: 'main',
      conflictFiles: ['src/routes/orders.ts', 'src/index.ts', 'src/routes/orders.ts'],
    });

    expect(draft.title).toContain('acme/api');
    expect(draft.title).toContain('main');
    expect(draft.title).toContain('prd/10');
    expect(draft.description).toContain('github:acme/prd#10');
    expect(draft.description).toContain('`src/routes/orders.ts`');
    expect(draft.description).toContain('`src/index.ts`');

    const acLines = draft.description
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.startsWith('- [ ] '))
      .map(line => line.slice('- [ ] '.length));
    expect(acLines.length).toBeGreaterThanOrEqual(1);
    for (const line of acLines) {
      const parsed = parseThreeFieldAC(line);
      expect(parsed).not.toBeNull();
      expect(parsed?.checkCommand.trim().length).toBeGreaterThan(0);
    }

    // Verify the generated draft satisfies slice DoR when traced to a PRD FR.
    const auth = buildPrdAuthorizationRecord({
      prdId: 'github:acme/prd#10',
      description: basePrdBody,
      now: new Date('2026-12-10T10:00:00.000Z'),
    });
    const prd = makeWorkItem('github:acme/prd#10', {
      kind: 'prd',
      description: upsertPrdAuthorizationBlock(basePrdBody, auth),
    });
    const conflictSlice = makeWorkItem('github:acme/api#25', {
      parentId: prd.id,
      state: 'ready',
      title: draft.title,
      description: `${draft.description}\n\n## Traceability\n- Requirements: FR-001, FR-002`,
    });
    const report = evaluatePrdEntryContract({ prd, slices: [conflictSlice] });
    expect(report.passed).toBe(true);
    expect(report.sliceDorViolations).toEqual([]);
  });

  it('handles empty conflict file lists cleanly', () => {
    const draft = buildBaselineConflictSliceDraft({
      prdId: 'github:acme/prd#10',
      projectKey: 'acme/web',
      baselineBranch: 'prd/10',
      integrationBranch: 'main',
      conflictFiles: [],
    });

    expect(draft.description).toContain('(none listed)');
  });
});

describe('buildE2eReworkSliceDraft', () => {
  it('formats Context, E2E Failure Evidence, and valid 3-field Acceptance Criteria', () => {
    const draft = buildE2eReworkSliceDraft({
      prdId: 'github:acme/prd#10',
      mode: 'local',
      cycle: 1,
      projectKey: 'github:acme/api',
      failedChecks: [
        {
          name: 'pnpm test:e2e -- --grep checkout',
          message: 'POST /orders returned 500\nexpected 201',
          evidence: 'Error: ECONNREFUSED\n```bash\ncurl failed\n```',
        },
        {
          name: 'smoke-web',
          message: 'Receipt total missing',
        },
      ],
    });

    expect(draft.title).toContain('local');
    expect(draft.title).toContain('github:acme/prd#10');
    expect(draft.title).toContain('github:acme/api');
    expect(draft.title).toContain('cycle 1');

    expect(draft.description).toContain('## Context');
    expect(draft.description).toContain('`github:acme/prd#10`');
    expect(draft.description).toContain('`github:acme/api`');
    expect(draft.description).toContain('`local`');
    expect(draft.description).toContain('## E2E Failure Evidence');
    expect(draft.description).toContain('POST /orders returned 500 expected 201');
    expect(draft.description).toContain('Error: ECONNREFUSED');
    expect(draft.description).toContain("'''bash");
    expect(draft.description).toContain('## Acceptance Criteria');

    const acLines = draft.description
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.startsWith('- [ ] '))
      .map(line => line.slice('- [ ] '.length));
    expect(acLines).toHaveLength(3);
    for (const line of acLines) {
      const parsed = parseThreeFieldAC(line);
      expect(parsed).not.toBeNull();
      expect(parsed?.evidenceType).toBe('test');
      expect(parsed?.checkCommand.trim().length).toBeGreaterThan(0);
    }

    // Verify generated rework slice satisfies slice DoR when traced to a PRD FR.
    const auth = buildPrdAuthorizationRecord({
      prdId: 'github:acme/prd#10',
      description: basePrdBody,
      now: new Date('2026-12-10T10:00:00.000Z'),
    });
    const prd = makeWorkItem('github:acme/prd#10', {
      kind: 'prd',
      description: upsertPrdAuthorizationBlock(basePrdBody, auth),
    });
    const reworkSlice = makeWorkItem('github:acme/api#26', {
      parentId: prd.id,
      state: 'ready',
      title: draft.title,
      description: `${draft.description}\n\n## Traceability\n- Requirements: FR-001, FR-002`,
    });
    const report = evaluatePrdEntryContract({ prd, slices: [reworkSlice] });
    expect(report.passed).toBe(true);
    expect(report.sliceDorViolations).toEqual([]);
  });

  it('handles staging mode, omitted projectKey, and empty failedChecks with valid fallback AC', () => {
    const draft = buildE2eReworkSliceDraft({
      prdId: 'github:acme/prd#42',
      mode: 'staging',
      cycle: 2,
      failedChecks: [],
    });

    expect(draft.title).toContain('staging');
    expect(draft.title).toContain('cycle 2');
    expect(draft.description).toContain('## Context');
    expect(draft.description).not.toContain('**Project:**');
    expect(draft.description).toContain('## E2E Failure Evidence');
    expect(draft.description).toContain('(no failed check details recorded)');
    expect(draft.description).toContain('## Acceptance Criteria');

    const acLines = draft.description
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.startsWith('- [ ] '))
      .map(line => line.slice('- [ ] '.length));
    expect(acLines).toHaveLength(1);
    const parsed = parseThreeFieldAC(acLines[0]);
    expect(parsed?.evidenceType).toBe('test');
    expect(parsed?.checkCommand).toBe('pnpm test');
  });
});
