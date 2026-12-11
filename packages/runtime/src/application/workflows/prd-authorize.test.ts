import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BacklogItem, BacklogProvider } from '../../domain/backlog/index.js';
import { parsePrdAuthorizationRecord } from '../../domain/backlog/prd-authorization.js';
import { computePrdBodyDigest } from '../../domain/backlog/prd-entry-contract.js';
import { authorizePrd, type PrdAuthorizeBacklogProvider } from './prd-authorize.js';

const PRD_ID = 'github:acme/prd#27';
const PRD_DESCRIPTION = [
  '# PRD: Authorization Workflow',
  '',
  '| Requirement ID | Requirement | Acceptance Criteria |',
  '|---|---|---|',
  '| FR-001 | Authorize PRD baseline auto-merge | AC-001: Digest bound to PRD body |',
  '| FR-002 | Support instant revocation | AC-002: Revoked block halts auto-merge |',
].join('\n');

let tempDir: string | undefined;

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

function createMockBacklog(initialOverrides: Partial<BacklogItem> = {}) {
  let current: BacklogItem = {
    id: PRD_ID,
    issueNumber: 27,
    kind: 'prd',
    title: 'PRD: Authorization Workflow',
    description: PRD_DESCRIPTION,
    dependsOn: [],
    executionMode: 'hitl',
    tags: [],
    branchName: 'afk/backlog-27',
    providerRef: PRD_ID,
    ...initialOverrides,
  };
  const comments: Array<{ id: string; body: string }> = [];

  const backlog: PrdAuthorizeBacklogProvider = {
    get: vi.fn(async (id: string) => {
      if (id !== current.id) throw new Error(`backlog item not found: ${id}`);
      return { ...current };
    }),
    list: vi.fn(async () => [{ ...current }]),
    planCreate: vi.fn(async () => { throw new Error('not implemented'); }),
    create: vi.fn(async () => { throw new Error('not implemented'); }),
    claim: vi.fn(async () => null),
    transition: vi.fn(async () => undefined),
    setExecutionMode: vi.fn(async () => undefined),
    createRework: vi.fn(async () => { throw new Error('not implemented'); }),
    getActiveRework: vi.fn(async () => undefined),
    resolveRework: vi.fn(async () => undefined),
    reviseRework: vi.fn(async () => { throw new Error('not implemented'); }),
    addTag: vi.fn(async () => undefined),
    removeTag: vi.fn(async () => undefined),
    applyRelationUpdate: vi.fn(async () => undefined),
    applyRole: vi.fn(async () => undefined),
    applyMode: vi.fn(async () => undefined),
    applyExecutionBase: vi.fn(async () => undefined),
    applyPrdBaseline: vi.fn(async () => undefined),
    applyDescription: vi.fn(async (_id: string, description: string) => {
      current = { ...current, description };
    }),
    initialize: vi.fn(async () => undefined),
    isRunnable: vi.fn(async () => false),
    explainRunnability: vi.fn(async () => ({ runnable: false, reason: 'not_execution_eligible', blockedBy: [] })),
    addComment: vi.fn(async (id: string, body: string) => {
      comments.push({ id, body });
    }),
  } satisfies Partial<BacklogProvider> & PrdAuthorizeBacklogProvider as PrdAuthorizeBacklogProvider;

  return {
    backlog,
    comments,
    readCurrent: () => current,
  };
}

describe('authorizePrd', () => {
  it('writes an authorization block, posts approval evidence comment, and notifies best-effort', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'afk-prd-auth-'));
    const evidencePath = join(tempDir, 'approval.txt');
    const evidenceText = 'Question: Approve PRD #27?\nOptions: Approve / Revise\nUser: Approve';
    await writeFile(evidencePath, `${evidenceText}\n`, 'utf8');

    const { backlog, comments, readCurrent } = createMockBacklog();
    const notify = vi.fn(async () => undefined);
    const fixedNow = new Date('2026-12-10T11:00:00.000Z');

    const result = await authorizePrd(
      {
        prdId: PRD_ID,
        approvalEvidencePath: evidencePath,
        agent: 'claude-code',
        sessionId: 'session-42',
      },
      { backlog, notify, now: () => fixedNow },
    );

    const expectedDigest = computePrdBodyDigest(PRD_DESCRIPTION);
    expect(result).toMatchObject({
      prdId: PRD_ID,
      status: 'authorized',
      prdBodyDigest: expectedDigest,
      requirementIds: ['FR-001', 'FR-002', 'AC-001', 'AC-002'],
      notificationSent: true,
      record: {
        version: 1,
        status: 'authorized',
        prdId: PRD_ID,
        prdBodyDigest: expectedDigest,
        requirementIds: ['FR-001', 'FR-002', 'AC-001', 'AC-002'],
        scope: 'prd_baseline_only',
        authorizedAt: '2026-12-10T11:00:00.000Z',
        authorizedBy: { agent: 'claude-code', sessionId: 'session-42' },
        approvalEvidenceRef: evidencePath,
      },
    });

    expect(backlog.applyDescription).toHaveBeenCalledTimes(1);
    const updatedDescription = readCurrent().description ?? '';
    expect(parsePrdAuthorizationRecord(updatedDescription)).toEqual(result.record);

    expect(comments).toHaveLength(1);
    expect(comments[0].id).toBe(PRD_ID);
    expect(comments[0].body).toContain(expectedDigest);
    expect(comments[0].body).toContain(evidenceText);
    expect(comments[0].body).toContain('claude-code');
    expect(comments[0].body).toContain('session-42');

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      title: expect.stringContaining(PRD_ID),
      body: expect.stringContaining(`afk prd authorize --id ${PRD_ID} --revoke`),
    }));
  });

  it('fails when approvalEvidencePath is missing, unreadable, or empty', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'afk-prd-auth-'));
    const emptyPath = join(tempDir, 'empty.txt');
    await writeFile(emptyPath, '   \n\t ', 'utf8');
    const missingPath = join(tempDir, 'does-not-exist.txt');

    const { backlog } = createMockBacklog();

    await expect(authorizePrd({ prdId: PRD_ID }, { backlog })).rejects.toThrow(/approvalEvidencePath/i);
    await expect(authorizePrd({ prdId: PRD_ID, approvalEvidencePath: missingPath }, { backlog })).rejects.toThrow(/Failed to read approval evidence/i);
    await expect(authorizePrd({ prdId: PRD_ID, approvalEvidencePath: emptyPath }, { backlog })).rejects.toThrow(/empty/i);
    expect(backlog.applyDescription).not.toHaveBeenCalled();
  });

  it('keeps authorization succeeding when notification delivery fails (best-effort)', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'afk-prd-auth-'));
    const evidencePath = join(tempDir, 'approval.txt');
    await writeFile(evidencePath, 'User: Approve', 'utf8');

    const { backlog } = createMockBacklog();
    const notify = vi.fn(async () => { throw new Error('webhook unavailable'); });

    const result = await authorizePrd(
      { prdId: PRD_ID, approvalEvidencePath: evidencePath },
      { backlog, notify },
    );

    expect(result.status).toBe('authorized');
    expect(result.notificationSent).toBe(false);
    expect(backlog.applyDescription).toHaveBeenCalledTimes(1);
  });

  it('revokes an existing authorization record and notifies best-effort', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'afk-prd-auth-'));
    const evidencePath = join(tempDir, 'approval.txt');
    await writeFile(evidencePath, 'User: Approve', 'utf8');

    const { backlog, readCurrent } = createMockBacklog();
    await authorizePrd(
      { prdId: PRD_ID, approvalEvidencePath: evidencePath },
      { backlog, now: () => new Date('2026-12-10T10:00:00.000Z') },
    );

    const notify = vi.fn(async () => undefined);
    const revokeTime = new Date('2026-12-10T12:00:00.000Z');
    const revoked = await authorizePrd(
      { prdId: PRD_ID, revoke: true, reason: 'Scope revised' },
      { backlog, notify, now: () => revokeTime },
    );

    expect(revoked).toMatchObject({
      prdId: PRD_ID,
      status: 'revoked',
      notificationSent: true,
      record: {
        status: 'revoked',
        revokedAt: '2026-12-10T12:00:00.000Z',
        revocationReason: 'Scope revised',
      },
    });
    expect(parsePrdAuthorizationRecord(readCurrent().description ?? '')).toEqual(revoked.record);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      title: expect.stringContaining('revoked'),
      body: expect.stringContaining('Scope revised'),
    }));
  });

  it('rejects revocation when no existing authorization record is present or item is not a PRD', async () => {
    const { backlog } = createMockBacklog();
    await expect(authorizePrd({ prdId: PRD_ID, revoke: true }, { backlog })).rejects.toThrow(/no.*authorization record/i);

    const { backlog: sliceBacklog } = createMockBacklog({ kind: undefined });
    await expect(authorizePrd({ prdId: PRD_ID, revoke: true }, { backlog: sliceBacklog })).rejects.toThrow(/kind 'prd'/i);
  });
});
