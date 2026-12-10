import { Command } from 'commander';
import { authorizePrd, checkPrdEntryContract } from '@afk/runtime/execution';
import type { CommandRegistrationContext } from '../command-registry.js';
import { detail, handleCommandError, success, warning } from '../output.js';

type PrdEntryCheckReport = Awaited<ReturnType<typeof checkPrdEntryContract>>;
type PrdAuthorizeResult = Awaited<ReturnType<typeof authorizePrd>>;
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

export function registerPrdCommands(program: Command, _composition: CommandRegistrationContext = {}): void {
  const prd = program.command('prd')
    .description('Manage, authorize, and verify PRD entry contracts');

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
}
