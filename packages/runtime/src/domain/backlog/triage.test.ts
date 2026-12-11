import { describe, expect, it } from 'vitest';
import { parseWorkItemId } from '../work-item/identity.js';
import type { GlobalWorkItem } from '../work-item/types.js';
import {
  DEFAULT_STALE_DAYS,
  evaluateBacklogTriage,
  type BacklogTriageInputItem,
} from './triage.js';

function makeWorkItem(
  rawId: string,
  overrides: Partial<BacklogTriageInputItem> = {},
): BacklogTriageInputItem {
  const parsed = parseWorkItemId(rawId);
  return {
    id: parsed.id,
    issueNumber: parsed.issueNumber,
    project: {
      platform: parsed.platform,
      projectKey: parsed.projectKey,
      name: parsed.projectKey.split('/').at(-1) ?? parsed.projectKey,
    },
    title: `Work item ${parsed.issueNumber}`,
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

describe('evaluateBacklogTriage', () => {
  const now = new Date('2026-12-11T00:00:00.000Z');

  it('uses DEFAULT_STALE_DAYS = 7 and reports clean healthy inventory with 0 findings', () => {
    expect(DEFAULT_STALE_DAYS).toBe(7);

    const items: GlobalWorkItem[] = [
      makeWorkItem('github:acme/api#1', {
        state: 'ready',
        tags: ['backend'],
        updatedAt: '2026-12-01T00:00:00.000Z',
      }),
      makeWorkItem('github:acme/api#2', {
        state: 'in_progress',
        updatedAt: '2026-12-04T00:00:00.000Z', // exactly 7 days old: not > staleDays
      }),
      makeWorkItem('github:acme/api#3', {
        state: 'blocked',
        updatedAt: '2026-12-05T00:00:00.000Z',
      }),
      makeWorkItem('github:acme/api#4', {
        state: 'done',
        updatedAt: '2026-10-01T00:00:00.000Z',
      }),
    ];

    const report = evaluateBacklogTriage(items, { now });
    expect(report).toEqual({
      scannedItems: 4,
      findingCount: 0,
      conflictingLabelCount: 0,
      staleBlockedCount: 0,
      staleInProgressCount: 0,
      findings: [],
      summary: 'Backlog healthy: scanned 4 item(s), 0 findings (stale threshold: 7d).',
    });
  });

  it('detects conflicting mode labels and multiple stage labels across tags and optional labels', () => {
    const conflictingMode = makeWorkItem('github:acme/api#10', {
      title: 'Both modes',
      state: 'ready',
      tags: ['mode::afk', 'mode::hitl', 'feature'],
    });
    const multipleStages = makeWorkItem('github:acme/web#11', {
      title: 'Two stages',
      state: 'in_progress',
      labels: ['stage::ready-for-issues', 'stage::afk-in-progress', 'mode::afk'],
      updatedAt: '2026-12-10T00:00:00.000Z',
    });
    const duplicatedAcrossArrays = makeWorkItem('github:acme/web#12', {
      title: 'Single stage duplicated across tags and labels',
      state: 'ready',
      tags: ['stage::ready-for-issues'],
      labels: ['stage::ready-for-issues', 'mode::afk'],
    });

    const report = evaluateBacklogTriage(
      [multipleStages, conflictingMode, duplicatedAcrossArrays],
      { now },
    );

    expect(report.scannedItems).toBe(3);
    expect(report.findingCount).toBe(2);
    expect(report.conflictingLabelCount).toBe(2);
    expect(report.staleBlockedCount).toBe(0);
    expect(report.staleInProgressCount).toBe(0);
    expect(report.findings).toEqual([
      {
        workItemId: 'github:acme/api#10',
        title: 'Both modes',
        projectKey: 'acme/api',
        category: 'conflicting_labels',
        state: 'ready',
        details: 'Conflicting workflow metadata labels detected: conflicting mode labels (mode::afk, mode::hitl)',
        recommendedAction: 'fix_conflicting_labels',
      },
      {
        workItemId: 'github:acme/web#11',
        title: 'Two stages',
        projectKey: 'acme/web',
        category: 'conflicting_labels',
        state: 'in_progress',
        details: 'Conflicting workflow metadata labels detected: multiple stage labels (stage::afk-in-progress, stage::ready-for-issues)',
        recommendedAction: 'fix_conflicting_labels',
      },
    ]);
  });

  it('detects stale blocked items with age thresholds for retry_or_revise vs close_or_reslice', () => {
    const blockedAtThreshold = makeWorkItem('github:acme/api#20', {
      state: 'blocked',
      updatedAt: '2026-12-04T00:00:00.000Z', // 7d -> not stale
    });
    const blockedRecentStale = makeWorkItem('github:acme/api#21', {
      title: 'Blocked 10d',
      state: 'blocked',
      updatedAt: '2026-12-01T00:00:00.000Z', // 10d (> 7, <= 14) -> retry_or_revise
    });
    const blockedAtDoubleThreshold = makeWorkItem('github:acme/api#22', {
      title: 'Blocked 14d',
      state: 'blocked',
      createdAt: '2026-11-27T00:00:00.000Z', // 14d (not > 14) -> retry_or_revise
    });
    const blockedVeryOld = makeWorkItem('github:acme/api#23', {
      title: 'Blocked 15d',
      state: 'blocked',
      createdAt: '2026-11-26T00:00:00.000Z', // 15d (> 14) -> close_or_reslice
    });
    const blockedNoTimestamp = makeWorkItem('github:acme/api#24', {
      state: 'blocked',
    });

    const report = evaluateBacklogTriage(
      [blockedAtThreshold, blockedRecentStale, blockedAtDoubleThreshold, blockedVeryOld, blockedNoTimestamp],
      { now, staleDays: 7 },
    );

    expect(report.findingCount).toBe(3);
    expect(report.staleBlockedCount).toBe(3);
    expect(report.findings).toEqual([
      {
        workItemId: 'github:acme/api#23',
        title: 'Blocked 15d',
        projectKey: 'acme/api',
        category: 'stale_blocked',
        state: 'blocked',
        ageDays: 15,
        details: "Item has been in 'blocked' state for 15 day(s) (stale threshold: 7d)",
        recommendedAction: 'close_or_reslice',
      },
      {
        workItemId: 'github:acme/api#22',
        title: 'Blocked 14d',
        projectKey: 'acme/api',
        category: 'stale_blocked',
        state: 'blocked',
        ageDays: 14,
        details: "Item has been in 'blocked' state for 14 day(s) (stale threshold: 7d)",
        recommendedAction: 'retry_or_revise',
      },
      {
        workItemId: 'github:acme/api#21',
        title: 'Blocked 10d',
        projectKey: 'acme/api',
        category: 'stale_blocked',
        state: 'blocked',
        ageDays: 10,
        details: "Item has been in 'blocked' state for 10 day(s) (stale threshold: 7d)",
        recommendedAction: 'retry_or_revise',
      },
    ]);
  });

  it('detects stale in_progress and verification items, sorts deterministically, and formats summary', () => {
    const staleInProgress = makeWorkItem('github:acme/api#30', {
      title: 'Stuck implementation',
      state: 'in_progress',
      updatedAt: '2026-12-01T00:00:00.000Z', // 10d
    });
    const staleVerification = makeWorkItem('github:acme/web#31', {
      title: 'Stuck QA',
      state: 'verification',
      updatedAt: '2026-12-02T12:00:00.000Z', // 8.5d
    });
    const customThresholdStale = makeWorkItem('github:acme/api#32', {
      title: 'Stale under 3d threshold',
      state: 'in_progress',
      updatedAt: '2026-12-07T00:00:00.000Z', // 4d
    });

    const report = evaluateBacklogTriage(
      [staleVerification, customThresholdStale, staleInProgress],
      { now, staleDays: 3 },
    );

    expect(report.findingCount).toBe(3);
    expect(report.staleInProgressCount).toBe(3);
    expect(report.findings.map(finding => [finding.workItemId, finding.ageDays, finding.recommendedAction])).toEqual([
      ['github:acme/api#30', 10, 'reclaim_or_resume'],
      ['github:acme/web#31', 8.5, 'reclaim_or_resume'],
      ['github:acme/api#32', 4, 'reclaim_or_resume'],
    ]);
    expect(report.summary).toContain('3 finding(s) across 3 scanned item(s)');
    expect(report.summary).toContain('3 stale in-progress/verification');
    expect(report.summary).toContain('stale threshold: 3d');
  });

  it('rejects negative or non-finite staleDays and invalid now Date', () => {
    expect(() => evaluateBacklogTriage([], { staleDays: -1, now })).toThrow(/staleDays/);
    expect(() => evaluateBacklogTriage([], { staleDays: Number.NaN, now })).toThrow(/staleDays/);
    expect(() => evaluateBacklogTriage([], { now: new Date('invalid') })).toThrow(/now/);
  });
});
