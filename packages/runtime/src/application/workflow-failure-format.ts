import type { ReworkRecord } from '../domain/backlog/index.js';
import type { ExecutionResult } from '../infrastructure/sandbox/types.js';
import type { AcVerificationFailure } from './workflows/execution-protocol.js';
import { diagnoseExecutionFailure, renderFailureReport } from './workflows/failure-diagnostic.js';

export class AuditPersistenceError extends Error {
  constructor(eventType: string, cause?: unknown) {
    super(`required audit event '${eventType}' could not be persisted: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'AuditPersistenceError';
  }
}

/**
 * The root cause of a failed agent execution.
 *
 * The agent's own report is the cause when there is one. The provider's
 * captured output is evidence and never the cause: mixing the two is how a
 * pre-commit hook's rejection got replaced by the tail of a `pnpm` log.
 */
export function formatExecutionFailure(result: ExecutionResult): string {
  return diagnoseExecutionFailure(result).message;
}

/**
 * The root cause of a failed agent execution, with the evidence behind it.
 *
 * For a report a person reads: the cause on the first line, the provider
 * output and the structured payload below it.
 */
export function formatExecutionFailureReport(result: ExecutionResult): string {
  return renderFailureReport([diagnoseExecutionFailure(result)]);
}

function formatCriteria(criteria: Array<{ id: string; expected: string; actual: string }>): string {
  return criteria.map(criterion => `- ${criterion.id}: expected ${criterion.expected}; actual ${criterion.actual}`).join('\n');
}

export function formatAcCorrection(failure: AcVerificationFailure): string {
  return `\n\nAC correction required. Work on the current branch and repair exactly these failed acceptance criteria before the verifier runs again:\n${formatCriteria(failure.failedCriteria)}\nVerifier summary: ${failure.summary}`;
}

export function formatReworkContext(rework: ReworkRecord): string {
  const round = `cycle ${rework.cycle}, attempt ${rework.attempt}`;
  if (rework.source === 'conflict') {
    // The change request could not be merged because the target branch
    // changed the same lines. Making the change compatible with the target
    // here is what keeps the next merge conflict-free.
    return `\n\nAn open merge-conflict rework record (${rework.id}, ${round}) applies to this backlog. The change request could not be merged because the target branch changed the same lines. Make the change compatible with the target branch — merge the target branch into the current branch and resolve the conflicts, keeping the intent of both sides:${rework.summary}`;
  }
  return `\n\nAn open QA rework record (${rework.id}, ${round}) applies to this backlog. Repair it on the current branch and run its required checks:\n${formatCriteria(rework.failedCriteria)}\nQA summary: ${rework.summary}${rework.requiredChecks.length ? `\nRequired checks:\n${rework.requiredChecks.map(check => `- ${check.command}: ${check.expected}`).join('\n')}` : ''}`;
}
