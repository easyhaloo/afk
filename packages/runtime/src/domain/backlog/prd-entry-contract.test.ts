import { describe, expect, it } from 'vitest';
import { parseWorkItemId } from '../work-item/identity.js';
import type { GlobalWorkItem } from '../work-item/types.js';
import {
  computePrdBodyDigest,
  evaluatePrdEntryContract,
  formatPrdEntryContractFailure,
  stripPrdAuthorizationBlock,
} from './prd-entry-contract.js';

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
    state: overrides.kind === 'prd' ? undefined : 'ready',
    executionMode: overrides.kind === 'prd' ? 'hitl' : 'afk',
    dependsOn: [],
    tags: [],
    branchName: `afk/${parsed.issueNumber}`,
    providerRef: parsed.id,
    ...overrides,
  };
}

const basePrdBody = [
  '# PRD: User Session Control',
  '',
  '| Field | Value |',
  '|---|---|',
  '| Version | 1.0 |',
  '| Status | Approved |',
  '| Owner | Platform |',
  '',
  '## 5. Functional Requirements & Acceptance Criteria',
  '',
  '| Requirement ID | Requirement | Priority | Acceptance criteria |',
  '|---|---|---|---|',
  '| FR-001 | Users can sign in with email and password | Must | AC-001: Given valid credentials, when submitting login, then a session token is issued |',
  '| FR-002 | Users can revoke active sessions | Must | AC-002: Given an active session, when clicking revoke, then subsequent requests return 401 |',
  '',
  '## 10. Traceability',
  '',
  '| Goal / User Story | Requirement | Acceptance Criterion |',
  '|---|---|---|',
  '| GOAL-001 | FR-001 | AC-001 |',
  '| GOAL-001 | FR-002 | AC-002 |',
].join('\n');

interface AuthorizationOverrides {
  status?: unknown;
  prdBodyDigest?: unknown;
  requirementIds?: unknown;
}

function authorizeBody(body: string, overrides: AuthorizationOverrides = {}): string {
  const payload = {
    status: 'authorized',
    prdBodyDigest: computePrdBodyDigest(body),
    ...overrides,
  };
  return `${body}\n\n<!-- afk:prd-authorization ${JSON.stringify(payload)} -->\n`;
}

function validSlice(
  rawId: string,
  prdId: GlobalWorkItem['id'],
  traces: { frs?: string[]; acs?: string[] },
  overrides: Partial<GlobalWorkItem> = {},
): GlobalWorkItem {
  const frLine = traces.frs?.length ? `- Requirements: ${traces.frs.join(', ')}` : '';
  const acLine = traces.acs?.length ? `- Acceptance Criteria: ${traces.acs.join(', ')}` : '';
  const description = [
    '# Slice Implementation',
    '',
    '## Acceptance Criteria',
    '- [ ] Auth endpoint validates credentials -- test -- pnpm --filter @afk/api test',
    '- [ ] Login health endpoint responds 200 -- curl -- curl -fsS http://localhost:3000/health',
    '',
    '## Traceability',
    frLine,
    acLine,
  ]
    .filter(Boolean)
    .join('\n');

  return makeWorkItem(rawId, {
    parentId: prdId,
    description,
    ...overrides,
  });
}

describe('stripPrdAuthorizationBlock and computePrdBodyDigest', () => {
  it('computes identical digests across comment marker, section marker, CRLF, and trailing spaces', () => {
    const cleanDigest = computePrdBodyDigest(basePrdBody);
    const withComment = authorizeBody(basePrdBody);
    const withPrependedComment = `<!-- afk:prd-authorization ${JSON.stringify({
      status: 'authorized',
      prdBodyDigest: cleanDigest,
    })} -->\n\n${basePrdBody}`;
    const withSection = [
      basePrdBody,
      '',
      '## Authorization',
      '- status: authorized',
      `- prdBodyDigest: ${cleanDigest}`,
    ].join('\n');
    const crlfWithTrailingSpaces = withComment
      .split('\n')
      .map(line => `${line}   `)
      .join('\r\n');

    expect(stripPrdAuthorizationBlock(withComment)).toBe(basePrdBody);
    expect(stripPrdAuthorizationBlock(withSection)).toBe(basePrdBody);
    expect(computePrdBodyDigest(withComment)).toBe(cleanDigest);
    expect(computePrdBodyDigest(withPrependedComment)).toBe(cleanDigest);
    expect(computePrdBodyDigest(withSection)).toBe(cleanDigest);
    expect(computePrdBodyDigest(crlfWithTrailingSpaces)).toBe(cleanDigest);
  });

  it('does not strip authorization text inside fenced code blocks', () => {
    const withCodeSample = `${basePrdBody}\n\n\`\`\`markdown\n## Authorization\n- status: authorized\n\`\`\``;
    expect(stripPrdAuthorizationBlock(withCodeSample)).toContain('## Authorization');
    expect(computePrdBodyDigest(authorizeBody(withCodeSample))).toBe(computePrdBodyDigest(withCodeSample));
  });

  it('preserves computePrdBodyDigest when <!-- afk:prd-lifecycle ... --> blocks are added or updated', () => {
    const cleanDigest = computePrdBodyDigest(basePrdBody);
    const authorized = authorizeBody(basePrdBody, { requirementIds: ['FR-001', 'FR-002'] });
    const lifecycleV1 = JSON.stringify({
      version: 1,
      prdId: 'github:acme/prd#10',
      state: 'executing',
      e2eMode: 'local',
      e2eReworkCycle: 0,
      maxE2eReworkCycles: 3,
      envRetryCount: 0,
      maxEnvRetries: 2,
      integrationRequests: [],
      updatedAt: '2026-12-10T10:00:00.000Z',
    });
    const lifecycleV2 = JSON.stringify({
      version: 1,
      prdId: 'github:acme/prd#10',
      state: 'blocked',
      e2eMode: 'staging',
      e2eReworkCycle: 2,
      maxE2eReworkCycles: 3,
      envRetryCount: 1,
      maxEnvRetries: 2,
      waitReason: 'Waiting on staging lease',
      lastError: 'FR-999 TBD E2E Mode: staging',
      integrationRequests: [
        {
          projectKey: 'acme/api',
          changeId: '42',
          sourceBranch: 'prd/10',
          targetBranch: 'main',
          state: 'open',
        },
      ],
      updatedAt: '2026-12-10T11:00:00.000Z',
    });

    const withLifecycle = `${authorized}\n<!-- afk:prd-lifecycle ${lifecycleV1} -->\n`;
    const withUpdatedLifecycle = `${authorized}\n\n<!-- afk:prd-lifecycle\n${lifecycleV2}\n-->\n`;

    expect(stripPrdAuthorizationBlock(withLifecycle)).toBe(basePrdBody);
    expect(stripPrdAuthorizationBlock(withUpdatedLifecycle)).toBe(basePrdBody);
    expect(computePrdBodyDigest(withLifecycle)).toBe(cleanDigest);
    expect(computePrdBodyDigest(withUpdatedLifecycle)).toBe(cleanDigest);

    const withFencedLifecycle = `${basePrdBody}\n\n\`\`\`markdown\n<!-- afk:prd-lifecycle ${lifecycleV1} -->\n\`\`\``;
    expect(stripPrdAuthorizationBlock(withFencedLifecycle)).toContain('<!-- afk:prd-lifecycle');
    expect(
      computePrdBodyDigest(`${authorizeBody(withFencedLifecycle)}\n<!-- afk:prd-lifecycle ${lifecycleV2} -->\n`),
    ).toBe(computePrdBodyDigest(withFencedLifecycle));

    const prd = makeWorkItem('github:acme/prd#10', {
      kind: 'prd',
      description: withUpdatedLifecycle,
    });
    const slice = validSlice('github:acme/api#11', prd.id, { frs: ['FR-001', 'FR-002'], acs: ['AC-001', 'AC-002'] });
    const report = evaluatePrdEntryContract({
      prd,
      slices: [slice],
      e2eConfig: { mode: 'local', localConfigured: true },
    });
    expect(report.passed).toBe(true);
    expect(report.checks.find(c => c.check === 'authorization')?.status).toBe('passed');
  });
});

describe('evaluatePrdEntryContract', () => {
  it('passes a fully valid PRD with deferred E2E mode and allows slice execution', () => {
    const prd = makeWorkItem('github:acme/prd#10', {
      kind: 'prd',
      description: authorizeBody(basePrdBody, { requirementIds: ['FR-001', 'FR-002'] }),
    });
    const slice1 = validSlice('github:acme/api#11', prd.id, { frs: ['FR-001'], acs: ['AC-001'] });
    const slice2 = validSlice('github:acme/web#12', prd.id, { frs: ['FR-002'], acs: ['AC-002'] }, {
      dependsOn: [slice1.id],
    });

    const report = evaluatePrdEntryContract({ prd, slices: [slice1, slice2] });

    expect(report.prdId).toBe(prd.id);
    expect(report.passed).toBe(true);
    expect(report.canExecuteSlices).toBe(true);
    expect(report.baselineBranch).toBe('prd/10');
    expect(report.prdFrIds).toEqual(['FR-001', 'FR-002']);
    expect(report.prdAcIds).toEqual(['AC-001', 'AC-002']);
    expect(report.uncoveredFrIds).toEqual([]);
    expect(report.danglingTraceIds).toEqual([]);
    expect(report.sliceDorViolations).toEqual([]);
    expect(report.e2eDeclarationStatus).toBe('deferred');
    expect(report.checks.map(c => [c.check, c.status])).toEqual([
      ['identity_baseline', 'passed'],
      ['authorization', 'passed'],
      ['requirement_ids', 'passed'],
      ['decomposition_coverage', 'passed'],
      ['slice_dor', 'passed'],
      ['e2e_declaration', 'deferred'],
    ]);
  });

  it('supports ## Authorization markdown section format and custom baseline branch', () => {
    const digest = computePrdBodyDigest(basePrdBody);
    const body = [
      basePrdBody,
      '',
      '## Baseline Branch',
      '- Baseline Ref: release/prd-10',
    ].join('\n');
    const customDigest = computePrdBodyDigest(body);
    expect(customDigest).not.toBe(digest);

    const authorized = [
      body,
      '',
      '## Authorization',
      '- status: authorized',
      `- prdBodyDigest: ${customDigest}`,
      '- requirementIds: FR-001, FR-002',
      '',
      'E2E Mode: local',
    ].join('\n');
    // Update digest after adding E2E Mode line outside Authorization section
    const bodyWithE2e = `${body}\n\nE2E Mode: local`;
    const finalBody = [
      bodyWithE2e,
      '',
      '## Authorization',
      '- status: authorized',
      `- prdBodyDigest: ${computePrdBodyDigest(bodyWithE2e)}`,
      '- requirementIds: [FR-001, FR-002]',
    ].join('\n');
    expect(authorized).toContain('## Authorization');

    const prd = makeWorkItem('github:acme/prd#10', { kind: 'prd', description: finalBody });
    const slice = validSlice('github:acme/api#11', prd.id, { frs: ['FR-001', 'FR-002'], acs: ['AC-001', 'AC-002'] });

    const report = evaluatePrdEntryContract({
      prd,
      slices: [slice],
      e2eConfig: { mode: 'local', localConfigured: true },
    });

    expect(report.passed).toBe(true);
    expect(report.baselineBranch).toBe('release/prd-10');
    expect(report.e2eDeclarationStatus).toBe('valid');
    expect(report.checks.find(c => c.check === 'e2e_declaration')?.status).toBe('passed');
  });

  describe('check 1: identity_baseline', () => {
    it('fails when work item is not kind prd or has conflicting baseline refs', () => {
      const notPrd = makeWorkItem('github:acme/prd#10', {
        description: authorizeBody(basePrdBody),
      });
      const slice = validSlice('github:acme/api#11', notPrd.id, { frs: ['FR-001', 'FR-002'] });

      const nonPrdReport = evaluatePrdEntryContract({ prd: notPrd, slices: [slice] });
      expect(nonPrdReport.passed).toBe(false);
      expect(nonPrdReport.canExecuteSlices).toBe(false);
      expect(nonPrdReport.checks.find(c => c.check === 'identity_baseline')?.status).toBe('failed');

      const conflictingBody = `${basePrdBody}\n\n## Baseline Branch\n- Baseline Ref: prd/a\n- Baseline Ref: prd/b`;
      const badBaselinePrd = makeWorkItem('github:acme/prd#10', {
        kind: 'prd',
        description: authorizeBody(conflictingBody),
      });
      const conflictReport = evaluatePrdEntryContract({ prd: badBaselinePrd, slices: [slice] });
      expect(conflictReport.passed).toBe(false);
      expect(conflictReport.checks.find(c => c.check === 'identity_baseline')?.status).toBe('failed');
    });
  });

  describe('check 2: authorization', () => {
    it('fails when authorization is missing, revoked, mismatched digest, or unapproved requirementIds', () => {
      const slice = validSlice('github:acme/api#11', makeWorkItem('github:acme/prd#10').id, {
        frs: ['FR-001', 'FR-002'],
      });

      const missing = makeWorkItem('github:acme/prd#10', { kind: 'prd', description: basePrdBody });
      expect(
        evaluatePrdEntryContract({ prd: missing, slices: [slice] }).checks.find(c => c.check === 'authorization')?.status,
      ).toBe('failed');

      const revoked = makeWorkItem('github:acme/prd#10', {
        kind: 'prd',
        description: authorizeBody(basePrdBody, { status: 'revoked' }),
      });
      const revokedReport = evaluatePrdEntryContract({ prd: revoked, slices: [slice] });
      expect(revokedReport.passed).toBe(false);
      expect(revokedReport.checks.find(c => c.check === 'authorization')?.message).toContain('revoked');

      const tampered = makeWorkItem('github:acme/prd#10', {
        kind: 'prd',
        description: `${authorizeBody(basePrdBody)}\nExtra unapproved requirement prose`,
      });
      const tamperedReport = evaluatePrdEntryContract({ prd: tampered, slices: [slice] });
      expect(tamperedReport.passed).toBe(false);
      expect(tamperedReport.checks.find(c => c.check === 'authorization')?.message).toContain('digest mismatch');

      const partialReqs = makeWorkItem('github:acme/prd#10', {
        kind: 'prd',
        description: authorizeBody(basePrdBody, { requirementIds: ['FR-001'] }),
      });
      const partialReport = evaluatePrdEntryContract({ prd: partialReqs, slices: [slice] });
      expect(partialReport.passed).toBe(false);
      expect(partialReport.checks.find(c => c.check === 'authorization')?.status).toBe('failed');
    });
  });

  describe('check 3: requirement_ids', () => {
    it('fails on missing IDs, duplicate definitions, and unresolved placeholders while ignoring code blocks and links', () => {
      const noIdsBody = '# PRD: Empty\n\nJust prose.';
      const noIdsPrd = makeWorkItem('github:acme/prd#10', {
        kind: 'prd',
        description: authorizeBody(noIdsBody),
      });
      const noIdsReport = evaluatePrdEntryContract({ prd: noIdsPrd, slices: [] });
      expect(noIdsReport.checks.find(c => c.check === 'requirement_ids')?.status).toBe('failed');

      const dupBody = [
        '| FR-001 | First | Must | AC-001: Given a, when b, then c |',
        '| FR-001 | Duplicate | Must | AC-002: Given d, when e, then f |',
      ].join('\n');
      const dupPrd = makeWorkItem('github:acme/prd#10', { kind: 'prd', description: authorizeBody(dupBody) });
      const dupReport = evaluatePrdEntryContract({ prd: dupPrd, slices: [] });
      expect(dupReport.checks.find(c => c.check === 'requirement_ids')?.message).toContain('duplicate');

      const bulletDupBody = '- FR-001: First\n- AC-001: One\n- AC-001: Duplicate';
      const bulletDupPrd = makeWorkItem('github:acme/prd#10', { kind: 'prd', description: authorizeBody(bulletDupBody) });
      expect(
        evaluatePrdEntryContract({ prd: bulletDupPrd, slices: [] }).checks.find(c => c.check === 'requirement_ids')?.status,
      ).toBe('failed');

      const placeholderBody = `${basePrdBody}\n\nOpen detail: TBD (<owner>) 待确认`;
      const placeholderPrd = makeWorkItem('github:acme/prd#10', {
        kind: 'prd',
        description: authorizeBody(placeholderBody),
      });
      const placeholderReport = evaluatePrdEntryContract({ prd: placeholderPrd, slices: [] });
      expect(placeholderReport.checks.find(c => c.check === 'requirement_ids')?.status).toBe('failed');
      expect(placeholderReport.checks.find(c => c.check === 'requirement_ids')?.message).toContain('placeholder');

      // Allowed markdown links, HTML comments, <br>, and code blocks must not fail.
      const cleanWithLinksAndCode = [
        basePrdBody,
        '',
        'Reference: [Spec](<https://example.com/spec>) and <https://example.com>',
        '<!-- author note: ignore angle placeholder check inside comment -->',
        'Multi-line<br>note',
        '',
        '```ts',
        '// FR-001: TODO <placeholder> inside code block is ignored',
        '```',
      ].join('\n');
      const validPrd = makeWorkItem('github:acme/prd#10', {
        kind: 'prd',
        description: authorizeBody(cleanWithLinksAndCode),
      });
      const slice = validSlice('github:acme/api#11', validPrd.id, { frs: ['FR-001', 'FR-002'], acs: ['AC-001', 'AC-002'] });
      const cleanReport = evaluatePrdEntryContract({ prd: validPrd, slices: [slice] });
      expect(cleanReport.checks.find(c => c.check === 'requirement_ids')?.status).toBe('passed');
    });
  });

  describe('check 4: decomposition_coverage', () => {
    it('fails when slices are empty, FRs are uncovered, or dangling trace IDs exist', () => {
      const prd = makeWorkItem('github:acme/prd#10', {
        kind: 'prd',
        description: authorizeBody(basePrdBody),
      });

      const emptySlicesReport = evaluatePrdEntryContract({ prd, slices: [] });
      expect(emptySlicesReport.passed).toBe(false);
      expect(emptySlicesReport.uncoveredFrIds).toEqual(['FR-001', 'FR-002']);
      expect(emptySlicesReport.checks.find(c => c.check === 'decomposition_coverage')?.status).toBe('failed');

      const partialSlice = makeWorkItem('github:acme/api#11', {
        parentId: prd.id,
        description: [
          '## Acceptance Criteria',
          '- [ ] Works -- test -- pnpm test',
          '',
          'Traces: FR-001, FR-999, AC-999',
        ].join('\n'),
      });
      const coverageReport = evaluatePrdEntryContract({ prd, slices: [partialSlice] });
      expect(coverageReport.passed).toBe(false);
      expect(coverageReport.uncoveredFrIds).toEqual(['FR-002']);
      expect(coverageReport.danglingTraceIds).toEqual(['AC-999', 'FR-999']);
      expect(coverageReport.checks.find(c => c.check === 'decomposition_coverage')?.status).toBe('failed');
    });
  });

  describe('check 5: slice_dor', () => {
    it('detects missing ACs, placeholder commands, unsupported evidence types, unknown deps, cycles, and bad project bindings', () => {
      const prd = makeWorkItem('github:acme/prd#10', {
        kind: 'prd',
        description: authorizeBody(basePrdBody),
      });

      const placeholderSlice = makeWorkItem('github:acme/api#11', {
        parentId: prd.id,
        description: [
          '## Acceptance Criteria',
          '- [ ] Dummy test -- test -- echo "pass"',
          '- [ ] True test -- curl -- true',
          '- [ ] Bash command -- bash -- ls -la',
          '- [ ] Missing cmd -- log -- ',
          '',
          '## Traceability',
          '- Requirements: FR-001',
        ].join('\n'),
      });

      const cycleA = validSlice('github:acme/web#12', prd.id, { frs: ['FR-002'] }, {
        dependsOn: ['github:acme/worker#13' as GlobalWorkItem['id'], 'github:acme/missing#99' as GlobalWorkItem['id']],
      });
      const cycleB = validSlice('github:acme/worker#13', prd.id, { frs: ['FR-002'] }, {
        dependsOn: [cycleA.id],
      });
      const badBinding = validSlice('github:acme/docs#14', prd.id, { frs: ['FR-002'] }, {
        project: { platform: 'github', projectKey: 'invalid-key', name: 'bad' },
      });

      const report = evaluatePrdEntryContract({
        prd,
        slices: [placeholderSlice, cycleA, cycleB, badBinding],
      });

      expect(report.passed).toBe(false);
      expect(report.canExecuteSlices).toBe(false);
      expect(report.checks.find(c => c.check === 'slice_dor')?.status).toBe('failed');

      const vPlaceholder = report.sliceDorViolations.find(v => v.workItemId === placeholderSlice.id);
      expect(vPlaceholder?.reasons.some(r => r.includes('placeholder'))).toBe(true);
      expect(vPlaceholder?.reasons.some(r => r.includes('unsupported evidence_type'))).toBe(true);
      expect(vPlaceholder?.reasons.some(r => r.includes('non-empty check_command'))).toBe(true);
      expect(vPlaceholder?.reasons.some(r => r.includes('missing at least one'))).toBe(true);

      const vCycleA = report.sliceDorViolations.find(v => v.workItemId === cycleA.id);
      expect(vCycleA?.reasons.some(r => r.includes('unknown work item'))).toBe(true);
      expect(vCycleA?.reasons.some(r => r.includes('dependency cycle'))).toBe(true);

      const vBadBinding = report.sliceDorViolations.find(v => v.workItemId === badBinding.id);
      expect(vBadBinding?.reasons.some(r => r.includes('target repository project binding') || r.includes('GitHub project key'))).toBe(true);
    });

    it('accepts manual/none evidence types and known external dependencies', () => {
      const prd = makeWorkItem('github:acme/prd#10', {
        kind: 'prd',
        description: authorizeBody(basePrdBody),
      });
      const externalDep = 'github:acme/core#1';
      const slice = makeWorkItem('github:acme/api#11', {
        parentId: prd.id,
        dependsOn: [externalDep as GlobalWorkItem['id']],
        description: [
          '## Acceptance Criteria',
          '- [ ] Operator approves copy -- manual -- Inspect login copy in UI',
          '- [ ] Documentation note -- none',
          '',
          '## Traceability',
          '- Requirements: FR-001, FR-002',
          '- Acceptance Criteria: AC-001, AC-002',
        ].join('\n'),
      });

      const report = evaluatePrdEntryContract({
        prd,
        slices: [slice],
        knownIds: [externalDep],
      });
      expect(report.passed).toBe(true);
      expect(report.sliceDorViolations).toEqual([]);
    });
  });

  describe('check 6: e2e_declaration', () => {
    it('handles local/staging validation and invalid/unconfigured states', () => {
      const prdBase = makeWorkItem('github:acme/prd#10', {
        kind: 'prd',
        description: authorizeBody(basePrdBody),
      });
      const slice = validSlice('github:acme/api#11', prdBase.id, { frs: ['FR-001', 'FR-002'] });

      // Invalid e2eMode value in PRD body
      const invalidPrd = makeWorkItem('github:acme/prd#10', {
        kind: 'prd',
        description: authorizeBody(`${basePrdBody}\n\nE2E Mode: production`),
      });
      const invalidReport = evaluatePrdEntryContract({ prd: invalidPrd, slices: [slice] });
      expect(invalidReport.e2eDeclarationStatus).toBe('invalid');
      expect(invalidReport.passed).toBe(false);
      expect(invalidReport.canExecuteSlices).toBe(false);
      expect(invalidReport.checks.find(c => c.check === 'e2e_declaration')?.status).toBe('failed');

      // Staging declared in body, stagingConfigured: false
      const stagingPrd = makeWorkItem('github:acme/prd#10', {
        kind: 'prd',
        description: authorizeBody(`${basePrdBody}\n\n| E2E Mode | staging |`),
      });
      const unconfiguredStaging = evaluatePrdEntryContract({
        prd: stagingPrd,
        slices: [slice],
        e2eConfig: { mode: 'staging', stagingConfigured: false },
      });
      expect(unconfiguredStaging.e2eDeclarationStatus).toBe('invalid');
      expect(unconfiguredStaging.passed).toBe(false);
      expect(unconfiguredStaging.canExecuteSlices).toBe(false);

      // Local declared via e2eConfig, localConfigured: false
      const unconfiguredLocal = evaluatePrdEntryContract({
        prd: prdBase,
        slices: [slice],
        e2eConfig: { mode: 'local', localConfigured: false },
      });
      expect(unconfiguredLocal.e2eDeclarationStatus).toBe('invalid');
      expect(unconfiguredLocal.passed).toBe(false);

      // Staging configured
      const configuredStaging = evaluatePrdEntryContract({
        prd: stagingPrd,
        slices: [slice],
        e2eConfig: { mode: 'staging', stagingConfigured: true },
      });
      expect(configuredStaging.e2eDeclarationStatus).toBe('valid');
      expect(configuredStaging.passed).toBe(true);
      expect(configuredStaging.canExecuteSlices).toBe(true);
    });
  });

  it('formats actionable failure messages', () => {
    const prd = makeWorkItem('github:acme/prd#10', {
      kind: 'prd',
      description: basePrdBody,
    });
    const slice = makeWorkItem('github:acme/api#11', {
      parentId: prd.id,
      description: 'Traces: FR-001, FR-999',
    });
    const report = evaluatePrdEntryContract({ prd, slices: [slice] });
    const formatted = formatPrdEntryContractFailure(report);

    expect(formatted).toContain(prd.id);
    expect(formatted).toContain('[authorization]');
    expect(formatted).toContain('FR-002');
    expect(formatted).toContain('FR-999');
    expect(formatted).toContain(slice.id);
  });
});
