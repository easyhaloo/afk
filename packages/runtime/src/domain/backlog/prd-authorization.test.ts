import { describe, expect, it } from 'vitest';
import { parseWorkItemId } from '../work-item/identity.js';
import type { GlobalWorkItem } from '../work-item/types.js';
import { computePrdBodyDigest, evaluatePrdEntryContract } from './prd-entry-contract.js';
import {
  buildPrdAuthorizationRecord,
  formatApprovalEvidenceComment,
  parsePrdAuthorizationRecord,
  revokePrdAuthorizationRecord,
  upsertPrdAuthorizationBlock,
} from './prd-authorization.js';

const samplePrdBody = [
  '# PRD: Automated PRD Baseline Delivery',
  '',
  '## Functional Requirements',
  '| ID | Requirement | Acceptance Criteria |',
  '|---|---|---|',
  '| FR-001 | Authorize PRD baseline auto-merge | AC-001: Digest matches canonical PRD body |',
  '| FR-002 | Revoke stale authorization on edit | AC-002: Revoked authorization blocks merge |',
  '',
  '```markdown',
  '<!-- afk:prd-authorization {"version":1,"status":"authorized","prdId":"github:acme/prd#999","prdBodyDigest":"' +
    '0'.repeat(64) +
    '","requirementIds":["FR-999"],"scope":"prd_baseline_only","authorizedAt":"2026-01-01T00:00:00.000Z"} -->',
  '```',
].join('\n');

function makeItem(rawId: string, overrides: Partial<GlobalWorkItem> = {}): GlobalWorkItem {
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

describe('prd-authorization', () => {
  it('builds a valid baseline-only authorization record reusing canonical body digest and FR/AC IDs', () => {
    const now = new Date('2026-12-10T10:00:00.000Z');
    const record = buildPrdAuthorizationRecord({
      prdId: 'github:acme/prd#10',
      description: samplePrdBody,
      agent: 'claude',
      sessionId: 'sess-123',
      approvalEvidenceRef: 'https://github.com/acme/prd/issues/10#issuecomment-1',
      now,
    });

    expect(record).toEqual({
      version: 1,
      status: 'authorized',
      prdId: 'github:acme/prd#10',
      prdBodyDigest: computePrdBodyDigest(samplePrdBody),
      requirementIds: ['FR-001', 'FR-002', 'AC-001', 'AC-002'],
      scope: 'prd_baseline_only',
      authorizedAt: '2026-12-10T10:00:00.000Z',
      authorizedBy: { agent: 'claude', sessionId: 'sess-123' },
      approvalEvidenceRef: 'https://github.com/acme/prd/issues/10#issuecomment-1',
    });
    expect(record.requirementIds).not.toContain('FR-999');
  });

  it('upserts and parses authorization blocks cleanly without altering PRD content or code samples', () => {
    const record = buildPrdAuthorizationRecord({
      prdId: 'github:acme/prd#10',
      description: samplePrdBody,
      now: new Date('2026-12-10T10:00:00.000Z'),
    });

    const appended = upsertPrdAuthorizationBlock(samplePrdBody, record);
    expect(appended).toContain(samplePrdBody);
    expect(computePrdBodyDigest(appended)).toBe(computePrdBodyDigest(samplePrdBody));
    expect(parsePrdAuthorizationRecord(appended)).toEqual(record);

    const revoked = revokePrdAuthorizationRecord(
      record,
      'Requirement FR-002 changed',
      new Date('2026-12-10T11:00:00.000Z'),
    );
    const replaced = upsertPrdAuthorizationBlock(appended, revoked);
    expect(replaced).toContain('"prdId":"github:acme/prd#999"');
    expect(parsePrdAuthorizationRecord(replaced)).toEqual(revoked);
    expect(computePrdBodyDigest(replaced)).toBe(computePrdBodyDigest(samplePrdBody));
  });

  it('passes evaluatePrdEntryContract authorization check when upserted onto a PRD', () => {
    const prdBody = [
      '# PRD: Session Flow',
      '',
      '| ID | Requirement | AC |',
      '|---|---|---|',
      '| FR-001 | Login | AC-001: Returns 200 |',
    ].join('\n');
    const record = buildPrdAuthorizationRecord({
      prdId: 'github:acme/prd#10',
      description: prdBody,
      now: new Date('2026-12-10T10:00:00.000Z'),
    });
    const prd = makeItem('github:acme/prd#10', {
      kind: 'prd',
      description: upsertPrdAuthorizationBlock(prdBody, record),
    });
    const slice = makeItem('github:acme/api#11', {
      parentId: prd.id,
      description: [
        '## Acceptance Criteria',
        '- [ ] Login returns 200 -- test -- pnpm --filter @afk/api test',
        '',
        '## Traceability',
        '- Traces: FR-001, AC-001',
      ].join('\n'),
    });

    const report = evaluatePrdEntryContract({ prd, slices: [slice] });
    expect(report.passed).toBe(true);
    expect(report.checks.find(c => c.check === 'authorization')?.status).toBe('passed');
  });

  it('fails closed on missing, code-fenced, malformed, incomplete, or duplicate markers', () => {
    expect(parsePrdAuthorizationRecord(samplePrdBody)).toBeUndefined();
    expect(parsePrdAuthorizationRecord('<!-- afk:prd-authorization {not-json} -->')).toBeUndefined();
    expect(
      parsePrdAuthorizationRecord(
        '<!-- afk:prd-authorization {"version":2,"status":"authorized","prdId":"a#1","prdBodyDigest":"' +
          'a'.repeat(64) +
          '","requirementIds":[],"scope":"prd_baseline_only","authorizedAt":"2026-12-10T00:00:00Z"} -->',
      ),
    ).toBeUndefined();
    expect(
      parsePrdAuthorizationRecord(
        '<!-- afk:prd-authorization {"version":1,"status":"authorized","prdId":"a#1","prdBodyDigest":"short","requirementIds":[],"scope":"prd_baseline_only","authorizedAt":"2026-12-10T00:00:00Z"} -->',
      ),
    ).toBeUndefined();
    expect(
      parsePrdAuthorizationRecord(
        '<!-- afk:prd-authorization {"version":1,"status":"authorized","prdId":"a#1","prdBodyDigest":"' +
          'a'.repeat(64) +
          '","requirementIds":[],"scope":"integration_line","authorizedAt":"2026-12-10T00:00:00Z"} -->',
      ),
    ).toBeUndefined();

    const valid = buildPrdAuthorizationRecord({
      prdId: 'github:acme/prd#10',
      description: '# PRD\nFR-001\nAC-001',
      now: new Date('2026-12-10T10:00:00.000Z'),
    });
    const block = `<!-- afk:prd-authorization ${JSON.stringify(valid)} -->`;
    expect(parsePrdAuthorizationRecord(`${block}\n\n${block}`)).toBeUndefined();
  });

  it('handles comment-closing sequences inside revocation reason safely', () => {
    const base = buildPrdAuthorizationRecord({
      prdId: 'github:acme/prd#10',
      description: '# PRD\nFR-001\nAC-001',
      now: new Date('2026-12-10T10:00:00.000Z'),
    });
    const revoked = revokePrdAuthorizationRecord(base, 'superseded --> manual override', new Date('2026-12-10T11:00:00.000Z'));
    const updated = upsertPrdAuthorizationBlock('# PRD\nFR-001\nAC-001', revoked);
    expect(parsePrdAuthorizationRecord(updated)).toEqual(revoked);
  });

  it('formats an auditable approval evidence comment', () => {
    const comment = formatApprovalEvidenceComment({
      prdId: 'github:acme/prd#10',
      prdBodyDigest: 'a'.repeat(64),
      evidenceText: 'User approved in #prd-review: "LGTM for baseline auto-merge"',
      agent: 'codex',
      sessionId: 'sess-42',
      timestamp: '2026-12-10T12:00:00.000Z',
    });

    expect(comment).toContain('github:acme/prd#10');
    expect(comment).toContain('prd_baseline_only');
    expect(comment).toContain('a'.repeat(64));
    expect(comment).toContain('codex');
    expect(comment).toContain('sess-42');
    expect(comment).toContain('2026-12-10T12:00:00.000Z');
    expect(comment).toContain('User approved in #prd-review');
  });
});
