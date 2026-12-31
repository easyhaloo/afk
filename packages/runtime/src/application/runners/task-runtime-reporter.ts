import type { AgentExecution, ExecutionResult } from '../../infrastructure/sandbox/types.js';
import type { TaskRuntimeManager } from '../runtime/task-runtime.js';
import { logger } from '../../infrastructure/io/logger.js';

export type TaskRuntimeStartInput = Parameters<TaskRuntimeManager['start']>[0];
export type TaskRuntimeHeartbeatChanges = Parameters<TaskRuntimeManager['heartbeat']>[1];

export interface TaskRuntimeDiagnosticsOptions {
  successKind: 'test' | 'qa';
  successMessage: string;
  failureMessage: string;
}

/**
 * Best-effort runtime lifecycle reporter shared by workflow and QA runners.
 * Failures are logged as warnings so telemetry hiccups never abort execution.
 */
export class TaskRuntimeReporter {
  constructor(
    private readonly runtimeManager: TaskRuntimeManager,
    private readonly label: string,
  ) {}

  async start(record: TaskRuntimeStartInput): Promise<boolean> {
    try {
      await this.runtimeManager.start(record);
      return true;
    } catch (error) {
      logger.warn({ backlogId: record.backlogId, error }, `failed to publish ${this.label} runtime`);
      return false;
    }
  }

  async heartbeat(runId: string | undefined, changes: TaskRuntimeHeartbeatChanges): Promise<void> {
    if (!runId) return;
    try {
      await this.runtimeManager.heartbeat(runId, changes);
    } catch (error) {
      logger.warn({ runId, error }, `failed to update ${this.label} runtime`);
    }
  }

  async finish(
    runId: string | undefined,
    status: 'completed' | 'blocked',
    progress: string,
    errorSummary?: string,
  ): Promise<void> {
    if (!runId) return;
    try {
      await this.runtimeManager.finish(runId, {
        status,
        progress,
        errorSummary,
      });
    } catch (error) {
      logger.warn({ runId, error }, `failed to archive ${this.label} runtime`);
    }
  }

  async writeDiagnostics(
    runId: string | undefined,
    result: ExecutionResult,
    execution: Pick<AgentExecution, 'captureOutput'>,
    options: TaskRuntimeDiagnosticsOptions,
  ): Promise<void> {
    if (!runId) return;
    try {
      const output = await execution.captureOutput({ lines: 200, history: 2_000 });
      await this.runtimeManager.writeDiagnostics(runId, { result, output });
      const structured = result.structuredOutput as { result?: string; summary?: string } | undefined;
      const failed = result.status !== 'completed' || structured?.result === 'FAIL';
      await this.runtimeManager.appendActivity(runId, {
        kind: failed ? 'error' : options.successKind,
        message: structured?.summary ?? (failed ? options.failureMessage : options.successMessage),
      });
    } catch (error) {
      logger.warn({ runId, error }, `failed to persist ${this.label} runtime diagnostics`);
    }
  }
}

export function backlogIdentityRuntimeFields(backlog?: {
  project?: { providerPluginId?: string; connectorId?: string };
}): { providerPluginId?: string; connectorId?: string } {
  return {
    ...(backlog?.project?.providerPluginId ? { providerPluginId: backlog.project.providerPluginId } : {}),
    ...(backlog?.project?.connectorId ? { connectorId: backlog.project.connectorId } : {}),
  };
}
