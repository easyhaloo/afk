import { describe, expect, it, vi } from 'vitest';
import { parseWorkItemId } from '../../domain/work-item/identity.js';
import type { GlobalWorkItem } from '../../domain/work-item/types.js';
import * as executionExports from '../../execution.js';
import { triageBacklogHealth } from './backlog-triage.js';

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

describe('triageBacklogHealth', () => {
  const now = new Date('2026-12-11T00:00:00.000Z');

  it('evaluates inventory, filters by project (bare or canonical), and avoids notifying when clean or notify=false', async () => {
    const apiBlocked = makeWorkItem('github:acme/api#1', {
      title: 'Stale API item',
      state: 'blocked',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    const webHealthy = makeWorkItem('github:acme/web#2', {
      title: 'Healthy Web item',
      state: 'ready',
      updatedAt: '2026-12-10T00:00:00.000Z',
    });
    const notify = vi.fn(async () => undefined);

    const webOnly = await triageBacklogHealth(
      { project: 'acme/web', notify: true },
      {
        inventory: async () => ({ items: [apiBlocked, webHealthy], diagnostics: [] }),
        notify,
        now: () => now,
      },
    );
    expect(webOnly.scannedItems).toBe(1);
    expect(webOnly.findingCount).toBe(0);
    expect(webOnly.notificationSent).toBe(false);
    expect(notify).not.toHaveBeenCalled();

    const apiCanonical = await triageBacklogHealth(
      { project: 'github:acme/api', notify: false },
      {
        inventory: async () => ({ items: [apiBlocked, webHealthy], diagnostics: [] }),
        notify,
        now: () => now,
      },
    );
    expect(apiCanonical.scannedItems).toBe(1);
    expect(apiCanonical.findingCount).toBe(1);
    expect(apiCanonical.staleBlockedCount).toBe(1);
    expect(apiCanonical.notificationSent).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it('sends notification when notify=true and findings exist, and returns notificationSent=false if notify fails', async () => {
    const staleInProgress = makeWorkItem('github:acme/api#5', {
      title: 'Stuck worker',
      state: 'in_progress',
      updatedAt: '2026-11-30T00:00:00.000Z',
    });
    const conflicting = makeWorkItem('github:acme/web#6', {
      title: 'Mode conflict',
      state: 'ready',
      tags: ['mode::afk', 'mode::hitl'],
    });
    const notify = vi.fn(async () => undefined);

    const result = await triageBacklogHealth(
      { notify: true, staleDays: 5 },
      {
        inventory: async () => ({ items: [staleInProgress, conflicting], diagnostics: [] }),
        notify,
        now: () => now,
      },
    );

    expect(result.findingCount).toBe(2);
    expect(result.conflictingLabelCount).toBe(1);
    expect(result.staleInProgressCount).toBe(1);
    expect(result.notificationSent).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({
      title: 'Backlog health triage: 2 finding(s)',
      body: expect.stringContaining('github:acme/api#5'),
    });

    const failingNotify = vi.fn(async () => {
      throw new Error('webhook down');
    });
    const degraded = await triageBacklogHealth(
      { notify: true },
      {
        inventory: async () => ({ items: [staleInProgress], diagnostics: [] }),
        notify: failingNotify,
        now: () => now,
      },
    );
    expect(degraded.findingCount).toBe(1);
    expect(degraded.notificationSent).toBe(false);
  });

  it('re-exports triage functions and constants from @afk/runtime/execution', () => {
    expect(executionExports.triageBacklogHealth).toBe(triageBacklogHealth);
    expect(typeof executionExports.evaluateBacklogTriage).toBe('function');
    expect(executionExports.DEFAULT_STALE_DAYS).toBe(7);
  });
});
