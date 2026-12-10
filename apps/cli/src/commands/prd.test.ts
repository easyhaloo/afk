import { afterEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

const mocks = vi.hoisted(() => ({
  checkPrdEntryContract: vi.fn(),
  detail: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
}));

vi.mock('@afk/runtime/execution', async importOriginal => ({
  ...(await importOriginal<typeof import('@afk/runtime/execution')>()),
  checkPrdEntryContract: mocks.checkPrdEntryContract,
}));

vi.mock('../output.js', () => ({
  handleCommandError: (error: unknown) => { throw error; },
  success: mocks.success,
  warning: mocks.warning,
  detail: mocks.detail,
}));

import { registerPrdCommands } from './prd.js';
import { COMMANDS } from '../command-registry.js';

async function invoke(argv: string[]): Promise<void> {
  const program = new Command().name('afk').exitOverride();
  registerPrdCommands(program);
  await program.parseAsync(['node', 'afk', 'prd', ...argv]);
}

function passingReport() {
  return {
    prdId: 'github:acme/prd#1',
    passed: true,
    canExecuteSlices: true,
    baselineBranch: 'prd/1',
    prdFrIds: ['FR-1', 'FR-2'],
    prdAcIds: ['AC-1'],
    uncoveredFrIds: [],
    danglingTraceIds: [],
    sliceDorViolations: [],
    e2eDeclarationStatus: 'valid' as const,
    checks: [
      { check: 'baseline', status: 'passed' as const, message: 'Baseline branch prd/1 resolved' },
      { check: 'traceability', status: 'passed' as const, message: 'All FRs covered by slices' },
      { check: 'e2e', status: 'deferred' as const, message: 'E2E checks deferred until integration' },
    ],
  };
}

function failingReport() {
  return {
    prdId: 'github:acme/prd#1',
    passed: false,
    canExecuteSlices: false,
    baselineBranch: 'prd/1',
    prdFrIds: ['FR-1', 'FR-2'],
    prdAcIds: ['AC-1'],
    uncoveredFrIds: ['FR-2'],
    danglingTraceIds: ['FR-99'],
    sliceDorViolations: [
      { workItemId: 'github:acme/api#2', reasons: ['Missing AC section', 'Missing target repo'] },
    ],
    e2eDeclarationStatus: 'invalid' as const,
    checks: [
      { check: 'baseline', status: 'passed' as const, message: 'Baseline branch prd/1 resolved' },
      { check: 'traceability', status: 'failed' as const, message: 'Uncovered FRs detected', details: ['FR-2 has no slice'] },
      { check: 'e2e', status: 'deferred' as const, message: 'E2E declaration deferred' },
    ],
  };
}

describe('prd CLI', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    process.exitCode = 0;
  });

  it('prints human-readable check statuses when the PRD entry contract passes', async () => {
    mocks.checkPrdEntryContract.mockResolvedValue(passingReport());

    await invoke(['check', '--id', 'github:acme/prd#1']);

    expect(mocks.checkPrdEntryContract).toHaveBeenCalledWith({ prdId: 'github:acme/prd#1' });
    expect(mocks.success).toHaveBeenCalledWith('PRD entry contract passed for github:acme/prd#1');
    expect(mocks.warning).not.toHaveBeenCalled();

    const details = mocks.detail.mock.calls.map(call => String(call[0]));
    expect(details).toContain('Baseline branch: prd/1');
    expect(details).toContain('[PASS] baseline: Baseline branch prd/1 resolved');
    expect(details).toContain('[PASS] traceability: All FRs covered by slices');
    expect(details).toContain('[DEFERRED] e2e: E2E checks deferred until integration');
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('prints failure details and sets exitCode = 1 when the PRD entry contract fails', async () => {
    mocks.checkPrdEntryContract.mockResolvedValue(failingReport());

    await invoke(['check', '--id', 'github:acme/prd#1']);

    const warnings = mocks.warning.mock.calls.map(call => String(call[0]));
    expect(warnings).toContain('PRD entry contract failed for github:acme/prd#1');
    expect(warnings).toContain('[FAIL] traceability: Uncovered FRs detected');
    expect(warnings).toContain('Uncovered FRs: FR-2');
    expect(warnings).toContain('Dangling traces: FR-99');
    expect(warnings).toContain('Slice DoR violation (github:acme/api#2): Missing AC section; Missing target repo');

    const details = mocks.detail.mock.calls.map(call => String(call[0]));
    expect(details).toContain('Baseline branch: prd/1');
    expect(details).toContain('[PASS] baseline: Baseline branch prd/1 resolved');
    expect(details).toContain('  FR-2 has no slice');
    expect(details).toContain('[DEFERRED] e2e: E2E declaration deferred');
    expect(process.exitCode).toBe(1);
  });

  it('emits JSON report when --json is passed and preserves exit code', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const passing = passingReport();
    mocks.checkPrdEntryContract.mockResolvedValueOnce(passing);

    await invoke(['check', '--id', 'github:acme/prd#1', '--json']);

    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(passing);
    expect(mocks.success).not.toHaveBeenCalled();
    expect(mocks.detail).not.toHaveBeenCalled();
    expect(process.exitCode ?? 0).toBe(0);

    const failing = failingReport();
    mocks.checkPrdEntryContract.mockResolvedValueOnce(failing);

    await invoke(['check', '--id', 'github:acme/prd#1', '--json']);

    expect(JSON.parse(String(logSpy.mock.calls[1][0]))).toEqual(failing);
    expect(process.exitCode).toBe(1);
  });

  it('requires --id before calling checkPrdEntryContract', async () => {
    const program = new Command().name('afk').exitOverride();
    registerPrdCommands(program);
    program.configureOutput({ writeErr: () => {} });

    await expect(program.parseAsync(['node', 'afk', 'prd', 'check'])).rejects.toThrow();
    expect(mocks.checkPrdEntryContract).not.toHaveBeenCalled();
  });

  it('routes unexpected errors through handleCommandError', async () => {
    mocks.checkPrdEntryContract.mockRejectedValueOnce(new Error('provider unavailable'));

    await expect(invoke(['check', '--id', 'github:acme/prd#1'])).rejects.toThrow('provider unavailable');
  });

  it('is registered in the canonical CLI command registry', async () => {
    const entry = COMMANDS.find(candidate => candidate.names.includes('prd'));
    expect(entry).toBeDefined();
    expect(await entry?.loader()).toBe(registerPrdCommands);
  });
});
