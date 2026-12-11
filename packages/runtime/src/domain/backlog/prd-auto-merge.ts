import type { BacklogItem } from './index.js';
import { parsePrdAuthorizationRecord } from './prd-authorization.js';
import { prdBaselineForParent } from './prd-baseline.js';
import { computePrdBodyDigest } from './prd-entry-contract.js';

export interface BaselineAutoMergeInput {
  slice: Pick<BacklogItem, 'id' | 'executionMode' | 'parentId'>;
  prd?: {
    id: string;
    kind?: 'prd';
    description?: string;
    issueNumber?: number;
  };
  change: {
    id: string;
    state: 'open' | 'merged' | 'closed';
    targetBranch: string;
    headSha?: string;
    mergeState?: string;
  };
  qaVerifiedSha?: string;
  qaPassed: boolean;
  policyPassed: boolean;
  checksPassed?: boolean;
  resolvedBaselineBranch?: string;
}

export interface BaselineAutoMergeDecision {
  allowed: boolean;
  reasonCode: string;
  reason: string;
  expectedSha?: string;
  targetBranch?: string;
  authorizationDigest?: string;
}

/**
 * Evaluate all six ADR-0040 guardrails in deterministic order before allowing
 * an AFK slice change request to auto-merge into its PRD baseline branch.
 */
export function evaluateBaselineAutoMerge(input: BaselineAutoMergeInput): BaselineAutoMergeDecision {
  // 1. Execution mode gate: HITL slices stop at the human merge gate.
  if (input.slice.executionMode !== 'afk') {
    return {
      allowed: false,
      reasonCode: 'execution_mode_hitl',
      reason: `Slice ${input.slice.id} has executionMode '${input.slice.executionMode}'; stopping at human merge gate`,
    };
  }

  // 2. PRD baseline branch gate: slice must belong to a PRD anchor and target
  // its resolved baseline branch (never an integration line or unrelated ref).
  const parentId = input.slice.parentId?.trim();
  if (!parentId) {
    return {
      allowed: false,
      reasonCode: 'missing_prd_parent',
      reason: `Slice ${input.slice.id} has no PRD parentId; baseline auto-merge requires a PRD anchor`,
    };
  }
  if (!input.prd) {
    return {
      allowed: false,
      reasonCode: 'missing_prd_anchor',
      reason: `PRD anchor '${parentId}' was not provided for slice ${input.slice.id}`,
    };
  }
  if (input.prd.kind !== 'prd') {
    return {
      allowed: false,
      reasonCode: 'invalid_prd_anchor',
      reason: `Parent work item ${input.prd.id} does not have kind 'prd'`,
    };
  }
  if (input.prd.id !== parentId) {
    return {
      allowed: false,
      reasonCode: 'prd_parent_mismatch',
      reason: `Slice ${input.slice.id} belongs to '${parentId}', not '${input.prd.id}'`,
    };
  }

  let resolvedBaselineBranch = input.resolvedBaselineBranch?.trim() || undefined;
  if (!resolvedBaselineBranch) {
    try {
      resolvedBaselineBranch = prdBaselineForParent(input.prd);
    } catch (error) {
      return {
        allowed: false,
        reasonCode: 'invalid_baseline_branch',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
  if (!resolvedBaselineBranch) {
    return {
      allowed: false,
      reasonCode: 'missing_baseline_branch',
      reason: `Could not resolve baseline branch for PRD ${input.prd.id}`,
    };
  }
  if (input.change.targetBranch !== resolvedBaselineBranch) {
    return {
      allowed: false,
      reasonCode: 'target_branch_mismatch',
      reason: `Change ${input.change.id} targets '${input.change.targetBranch}', expected PRD baseline '${resolvedBaselineBranch}'`,
    };
  }

  // 3. PRD authorization gate: valid active record bound to the current digest.
  const prdDescription = input.prd.description ?? '';
  const record = parsePrdAuthorizationRecord(prdDescription);
  if (!record) {
    return {
      allowed: false,
      reasonCode: 'missing_authorization',
      reason: `PRD ${input.prd.id} does not carry a valid authorization record`,
    };
  }
  if (record.status === 'revoked') {
    return {
      allowed: false,
      reasonCode: 'authorization_revoked',
      reason: record.revocationReason
        ? `PRD ${input.prd.id} authorization was revoked: ${record.revocationReason}`
        : `PRD ${input.prd.id} authorization was revoked`,
    };
  }
  if (record.status !== 'authorized') {
    return {
      allowed: false,
      reasonCode: 'authorization_not_authorized',
      reason: `PRD ${input.prd.id} authorization status must be 'authorized'`,
    };
  }
  if (record.prdId !== input.prd.id) {
    return {
      allowed: false,
      reasonCode: 'authorization_prd_mismatch',
      reason: `Authorization record belongs to '${record.prdId}', not '${input.prd.id}'`,
    };
  }
  if (record.scope !== 'prd_baseline_only') {
    return {
      allowed: false,
      reasonCode: 'invalid_authorization_scope',
      reason: `Authorization scope '${record.scope}' is not 'prd_baseline_only'`,
    };
  }
  const currentDigest = computePrdBodyDigest(prdDescription);
  if (record.prdBodyDigest.toLowerCase() !== currentDigest) {
    return {
      allowed: false,
      reasonCode: 'authorization_digest_mismatch',
      reason: `PRD ${input.prd.id} body changed after authorization (digest mismatch)`,
    };
  }

  // 4. Change state, mergeability, QA, policy, and CI checks gate.
  if (input.change.state !== 'open') {
    return {
      allowed: false,
      reasonCode: 'change_not_open',
      reason: `Change ${input.change.id} state is '${input.change.state}', expected 'open'`,
    };
  }
  if (input.change.mergeState === 'conflict') {
    return {
      allowed: false,
      reasonCode: 'merge_conflict',
      reason: `Change ${input.change.id} has merge conflicts`,
    };
  }
  if (!input.qaPassed) {
    return {
      allowed: false,
      reasonCode: 'qa_not_passed',
      reason: `QA verification has not passed for slice ${input.slice.id}`,
    };
  }
  if (!input.policyPassed) {
    return {
      allowed: false,
      reasonCode: 'policy_not_passed',
      reason: `Merge policy check has not passed for slice ${input.slice.id}`,
    };
  }
  if (!(input.checksPassed ?? true)) {
    return {
      allowed: false,
      reasonCode: 'checks_not_passed',
      reason: `Required checks have not passed for change ${input.change.id}`,
    };
  }

  // 5. Commit SHA pinning gate: QA-verified commit must match live PR/MR head.
  const qaVerifiedSha = input.qaVerifiedSha?.trim();
  const headSha = input.change.headSha?.trim();
  if (!qaVerifiedSha || !headSha) {
    return {
      allowed: false,
      reasonCode: 'missing_sha',
      reason: !qaVerifiedSha
        ? `QA verified commit SHA is missing for slice ${input.slice.id}`
        : `Change ${input.change.id} head SHA is missing`,
    };
  }
  if (qaVerifiedSha !== headSha) {
    return {
      allowed: false,
      reasonCode: 'sha_mismatch',
      reason: `Change ${input.change.id} head SHA '${headSha}' does not match QA verified SHA '${qaVerifiedSha}'`,
    };
  }

  // 6. All guardrails satisfied: return SHA-pinned baseline auto-merge decision.
  return {
    allowed: true,
    reasonCode: 'allowed',
    reason: `Slice ${input.slice.id} is authorized to auto-merge into PRD baseline '${resolvedBaselineBranch}' at SHA ${qaVerifiedSha}`,
    expectedSha: qaVerifiedSha,
    targetBranch: resolvedBaselineBranch,
    authorizationDigest: record.prdBodyDigest,
  };
}
