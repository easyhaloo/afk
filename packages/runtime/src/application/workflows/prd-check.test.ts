import { describe, expect, it, vi } from 'vitest';
import { computePrdBodyDigest } from '../../domain/backlog/prd-entry-contract.js';
import { parseWorkItemId } from '../../domain/work-item/identity.js';
import type { GlobalWorkItem } from '../../domain/work-item/types.js';
import { checkPrdEntryContract } from './prd-check.js';

function workItem(rawId: string, overrides: Partial<GlobalWorkItem> = {}): GlobalWorkItem {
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

const prdBody = [
  '# PRD: Inventory Contract Check',
  '',
  '| Requirement ID | Requirement | Priority | Acceptance criteria |',
  '|---|---|---|---|',
  '| FR-001 | API exposes health endpoint | Must | AC-001: Given running service, when GET /health, then returns 200 |',
].join('\n');

describe('checkPrdEntryContract', () => {
  it('loads the PRD and descendant slices from inventory and produces a full report', async () => {
    const authorizedPrdBody = `${prdBody}\n\n<!-- afk:prd-authorization ${JSON.stringify({
      status: 'authorized',
      prdBodyDigest: computePrdBodyDigest(prdBody),
    })} -->`;
    const prd = workItem('github:acme/prd#27', { kind: 'prd', description: authorizedPrdBody });
    const subGroup = workItem('github:acme/prd#28', { kind: 'prd', parentId: prd.id });
    const externalDep = workItem('github:acme/shared#5', { state: 'done' });
    const slice = workItem('github:acme/api#29', {
      parentId: subGroup.id,
      dependsOn: [externalDep.id],
      description: [
        '## Acceptance Criteria',
        '- [ ] GET /health returns 200 -- curl -- curl -fsS http://localhost:3000/health',
        '',
        '## Traceability',
        '- Requirements: FR-001',
        '- Acceptance Criteria: AC-001',
      ].join('\n'),
    });

    const inventory = vi.fn(async () => ({
      items: [prd, subGroup, externalDep, slice],
      diagnostics: [],
    }));

    const report = await checkPrdEntryContract(
      { prdId: prd.id, e2eConfig: { mode: 'local', localConfigured: true } },
      { inventory },
    );

    expect(inventory).toHaveBeenCalledTimes(1);
    expect(report.prdId).toBe(prd.id);
    expect(report.passed).toBe(true);
    expect(report.canExecuteSlices).toBe(true);
    expect(report.baselineBranch).toBe('prd/27');
    expect(report.prdFrIds).toEqual(['FR-001']);
    expect(report.prdAcIds).toEqual(['AC-001']);
    expect(report.e2eDeclarationStatus).toBe('valid');
  });

  it('returns failed report details when PRD violates contract rules', async () => {
    const prd = workItem('github:acme/prd#27', { kind: 'prd', description: prdBody });
    const slice = workItem('github:acme/api#29', { parentId: prd.id, description: 'missing AC and traces' });

    const report = await checkPrdEntryContract(
      { prdId: prd.id },
      { inventory: async () => ({ items: [prd, slice], diagnostics: [] }) },
    );

    expect(report.passed).toBe(false);
    expect(report.canExecuteSlices).toBe(false);
    expect(report.uncoveredFrIds).toEqual(['FR-001']);
    expect(report.sliceDorViolations).toHaveLength(1);
    expect(report.checks.find(c => c.check === 'authorization')?.status).toBe('failed');
  });

  it('throws a clear error when PRD is absent from inventory or prdId is invalid', async () => {
    await expect(
      checkPrdEntryContract({ prdId: 'not-a-canonical-id' }, { inventory: async () => ({ items: [], diagnostics: [] }) }),
    ).rejects.toThrow('work item ID');

    await expect(
      checkPrdEntryContract(
        { prdId: 'github:acme/prd#404' },
        {
          inventory: async () => ({
            items: [],
            diagnostics: [
              {
                platform: 'github',
                projectKey: 'acme/prd',
                code: 'issue_list_failed',
                message: 'HTTP 403 Forbidden',
                retryable: false,
              },
            ],
          }),
        },
      ),
    ).rejects.toThrow(/absent from inventory.*403 Forbidden/);
  });
});
