import { Command } from 'commander';
import {
  authorizePrd,
  checkPrdEntryContract,
  convergePrdBaseline,
  getPrdStatus,
  publishPrdIntegrationRequests,
  reconcilePrdDelivery,
} from '@afk/runtime/execution';
import type { CommandRegistrationContext } from '../command-registry.js';
import { detail, handleCommandError, success, warning } from '../output.js';

type PrdEntryCheckReport = Awaited<ReturnType<typeof checkPrdEntryContract>>;
type PrdAuthorizeResult = Awaited<ReturnType<typeof authorizePrd>>;
type PrdStatusReport = Awaited<ReturnType<typeof getPrdStatus>>;
type PrdConvergeBaselineResult = Awaited<ReturnType<typeof convergePrdBaseline>>;
type PrdPublishRequestsResult = Awaited<ReturnType<typeof publishPrdIntegrationRequests>>;
type PrdReconcileDeliveryResult = Awaited<ReturnType<typeof reconcilePrdDelivery>>;
type CheckStatus = PrdEntryCheckReport['checks'][number]['status'];

const CHECK_STATUS_LABELS: Record<CheckStatus, string> = {
  passed: '[PASS]',
  failed: '[FAIL]',
  deferred: '[DEFERRED]',
};

function formatCheckLine(check: PrdEntryCheckReport['checks'][number]): string {
  return `${CHECK_STATUS_LABELS[check.status]} ${check.check}: ${check.message}`;
}

function renderEntryCheckReport(report: PrdEntryCheckReport): void {
  if (report.passed) success(`PRD entry contract passed for ${report.prdId}`);
  else warning(`PRD entry contract failed for ${report.prdId}`);

  if (report.baselineBranch) detail(`Baseline branch: ${report.baselineBranch}`);
  detail(`PRD FRs: ${report.prdFrIds.length}; ACs: ${report.prdAcIds.length}; E2E: ${report.e2eDeclarationStatus}`);

  for (const check of report.checks) {
    const line = formatCheckLine(check);
    if (check.status === 'failed') warning(line);
    else detail(line);
    for (const entry of check.details ?? []) detail(`  ${entry}`);
  }

  if (report.uncoveredFrIds.length) {
    warning(`Uncovered FRs: ${report.uncoveredFrIds.join(', ')}`);
  }
  if (report.danglingTraceIds.length) {
    warning(`Dangling traces: ${report.danglingTraceIds.join(', ')}`);
  }
  for (const violation of report.sliceDorViolations) {
    warning(`Slice DoR violation (${violation.workItemId}): ${violation.reasons.join('; ')}`);
  }
}

function renderAuthorizeResult(result: PrdAuthorizeResult): void {
  if (result.status === 'authorized') {
    success(`PRD baseline auto-merge authorized for ${result.prdId}`);
  } else {
    success(`PRD baseline auto-merge authorization revoked for ${result.prdId}`);
  }

  detail(`Status: ${result.status}`);
  detail(`PRD body digest: ${result.prdBodyDigest}`);
  if (result.requirementIds.length) {
    detail(`Requirement IDs: ${result.requirementIds.join(', ')}`);
  }
  detail(`Notification sent: ${result.notificationSent ? 'yes' : 'no'}`);
}

function renderPrdStatusReport(report: PrdStatusReport): void {
  if (report.state === 'blocked') {
    warning(`PRD ${report.prdId} status: ${report.state}`);
  } else {
    success(`PRD ${report.prdId} status: ${report.state}`);
  }

  if (report.baselineBranch) {
    detail(`Baseline branch: ${report.baselineBranch}`);
  }
  detail(`E2E mode: ${report.e2eMode ?? 'unspecified'}; rework cycle: ${report.e2eReworkCycle}/${report.maxE2eReworkCycles}`);
  if (report.waitReason) {
    detail(`Wait reason: ${report.waitReason}`);
  }

  const { total, integrated, done, active, blocked } = report.sliceCounts;
  detail(`Slices: total=${total}, integrated=${integrated}, done=${done}, active=${active}, blocked=${blocked}`);
  if (report.pendingSliceIds.length) {
    detail(`Pending slices: ${report.pendingSliceIds.join(', ')}`);
  }

  const totalReqs = report.coverageMatrix.length;
  const coveredReqs = report.coverageMatrix.filter(entry => entry.covered).length;
  const integratedReqs = report.coverageMatrix.filter(entry => entry.allIntegratedOrDone).length;
  detail(`Coverage matrix: ${coveredReqs}/${totalReqs} covered, ${integratedReqs}/${totalReqs} integrated/done`);

  const uncoveredReqs = report.coverageMatrix
    .filter(entry => !entry.covered)
    .map(entry => entry.requirementId);
  if (uncoveredReqs.length) {
    warning(`Uncovered requirements: ${uncoveredReqs.join(', ')}`);
  }

  if (!report.integrationRequests.length) {
    detail('Integration MRs: none');
    return;
  }

  detail(`Integration MRs (${report.integrationRequests.length}):`);
  for (const request of report.integrationRequests) {
    const link = request.url ? ` (${request.url})` : '';
    detail(`  ${request.projectKey} [${request.state}] ${request.changeId}: ${request.sourceBranch} -> ${request.targetBranch}${link}`);
  }
}

function renderConvergeBaselineResult(result: PrdConvergeBaselineResult): void {
  if (result.converged) {
    success(`PRD baseline converged for ${result.prdId} (${result.state})`);
  } else {
    warning(`PRD baseline not converged for ${result.prdId} (${result.state})`);
  }

  detail(`Baseline branch: ${result.baselineBranch}`);
  if (result.syncedProjects.length) {
    detail(`Synced projects: ${result.syncedProjects.join(', ')}`);
  }
  if (result.conflictSliceIds.length) {
    warning(`Conflict slices: ${result.conflictSliceIds.join(', ')}`);
  }
  if (result.evaluation.blockedReason) {
    warning(`Blocked reason: ${result.evaluation.blockedReason}`);
  }
  if (result.evaluation.pendingSliceIds.length) {
    detail(`Pending slices: ${result.evaluation.pendingSliceIds.join(', ')}`);
  }
  if (result.evaluation.uncoveredFrIds.length) {
    warning(`Uncovered FRs: ${result.evaluation.uncoveredFrIds.join(', ')}`);
  }
}

function renderPublishRequestsResult(result: PrdPublishRequestsResult): void {
  success(`Published PRD integration requests for ${result.prdId} (${result.state})`);
  if (!result.requests.length) {
    detail('Integration requests: none');
    return;
  }

  detail(`Integration requests (${result.requests.length}):`);
  for (const request of result.requests) {
    const link = request.url ? ` (${request.url})` : '';
    detail(`  ${request.projectKey} [${request.state}] ${request.changeId}${link}`);
  }
}

function renderReconcileDeliveryResult(result: PrdReconcileDeliveryResult): void {
  if (result.delivered) {
    success(`PRD ${result.prdId} delivered (${result.state})`);
  } else {
    warning(`PRD ${result.prdId} delivery pending (${result.state})`);
  }

  if (result.transitionedSliceIds.length) {
    detail(`Transitioned slices: ${result.transitionedSliceIds.join(', ')}`);
  }
  if (result.pendingProjects.length) {
    detail(`Pending projects: ${result.pendingProjects.join(', ')}`);
  }
}

export function registerPrdCommands(program: Command, _composition: CommandRegistrationContext = {}): void {
  const prd = program.command('prd')
    .description('Manage, authorize, verify, and converge PRDs');

  prd.command('check')
    .description('Verify a PRD entry contract before scheduling execution')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--json', 'Emit the entry check report as JSON')
    .action(async options => {
      try {
        const report = await checkPrdEntryContract({ prdId: options.id });
        if (options.json) console.log(JSON.stringify(report, null, 2));
        else renderEntryCheckReport(report);
        if (!report.passed) process.exitCode = 1;
      } catch (error) {
        handleCommandError(error);
      }
    });

  prd.command('authorize')
    .description('Authorize or revoke PRD baseline auto-merge for an approved PRD')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--approval-evidence <path>', 'Path to approval evidence file (required when authorizing)')
    .option('--revoke', 'Revoke an existing PRD baseline auto-merge authorization')
    .option('--reason <text>', 'Reason for revocation')
    .option('--agent <name>', 'Agent name recording the authorization')
    .option('--session <id>', 'Session ID recording the authorization')
    .option('--json', 'Emit JSON output')
    .action(async options => {
      try {
        if (!options.revoke && !options.approvalEvidence?.trim()) {
          throw new Error('--approval-evidence is required when authorizing');
        }
        const result = await authorizePrd({
          prdId: options.id,
          ...(options.approvalEvidence !== undefined ? { approvalEvidencePath: options.approvalEvidence } : {}),
          ...(options.revoke ? { revoke: true } : {}),
          ...(options.reason !== undefined ? { reason: options.reason } : {}),
          ...(options.agent !== undefined ? { agent: options.agent } : {}),
          ...(options.session !== undefined ? { sessionId: options.session } : {}),
        });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else renderAuthorizeResult(result);
      } catch (error) {
        handleCommandError(error);
      }
    });

  prd.command('status')
    .description('Inspect PRD lifecycle state, slice counts, coverage matrix, and integration MRs')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--json', 'Emit PRD status report as JSON')
    .action(async options => {
      try {
        const report = await getPrdStatus({ prdId: options.id });
        if (options.json) console.log(JSON.stringify(report, null, 2));
        else renderPrdStatusReport(report);
      } catch (error) {
        handleCommandError(error);
      }
    });

  prd.command('converge')
    .description('Converge PRD baseline, publish integration MRs, or reconcile delivery')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--integration-branch <branch>', 'Override integration branch name (defaults to repository default)')
    .option('--publish', 'Publish prd/<n> -> integration-line merge requests after convergence')
    .option('--reconcile', 'Reconcile human-merged integration MRs to delivered and batch-done slices')
    .option('--json', 'Emit JSON result')
    .action(async options => {
      try {
        if (options.reconcile) {
          const result = await reconcilePrdDelivery({ prdId: options.id });
          if (options.json) console.log(JSON.stringify(result, null, 2));
          else renderReconcileDeliveryResult(result);
          return;
        }

        if (options.publish) {
          const result = await publishPrdIntegrationRequests({
            prdId: options.id,
            ...(options.integrationBranch !== undefined ? { integrationBranch: options.integrationBranch } : {}),
          });
          if (options.json) console.log(JSON.stringify(result, null, 2));
          else renderPublishRequestsResult(result);
          return;
        }

        const result = await convergePrdBaseline({
          prdId: options.id,
          ...(options.integrationBranch !== undefined ? { integrationBranch: options.integrationBranch } : {}),
        });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else renderConvergeBaselineResult(result);
        if (!result.converged) process.exitCode = 1;
      } catch (error) {
        handleCommandError(error);
      }
    });
}
