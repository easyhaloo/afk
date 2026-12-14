import { parseWorkItemId } from '../work-item/identity.js';
import type { GlobalWorkItem } from '../work-item/types.js';
import {
  evaluateE2eDeclaration,
  extractPrdRequirementIds,
  extractSliceTraceIds,
  stripFencedCodeBlocks,
  transformOutsideCodeBlocks,
  type PrdE2eDeclaration,
} from './prd-entry-contract.js';

export const PRD_LIFECYCLE_STATES = [
  'approved',
  'decomposed',
  'executing',
  'verifying_local',
  'awaiting_staging',
  'staging',
  'awaiting_merge',
  'delivered',
  'blocked',
] as const;

export type PrdLifecycleState = (typeof PRD_LIFECYCLE_STATES)[number];

export const DEFAULT_MAX_E2E_REWORK_CYCLES = 3;
export const DEFAULT_MAX_ENV_RETRIES = 2;

export interface PrdIntegrationRequestRecord {
  projectKey: string;
  changeId: string;
  url?: string;
  sourceBranch: string;
  targetBranch: string;
  state: 'open' | 'merged' | 'closed';
}

export interface PrdLifecycleRecord {
  version: 1;
  prdId: string;
  state: PrdLifecycleState;
  e2eMode?: 'local' | 'staging';
  e2eReworkCycle: number;
  maxE2eReworkCycles: number;
  envRetryCount: number;
  maxEnvRetries: number;
  waitReason?: string;
  lastError?: string;
  integrationRequests: PrdIntegrationRequestRecord[];
  updatedAt: string;
}

export interface PrdCoverageEntry {
  requirementId: string;
  sliceIds: string[];
  completedSliceIds: string[];
  covered: boolean;
  allIntegratedOrDone: boolean;
}

export interface PrdConvergenceEvaluation {
  readyToConverge: boolean;
  nextState?: 'verifying_local' | 'awaiting_staging';
  e2eMode?: 'local' | 'staging';
  blockedReason?: string;
  pendingSliceIds: string[];
  uncoveredFrIds: string[];
  danglingTraceIds: string[];
  coverageMatrix: PrdCoverageEntry[];
  targetProjects: string[];
}

interface RawIntegrationRequestPayload {
  projectKey?: unknown;
  changeId?: unknown;
  url?: unknown;
  sourceBranch?: unknown;
  targetBranch?: unknown;
  state?: unknown;
}

interface RawLifecyclePayload {
  version?: unknown;
  prdId?: unknown;
  state?: unknown;
  e2eMode?: unknown;
  e2eReworkCycle?: unknown;
  maxE2eReworkCycles?: unknown;
  envRetryCount?: unknown;
  maxEnvRetries?: unknown;
  waitReason?: unknown;
  lastError?: unknown;
  integrationRequests?: unknown;
  updatedAt?: unknown;
}

const LIFECYCLE_COMMENT_PATTERN = /<!--\s*afk:prd-lifecycle\s+([\s\S]*?)-->/gi;
const PRD_LIFECYCLE_STATE_SET = new Set<string>(PRD_LIFECYCLE_STATES);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function validateIntegrationRequest(raw: unknown): PrdIntegrationRequestRecord | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const candidate = raw as RawIntegrationRequestPayload;
  if (!isNonEmptyString(candidate.projectKey)) return undefined;
  if (!isNonEmptyString(candidate.changeId)) return undefined;
  if (candidate.url !== undefined && typeof candidate.url !== 'string') return undefined;
  if (!isNonEmptyString(candidate.sourceBranch)) return undefined;
  if (!isNonEmptyString(candidate.targetBranch)) return undefined;
  if (candidate.state !== 'open' && candidate.state !== 'merged' && candidate.state !== 'closed') {
    return undefined;
  }

  return {
    projectKey: candidate.projectKey,
    changeId: candidate.changeId,
    ...(candidate.url !== undefined ? { url: candidate.url } : {}),
    sourceBranch: candidate.sourceBranch,
    targetBranch: candidate.targetBranch,
    state: candidate.state,
  };
}

function validateLifecyclePayload(raw: unknown): PrdLifecycleRecord | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const candidate = raw as RawLifecyclePayload;

  if (candidate.version !== 1) return undefined;
  if (!isNonEmptyString(candidate.prdId)) return undefined;
  if (typeof candidate.state !== 'string' || !PRD_LIFECYCLE_STATE_SET.has(candidate.state)) {
    return undefined;
  }
  if (
    candidate.e2eMode !== undefined &&
    candidate.e2eMode !== 'local' &&
    candidate.e2eMode !== 'staging'
  ) {
    return undefined;
  }
  if (!isNonNegativeInteger(candidate.e2eReworkCycle)) return undefined;
  if (!isNonNegativeInteger(candidate.maxE2eReworkCycles)) return undefined;
  if (!isNonNegativeInteger(candidate.envRetryCount)) return undefined;
  if (!isNonNegativeInteger(candidate.maxEnvRetries)) return undefined;
  if (candidate.waitReason !== undefined && typeof candidate.waitReason !== 'string') return undefined;
  if (candidate.lastError !== undefined && typeof candidate.lastError !== 'string') return undefined;
  if (!Array.isArray(candidate.integrationRequests)) return undefined;
  if (!isNonEmptyString(candidate.updatedAt)) return undefined;

  const integrationRequests: PrdIntegrationRequestRecord[] = [];
  for (const entry of candidate.integrationRequests) {
    const validated = validateIntegrationRequest(entry);
    if (!validated) return undefined;
    integrationRequests.push(validated);
  }

  return {
    version: 1,
    prdId: candidate.prdId,
    state: candidate.state as PrdLifecycleState,
    ...(candidate.e2eMode !== undefined ? { e2eMode: candidate.e2eMode } : {}),
    e2eReworkCycle: candidate.e2eReworkCycle,
    maxE2eReworkCycles: candidate.maxE2eReworkCycles,
    envRetryCount: candidate.envRetryCount,
    maxEnvRetries: candidate.maxEnvRetries,
    ...(candidate.waitReason !== undefined ? { waitReason: candidate.waitReason } : {}),
    ...(candidate.lastError !== undefined ? { lastError: candidate.lastError } : {}),
    integrationRequests,
    updatedAt: candidate.updatedAt,
  };
}

function renderLifecycleComment(record: PrdLifecycleRecord): string {
  // Escape HTML comment close sequences inside serialized JSON strings so
  // error/wait messages never prematurely close the comment block.
  const serialized = JSON.stringify(record).replace(/-->/g, '--\\u003e');
  return `<!-- afk:prd-lifecycle ${serialized} -->`;
}

/**
 * Safely parse the `<!-- afk:prd-lifecycle {...} -->` JSON block outside
 * fenced code blocks. Fails closed (`undefined`) when missing, duplicated,
 * malformed, or invalid.
 */
export function parsePrdLifecycleRecord(description: string): PrdLifecycleRecord | undefined {
  const outsideCode = stripFencedCodeBlocks(description);
  const matches = [...outsideCode.matchAll(LIFECYCLE_COMMENT_PATTERN)];
  if (matches.length !== 1) return undefined;

  const rawJson = matches[0][1].trim();
  if (!rawJson) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }

  return validateLifecyclePayload(parsed);
}

/**
 * Replace an existing `<!-- afk:prd-lifecycle ... -->` block outside fenced
 * code blocks, or append a new one cleanly while preserving all PRD content.
 */
export function upsertPrdLifecycleBlock(description: string, record: PrdLifecycleRecord): string {
  const block = renderLifecycleComment(record);
  let replaced = false;

  const updated = transformOutsideCodeBlocks(description, chunk =>
    chunk.replace(LIFECYCLE_COMMENT_PATTERN, () => {
      if (!replaced) {
        replaced = true;
        return block;
      }
      return '';
    }),
  );

  if (replaced) return updated;

  const trimmedEnd = description.replace(/(?:\r?\n)+$/, '');
  if (!trimmedEnd.trim()) {
    return `${block}\n`;
  }
  return `${trimmedEnd}\n\n${block}\n`;
}

function sliceTargetProject(slice: GlobalWorkItem): string | undefined {
  if (slice.project?.platform && slice.project?.projectKey) {
    return `${slice.project.platform}:${slice.project.projectKey}`;
  }
  if (slice.project?.projectKey) {
    return slice.project.projectKey;
  }
  try {
    const parsed = parseWorkItemId(slice.id);
    return `${parsed.platform}:${parsed.projectKey}`;
  } catch {
    return undefined;
  }
}

function appendMapEntry(map: Map<string, string[]>, key: string, value: string): void {
  const existing = map.get(key);
  if (existing) {
    existing.push(value);
  } else {
    map.set(key, [value]);
  }
}

/**
 * Evaluate whether a PRD is ready to converge from slice execution into
 * PRD-level E2E verification (`verifying_local` or `awaiting_staging`) and
 * compute a deterministic FR/AC coverage matrix across target repositories.
 */
export function evaluatePrdConvergence(input: {
  prd: GlobalWorkItem;
  slices: GlobalWorkItem[];
  e2eConfig?: PrdE2eDeclaration;
}): PrdConvergenceEvaluation {
  const { prd, slices, e2eConfig } = input;
  const executableSlices = slices.filter(item => item.kind !== 'prd' && item.id !== prd.id);

  const { frIds: prdFrIds, acIds: prdAcIds } = extractPrdRequirementIds(prd.description ?? '');
  const prdFrSet = new Set(prdFrIds);
  const prdAcSet = new Set(prdAcIds);

  const slicesByRequirement = new Map<string, string[]>();
  const completedByRequirement = new Map<string, string[]>();
  const coveredFrs = new Set<string>();
  const dangling = new Set<string>();
  const pendingSliceIds: string[] = [];
  const targetProjectSet = new Set<string>();

  for (const slice of executableSlices) {
    const targetProject = sliceTargetProject(slice);
    if (targetProject) targetProjectSet.add(targetProject);

    const completed = slice.state === 'integrated' || slice.state === 'done';
    if (!completed) {
      pendingSliceIds.push(slice.id);
    }

    const traces = extractSliceTraceIds(slice.description);
    for (const frId of traces.frIds) {
      if (prdFrSet.has(frId)) {
        coveredFrs.add(frId);
        appendMapEntry(slicesByRequirement, frId, slice.id);
        if (completed) appendMapEntry(completedByRequirement, frId, slice.id);
      } else {
        dangling.add(frId);
      }
    }

    for (const acId of traces.acIds) {
      if (prdAcSet.has(acId)) {
        appendMapEntry(slicesByRequirement, acId, slice.id);
        if (completed) appendMapEntry(completedByRequirement, acId, slice.id);
      } else {
        dangling.add(acId);
      }
    }
  }

  const uncoveredFrIds = prdFrIds.filter(id => !coveredFrs.has(id));
  const danglingTraceIds = [...dangling].sort();
  const coverageMatrix: PrdCoverageEntry[] = [...prdFrIds, ...prdAcIds].map(requirementId => {
    const sliceIds = slicesByRequirement.get(requirementId) ?? [];
    const completedSliceIds = completedByRequirement.get(requirementId) ?? [];
    const covered = sliceIds.length > 0;
    return {
      requirementId,
      sliceIds,
      completedSliceIds,
      covered,
      allIntegratedOrDone: covered && completedSliceIds.length === sliceIds.length,
    };
  });
  const targetProjects = [...targetProjectSet].sort();

  const e2eResult = evaluateE2eDeclaration(prd.description ?? '', e2eConfig);
  const blockingReasons: string[] = [];

  if (executableSlices.length === 0) {
    blockingReasons.push('PRD has no decomposed implementation slices');
  }
  if (prdFrIds.length === 0) {
    blockingReasons.push('PRD must declare at least one FR-### functional requirement ID');
  }
  if (pendingSliceIds.length > 0) {
    blockingReasons.push(
      `${pendingSliceIds.length} slice(s) are not yet integrated or done: ${pendingSliceIds.join(', ')}`,
    );
  }
  if (uncoveredFrIds.length > 0) {
    blockingReasons.push(`uncovered PRD functional requirements: ${uncoveredFrIds.join(', ')}`);
  }
  if (danglingTraceIds.length > 0) {
    blockingReasons.push(`slices reference unknown PRD requirement IDs: ${danglingTraceIds.join(', ')}`);
  }

  if (e2eResult.e2eDeclarationStatus === 'invalid') {
    blockingReasons.push(e2eResult.check.message);
  } else if (
    e2eResult.e2eDeclarationStatus === 'deferred' &&
    executableSlices.length > 0 &&
    prdFrIds.length > 0 &&
    pendingSliceIds.length === 0 &&
    uncoveredFrIds.length === 0 &&
    danglingTraceIds.length === 0
  ) {
    blockingReasons.push(
      `PRD ${prd.id} is missing an e2eMode declaration ('local' or 'staging'); deferred at entry per ADR-0041 must be resolved before convergence`,
    );
  }

  const readyToConverge =
    blockingReasons.length === 0 &&
    e2eResult.e2eDeclarationStatus === 'valid' &&
    e2eResult.e2eMode !== undefined;
  const nextState = readyToConverge
    ? e2eResult.e2eMode === 'local'
      ? 'verifying_local'
      : 'awaiting_staging'
    : undefined;

  return {
    readyToConverge,
    ...(nextState !== undefined ? { nextState } : {}),
    ...(e2eResult.e2eMode !== undefined ? { e2eMode: e2eResult.e2eMode } : {}),
    ...(blockingReasons.length > 0 ? { blockedReason: blockingReasons.join('; ') } : {}),
    pendingSliceIds,
    uncoveredFrIds,
    danglingTraceIds,
    coverageMatrix,
    targetProjects,
  };
}

/**
 * Evaluate whether the PRD-level E2E rework budget permits starting another
 * forward-fix cycle (`e2eReworkCycle < maxE2eReworkCycles`).
 */
export function evaluateE2eReworkBudget(record: PrdLifecycleRecord): {
  allowed: boolean;
  nextCycle: number;
  reason?: string;
} {
  if (record.e2eReworkCycle < record.maxE2eReworkCycles) {
    return {
      allowed: true,
      nextCycle: record.e2eReworkCycle + 1,
    };
  }

  return {
    allowed: false,
    nextCycle: record.e2eReworkCycle,
    reason: `PRD ${record.prdId} has exhausted its E2E rework budget (${record.e2eReworkCycle}/${record.maxE2eReworkCycles} cycles)`,
  };
}

export interface PrdLocalE2eConfig {
  isolate?: boolean;
  startCommand: string[];
  healthUrl?: string;
  healthTimeoutMs?: number;
  verificationCommands: string[][];
  env?: Array<{ key: string; value: string }>;
}

export interface PrdE2eFailedCheck {
  name: string;
  message: string;
  evidence?: string;
}

/**
 * Build a structured backlog slice draft for resolving attributable merge
 * conflicts encountered while syncing the integration branch into a PRD
 * baseline branch.
 */
export function buildBaselineConflictSliceDraft(input: {
  prdId: string;
  projectKey: string;
  baselineBranch: string;
  integrationBranch: string;
  conflictFiles: string[];
}): { title: string; description: string } {
  const files = [...new Set(input.conflictFiles.map(file => file.trim()).filter(Boolean))];
  const fileLines = files.length > 0 ? files.map(file => `- \`${file}\``) : ['- (none listed)'];

  const title = `Resolve baseline merge conflict in ${input.projectKey} (${input.integrationBranch} -> ${input.baselineBranch})`;
  const description = [
    '# Baseline Merge Conflict Resolution',
    '',
    `- **PRD:** \`${input.prdId}\``,
    `- **Project:** \`${input.projectKey}\``,
    `- **Baseline Branch:** \`${input.baselineBranch}\``,
    `- **Integration Branch:** \`${input.integrationBranch}\``,
    '',
    '## Conflict Files',
    ...fileLines,
    '',
    '## Acceptance Criteria',
    `- [ ] Merge \`${input.integrationBranch}\` into \`${input.baselineBranch}\` and resolve all conflicting files without conflict markers -- test -- git diff --check`,
    `- [ ] Confirm \`${input.integrationBranch}\` is merged into \`${input.baselineBranch}\` cleanly -- log -- git merge-base --is-ancestor ${input.integrationBranch} HEAD`,
  ].join('\n');

  return { title, description };
}

function sanitizeDraftInlineText(value: string): string {
  return value
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+--\s+/g, ' - ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateDraftText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function sanitizeDraftEvidence(evidence: string): string {
  return truncateDraftText(evidence.replace(/\r\n?/g, '\n').trim(), 4000).replace(/```/g, "'''");
}

/**
 * Build a structured E2E rework slice draft when PRD-level verification fails
 * within the rework budget, including context, failure evidence, and valid
 * 3-field machine-checkable acceptance criteria.
 */
export function buildE2eReworkSliceDraft(input: {
  prdId: string;
  mode: 'local' | 'staging';
  cycle: number;
  failedChecks: PrdE2eFailedCheck[];
  projectKey?: string;
}): { title: string; description: string } {
  const projectKey = input.projectKey?.trim();
  const projectSuffix = projectKey ? ` in ${projectKey}` : '';
  const title = `Resolve ${input.mode} E2E failure for ${input.prdId}${projectSuffix} (cycle ${input.cycle})`;

  const contextLines = [
    '## Context',
    `- **PRD:** \`${input.prdId}\``,
    ...(projectKey ? [`- **Project:** \`${projectKey}\``] : []),
    `- **E2E Mode:** \`${input.mode}\``,
    `- **Rework Cycle:** ${input.cycle}`,
  ];

  const evidenceLines = ['## E2E Failure Evidence'];
  if (input.failedChecks.length === 0) {
    evidenceLines.push('- (no failed check details recorded)');
  } else {
    for (const check of input.failedChecks) {
      const name = sanitizeDraftInlineText(check.name) || 'unnamed check';
      const message = sanitizeDraftInlineText(check.message) || 'Verification check failed';
      evidenceLines.push(`- **${name}:** ${message}`);
      const trimmedEvidence = check.evidence?.trim();
      if (trimmedEvidence) {
        evidenceLines.push('  ```text');
        for (const line of sanitizeDraftEvidence(trimmedEvidence).split('\n')) {
          evidenceLines.push(`  ${line}`);
        }
        evidenceLines.push('  ```');
      }
    }
  }

  const acLines = ['## Acceptance Criteria'];
  if (input.failedChecks.length === 0) {
    acLines.push(
      `- [ ] Fix ${input.mode} E2E failure for ${input.prdId} (cycle ${input.cycle}) -- test -- pnpm test`,
    );
  } else {
    for (const check of input.failedChecks) {
      const name = truncateDraftText(sanitizeDraftInlineText(check.name) || 'unnamed check', 80);
      const message = truncateDraftText(
        sanitizeDraftInlineText(check.message) || 'Verification check failed',
        120,
      );
      acLines.push(
        `- [ ] Fix ${input.mode} E2E failure for ${name}: ${message} -- test -- pnpm test`,
      );
    }
    acLines.push(
      `- [ ] Re-verify ${input.mode} E2E suite passes for ${input.prdId} (cycle ${input.cycle}) -- test -- pnpm test`,
    );
  }

  const description = [...contextLines, '', ...evidenceLines, '', ...acLines].join('\n');
  return { title, description };
}
