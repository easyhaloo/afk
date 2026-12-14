import type { GlobalWorkItem } from '../work-item/types.js';
import { BACKLOG_LABEL_PREFIX, BACKLOG_METADATA } from './initialization.js';
import { workItemProjectKey } from './schedule-scope.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const DEFAULT_STALE_DAYS = 7;

export type BacklogTriageCategory = 'conflicting_labels' | 'stale_blocked' | 'stale_in_progress';

export type BacklogTriageAction =
  | 'fix_conflicting_labels'
  | 'retry_or_revise'
  | 'reclaim_or_resume'
  | 'close_or_reslice';

export interface BacklogTriageFinding {
  workItemId: string;
  title: string;
  projectKey: string;
  category: BacklogTriageCategory;
  state?: string;
  ageDays?: number;
  details: string;
  recommendedAction: BacklogTriageAction;
}

export interface BacklogTriageReport {
  scannedItems: number;
  findingCount: number;
  conflictingLabelCount: number;
  staleBlockedCount: number;
  staleInProgressCount: number;
  findings: BacklogTriageFinding[];
  summary: string;
}

export type BacklogTriageInputItem = GlobalWorkItem & {
  updatedAt?: string;
  createdAt?: string;
  labels?: readonly string[];
};

export interface BacklogTriageEvaluationOptions {
  staleDays?: number;
  now?: Date;
}

const CATEGORY_ORDER: Record<BacklogTriageCategory, number> = {
  conflicting_labels: 0,
  stale_blocked: 1,
  stale_in_progress: 2,
};

function parseTimestampMs(raw: string | undefined): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function roundAgeDays(ageDays: number): number {
  return Math.round(ageDays * 100) / 100;
}

function collectCandidateLabels(item: BacklogTriageInputItem): string[] {
  const combined = [...(item.labels ?? []), ...item.tags];
  return [...new Set(combined)];
}

function detectLabelConflict(labels: readonly string[]): string | undefined {
  const hasAfkMode = labels.includes(BACKLOG_METADATA.executionModeLabels.afk);
  const hasHitlMode = labels.includes(BACKLOG_METADATA.executionModeLabels.hitl);
  const hasConflictingModes = hasAfkMode && hasHitlMode;

  const stageLabels = labels
    .filter(label => label.startsWith(BACKLOG_LABEL_PREFIX.state))
    .sort((left, right) => left.localeCompare(right));
  const hasMultipleStages = stageLabels.length > 1;

  if (!hasConflictingModes && !hasMultipleStages) {
    return undefined;
  }

  const reasons: string[] = [];
  if (hasConflictingModes) {
    reasons.push(
      `conflicting mode labels (${BACKLOG_METADATA.executionModeLabels.afk}, ${BACKLOG_METADATA.executionModeLabels.hitl})`,
    );
  }
  if (hasMultipleStages) {
    reasons.push(`multiple stage labels (${stageLabels.join(', ')})`);
  }
  return `Conflicting workflow metadata labels detected: ${reasons.join(' and ')}`;
}

function compareFindings(left: BacklogTriageFinding, right: BacklogTriageFinding): number {
  const categoryDiff = CATEGORY_ORDER[left.category] - CATEGORY_ORDER[right.category];
  if (categoryDiff !== 0) return categoryDiff;

  const ageDiff = (right.ageDays ?? -1) - (left.ageDays ?? -1);
  if (ageDiff !== 0) return ageDiff;

  const projectDiff = left.projectKey.localeCompare(right.projectKey);
  if (projectDiff !== 0) return projectDiff;

  return left.workItemId.localeCompare(right.workItemId);
}

function formatSummary(input: {
  scannedItems: number;
  findingCount: number;
  conflictingLabelCount: number;
  staleBlockedCount: number;
  staleInProgressCount: number;
  staleDays: number;
}): string {
  if (input.findingCount === 0) {
    return `Backlog healthy: scanned ${input.scannedItems} item(s), 0 findings (stale threshold: ${input.staleDays}d).`;
  }
  return [
    `Backlog triage found ${input.findingCount} finding(s) across ${input.scannedItems} scanned item(s):`,
    `${input.conflictingLabelCount} conflicting label(s),`,
    `${input.staleBlockedCount} stale blocked,`,
    `${input.staleInProgressCount} stale in-progress/verification`,
    `(stale threshold: ${input.staleDays}d).`,
  ].join(' ');
}

/**
 * Evaluate a global work-item inventory for workflow metadata label conflicts
 * and stale `blocked` / `in_progress` / `verification` items.
 */
export function evaluateBacklogTriage(
  items: ReadonlyArray<BacklogTriageInputItem>,
  options: BacklogTriageEvaluationOptions = {},
): BacklogTriageReport {
  const staleDays = options.staleDays ?? DEFAULT_STALE_DAYS;
  if (!Number.isFinite(staleDays) || staleDays < 0) {
    throw new Error(`staleDays must be a non-negative finite number, received ${staleDays}`);
  }

  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) {
    throw new Error('now must be a valid Date');
  }

  const findings: BacklogTriageFinding[] = [];
  let conflictingLabelCount = 0;
  let staleBlockedCount = 0;
  let staleInProgressCount = 0;

  for (const item of items) {
    const projectKey = item.project?.projectKey || workItemProjectKey(item.id) || '';
    const labels = collectCandidateLabels(item);

    const conflictDetails = detectLabelConflict(labels);
    if (conflictDetails) {
      conflictingLabelCount += 1;
      findings.push({
        workItemId: item.id,
        title: item.title,
        projectKey,
        category: 'conflicting_labels',
        ...(item.state !== undefined ? { state: item.state } : {}),
        details: conflictDetails,
        recommendedAction: 'fix_conflicting_labels',
      });
    }

    const timestampMs = parseTimestampMs(item.updatedAt) ?? parseTimestampMs(item.createdAt);
    if (timestampMs === undefined) continue;

    const rawAgeDays = Math.max(0, nowMs - timestampMs) / MS_PER_DAY;
    if (rawAgeDays <= staleDays) continue;

    const ageDays = roundAgeDays(rawAgeDays);
    if (item.state === 'blocked') {
      staleBlockedCount += 1;
      const recommendedAction: BacklogTriageAction =
        rawAgeDays > staleDays * 2 ? 'close_or_reslice' : 'retry_or_revise';
      findings.push({
        workItemId: item.id,
        title: item.title,
        projectKey,
        category: 'stale_blocked',
        state: item.state,
        ageDays,
        details: `Item has been in 'blocked' state for ${ageDays} day(s) (stale threshold: ${staleDays}d)`,
        recommendedAction,
      });
      continue;
    }

    if (item.state === 'in_progress' || item.state === 'verification') {
      staleInProgressCount += 1;
      findings.push({
        workItemId: item.id,
        title: item.title,
        projectKey,
        category: 'stale_in_progress',
        state: item.state,
        ageDays,
        details: `Item has been in '${item.state}' state for ${ageDays} day(s) (stale threshold: ${staleDays}d)`,
        recommendedAction: 'reclaim_or_resume',
      });
    }
  }

  findings.sort(compareFindings);

  const findingCount = findings.length;
  return {
    scannedItems: items.length,
    findingCount,
    conflictingLabelCount,
    staleBlockedCount,
    staleInProgressCount,
    findings,
    summary: formatSummary({
      scannedItems: items.length,
      findingCount,
      conflictingLabelCount,
      staleBlockedCount,
      staleInProgressCount,
      staleDays,
    }),
  };
}
