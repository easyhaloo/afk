import type {
  authorizePrd,
  checkPrdEntryContract,
  closePrdDelivery,
  convergePrdBaseline,
  getPrdStatus,
  publishPrdIntegrationRequests,
  reconcilePrdDelivery,
  runPrdLifecycle,
  runPrdLocalE2e,
  runPrdStagingE2e,
} from '@afk/runtime/execution';
import { detail, success, warning } from '../../output.js';

export type PrdEntryCheckReport = Awaited<ReturnType<typeof checkPrdEntryContract>>;
export type PrdAuthorizeResult = Awaited<ReturnType<typeof authorizePrd>>;
export type PrdStatusReport = Awaited<ReturnType<typeof getPrdStatus>>;
export type PrdConvergeBaselineResult = Awaited<ReturnType<typeof convergePrdBaseline>>;
export type PrdPublishRequestsResult = Awaited<ReturnType<typeof publishPrdIntegrationRequests>>;
export type PrdReconcileDeliveryResult = Awaited<ReturnType<typeof reconcilePrdDelivery>>;
export type PrdCloseDeliveryResult = Awaited<ReturnType<typeof closePrdDelivery>>;
export type PrdLocalE2eResult = Awaited<ReturnType<typeof runPrdLocalE2e>>;
export type PrdStagingE2eResult = Awaited<ReturnType<typeof runPrdStagingE2e>>;
export type PrdRunLifecycleResult = Awaited<ReturnType<typeof runPrdLifecycle>>;
type CheckStatus = PrdEntryCheckReport['checks'][number]['status'];

export interface PrdRunPhaseEvent {
  iteration: number;
  phase: string;
  state: string;
  message: string;
}

interface IntegrationRequestSummary {
  projectKey: string;
  changeId: string;
  url?: string;
  state: string;
}

const CHECK_STATUS_LABELS: Record<CheckStatus, string> = {
  passed: '[PASS]',
  failed: '[FAIL]',
  deferred: '[DEFERRED]',
};

function formatCheckLine(check: PrdEntryCheckReport['checks'][number]): string {
  return `${CHECK_STATUS_LABELS[check.status]} ${check.check}: ${check.message}`;
}

function shellArg(value: string): string {
  return /^[a-zA-Z0-9_./:@-][a-zA-Z0-9_./:@#-]*$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function renderNextStep(prdId: string, state: PrdStatusReport['state'], reason = '', report?: PrdStatusReport): void {
  const id = shellArg(prdId);
  if (/\bauth(?:orization)?\b|missing_authorization|not authorized/i.test(reason)) {
    detail(`After approval: afk prd authorize --id ${id} --approval-evidence ./approval-evidence.md`);
  } else if (state === 'awaiting_merge') {
    detail(`After human merge: afk prd converge --id ${id} --reconcile`);
  } else if (state === 'awaiting_staging') {
    const environment = /environment '([^']+)'/i.exec(reason)?.[1];
    detail(`Check ${environment ? 'lease' : 'lease (replace staging with your environment)'}: afk prd env status --env ${shellArg(environment ?? 'staging')}`);
  } else if (state === 'blocked' || report?.sliceCounts.blocked) {
    // Pending includes active slices. Only name retry targets when all are blocked.
    if (report?.sliceCounts.blocked && !report.sliceCounts.active && report.pendingSliceIds.length === report.sliceCounts.blocked) {
      for (const sliceId of report.pendingSliceIds) {
        detail(`After resolving the blocker: afk backlog retry --id ${shellArg(sliceId)} --reason "Blocker resolved"`);
      }
    } else if (report?.sliceCounts.blocked) {
      detail(`Identify blocked slices: afk backlog children ${id}`);
    } else {
      detail(`Next: afk prd check --id ${id}`);
    }
  } else if (state === 'approved' || state === 'decomposed') {
    detail(`Next: afk prd check --id ${id}`);
  } else if (state === 'delivered') {
    detail(`To close: afk prd close --id ${id}`);
  } else {
    detail(`To resume: afk prd run --id ${id}`);
  }
}

function renderIntegrationRequestSummaries(
  label: string,
  requests: readonly IntegrationRequestSummary[],
  emptyMessage?: string,
): void {
  if (!requests.length) {
    if (emptyMessage) detail(emptyMessage);
    return;
  }

  detail(`${label} (${requests.length}):`);
  for (const request of requests) {
    const link = request.url ? ` (${request.url})` : '';
    detail(`  ${request.projectKey} [${request.state}] ${request.changeId}${link}`);
  }
}

/** Render human-readable output for `afk prd check`. */
export function renderEntryCheckReport(report: PrdEntryCheckReport): void {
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
  if (report.checks.some(check => check.check === 'authorization' && check.status === 'failed')) {
    renderNextStep(report.prdId, 'blocked', 'authorization');
  }
}

/** Render human-readable output for `afk prd authorize`. */
export function renderAuthorizeResult(result: PrdAuthorizeResult): void {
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

/** Render human-readable output for `afk prd status`. */
export function renderPrdStatusReport(report: PrdStatusReport): void {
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
  } else {
    detail(`Integration MRs (${report.integrationRequests.length}):`);
  }

  for (const request of report.integrationRequests) {
    const link = request.url ? ` (${request.url})` : '';
    detail(`  ${request.projectKey} [${request.state}] ${request.changeId}: ${request.sourceBranch} -> ${request.targetBranch}${link}`);
  }
  renderNextStep(report.prdId, report.state, report.waitReason, report);
}

/** Render human-readable output for `afk prd converge` baseline sync mode. */
export function renderConvergeBaselineResult(result: PrdConvergeBaselineResult): void {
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

/** Render human-readable output for `afk prd converge --publish`. */
export function renderPublishRequestsResult(result: PrdPublishRequestsResult): void {
  success(`Published PRD integration requests for ${result.prdId} (${result.state})`);
  renderIntegrationRequestSummaries('Integration requests', result.requests, 'Integration requests: none');
}

/** Render human-readable output for `afk prd converge --reconcile`. */
export function renderReconcileDeliveryResult(result: PrdReconcileDeliveryResult): void {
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

/** Render human-readable output for `afk prd close`. */
export function renderCloseDeliveryResult(result: PrdCloseDeliveryResult): void {
  if (result.delivered) {
    success(
      result.closed
        ? `PRD ${result.prdId} delivered and closed (${result.state})`
        : `PRD ${result.prdId} delivered (${result.state})`,
    );
  } else {
    warning(`PRD ${result.prdId} delivery pending (${result.state})`);
  }

  detail(`Closed: ${result.closed ? 'yes' : 'no'}`);
  detail(`Retro triggered: ${result.retroTriggered ? 'yes' : 'no'}`);
  if (result.transitionedSliceIds.length) {
    detail(`Transitioned slices: ${result.transitionedSliceIds.join(', ')}`);
  }
  if (result.pendingProjects.length) {
    detail(`Pending projects: ${result.pendingProjects.join(', ')}`);
  }
  if (result.retroSummary) {
    detail(`Retro summary: ${result.retroSummary}`);
  }
}

/** Render human-readable output for `afk prd verify --mode local`. */
export function renderVerifyResult(result: PrdLocalE2eResult): void {
  if (result.passed) {
    success(`PRD local E2E passed for ${result.prdId} (${result.state})`);
  } else {
    warning(`PRD local E2E failed for ${result.prdId} (${result.state})`);
  }

  if (result.failureClass) {
    warning(`Failure class: ${result.failureClass}`);
  }
  detail(`E2E rework cycle: ${result.e2eReworkCycle}`);
  detail(`Cleaned up: ${result.cleanedUp ? 'yes' : 'no'}`);
  if (result.reportSummary) {
    detail(`Summary: ${result.reportSummary}`);
  }

  for (const check of result.checks) {
    const exitNote = check.exitCode !== undefined ? ` (exit ${check.exitCode})` : '';
    const line = `${check.passed ? '[PASS]' : '[FAIL]'} ${check.command.join(' ')}${exitNote}`;
    if (check.passed) detail(line);
    else warning(line);
    if (check.error) warning(`  ${check.error}`);
  }

  if (result.reworkSliceIds.length) {
    warning(`Rework slices: ${result.reworkSliceIds.join(', ')}`);
  }
}

/** Render human-readable output for `afk prd verify --mode staging`. */
export function renderStagingVerifyResult(result: PrdStagingE2eResult): void {
  if (result.status === 'passed') {
    success(`PRD staging E2E passed for ${result.prdId} (${result.state})`);
  } else if (result.status === 'queued') {
    warning(`[QUEUED] PRD staging E2E queued for ${result.prdId} (${result.state})`);
  } else {
    warning(`PRD staging E2E ${result.status} for ${result.prdId} (${result.state})`);
  }

  if (result.waitReason) {
    detail(`Wait reason: ${result.waitReason}`);
  }
  if (result.failureClass) {
    warning(`Failure class: ${result.failureClass}`);
  }
  detail(`E2E rework cycle: ${result.e2eReworkCycle}; env retries: ${result.envRetryCount}`);
  if (result.deployedProjects.length) {
    detail(`Deployed projects: ${result.deployedProjects.join(', ')}`);
  }
  detail(`Restored integration baseline: ${result.restoredIntegrationBaseline ? 'yes' : 'no'}`);
  if (result.interferenceDetected) {
    warning('Interference detected: yes');
  } else {
    detail('Interference detected: no');
  }
  if (result.reportSummary) {
    detail(`Summary: ${result.reportSummary}`);
  }
  if (result.reworkSliceIds.length) {
    warning(`Rework slices: ${result.reworkSliceIds.join(', ')}`);
  }
}

/** Render a live orchestration phase transition for `afk prd run`. */
export function renderRunPhaseEvent(event: PrdRunPhaseEvent): void {
  detail(`[iter ${event.iteration}] ${event.phase} (${event.state}): ${event.message}`);
}

/** Render the final summary for `afk prd run`. */
export function renderRunResult(result: PrdRunLifecycleResult): void {
  if (result.blocked) {
    warning(`PRD ${result.prdId} orchestration blocked (${result.finalState})`);
  } else if (result.delivered) {
    success(`PRD ${result.prdId} delivered (${result.finalState})`);
  } else if (result.awaitingMerge) {
    success(`PRD ${result.prdId} awaiting merge (${result.finalState})`);
  } else {
    warning(`PRD ${result.prdId} orchestration stopped (${result.finalState})`);
  }

  detail(`Iterations: ${result.iterations}; steps: ${result.steps.length}`);
  detail(`Delivered: ${result.delivered ? 'yes' : 'no'}; awaiting merge: ${result.awaitingMerge ? 'yes' : 'no'}; blocked: ${result.blocked ? 'yes' : 'no'}`);
  detail(`Retro triggered: ${result.retroTriggered ? 'yes' : 'no'}`);
  if (result.reason) {
    if (result.blocked) warning(`Reason: ${result.reason}`);
    else detail(`Reason: ${result.reason}`);
  }
  if (result.transitionedSliceIds.length) {
    detail(`Transitioned slices: ${result.transitionedSliceIds.join(', ')}`);
  }
  renderIntegrationRequestSummaries('Integration requests', result.integrationRequests);
  if (result.steps.length) {
    detail(`Steps (${result.steps.length}):`);
    for (const step of result.steps) {
      detail(`  [iter ${step.iteration}] ${step.phase}: ${step.outcome} - ${step.detail}`);
    }
  }
  if (!result.delivered) renderNextStep(result.prdId, result.blocked ? 'blocked' : result.finalState, result.reason);
}
