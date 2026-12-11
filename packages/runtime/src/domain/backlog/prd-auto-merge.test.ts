import { describe, expect, it } from 'vitest';
import { buildPrdAuthorizationRecord, revokePrdAuthorizationRecord, upsertPrdAuthorizationBlock } from './prd-authorization.js';
import { evaluateBaselineAutoMerge, type BaselineAutoMergeInput } from './prd-auto-merge.js';

const PRD_ID = 'github:acme/prd#10';
const BASE_PRD_BODY = [
  '# PRD: Baseline Auto-Merge',
  '',
  '- FR-001: Auto-merge AFK slices onto PRD baseline',
  '- AC-001: SHA-pinned conditional merge',
].join('\n');

function authorizedPrdDescription(body: string = BASE_PRD_BODY): string {
  const record = buildPrdAuthorizationRecord({
    prdId: PRD_ID,
    description: body,
    agent: 'claude',
    now: new Date('2026-12-10T10:00:00.000Z'),
  });
  return upsertPrdAuthorizationBlock(body, record);
}

function validInput(overrides: Partial<BaselineAutoMergeInput> = {}): BaselineAutoMergeInput {
  return {
    slice: {
      id: 'github:acme/api#11',
      executionMode: 'afk',
      parentId: PRD_ID,
    },
    prd: {
      id: PRD_ID,
      kind: 'prd',
      issueNumber: 10,
      description: authorizedPrdDescription(),
    },
    change: {
      id: '99',
      state: 'open',
      targetBranch: 'prd/10',
      headSha: 'abc1234deadbeef',
      mergeState: 'mergeable',
    },
    qaVerifiedSha: 'abc1234deadbeef',
    qaPassed: true,
    policyPassed: true,
    checksPassed: true,
    ...overrides,
  };
}

describe('evaluateBaselineAutoMerge', () => {
  it('allows baseline auto-merge when all six ADR-0040 guardrails pass', () => {
    const decision = evaluateBaselineAutoMerge(validInput());
    expect(decision).toMatchObject({
      allowed: true,
      reasonCode: 'allowed',
      expectedSha: 'abc1234deadbeef',
      targetBranch: 'prd/10',
    });
    expect(decision.authorizationDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('respects explicit Baseline Branch section or resolvedBaselineBranch override', () => {
    const customPrdBody = `${BASE_PRD_BODY}\n\n## Baseline Branch\n\n- Baseline Ref: release/prd-10`;
    const derived = evaluateBaselineAutoMerge(
      validInput({
        prd: {
          id: PRD_ID,
          kind: 'prd',
          issueNumber: 10,
          description: authorizedPrdDescription(customPrdBody),
        },
        change: {
          id: '99',
          state: 'open',
          targetBranch: 'release/prd-10',
          headSha: 'abc1234deadbeef',
        },
      }),
    );
    expect(derived.allowed).toBe(true);
    expect(derived.targetBranch).toBe('release/prd-10');

    const overridden = evaluateBaselineAutoMerge(
      validInput({
        resolvedBaselineBranch: 'custom/prd-10',
        change: {
          id: '99',
          state: 'open',
          targetBranch: 'custom/prd-10',
          headSha: 'abc1234deadbeef',
        },
      }),
    );
    expect(overridden.allowed).toBe(true);
    expect(overridden.targetBranch).toBe('custom/prd-10');
  });

  it('guardrail 1: rejects hitl slices at the human merge gate', () => {
    const decision = evaluateBaselineAutoMerge(
      validInput({
        slice: { id: 'github:acme/api#11', executionMode: 'hitl', parentId: PRD_ID },
      }),
    );
    expect(decision).toMatchObject({ allowed: false, reasonCode: 'execution_mode_hitl' });
  });

  it('guardrail 2: rejects slices without a valid PRD anchor or targeting integration line', () => {
    expect(
      evaluateBaselineAutoMerge(
        validInput({
          slice: { id: 'github:acme/api#11', executionMode: 'afk', parentId: undefined },
        }),
      ),
    ).toMatchObject({ allowed: false, reasonCode: 'missing_prd_parent' });

    expect(evaluateBaselineAutoMerge(validInput({ prd: undefined }))).toMatchObject({
      allowed: false,
      reasonCode: 'missing_prd_anchor',
    });

    expect(
      evaluateBaselineAutoMerge(
        validInput({
          prd: { id: PRD_ID, kind: undefined, issueNumber: 10, description: authorizedPrdDescription() },
        }),
      ),
    ).toMatchObject({ allowed: false, reasonCode: 'invalid_prd_anchor' });

    expect(
      evaluateBaselineAutoMerge(
        validInput({
          prd: { id: 'github:acme/prd#99', kind: 'prd', issueNumber: 99, description: authorizedPrdDescription() },
        }),
      ),
    ).toMatchObject({ allowed: false, reasonCode: 'prd_parent_mismatch' });

    expect(
      evaluateBaselineAutoMerge(
        validInput({
          slice: { id: 'github:acme/api#11', executionMode: 'afk', parentId: 'custom-prd' },
          prd: { id: 'custom-prd', kind: 'prd', description: authorizedPrdDescription() },
        }),
      ),
    ).toMatchObject({ allowed: false, reasonCode: 'missing_baseline_branch' });

    expect(
      evaluateBaselineAutoMerge(
        validInput({
          change: {
            id: '99',
            state: 'open',
            targetBranch: 'main',
            headSha: 'abc1234deadbeef',
          },
        }),
      ),
    ).toMatchObject({ allowed: false, reasonCode: 'target_branch_mismatch' });
  });

  it('guardrail 3: rejects missing, revoked, mismatched, or stale PRD authorizations', () => {
    expect(
      evaluateBaselineAutoMerge(
        validInput({
          prd: { id: PRD_ID, kind: 'prd', issueNumber: 10, description: BASE_PRD_BODY },
        }),
      ),
    ).toMatchObject({ allowed: false, reasonCode: 'missing_authorization' });

    const baseRecord = buildPrdAuthorizationRecord({
      prdId: PRD_ID,
      description: BASE_PRD_BODY,
      now: new Date('2026-12-10T10:00:00.000Z'),
    });
    const revokedRecord = revokePrdAuthorizationRecord(baseRecord, 'operator stopped auto-merge');
    expect(
      evaluateBaselineAutoMerge(
        validInput({
          prd: {
            id: PRD_ID,
            kind: 'prd',
            issueNumber: 10,
            description: upsertPrdAuthorizationBlock(BASE_PRD_BODY, revokedRecord),
          },
        }),
      ),
    ).toMatchObject({ allowed: false, reasonCode: 'authorization_revoked' });

    const wrongPrdRecord = buildPrdAuthorizationRecord({
      prdId: 'github:acme/prd#999',
      description: BASE_PRD_BODY,
      now: new Date('2026-12-10T10:00:00.000Z'),
    });
    expect(
      evaluateBaselineAutoMerge(
        validInput({
          prd: {
            id: PRD_ID,
            kind: 'prd',
            issueNumber: 10,
            description: upsertPrdAuthorizationBlock(BASE_PRD_BODY, wrongPrdRecord),
          },
        }),
      ),
    ).toMatchObject({ allowed: false, reasonCode: 'authorization_prd_mismatch' });

    const editedBody = `${authorizedPrdDescription()}\n\n- FR-002: Added unapproved scope`;
    expect(
      evaluateBaselineAutoMerge(
        validInput({
          prd: { id: PRD_ID, kind: 'prd', issueNumber: 10, description: editedBody },
        }),
      ),
    ).toMatchObject({ allowed: false, reasonCode: 'authorization_digest_mismatch' });
  });

  it('guardrail 4: rejects non-open changes, conflicts, and failed QA/policy/checks', () => {
    expect(
      evaluateBaselineAutoMerge(
        validInput({
          change: { id: '99', state: 'merged', targetBranch: 'prd/10', headSha: 'abc1234deadbeef' },
        }),
      ),
    ).toMatchObject({ allowed: false, reasonCode: 'change_not_open' });

    expect(
      evaluateBaselineAutoMerge(
        validInput({
          change: { id: '99', state: 'open', targetBranch: 'prd/10', headSha: 'abc1234deadbeef', mergeState: 'conflict' },
        }),
      ),
    ).toMatchObject({ allowed: false, reasonCode: 'merge_conflict' });

    expect(evaluateBaselineAutoMerge(validInput({ qaPassed: false }))).toMatchObject({
      allowed: false,
      reasonCode: 'qa_not_passed',
    });

    expect(evaluateBaselineAutoMerge(validInput({ policyPassed: false }))).toMatchObject({
      allowed: false,
      reasonCode: 'policy_not_passed',
    });

    expect(evaluateBaselineAutoMerge(validInput({ checksPassed: false }))).toMatchObject({
      allowed: false,
      reasonCode: 'checks_not_passed',
    });
  });

  it('guardrail 5: rejects missing or mismatched head/QA SHAs', () => {
    expect(evaluateBaselineAutoMerge(validInput({ qaVerifiedSha: undefined }))).toMatchObject({
      allowed: false,
      reasonCode: 'missing_sha',
    });

    expect(evaluateBaselineAutoMerge(validInput({ qaVerifiedSha: '   ' }))).toMatchObject({
      allowed: false,
      reasonCode: 'missing_sha',
    });

    expect(
      evaluateBaselineAutoMerge(
        validInput({
          change: { id: '99', state: 'open', targetBranch: 'prd/10', headSha: undefined },
        }),
      ),
    ).toMatchObject({ allowed: false, reasonCode: 'missing_sha' });

    expect(
      evaluateBaselineAutoMerge(
        validInput({
          qaVerifiedSha: '1111111',
          change: { id: '99', state: 'open', targetBranch: 'prd/10', headSha: '2222222' },
        }),
      ),
    ).toMatchObject({ allowed: false, reasonCode: 'sha_mismatch' });
  });

  it('evaluates guardrails in deterministic order when multiple conditions fail', () => {
    const decision = evaluateBaselineAutoMerge({
      slice: { id: 'github:acme/api#11', executionMode: 'hitl', parentId: undefined },
      prd: undefined,
      change: { id: '99', state: 'closed', targetBranch: 'main', mergeState: 'conflict' },
      qaPassed: false,
      policyPassed: false,
      checksPassed: false,
    });
    expect(decision.reasonCode).toBe('execution_mode_hitl');
  });
});
