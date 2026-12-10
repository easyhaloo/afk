import { computePrdBodyDigest, stripPrdAuthorizationBlock } from './prd-entry-contract.js';

export interface PrdAuthorizationAuthorizedBy {
  agent?: string;
  sessionId?: string;
}

export interface PrdAuthorizationRecord {
  version: 1;
  status: 'authorized' | 'revoked';
  prdId: string;
  prdBodyDigest: string;
  requirementIds: string[];
  scope: 'prd_baseline_only';
  authorizedAt: string;
  authorizedBy?: PrdAuthorizationAuthorizedBy;
  approvalEvidenceRef?: string;
  revokedAt?: string;
  revocationReason?: string;
}

export interface BuildPrdAuthorizationInput {
  prdId: string;
  description: string;
  agent?: string;
  sessionId?: string;
  approvalEvidenceRef?: string;
  now?: Date;
}

export interface FormatApprovalEvidenceInput {
  prdId: string;
  prdBodyDigest: string;
  evidenceText: string;
  agent?: string;
  sessionId?: string;
  timestamp: string;
}

interface RawAuthorizationPayload {
  version?: unknown;
  status?: unknown;
  prdId?: unknown;
  prdBodyDigest?: unknown;
  requirementIds?: unknown;
  scope?: unknown;
  authorizedAt?: unknown;
  authorizedBy?: unknown;
  approvalEvidenceRef?: unknown;
  revokedAt?: unknown;
  revocationReason?: unknown;
}

interface RawAuthorizedByPayload {
  agent?: unknown;
  sessionId?: unknown;
}

interface FenceState {
  marker: '`' | '~';
  length: number;
}

const FR_ID_PATTERN = /\bFR-\d{3}\b/g;
const AC_ID_PATTERN = /\bAC-\d{3}\b/g;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;
const AUTHORIZATION_COMMENT_PATTERN = /<!--\s*afk:prd-authorization\b([\s\S]*?)-->/gi;

function nextFenceState(line: string, current: FenceState | null): { state: FenceState | null; toggled: boolean } {
  const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return { state: current, toggled: false };
  const fence = match[1];
  const rest = match[2];
  const marker = fence[0] as '`' | '~';
  if (!current) {
    if (marker === '`' && rest.includes('`')) return { state: null, toggled: false };
    return { state: { marker, length: fence.length }, toggled: true };
  }
  if (marker === current.marker && fence.length >= current.length && /^\s*$/.test(rest)) {
    return { state: null, toggled: true };
  }
  return { state: current, toggled: false };
}

function stripFencedCodeBlocks(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n');
  const kept: string[] = [];
  let fence: FenceState | null = null;
  for (const line of normalized.split('\n')) {
    const transition = nextFenceState(line, fence);
    fence = transition.state;
    if (transition.toggled || fence !== null) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

function transformOutsideCodeBlocks(text: string, transform: (chunk: string) => string): string {
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const result: string[] = [];
  let outsideBuffer: string[] = [];
  let fence: FenceState | null = null;

  const flushOutside = () => {
    if (!outsideBuffer.length) return;
    result.push(transform(outsideBuffer.join('\n')));
    outsideBuffer = [];
  };

  for (const line of lines) {
    const transition = nextFenceState(line, fence);
    if (transition.toggled && transition.state !== null) {
      flushOutside();
      fence = transition.state;
      result.push(line);
      continue;
    }
    if (transition.toggled && transition.state === null) {
      fence = null;
      result.push(line);
      continue;
    }
    fence = transition.state;
    if (fence !== null) {
      result.push(line);
    } else {
      outsideBuffer.push(line);
    }
  }
  flushOutside();

  return result.join('\n');
}

function extractRequirementIdsFromBody(description: string): string[] {
  const cleanBody = stripFencedCodeBlocks(stripPrdAuthorizationBlock(description));
  const frIds = [...new Set(cleanBody.match(FR_ID_PATTERN) ?? [])].sort();
  const acIds = [...new Set(cleanBody.match(AC_ID_PATTERN) ?? [])].sort();
  return [...frIds, ...acIds];
}

function renderAuthorizationComment(record: PrdAuthorizationRecord): string {
  // Escape HTML comment close sequences inside serialized JSON strings so
  // reasons or identifiers never prematurely close the comment block.
  const serialized = JSON.stringify(record).replace(/-->/g, '--\\u003e');
  return `<!-- afk:prd-authorization ${serialized} -->`;
}

function parseAuthorizedBy(raw: unknown): { valid: boolean; value?: PrdAuthorizationAuthorizedBy } {
  if (raw === undefined) return { valid: true };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { valid: false };
  }
  const candidate = raw as RawAuthorizedByPayload;
  if (candidate.agent !== undefined && typeof candidate.agent !== 'string') {
    return { valid: false };
  }
  if (candidate.sessionId !== undefined && typeof candidate.sessionId !== 'string') {
    return { valid: false };
  }
  const value: PrdAuthorizationAuthorizedBy = {
    ...(candidate.agent !== undefined ? { agent: candidate.agent } : {}),
    ...(candidate.sessionId !== undefined ? { sessionId: candidate.sessionId } : {}),
  };
  return { valid: true, value };
}

function validateAuthorizationPayload(raw: unknown): PrdAuthorizationRecord | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const candidate = raw as RawAuthorizationPayload;

  if (candidate.version !== 1) return undefined;
  if (candidate.status !== 'authorized' && candidate.status !== 'revoked') return undefined;
  if (typeof candidate.prdId !== 'string' || !candidate.prdId.trim()) return undefined;
  if (typeof candidate.prdBodyDigest !== 'string' || !SHA256_HEX_PATTERN.test(candidate.prdBodyDigest)) {
    return undefined;
  }
  if (
    !Array.isArray(candidate.requirementIds) ||
    candidate.requirementIds.some(id => typeof id !== 'string' || !id.trim())
  ) {
    return undefined;
  }
  if (candidate.scope !== 'prd_baseline_only') return undefined;
  if (typeof candidate.authorizedAt !== 'string' || !candidate.authorizedAt.trim()) return undefined;

  const authorizedBy = parseAuthorizedBy(candidate.authorizedBy);
  if (!authorizedBy.valid) return undefined;

  if (candidate.approvalEvidenceRef !== undefined && typeof candidate.approvalEvidenceRef !== 'string') {
    return undefined;
  }
  if (candidate.revokedAt !== undefined && typeof candidate.revokedAt !== 'string') {
    return undefined;
  }
  if (candidate.revocationReason !== undefined && typeof candidate.revocationReason !== 'string') {
    return undefined;
  }

  return {
    version: 1,
    status: candidate.status,
    prdId: candidate.prdId,
    prdBodyDigest: candidate.prdBodyDigest.toLowerCase(),
    requirementIds: [...candidate.requirementIds],
    scope: 'prd_baseline_only',
    authorizedAt: candidate.authorizedAt,
    ...(authorizedBy.value && (authorizedBy.value.agent !== undefined || authorizedBy.value.sessionId !== undefined)
      ? { authorizedBy: authorizedBy.value }
      : {}),
    ...(candidate.approvalEvidenceRef !== undefined ? { approvalEvidenceRef: candidate.approvalEvidenceRef } : {}),
    ...(candidate.revokedAt !== undefined ? { revokedAt: candidate.revokedAt } : {}),
    ...(candidate.revocationReason !== undefined ? { revocationReason: candidate.revocationReason } : {}),
  };
}

/**
 * Safely parse the `<!-- afk:prd-authorization {...} -->` JSON block outside
 * fenced code blocks. Fails closed (`undefined`) when missing, duplicated,
 * malformed, or invalid.
 */
export function parsePrdAuthorizationRecord(description: string): PrdAuthorizationRecord | undefined {
  const outsideCode = stripFencedCodeBlocks(description);
  const matches = [...outsideCode.matchAll(AUTHORIZATION_COMMENT_PATTERN)];
  if (matches.length !== 1) return undefined;

  const rawJson = matches[0][1].trim();
  if (!rawJson) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }

  return validateAuthorizationPayload(parsed);
}

/**
 * Replace an existing `<!-- afk:prd-authorization ... -->` block outside fenced
 * code blocks, or append a new one cleanly while preserving all PRD content.
 */
export function upsertPrdAuthorizationBlock(description: string, record: PrdAuthorizationRecord): string {
  const block = renderAuthorizationComment(record);
  let replaced = false;

  const updated = transformOutsideCodeBlocks(description, chunk =>
    chunk.replace(AUTHORIZATION_COMMENT_PATTERN, () => {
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

/**
 * Build a PRD baseline-only authorization record bound to the canonical body
 * digest and extracted FR/AC requirement IDs.
 */
export function buildPrdAuthorizationRecord(input: BuildPrdAuthorizationInput): PrdAuthorizationRecord {
  const hasActor = input.agent !== undefined || input.sessionId !== undefined;
  const authorizedBy: PrdAuthorizationAuthorizedBy | undefined = hasActor
    ? {
        ...(input.agent !== undefined ? { agent: input.agent } : {}),
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      }
    : undefined;

  return {
    version: 1,
    status: 'authorized',
    prdId: input.prdId,
    prdBodyDigest: computePrdBodyDigest(input.description),
    requirementIds: extractRequirementIdsFromBody(input.description),
    scope: 'prd_baseline_only',
    authorizedAt: (input.now ?? new Date()).toISOString(),
    ...(authorizedBy ? { authorizedBy } : {}),
    ...(input.approvalEvidenceRef !== undefined ? { approvalEvidenceRef: input.approvalEvidenceRef } : {}),
  };
}

/**
 * Transition an existing PRD authorization record to `revoked` with timestamp
 * and optional revocation reason.
 */
export function revokePrdAuthorizationRecord(
  existing: PrdAuthorizationRecord,
  reason?: string,
  now?: Date,
): PrdAuthorizationRecord {
  const trimmedReason = reason?.trim();
  return {
    ...existing,
    requirementIds: [...existing.requirementIds],
    ...(existing.authorizedBy ? { authorizedBy: { ...existing.authorizedBy } } : {}),
    status: 'revoked',
    revokedAt: (now ?? new Date()).toISOString(),
    ...(trimmedReason ? { revocationReason: trimmedReason } : {}),
  };
}

/**
 * Format an auditable PRD issue comment capturing approval evidence and the
 * canonical PRD body digest that was authorized.
 */
export function formatApprovalEvidenceComment(input: FormatApprovalEvidenceInput): string {
  const lines = [
    '<!-- afk:prd-approval-evidence:v1 -->',
    '## PRD Baseline Auto-Merge Authorization Evidence',
    '',
    `- **PRD:** \`${input.prdId}\``,
    '- **Scope:** `prd_baseline_only`',
    `- **Body Digest:** \`${input.prdBodyDigest}\``,
    `- **Timestamp:** \`${input.timestamp}\``,
  ];
  if (input.agent) {
    lines.push(`- **Agent:** \`${input.agent}\``);
  }
  if (input.sessionId) {
    lines.push(`- **Session:** \`${input.sessionId}\``);
  }
  lines.push('', '### Approval Evidence', '', input.evidenceText.trim());
  return lines.join('\n');
}
