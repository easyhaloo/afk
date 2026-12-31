import { describe, expect, it, vi } from 'vitest';
import {
  buildLifecycleRecord,
  canonicalProjectOf,
  errorMessage,
  loadPrdContext,
  normalizeWorkItemId,
  resolveApplyDescription,
} from './prd-context.js';
import type { BacklogProvider } from '../../domain/backlog/index.js';

describe('prd-context', () => {
  it('formats errors and normalizes numeric work item IDs', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('raw')).toBe('raw');
    expect(normalizeWorkItemId('42', { platform: 'github', projectKey: 'org/repo' })).toBe('github:org/repo#42');
    expect(() => normalizeWorkItemId('not-an-id', { platform: 'github', projectKey: 'org/repo' })).toThrow();
  });

  it('parses canonical project keys with or without platform prefix', () => {
    expect(canonicalProjectOf('org/repo', 'github')).toEqual({
      platform: 'github',
      projectKey: 'org/repo',
      projectId: 'org/repo',
    });
    expect(canonicalProjectOf('gitlab:group/app', 'github')).toEqual({
      platform: 'gitlab',
      projectKey: 'group/app',
      projectId: 'group/app',
    });
  });

  it('loads PRD and non-PRD descendant slices from inventory', async () => {
    const context = await loadPrdContext('github:org/repo#1', {
      inventory: async () => ({
        items: [
          {
            id: 'github:org/repo#1',
            issueNumber: 1,
            project: { platform: 'github', projectKey: 'org/repo', name: 'repo' },
            title: 'PRD',
            managed: true,
            executionEligible: false,
            kind: 'prd',
            dependsOn: [],
            tags: [],
          },
          {
            id: 'github:org/repo#2',
            issueNumber: 2,
            project: { platform: 'github', projectKey: 'org/repo', name: 'repo' },
            title: 'Slice',
            managed: true,
            executionEligible: true,
            kind: 'feature',
            parentId: 'github:org/repo#1',
            dependsOn: [],
            tags: [],
          },
        ],
        diagnostics: [],
      }),
    });

    expect(context.prd.id).toBe('github:org/repo#1');
    expect(context.slices.map(slice => slice.id)).toEqual(['github:org/repo#2']);
  });

  it('builds lifecycle records preserving defaults and overrides', () => {
    const record = buildLifecycleRecord({
      prdId: 'github:org/repo#1',
      state: 'verifying_e2e',
      e2eMode: 'local',
      e2eReworkCycle: 2,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(record.version).toBe(1);
    expect(record.e2eMode).toBe('local');
    expect(record.e2eReworkCycle).toBe(2);
    expect(record.integrationRequests).toEqual([]);
  });

  it('prefers explicit applyDescription port over provider lookup', async () => {
    const apply = vi.fn().mockResolvedValue(undefined);
    const getProvider = vi.fn<[], Promise<BacklogProvider>>();
    const port = resolveApplyDescription({ applyDescription: apply }, getProvider);
    await port('github:org/repo#1', 'desc');
    expect(apply).toHaveBeenCalledWith('github:org/repo#1', 'desc');
    expect(getProvider).not.toHaveBeenCalled();
  });
});
