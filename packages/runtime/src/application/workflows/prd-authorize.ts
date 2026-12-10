import { readFile } from 'node:fs/promises';
import type { BacklogProvider } from '../../domain/backlog/index.js';
import {
  buildPrdAuthorizationRecord,
  formatApprovalEvidenceComment,
  parsePrdAuthorizationRecord,
  revokePrdAuthorizationRecord,
  upsertPrdAuthorizationBlock,
  type PrdAuthorizationRecord,
} from '../../domain/backlog/prd-authorization.js';
import { parseCanonicalProject, parseWorkItemId } from '../../domain/work-item/identity.js';
import { logger } from '../../infrastructure/io/index.js';
import { assembleProviders } from '../../infrastructure/provider/assembly.js';
import { createTracker } from '../../infrastructure/provider/tracker-provider-factory.js';

export interface PrdAuthorizeOptions {
  prdId: string;
  approvalEvidencePath?: string;
  revoke?: boolean;
  reason?: string;
  agent?: string;
  sessionId?: string;
}

export interface PrdAuthorizeResult {
  prdId: string;
  status: 'authorized' | 'revoked';
  prdBodyDigest: string;
  requirementIds: string[];
  record: PrdAuthorizationRecord;
  notificationSent: boolean;
}

export type PrdAuthorizeBacklogProvider = BacklogProvider & {
  addComment?: (id: string, body: string) => Promise<void>;
  comment?: (id: string, body: string) => Promise<void>;
};

export interface PrdAuthorizeDependencies {
  backlog?: PrdAuthorizeBacklogProvider;
  notify?: (message: { title: string; body: string }) => Promise<void>;
  now?: () => Date;
}

async function resolveDefaultBacklogProvider(prdId: string): Promise<PrdAuthorizeBacklogProvider> {
  const { providers } = await assembleProviders({ workItemId: prdId });
  return providers.backlog;
}

async function postApprovalComment(
  prdId: string,
  issueNumber: number,
  platform: ReturnType<typeof parseWorkItemId>['platform'],
  projectKey: string,
  body: string,
  backlog: PrdAuthorizeBacklogProvider,
  usingDefaultProvider: boolean,
): Promise<void> {
  if (typeof backlog.addComment === 'function') {
    await backlog.addComment(prdId, body);
    return;
  }
  if (typeof backlog.comment === 'function') {
    await backlog.comment(prdId, body);
    return;
  }
  if (usingDefaultProvider) {
    const project = parseCanonicalProject(`${platform}:${projectKey}`);
    const tracker = await createTracker(project.projectId, undefined, project.platform, project.host);
    await tracker.addComment(issueNumber, body);
    return;
  }
  logger.warn({ prdId }, 'Backlog provider does not support comments; skipping approval evidence comment');
}

async function sendAuthorizationNotification(
  prdId: string,
  notify: PrdAuthorizeDependencies['notify'],
  message: { title: string; body: string },
): Promise<boolean> {
  if (!notify) return false;
  try {
    await notify(message);
    return true;
  } catch (error) {
    logger.warn({ prdId, error }, 'PRD authorization notification failed');
    return false;
  }
}

/**
 * Authorize or revoke baseline auto-merge for a canonical PRD work item.
 */
export async function authorizePrd(
  options: PrdAuthorizeOptions,
  dependencies: PrdAuthorizeDependencies = {},
): Promise<PrdAuthorizeResult> {
  const parsed = parseWorkItemId(options.prdId);
  const prdId = parsed.id;
  const timestamp = (dependencies.now ?? (() => new Date()))();
  const usingDefaultProvider = dependencies.backlog === undefined;

  if (!options.revoke) {
    const evidencePath = options.approvalEvidencePath?.trim();
    if (!evidencePath) {
      throw new Error('approvalEvidencePath is required when authorizing a PRD');
    }
    let evidenceText: string;
    try {
      evidenceText = await readFile(evidencePath, 'utf8');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to read approval evidence file '${evidencePath}': ${detail}`, { cause: error });
    }
    if (!evidenceText.trim()) {
      throw new Error(`Approval evidence file '${evidencePath}' is empty`);
    }

    const backlog = dependencies.backlog ?? await resolveDefaultBacklogProvider(prdId);
    const prd = await backlog.get(prdId);
    if (prd.kind !== 'prd') {
      throw new Error(`Work item ${prdId} must have kind 'prd' to authorize`);
    }

    const description = prd.description ?? '';
    const record = buildPrdAuthorizationRecord({
      prdId,
      description,
      ...(options.agent !== undefined ? { agent: options.agent } : {}),
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      approvalEvidenceRef: evidencePath,
      now: timestamp,
    });

    const commentBody = formatApprovalEvidenceComment({
      prdId,
      prdBodyDigest: record.prdBodyDigest,
      evidenceText: evidenceText.trim(),
      ...(options.agent !== undefined ? { agent: options.agent } : {}),
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      timestamp: timestamp.toISOString(),
    });
    await postApprovalComment(
      prdId,
      parsed.issueNumber,
      parsed.platform,
      parsed.projectKey,
      commentBody,
      backlog,
      usingDefaultProvider,
    );

    const updatedDescription = upsertPrdAuthorizationBlock(description, record);
    await backlog.applyDescription(prdId, updatedDescription);

    const notificationSent = await sendAuthorizationNotification(prdId, dependencies.notify, {
      title: `PRD baseline auto-merge authorized: ${prdId}`,
      body: [
        `PRD: ${prdId}`,
        `Scope: ${record.scope}`,
        `Body Digest: ${record.prdBodyDigest}`,
        `Requirement IDs: ${record.requirementIds.length ? record.requirementIds.join(', ') : '(none)'}`,
        `Revoke command: afk prd authorize --id ${prdId} --revoke`,
      ].join('\n'),
    });

    return {
      prdId,
      status: 'authorized',
      prdBodyDigest: record.prdBodyDigest,
      requirementIds: [...record.requirementIds],
      record,
      notificationSent,
    };
  }

  const backlog = dependencies.backlog ?? await resolveDefaultBacklogProvider(prdId);
  const prd = await backlog.get(prdId);
  if (prd.kind !== 'prd') {
    throw new Error(`Work item ${prdId} must have kind 'prd' to revoke authorization`);
  }

  const description = prd.description ?? '';
  const existing = parsePrdAuthorizationRecord(description);
  if (!existing) {
    throw new Error(`PRD ${prdId} does not have an authorization record to revoke`);
  }

  const record = revokePrdAuthorizationRecord(existing, options.reason, timestamp);
  const updatedDescription = upsertPrdAuthorizationBlock(description, record);
  await backlog.applyDescription(prdId, updatedDescription);

  const notificationSent = await sendAuthorizationNotification(prdId, dependencies.notify, {
    title: `PRD baseline auto-merge authorization revoked: ${prdId}`,
    body: [
      `PRD: ${prdId}`,
      'Status: revoked',
      `Body Digest: ${record.prdBodyDigest}`,
      ...(record.revocationReason ? [`Reason: ${record.revocationReason}`] : []),
    ].join('\n'),
  });

  return {
    prdId,
    status: 'revoked',
    prdBodyDigest: record.prdBodyDigest,
    requirementIds: [...record.requirementIds],
    record,
    notificationSent,
  };
}
