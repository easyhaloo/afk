import { describe, expect, it, vi } from 'vitest';
import { backlogIdentityRuntimeFields, TaskRuntimeReporter } from './task-runtime-reporter.js';
import type { TaskRuntimeManager } from '../runtime/task-runtime.js';
import type { ExecutionResult } from '../../infrastructure/sandbox/types.js';

function createMockManager() {
  return {
    start: vi.fn().mockResolvedValue(undefined),
    heartbeat: vi.fn().mockResolvedValue(undefined),
    finish: vi.fn().mockResolvedValue(undefined),
    writeDiagnostics: vi.fn().mockResolvedValue(undefined),
    appendActivity: vi.fn().mockResolvedValue(undefined),
  } as unknown as TaskRuntimeManager & {
    start: ReturnType<typeof vi.fn>;
    heartbeat: ReturnType<typeof vi.fn>;
    finish: ReturnType<typeof vi.fn>;
    writeDiagnostics: ReturnType<typeof vi.fn>;
    appendActivity: ReturnType<typeof vi.fn>;
  };
}

describe('TaskRuntimeReporter', () => {
  it('returns false without throwing when start fails', async () => {
    const manager = createMockManager();
    manager.start.mockRejectedValueOnce(new Error('disk full'));
    const reporter = new TaskRuntimeReporter(manager, 'workflow');

    const started = await reporter.start({
      runId: 'run-1',
      backlogId: '42',
      workspace: '/repo',
      phase: 'implementing',
      status: 'running',
      startedAt: '2026-01-01T00:00:00.000Z',
      heartbeatAt: '2026-01-01T00:00:00.000Z',
    } as Parameters<TaskRuntimeManager['start']>[0]);

    expect(started).toBe(false);
  });

  it('skips heartbeat, finish, and diagnostics when runId is undefined', async () => {
    const manager = createMockManager();
    const reporter = new TaskRuntimeReporter(manager, 'workflow');

    await reporter.heartbeat(undefined, { progress: 'noop' });
    await reporter.finish(undefined, 'completed', 'done');
    await reporter.writeDiagnostics(
      undefined,
      { status: 'completed' } as ExecutionResult,
      { captureOutput: vi.fn().mockResolvedValue('') },
      { successKind: 'test', successMessage: 'ok', failureMessage: 'fail' },
    );

    expect(manager.heartbeat).not.toHaveBeenCalled();
    expect(manager.finish).not.toHaveBeenCalled();
    expect(manager.writeDiagnostics).not.toHaveBeenCalled();
  });

  it('writes diagnostics and records error activity on structured FAIL', async () => {
    const manager = createMockManager();
    const reporter = new TaskRuntimeReporter(manager, 'QA');
    const captureOutput = vi.fn().mockResolvedValue('trace');
    const result = {
      status: 'completed',
      structuredOutput: { result: 'FAIL', summary: 'assertion failed' },
    } as unknown as ExecutionResult;

    await reporter.writeDiagnostics('run-qa', result, { captureOutput }, {
      successKind: 'qa',
      successMessage: 'QA execution completed',
      failureMessage: 'QA execution failed',
    });

    expect(captureOutput).toHaveBeenCalledWith({ lines: 200, history: 2_000 });
    expect(manager.writeDiagnostics).toHaveBeenCalledWith('run-qa', { result, output: 'trace' });
    expect(manager.appendActivity).toHaveBeenCalledWith('run-qa', {
      kind: 'error',
      message: 'assertion failed',
    });
  });

  it('extracts providerPluginId and connectorId only when present', () => {
    expect(backlogIdentityRuntimeFields(undefined)).toEqual({});
    expect(backlogIdentityRuntimeFields({ project: { providerPluginId: 'tracker.gitlab', connectorId: 'conn-1' } })).toEqual({
      providerPluginId: 'tracker.gitlab',
      connectorId: 'conn-1',
    });
  });
});
