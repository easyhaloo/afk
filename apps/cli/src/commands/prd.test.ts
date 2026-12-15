import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPrdProjectConfig } from '@afk/runtime/execution';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

const mocks = vi.hoisted(() => ({
  authorizePrd: vi.fn(),
  checkPrdEntryContract: vi.fn(),
  closePrdDelivery: vi.fn(),
  convergePrdBaseline: vi.fn(),
  getPrdStatus: vi.fn(),
  publishPrdIntegrationRequests: vi.fn(),
  reconcilePrdDelivery: vi.fn(),
  runPrdLifecycle: vi.fn(),
  runPrdLocalE2e: vi.fn(),
  runPrdStagingE2e: vi.fn(),
  detail: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
}));

vi.mock('@afk/runtime/execution', async importOriginal => ({
  ...(await importOriginal<typeof import('@afk/runtime/execution')>()),
  authorizePrd: mocks.authorizePrd,
  checkPrdEntryContract: mocks.checkPrdEntryContract,
  closePrdDelivery: mocks.closePrdDelivery,
  convergePrdBaseline: mocks.convergePrdBaseline,
  getPrdStatus: mocks.getPrdStatus,
  publishPrdIntegrationRequests: mocks.publishPrdIntegrationRequests,
  reconcilePrdDelivery: mocks.reconcilePrdDelivery,
  runPrdLifecycle: mocks.runPrdLifecycle,
  runPrdLocalE2e: mocks.runPrdLocalE2e,
  runPrdStagingE2e: mocks.runPrdStagingE2e,
}));

vi.mock('../output.js', () => ({
  handleCommandError: (error: unknown) => { throw error; },
  success: mocks.success,
  warning: mocks.warning,
  detail: mocks.detail,
}));

import { registerPrdCommands } from './prd.js';
import { COMMANDS, type CommandRegistrationContext } from '../command-registry.js';

async function invoke(argv: string[], context?: CommandRegistrationContext): Promise<void> {
  const program = new Command().name('afk').exitOverride();
  registerPrdCommands(program, context);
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

  describe('authorize subcommand', () => {
    function authorizedResult() {
      return {
        prdId: 'github:acme/prd#1',
        status: 'authorized' as const,
        prdBodyDigest: 'a'.repeat(64),
        requirementIds: ['FR-001', 'AC-001'],
        notificationSent: true,
      };
    }

    function revokedResult() {
      return {
        prdId: 'github:acme/prd#1',
        status: 'revoked' as const,
        prdBodyDigest: 'a'.repeat(64),
        requirementIds: ['FR-001', 'AC-001'],
        notificationSent: false,
      };
    }

    it('authorizes a PRD with approval evidence and prints human-readable summary', async () => {
      mocks.authorizePrd.mockResolvedValueOnce(authorizedResult());

      await invoke([
        'authorize',
        '--id', 'github:acme/prd#1',
        '--approval-evidence', '/tmp/approval.txt',
        '--agent', 'claude',
        '--session', 'sess-123',
      ]);

      expect(mocks.authorizePrd).toHaveBeenCalledWith({
        prdId: 'github:acme/prd#1',
        approvalEvidencePath: '/tmp/approval.txt',
        agent: 'claude',
        sessionId: 'sess-123',
      });
      expect(mocks.success).toHaveBeenCalledWith('PRD baseline auto-merge authorized for github:acme/prd#1');
      expect(mocks.warning).not.toHaveBeenCalled();

      const details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('Status: authorized');
      expect(details).toContain(`PRD body digest: ${'a'.repeat(64)}`);
      expect(details).toContain('Requirement IDs: FR-001, AC-001');
      expect(details).toContain('Notification sent: yes');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('revokes PRD authorization with --revoke and --reason without requiring --approval-evidence', async () => {
      mocks.authorizePrd.mockResolvedValueOnce(revokedResult());

      await invoke([
        'authorize',
        '--id', 'github:acme/prd#1',
        '--revoke',
        '--reason', 'Scope changed',
      ]);

      expect(mocks.authorizePrd).toHaveBeenCalledWith({
        prdId: 'github:acme/prd#1',
        revoke: true,
        reason: 'Scope changed',
      });
      expect(mocks.success).toHaveBeenCalledWith('PRD baseline auto-merge authorization revoked for github:acme/prd#1');

      const details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('Status: revoked');
      expect(details).toContain('Notification sent: no');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('emits JSON output for authorize and --revoke when --json is passed', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const authorized = authorizedResult();
      mocks.authorizePrd.mockResolvedValueOnce(authorized);

      await invoke([
        'authorize',
        '--id', 'github:acme/prd#1',
        '--approval-evidence', '/tmp/approval.txt',
        '--json',
      ]);

      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(authorized);
      expect(mocks.success).not.toHaveBeenCalled();
      expect(mocks.detail).not.toHaveBeenCalled();

      const revoked = revokedResult();
      mocks.authorizePrd.mockResolvedValueOnce(revoked);

      await invoke([
        'authorize',
        '--id', 'github:acme/prd#1',
        '--revoke',
        '--reason', 'Superseded',
        '--json',
      ]);

      expect(JSON.parse(String(logSpy.mock.calls[1][0]))).toEqual(revoked);
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('requires --approval-evidence when authorizing without --revoke', async () => {
      await expect(invoke(['authorize', '--id', 'github:acme/prd#1'])).rejects.toThrow('--approval-evidence');
      expect(mocks.authorizePrd).not.toHaveBeenCalled();
    });

    it('requires --id before calling authorizePrd', async () => {
      const program = new Command().name('afk').exitOverride();
      registerPrdCommands(program);
      program.configureOutput({ writeErr: () => {} });

      await expect(program.parseAsync(['node', 'afk', 'prd', 'authorize', '--approval-evidence', '/tmp/approval.txt'])).rejects.toThrow();
      expect(mocks.authorizePrd).not.toHaveBeenCalled();
    });

    it('routes unexpected authorizePrd errors through handleCommandError', async () => {
      mocks.authorizePrd.mockRejectedValueOnce(new Error('approval evidence missing'));

      await expect(invoke([
        'authorize',
        '--id', 'github:acme/prd#1',
        '--approval-evidence', '/tmp/missing.txt',
      ])).rejects.toThrow('approval evidence missing');
    });
  });

  describe('status subcommand', () => {
    function statusReport() {
      return {
        prdId: 'github:acme/prd#1',
        state: 'awaiting_merge' as const,
        baselineBranch: 'prd/1',
        e2eMode: 'local' as const,
        e2eReworkCycle: 1,
        maxE2eReworkCycles: 3,
        sliceCounts: {
          total: 3,
          integrated: 2,
          done: 0,
          blocked: 0,
          active: 1,
        },
        coverageMatrix: [
          {
            requirementId: 'FR-001',
            sliceIds: ['github:acme/api#2'],
            completedSliceIds: ['github:acme/api#2'],
            covered: true,
            allIntegratedOrDone: true,
          },
          {
            requirementId: 'FR-002',
            sliceIds: [],
            completedSliceIds: [],
            covered: false,
            allIntegratedOrDone: false,
          },
        ],
        integrationRequests: [
          {
            projectKey: 'acme/api',
            changeId: '42',
            url: 'https://github.com/acme/api/pull/42',
            sourceBranch: 'prd/1',
            targetBranch: 'main',
            state: 'open' as const,
          },
        ],
        pendingSliceIds: ['github:acme/web#3'],
      };
    }

    it('prints human-readable PRD status, slice counts, coverage summary, and integration MRs', async () => {
      mocks.getPrdStatus.mockResolvedValueOnce(statusReport());

      await invoke(['status', '--id', 'github:acme/prd#1']);

      expect(mocks.getPrdStatus).toHaveBeenCalledWith({ prdId: 'github:acme/prd#1' });
      expect(mocks.success).toHaveBeenCalledWith('PRD github:acme/prd#1 status: awaiting_merge');
      expect(mocks.warning).toHaveBeenCalledWith('Uncovered requirements: FR-002');

      const details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('Baseline branch: prd/1');
      expect(details).toContain('E2E mode: local; rework cycle: 1/3');
      expect(details).toContain('Slices: total=3, integrated=2, done=0, active=1, blocked=0');
      expect(details).toContain('Pending slices: github:acme/web#3');
      expect(details).toContain('Coverage matrix: 1/2 covered, 1/2 integrated/done');
      expect(details).toContain('Integration MRs (1):');
      expect(details).toContain('  acme/api [open] 42: prd/1 -> main (https://github.com/acme/api/pull/42)');
      expect(details).toContain('After human merge: afk prd converge --id github:acme/prd#1 --reconcile');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('renders actionable next-step CLI commands for blocked, awaiting_staging, and delivered PRDs', async () => {
      mocks.getPrdStatus.mockResolvedValueOnce({
        ...statusReport(),
        state: 'blocked',
        sliceCounts: { total: 2, integrated: 0, done: 0, blocked: 2, active: 0 },
        pendingSliceIds: ['github:acme/api#2', 'github:acme/web#3'],
      });
      await invoke(['status', '--id', 'github:acme/prd#1']);
      let details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('After resolving the blocker: afk backlog retry --id github:acme/api#2 --reason "Blocker resolved"');
      expect(details).toContain('After resolving the blocker: afk backlog retry --id github:acme/web#3 --reason "Blocker resolved"');

      mocks.detail.mockClear();
      mocks.getPrdStatus.mockResolvedValueOnce({
        ...statusReport(),
        state: 'awaiting_staging',
        pendingSliceIds: [],
      });
      await invoke(['status', '--id', 'github:acme/prd#1']);
      details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details.some(line => line.includes('afk prd env status --env staging'))).toBe(true);

      mocks.detail.mockClear();
      mocks.getPrdStatus.mockResolvedValueOnce({
        ...statusReport(),
        state: 'delivered',
        pendingSliceIds: [],
      });
      await invoke(['status', '--id', 'github:acme/prd#1']);
      details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('To close: afk prd close --id github:acme/prd#1');
    });

    it('prints warning header, wait reason, and empty integration MRs when blocked', async () => {
      mocks.getPrdStatus.mockResolvedValueOnce({
        prdId: 'github:acme/prd#1',
        state: 'blocked',
        e2eReworkCycle: 3,
        maxE2eReworkCycles: 3,
        waitReason: 'maxE2eReworkCycles exhausted',
        sliceCounts: {
          total: 2,
          integrated: 1,
          done: 0,
          blocked: 1,
          active: 0,
        },
        coverageMatrix: [
          {
            requirementId: 'FR-001',
            sliceIds: ['github:acme/api#2'],
            completedSliceIds: ['github:acme/api#2'],
            covered: true,
            allIntegratedOrDone: true,
          },
        ],
        integrationRequests: [],
        pendingSliceIds: [],
      });

      await invoke(['status', '--id', 'github:acme/prd#1']);

      expect(mocks.warning).toHaveBeenCalledWith('PRD github:acme/prd#1 status: blocked');
      expect(mocks.success).not.toHaveBeenCalled();

      const details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('E2E mode: unspecified; rework cycle: 3/3');
      expect(details).toContain('Wait reason: maxE2eReworkCycles exhausted');
      expect(details).toContain('Coverage matrix: 1/1 covered, 1/1 integrated/done');
      expect(details).toContain('Integration MRs: none');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('emits JSON status report when --json is passed', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const report = statusReport();
      mocks.getPrdStatus.mockResolvedValueOnce(report);

      await invoke(['status', '--id', 'github:acme/prd#1', '--json']);

      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(report);
      expect(mocks.success).not.toHaveBeenCalled();
      expect(mocks.detail).not.toHaveBeenCalled();
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('requires --id before calling getPrdStatus and propagates errors', async () => {
      const program = new Command().name('afk').exitOverride();
      registerPrdCommands(program);
      program.configureOutput({ writeErr: () => {} });

      await expect(program.parseAsync(['node', 'afk', 'prd', 'status'])).rejects.toThrow();
      expect(mocks.getPrdStatus).not.toHaveBeenCalled();

      mocks.getPrdStatus.mockRejectedValueOnce(new Error('PRD not found'));
      await expect(invoke(['status', '--id', 'github:acme/prd#404'])).rejects.toThrow('PRD not found');
    });
  });

  describe('converge subcommand', () => {
    it('converges PRD baseline by default and forwards --integration-branch', async () => {
      mocks.convergePrdBaseline.mockResolvedValueOnce({
        prdId: 'github:acme/prd#1',
        converged: true,
        state: 'verifying_local',
        baselineBranch: 'prd/1',
        syncedProjects: ['acme/api', 'acme/web'],
        conflictSliceIds: [],
        evaluation: {
          pendingSliceIds: [],
          uncoveredFrIds: [],
        },
      });

      await invoke(['converge', '--id', 'github:acme/prd#1', '--integration-branch', 'develop']);

      expect(mocks.convergePrdBaseline).toHaveBeenCalledWith({
        prdId: 'github:acme/prd#1',
        integrationBranch: 'develop',
      });
      expect(mocks.publishPrdIntegrationRequests).not.toHaveBeenCalled();
      expect(mocks.reconcilePrdDelivery).not.toHaveBeenCalled();
      expect(mocks.success).toHaveBeenCalledWith('PRD baseline converged for github:acme/prd#1 (verifying_local)');

      const details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('Baseline branch: prd/1');
      expect(details).toContain('Synced projects: acme/api, acme/web');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('prints warnings and sets exitCode = 1 when baseline has not converged', async () => {
      mocks.convergePrdBaseline.mockResolvedValueOnce({
        prdId: 'github:acme/prd#1',
        converged: false,
        state: 'executing',
        baselineBranch: 'prd/1',
        syncedProjects: ['acme/api'],
        conflictSliceIds: ['github:acme/web#9'],
        evaluation: {
          blockedReason: 'Baseline sync conflict detected',
          pendingSliceIds: ['github:acme/web#3'],
          uncoveredFrIds: ['FR-002'],
        },
      });

      await invoke(['converge', '--id', 'github:acme/prd#1']);

      expect(mocks.convergePrdBaseline).toHaveBeenCalledWith({ prdId: 'github:acme/prd#1' });
      const warnings = mocks.warning.mock.calls.map(call => String(call[0]));
      expect(warnings).toContain('PRD baseline not converged for github:acme/prd#1 (executing)');
      expect(warnings).toContain('Conflict slices: github:acme/web#9');
      expect(warnings).toContain('Blocked reason: Baseline sync conflict detected');
      expect(warnings).toContain('Uncovered FRs: FR-002');

      const details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('Pending slices: github:acme/web#3');
      expect(process.exitCode).toBe(1);
    });

    it('emits JSON and preserves exitCode = 1 when --json is passed on non-converged baseline', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const nonConverged = {
        prdId: 'github:acme/prd#1',
        converged: false,
        state: 'executing',
        baselineBranch: 'prd/1',
        syncedProjects: [],
        conflictSliceIds: [],
        evaluation: {
          pendingSliceIds: ['github:acme/api#2'],
          uncoveredFrIds: [],
        },
      };
      mocks.convergePrdBaseline.mockResolvedValueOnce(nonConverged);

      await invoke(['converge', '--id', 'github:acme/prd#1', '--json']);

      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(nonConverged);
      expect(mocks.warning).not.toHaveBeenCalled();
      expect(mocks.detail).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('publishes integration MRs when --publish is passed and supports --json', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const published = {
        prdId: 'github:acme/prd#1',
        state: 'awaiting_merge',
        requests: [
          {
            projectKey: 'acme/api',
            changeId: '101',
            url: 'https://github.com/acme/api/pull/101',
            state: 'open',
          },
        ],
      };
      mocks.publishPrdIntegrationRequests.mockResolvedValueOnce(published);

      await invoke(['converge', '--id', 'github:acme/prd#1', '--publish', '--integration-branch', 'main']);

      expect(mocks.publishPrdIntegrationRequests).toHaveBeenCalledWith({
        prdId: 'github:acme/prd#1',
        integrationBranch: 'main',
      });
      expect(mocks.convergePrdBaseline).not.toHaveBeenCalled();
      expect(mocks.reconcilePrdDelivery).not.toHaveBeenCalled();
      expect(mocks.success).toHaveBeenCalledWith('Published PRD integration requests for github:acme/prd#1 (awaiting_merge)');
      expect(mocks.detail.mock.calls.map(call => String(call[0]))).toContain(
        '  acme/api [open] 101 (https://github.com/acme/api/pull/101)',
      );
      expect(process.exitCode ?? 0).toBe(0);

      mocks.publishPrdIntegrationRequests.mockResolvedValueOnce(published);
      await invoke(['converge', '--id', 'github:acme/prd#1', '--publish', '--json']);
      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(published);
    });

    it('reconciles delivery when --reconcile is passed and supports --json', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const delivered = {
        prdId: 'github:acme/prd#1',
        delivered: true,
        state: 'delivered',
        transitionedSliceIds: ['github:acme/api#2', 'github:acme/web#3'],
        pendingProjects: [],
      };
      mocks.reconcilePrdDelivery.mockResolvedValueOnce(delivered);

      await invoke(['converge', '--id', 'github:acme/prd#1', '--reconcile']);

      expect(mocks.reconcilePrdDelivery).toHaveBeenCalledWith({ prdId: 'github:acme/prd#1' });
      expect(mocks.convergePrdBaseline).not.toHaveBeenCalled();
      expect(mocks.publishPrdIntegrationRequests).not.toHaveBeenCalled();
      expect(mocks.success).toHaveBeenCalledWith('PRD github:acme/prd#1 delivered (delivered)');
      expect(mocks.detail.mock.calls.map(call => String(call[0]))).toContain(
        'Transitioned slices: github:acme/api#2, github:acme/web#3',
      );
      expect(process.exitCode ?? 0).toBe(0);

      const pending = {
        prdId: 'github:acme/prd#1',
        delivered: false,
        state: 'awaiting_merge',
        transitionedSliceIds: [],
        pendingProjects: ['acme/web'],
      };
      mocks.reconcilePrdDelivery.mockResolvedValueOnce(pending);
      await invoke(['converge', '--id', 'github:acme/prd#1', '--reconcile']);
      expect(mocks.warning).toHaveBeenCalledWith('PRD github:acme/prd#1 delivery pending (awaiting_merge)');
      expect(mocks.detail.mock.calls.map(call => String(call[0]))).toContain('Pending projects: acme/web');

      mocks.reconcilePrdDelivery.mockResolvedValueOnce(delivered);
      await invoke(['converge', '--id', 'github:acme/prd#1', '--reconcile', '--json']);
      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(delivered);
    });

    it('requires --id before calling converge handlers and propagates errors', async () => {
      const program = new Command().name('afk').exitOverride();
      registerPrdCommands(program);
      program.configureOutput({ writeErr: () => {} });

      await expect(program.parseAsync(['node', 'afk', 'prd', 'converge'])).rejects.toThrow();
      expect(mocks.convergePrdBaseline).not.toHaveBeenCalled();

      mocks.convergePrdBaseline.mockRejectedValueOnce(new Error('baseline branch missing'));
      await expect(invoke(['converge', '--id', 'github:acme/prd#1'])).rejects.toThrow('baseline branch missing');
    });
  });

  describe('verify subcommand', () => {
    function passingVerifyResult() {
      return {
        prdId: 'github:acme/prd#1',
        passed: true,
        state: 'awaiting_merge',
        e2eReworkCycle: 0,
        checks: [
          { command: ['pnpm', 'test:e2e'], passed: true, exitCode: 0, output: 'ok' },
          { command: ['curl', '-fsS', 'http://127.0.0.1:3000/health'], passed: true, exitCode: 0 },
        ],
        reworkSliceIds: [],
        cleanedUp: true,
        reportSummary: 'All 2 local E2E verification commands passed',
      };
    }

    function failingVerifyResult() {
      return {
        prdId: 'github:acme/prd#1',
        passed: false,
        state: 'executing',
        failureClass: 'work' as const,
        e2eReworkCycle: 1,
        checks: [
          { command: ['pnpm', 'test:e2e'], passed: false, exitCode: 1, error: 'Assertion failed in checkout spec' },
        ],
        reworkSliceIds: ['github:acme/api#99'],
        cleanedUp: true,
        reportSummary: 'Local E2E failed; created rework slice github:acme/api#99',
      };
    }

    it('runs local E2E with shell-split --start and --verify flags and prints summary on pass', async () => {
      mocks.runPrdLocalE2e.mockResolvedValueOnce(passingVerifyResult());

      await invoke([
        'verify',
        '--id', 'github:acme/prd#1',
        '--mode', 'local',
        '--start', 'pnpm --filter "@afk/api" dev --port 3000',
        '--health-url', 'http://127.0.0.1:3000/health',
        '--health-timeout-ms', '5000',
        '--verify', 'pnpm test:e2e', 'curl -fsS http://127.0.0.1:3000/health',
        '--isolate',
        '--worktree', '/tmp/prd-wt',
      ]);

      expect(mocks.runPrdLocalE2e).toHaveBeenCalledWith({
        prdId: 'github:acme/prd#1',
        config: {
          isolate: true,
          startCommand: ['pnpm', '--filter', '@afk/api', 'dev', '--port', '3000'],
          healthUrl: 'http://127.0.0.1:3000/health',
          healthTimeoutMs: 5000,
          verificationCommands: [
            ['pnpm', 'test:e2e'],
            ['curl', '-fsS', 'http://127.0.0.1:3000/health'],
          ],
        },
        worktreePath: '/tmp/prd-wt',
      });
      expect(mocks.success).toHaveBeenCalledWith('PRD local E2E passed for github:acme/prd#1 (awaiting_merge)');
      expect(mocks.warning).not.toHaveBeenCalled();

      const details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('E2E rework cycle: 0');
      expect(details).toContain('Cleaned up: yes');
      expect(details).toContain('Summary: All 2 local E2E verification commands passed');
      expect(details).toContain('[PASS] pnpm test:e2e (exit 0)');
      expect(details).toContain('[PASS] curl -fsS http://127.0.0.1:3000/health (exit 0)');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('sets exitCode = 1 and prints failure details when local E2E fails', async () => {
      mocks.runPrdLocalE2e.mockResolvedValueOnce(failingVerifyResult());

      await invoke([
        'verify',
        '--id', 'github:acme/prd#1',
        '--start', '["node","server.js"]',
        '--verify', '["pnpm","test:e2e"]',
      ]);

      expect(mocks.runPrdLocalE2e).toHaveBeenCalledWith({
        prdId: 'github:acme/prd#1',
        config: {
          startCommand: ['node', 'server.js'],
          verificationCommands: [['pnpm', 'test:e2e']],
        },
      });
      expect(mocks.success).not.toHaveBeenCalled();
      const warnings = mocks.warning.mock.calls.map(call => String(call[0]));
      expect(warnings).toContain('PRD local E2E failed for github:acme/prd#1 (executing)');
      expect(warnings).toContain('Failure class: work');
      expect(warnings).toContain('[FAIL] pnpm test:e2e (exit 1)');
      expect(warnings).toContain('  Assertion failed in checkout spec');
      expect(warnings).toContain('Rework slices: github:acme/api#99');
      expect(process.exitCode).toBe(1);
    });

    it('loads PrdLocalE2eConfig from --config JSON file and allows CLI overrides', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'afk-prd-verify-'));
      const configPath = join(dir, 'e2e.json');
      try {
        writeFileSync(
          configPath,
          JSON.stringify({
            isolate: true,
            startCommand: ['pnpm', 'start'],
            healthUrl: 'http://127.0.0.1:4000/healthz',
            healthTimeoutMs: 10000,
            verificationCommands: [['pnpm', 'e2e:smoke']],
            env: [{ key: 'NODE_ENV', value: 'test' }],
          }),
          'utf8',
        );

        mocks.runPrdLocalE2e.mockResolvedValueOnce(passingVerifyResult());
        await invoke(['verify', '--id', 'github:acme/prd#1', '--config', configPath]);

        expect(mocks.runPrdLocalE2e).toHaveBeenNthCalledWith(1, {
          prdId: 'github:acme/prd#1',
          config: {
            isolate: true,
            startCommand: ['pnpm', 'start'],
            healthUrl: 'http://127.0.0.1:4000/healthz',
            healthTimeoutMs: 10000,
            verificationCommands: [['pnpm', 'e2e:smoke']],
            env: [{ key: 'NODE_ENV', value: 'test' }],
          },
        });

        mocks.runPrdLocalE2e.mockResolvedValueOnce(passingVerifyResult());
        await invoke([
          'verify',
          '--id', 'github:acme/prd#1',
          '--config', configPath,
          '--health-timeout-ms', '15000',
          '--verify', 'pnpm e2e:full',
        ]);

        expect(mocks.runPrdLocalE2e).toHaveBeenNthCalledWith(2, {
          prdId: 'github:acme/prd#1',
          config: {
            isolate: true,
            startCommand: ['pnpm', 'start'],
            healthUrl: 'http://127.0.0.1:4000/healthz',
            healthTimeoutMs: 15000,
            verificationCommands: [['pnpm', 'e2e:full']],
            env: [{ key: 'NODE_ENV', value: 'test' }],
          },
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('loads a YAML project config from an explicit --config path', async () => {
      const root = mkdtempSync(join(tmpdir(), 'afk-prd-verify-yaml-explicit-'));
      const configPath = join(root, '.afk', 'prd.yml');
      try {
        mkdirSync(join(root, '.afk'), { recursive: true });
        writeFileSync(configPath, [
          'e2eMode: local',
          'local:',
          '  isolate: true',
          '  startCommand: [pnpm, dev]',
          '  healthUrl: http://127.0.0.1:4100/health',
          '  verificationCommands:',
          '    - [pnpm, test:e2e]',
        ].join('\n'), 'utf8');
        mocks.runPrdLocalE2e.mockResolvedValueOnce(passingVerifyResult());

        await invoke(['verify', '--id', 'github:acme/prd#1', '--config', configPath]);

        expect(mocks.runPrdLocalE2e).toHaveBeenCalledWith({
          prdId: 'github:acme/prd#1',
          config: {
            isolate: true,
            startCommand: ['pnpm', 'dev'],
            healthUrl: 'http://127.0.0.1:4100/health',
            verificationCommands: [['pnpm', 'test:e2e']],
          },
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('auto-discovers .afk/prd.yml when --config is omitted', async () => {
      const root = mkdtempSync(join(tmpdir(), 'afk-prd-verify-yaml-discovery-'));
      try {
        mkdirSync(join(root, '.afk'), { recursive: true });
        writeFileSync(join(root, '.afk', 'prd.yml'), [
          'e2eMode: local',
          'local:',
          '  startCommand: [pnpm, dev]',
          '  verificationCommands:',
          '    - [pnpm, test:e2e]',
        ].join('\n'), 'utf8');
        vi.spyOn(process, 'cwd').mockReturnValue(root);
        mocks.runPrdLocalE2e.mockResolvedValueOnce(passingVerifyResult());

        await invoke([
          'verify',
          '--id', 'github:acme/prd#1',
          '--start', 'pnpm preview',
        ]);

        expect(mocks.runPrdLocalE2e).toHaveBeenCalledWith({
          prdId: 'github:acme/prd#1',
          config: {
            startCommand: ['pnpm', 'preview'],
            verificationCommands: [['pnpm', 'test:e2e']],
          },
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('emits JSON result when --json is passed and preserves exitCode on failure', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const passing = passingVerifyResult();
      mocks.runPrdLocalE2e.mockResolvedValueOnce(passing);

      await invoke([
        'verify',
        '--id', 'github:acme/prd#1',
        '--start', 'pnpm dev',
        '--verify', 'pnpm test:e2e',
        '--json',
      ]);

      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(passing);
      expect(mocks.success).not.toHaveBeenCalled();
      expect(mocks.detail).not.toHaveBeenCalled();
      expect(process.exitCode ?? 0).toBe(0);

      const failing = failingVerifyResult();
      mocks.runPrdLocalE2e.mockResolvedValueOnce(failing);

      await invoke([
        'verify',
        '--id', 'github:acme/prd#1',
        '--start', 'pnpm dev',
        '--verify', 'pnpm test:e2e',
        '--json',
      ]);

      expect(JSON.parse(String(logSpy.mock.calls[1][0]))).toEqual(failing);
      expect(mocks.warning).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('rejects unsupported --mode values without invoking runPrdLocalE2e or runPrdStagingE2e', async () => {
      await expect(invoke([
        'verify',
        '--id', 'github:acme/prd#1',
        '--mode', 'prod',
        '--start', 'pnpm dev',
        '--verify', 'pnpm test:e2e',
      ])).rejects.toThrow("Unsupported E2E mode 'prod'");

      expect(mocks.runPrdLocalE2e).not.toHaveBeenCalled();
      expect(mocks.runPrdStagingE2e).not.toHaveBeenCalled();
    });

    it('validates required --id, non-empty commands, and numeric timeout before invoking runPrdLocalE2e', async () => {
      const program = new Command().name('afk').exitOverride();
      registerPrdCommands(program);
      program.configureOutput({ writeErr: () => {} });

      await expect(program.parseAsync(['node', 'afk', 'prd', 'verify'])).rejects.toThrow();

      await expect(invoke([
        'verify',
        '--id', 'github:acme/prd#1',
        '--verify', 'pnpm test:e2e',
      ])).rejects.toThrow('startCommand');

      await expect(invoke([
        'verify',
        '--id', 'github:acme/prd#1',
        '--start', 'pnpm dev',
      ])).rejects.toThrow('verification command');

      await expect(invoke([
        'verify',
        '--id', 'github:acme/prd#1',
        '--start', 'pnpm dev',
        '--verify', 'pnpm test:e2e',
        '--health-timeout-ms', 'not-a-number',
      ])).rejects.toThrow('--health-timeout-ms');

      await expect(invoke([
        'verify',
        '--id', 'github:acme/prd#1',
        '--start', 'node -e "unterminated',
        '--verify', 'pnpm test:e2e',
      ])).rejects.toThrow('Unterminated double quote');

      expect(mocks.runPrdLocalE2e).not.toHaveBeenCalled();
    });

    it('rejects invalid --config JSON files and propagates runtime errors', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'afk-prd-verify-invalid-'));
      const badJsonPath = join(dir, 'bad.json');
      const emptyCommandsPath = join(dir, 'empty.json');
      try {
        writeFileSync(badJsonPath, '{not-json', 'utf8');
        writeFileSync(emptyCommandsPath, JSON.stringify({ startCommand: [], verificationCommands: [] }), 'utf8');

        await expect(invoke([
          'verify',
          '--id', 'github:acme/prd#1',
          '--config', badJsonPath,
        ])).rejects.toThrow('Invalid JSON');

        await expect(invoke([
          'verify',
          '--id', 'github:acme/prd#1',
          '--config', emptyCommandsPath,
        ])).rejects.toThrow('non-empty array of strings');

        expect(mocks.runPrdLocalE2e).not.toHaveBeenCalled();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }

      mocks.runPrdLocalE2e.mockRejectedValueOnce(new Error('worktree missing'));
      await expect(invoke([
        'verify',
        '--id', 'github:acme/prd#1',
        '--start', 'pnpm dev',
        '--verify', 'pnpm test:e2e',
      ])).rejects.toThrow('worktree missing');
    });

    describe('--mode staging', () => {
      function validStagingConfig() {
        return {
          environmentName: 'staging',
          shared: true,
          maxOccupancyMs: 900_000,
          baseUrl: 'https://staging.acme.test',
          recipes: [
            {
              project: 'acme/api',
              mode: 'build-then-deploy' as const,
              build: {
                provider: 'ci-pipeline',
                job: 'build-api',
                artifactFile: 'build-artifacts.json',
              },
              deployment: {
                provider: 'k8s',
                environment: 'staging',
                cluster: 'stg-cluster',
                namespace: 'acme-staging',
                workload: 'deployment/api',
              },
            },
            {
              project: 'acme/web',
              mode: 'pipeline-deploy' as const,
              deployment: {
                provider: 'ci-pipeline',
                environment: 'staging',
                pipelineVars: [{ key: 'TARGET_ENV', value: 'staging' }],
              },
            },
          ],
          verificationCommands: [['pnpm', 'test:e2e:staging'], ['curl', '-fsS', 'https://staging.acme.test/health']],
        };
      }

      function withStagingConfigFile<T>(config: unknown, fn: (configPath: string) => Promise<T>): Promise<T> {
        const dir = mkdtempSync(join(tmpdir(), 'afk-prd-staging-verify-'));
        const configPath = join(dir, 'staging-e2e.json');
        writeFileSync(configPath, typeof config === 'string' ? config : JSON.stringify(config), 'utf8');
        return fn(configPath).finally(() => {
          rmSync(dir, { recursive: true, force: true });
        });
      }

      it('runs staging E2E with --config and --sha and prints summary when passed', async () => {
        const config = validStagingConfig();
        const passedResult = {
          prdId: 'github:acme/prd#1',
          status: 'passed' as const,
          state: 'awaiting_merge',
          e2eReworkCycle: 0,
          envRetryCount: 0,
          deployedProjects: ['acme/api', 'acme/web'],
          restoredIntegrationBaseline: true,
          interferenceDetected: false,
          reworkSliceIds: [],
          reportSummary: 'All 2 staging E2E checks passed and baseline restored',
        };
        mocks.runPrdStagingE2e.mockResolvedValueOnce(passedResult);

        await withStagingConfigFile(config, async configPath => {
          await invoke([
            'verify',
            '--id', 'github:acme/prd#1',
            '--mode', 'staging',
            '--config', configPath,
            '--sha', 'deadbeef1234',
          ]);
        });

        expect(mocks.runPrdStagingE2e).toHaveBeenCalledWith({
          prdId: 'github:acme/prd#1',
          config,
          sha: 'deadbeef1234',
        });
        expect(mocks.runPrdLocalE2e).not.toHaveBeenCalled();
        expect(mocks.success).toHaveBeenCalledWith('PRD staging E2E passed for github:acme/prd#1 (awaiting_merge)');
        expect(mocks.warning).not.toHaveBeenCalled();

        const details = mocks.detail.mock.calls.map(call => String(call[0]));
        expect(details).toContain('E2E rework cycle: 0; env retries: 0');
        expect(details).toContain('Deployed projects: acme/api, acme/web');
        expect(details).toContain('Restored integration baseline: yes');
        expect(details).toContain('Interference detected: no');
        expect(details).toContain('Summary: All 2 staging E2E checks passed and baseline restored');
        expect(process.exitCode ?? 0).toBe(0);
      });

      it('prints [QUEUED] and leaves exitCode at 0 when staging E2E is queued', async () => {
        const config = validStagingConfig();
        const queuedResult = {
          prdId: 'github:acme/prd#1',
          status: 'queued' as const,
          state: 'awaiting_staging',
          e2eReworkCycle: 0,
          envRetryCount: 0,
          deployedProjects: [],
          restoredIntegrationBaseline: false,
          interferenceDetected: false,
          reworkSliceIds: [],
          waitReason: 'staging held by PRD #31; 1 ahead in queue',
          reportSummary: 'Queued for shared staging environment',
        };
        mocks.runPrdStagingE2e.mockResolvedValueOnce(queuedResult);

        await withStagingConfigFile(config, async configPath => {
          await invoke([
            'verify',
            '--id', 'github:acme/prd#1',
            '--mode', 'staging',
            '--config', configPath,
          ]);
        });

        expect(mocks.runPrdStagingE2e).toHaveBeenCalledWith({
          prdId: 'github:acme/prd#1',
          config,
        });
        expect(mocks.success).not.toHaveBeenCalled();
        const warnings = mocks.warning.mock.calls.map(call => String(call[0]));
        expect(warnings).toContain('[QUEUED] PRD staging E2E queued for github:acme/prd#1 (awaiting_staging)');
        const details = mocks.detail.mock.calls.map(call => String(call[0]));
        expect(details).toContain('Wait reason: staging held by PRD #31; 1 ahead in queue');
        expect(process.exitCode ?? 0).toBe(0);
      });

      it.each([
        {
          label: 'rework',
          result: {
            prdId: 'github:acme/prd#1',
            status: 'rework' as const,
            state: 'executing',
            failureClass: 'work' as const,
            e2eReworkCycle: 1,
            envRetryCount: 0,
            deployedProjects: ['acme/api'],
            restoredIntegrationBaseline: true,
            interferenceDetected: false,
            reworkSliceIds: ['github:acme/api#99'],
            reportSummary: 'Staging E2E failed; created rework slice github:acme/api#99',
          },
        },
        {
          label: 'requeued',
          result: {
            prdId: 'github:acme/prd#1',
            status: 'requeued' as const,
            state: 'awaiting_staging',
            failureClass: 'environment' as const,
            e2eReworkCycle: 0,
            envRetryCount: 1,
            deployedProjects: ['acme/api'],
            restoredIntegrationBaseline: true,
            interferenceDetected: true,
            reworkSliceIds: [],
            waitReason: 'Interference detected; requeued in awaiting_staging',
            reportSummary: 'External deployment interference detected during staging E2E',
          },
        },
        {
          label: 'blocked',
          result: {
            prdId: 'github:acme/prd#1',
            status: 'blocked' as const,
            state: 'blocked',
            failureClass: 'environment' as const,
            e2eReworkCycle: 0,
            envRetryCount: 2,
            deployedProjects: ['acme/api'],
            restoredIntegrationBaseline: false,
            interferenceDetected: false,
            reworkSliceIds: [],
            reportSummary: 'Staging restoration failed; environment locked for operator inspection',
          },
        },
      ])('sets exitCode = 1 when staging E2E status is $label', async ({ result }) => {
        const config = validStagingConfig();
        mocks.runPrdStagingE2e.mockResolvedValueOnce(result);

        await withStagingConfigFile(config, async configPath => {
          await invoke([
            'verify',
            '--id', 'github:acme/prd#1',
            '--mode', 'staging',
            '--config', configPath,
          ]);
        });

        expect(mocks.success).not.toHaveBeenCalled();
        const warnings = mocks.warning.mock.calls.map(call => String(call[0]));
        expect(warnings).toContain(`PRD staging E2E ${result.status} for github:acme/prd#1 (${result.state})`);
        expect(warnings).toContain(`Failure class: ${result.failureClass}`);
        if (result.interferenceDetected) {
          expect(warnings).toContain('Interference detected: yes');
        }
        if (result.reworkSliceIds.length) {
          expect(warnings).toContain(`Rework slices: ${result.reworkSliceIds.join(', ')}`);
        }
        expect(process.exitCode).toBe(1);
      });

      it('emits JSON output for staging E2E and preserves exitCode semantics', async () => {
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        const config = validStagingConfig();
        const queued = {
          prdId: 'github:acme/prd#1',
          status: 'queued' as const,
          state: 'awaiting_staging',
          e2eReworkCycle: 0,
          envRetryCount: 0,
          deployedProjects: [],
          restoredIntegrationBaseline: false,
          interferenceDetected: false,
          reworkSliceIds: [],
          waitReason: 'staging held by operator:alice',
          reportSummary: 'Queued behind manual lease',
        };
        const blocked = {
          prdId: 'github:acme/prd#1',
          status: 'blocked' as const,
          state: 'blocked',
          failureClass: 'environment' as const,
          e2eReworkCycle: 0,
          envRetryCount: 2,
          deployedProjects: ['acme/api'],
          restoredIntegrationBaseline: false,
          interferenceDetected: false,
          reworkSliceIds: [],
          reportSummary: 'Max environment retries exceeded',
        };

        await withStagingConfigFile(config, async configPath => {
          mocks.runPrdStagingE2e.mockResolvedValueOnce(queued);
          await invoke([
            'verify',
            '--id', 'github:acme/prd#1',
            '--mode', 'staging',
            '--config', configPath,
            '--json',
          ]);

          expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(queued);
          expect(mocks.warning).not.toHaveBeenCalled();
          expect(mocks.detail).not.toHaveBeenCalled();
          expect(process.exitCode ?? 0).toBe(0);

          mocks.runPrdStagingE2e.mockResolvedValueOnce(blocked);
          await invoke([
            'verify',
            '--id', 'github:acme/prd#1',
            '--mode', 'staging',
            '--config', configPath,
            '--json',
          ]);

          expect(JSON.parse(String(logSpy.mock.calls[1][0]))).toEqual(blocked);
          expect(process.exitCode).toBe(1);
        });
      });

      it('requires --config and validates StagingEnvironmentConfig fields before calling runPrdStagingE2e', async () => {
        await expect(invoke([
          'verify',
          '--id', 'github:acme/prd#1',
          '--mode', 'staging',
        ])).rejects.toThrow('--config');

        await withStagingConfigFile({
          environmentName: 'staging',
          shared: true,
          recipes: [{ project: 'acme/api', mode: 'pipeline-deploy', deployment: { provider: 'k8s', environment: 'staging' } }],
          verificationCommands: [['pnpm', 'test:e2e']],
        }, async configPath => {
          await expect(invoke([
            'verify',
            '--id', 'github:acme/prd#1',
            '--mode', 'staging',
            '--config', configPath,
            '--sha', '   ',
          ])).rejects.toThrow('--sha');
        });

        await withStagingConfigFile({ recipes: [], verificationCommands: [] }, async configPath => {
          await expect(invoke([
            'verify',
            '--id', 'github:acme/prd#1',
            '--mode', 'staging',
            '--config', configPath,
          ])).rejects.toThrow('environmentName');
        });

        await withStagingConfigFile({
          environmentName: 'staging',
          shared: true,
          recipes: [],
          verificationCommands: [['pnpm', 'test:e2e']],
        }, async configPath => {
          await expect(invoke([
            'verify',
            '--id', 'github:acme/prd#1',
            '--mode', 'staging',
            '--config', configPath,
          ])).rejects.toThrow('recipes');
        });

        await withStagingConfigFile({
          environmentName: 'staging',
          shared: true,
          recipes: [{ project: 'acme/api', mode: 'pipeline-deploy', deployment: { provider: 'k8s', environment: 'staging' } }],
          verificationCommands: [],
        }, async configPath => {
          await expect(invoke([
            'verify',
            '--id', 'github:acme/prd#1',
            '--mode', 'staging',
            '--config', configPath,
          ])).rejects.toThrow('verificationCommands');
        });

        await withStagingConfigFile('{bad-json', async configPath => {
          await expect(invoke([
            'verify',
            '--id', 'github:acme/prd#1',
            '--mode', 'staging',
            '--config', configPath,
          ])).rejects.toThrow('Invalid JSON');
        });

        expect(mocks.runPrdStagingE2e).not.toHaveBeenCalled();
      });
    });
  });

  describe('close subcommand', () => {
    function deliveredClosedResult(overrides: Record<string, unknown> = {}) {
      return {
        prdId: 'github:acme/prd#1',
        delivered: true,
        closed: true,
        retroTriggered: true,
        state: 'delivered',
        transitionedSliceIds: ['github:acme/api#2', 'github:acme/web#3'],
        pendingProjects: [],
        retroSummary: 'Retro triggered for 2 delivered slices',
        ...overrides,
      };
    }

    function pendingDeliveryResult() {
      return {
        prdId: 'github:acme/prd#1',
        delivered: false,
        closed: false,
        retroTriggered: false,
        state: 'awaiting_merge',
        transitionedSliceIds: [],
        pendingProjects: ['acme/api', 'acme/web'],
      };
    }

    it('closes a delivered PRD with --retro and prints closure and retro summary', async () => {
      mocks.closePrdDelivery.mockResolvedValueOnce(deliveredClosedResult());

      await invoke(['close', '--id', 'github:acme/prd#1', '--retro']);

      expect(mocks.closePrdDelivery).toHaveBeenCalledWith({
        prdId: 'github:acme/prd#1',
        triggerRetro: true,
      });
      expect(mocks.success).toHaveBeenCalledWith('PRD github:acme/prd#1 delivered and closed (delivered)');
      expect(mocks.warning).not.toHaveBeenCalled();

      const details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('Closed: yes');
      expect(details).toContain('Retro triggered: yes');
      expect(details).toContain('Transitioned slices: github:acme/api#2, github:acme/web#3');
      expect(details).toContain('Retro summary: Retro triggered for 2 delivered slices');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('defaults triggerRetro to false when --retro is omitted', async () => {
      mocks.closePrdDelivery.mockResolvedValueOnce(
        deliveredClosedResult({ retroTriggered: false, retroSummary: undefined }),
      );

      await invoke(['close', '--id', 'github:acme/prd#1']);

      expect(mocks.closePrdDelivery).toHaveBeenCalledWith({
        prdId: 'github:acme/prd#1',
        triggerRetro: false,
      });
      expect(mocks.success).toHaveBeenCalledWith('PRD github:acme/prd#1 delivered and closed (delivered)');

      const details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('Closed: yes');
      expect(details).toContain('Retro triggered: no');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('prints pending projects and sets exitCode = 1 when integration MRs remain open', async () => {
      mocks.closePrdDelivery.mockResolvedValueOnce(pendingDeliveryResult());

      await invoke(['close', '--id', 'github:acme/prd#1']);

      expect(mocks.success).not.toHaveBeenCalled();
      expect(mocks.warning).toHaveBeenCalledWith('PRD github:acme/prd#1 delivery pending (awaiting_merge)');

      const details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('Closed: no');
      expect(details).toContain('Retro triggered: no');
      expect(details).toContain('Pending projects: acme/api, acme/web');
      expect(process.exitCode).toBe(1);
    });

    it('emits JSON output when --json is passed and preserves exitCode semantics', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const closed = deliveredClosedResult();
      mocks.closePrdDelivery.mockResolvedValueOnce(closed);

      await invoke(['close', '--id', 'github:acme/prd#1', '--retro', '--json']);

      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(closed);
      expect(mocks.success).not.toHaveBeenCalled();
      expect(mocks.detail).not.toHaveBeenCalled();
      expect(process.exitCode ?? 0).toBe(0);

      const pending = pendingDeliveryResult();
      mocks.closePrdDelivery.mockResolvedValueOnce(pending);

      await invoke(['close', '--id', 'github:acme/prd#1', '--json']);

      expect(JSON.parse(String(logSpy.mock.calls[1][0]))).toEqual(pending);
      expect(mocks.warning).not.toHaveBeenCalled();
      expect(mocks.detail).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('requires --id before calling closePrdDelivery and propagates runtime errors', async () => {
      const program = new Command().name('afk').exitOverride();
      registerPrdCommands(program);
      program.configureOutput({ writeErr: () => {} });

      await expect(program.parseAsync(['node', 'afk', 'prd', 'close'])).rejects.toThrow();
      expect(mocks.closePrdDelivery).not.toHaveBeenCalled();

      mocks.closePrdDelivery.mockRejectedValueOnce(new Error('PRD not found'));
      await expect(invoke(['close', '--id', 'github:acme/prd#404'])).rejects.toThrow('PRD not found');
    });
  });

  describe('run subcommand', () => {
    function awaitingMergeRunResult(overrides: Record<string, unknown> = {}) {
      return {
        prdId: 'github:acme/prd#1',
        finalState: 'awaiting_merge',
        delivered: false,
        awaitingMerge: true,
        blocked: false,
        iterations: 1,
        steps: [
          { iteration: 1, phase: 'check', outcome: 'passed', detail: 'Entry contract verified' },
          { iteration: 1, phase: 'converge', outcome: 'converged', detail: 'Baseline prd/1 converged' },
          { iteration: 1, phase: 'publish', outcome: 'awaiting_merge', detail: 'Published 1 integration MR' },
        ],
        integrationRequests: [
          {
            projectKey: 'acme/api',
            changeId: '101',
            url: 'https://github.com/acme/api/pull/101',
            state: 'open',
          },
        ],
        transitionedSliceIds: [],
        retroTriggered: false,
        reason: 'Integration MRs opened; awaiting human merge',
        ...overrides,
      };
    }

    function deliveredRunResult(overrides: Record<string, unknown> = {}) {
      return {
        prdId: 'github:acme/prd#1',
        finalState: 'delivered',
        delivered: true,
        awaitingMerge: false,
        blocked: false,
        iterations: 3,
        steps: [
          { iteration: 1, phase: 'schedule', outcome: 'dispatched', detail: 'Dispatched 2 slices' },
          { iteration: 2, phase: 'verify', outcome: 'passed', detail: 'Local E2E passed' },
          { iteration: 3, phase: 'close', outcome: 'delivered', detail: 'PRD closed after merge' },
        ],
        integrationRequests: [
          {
            projectKey: 'acme/api',
            changeId: '101',
            url: 'https://github.com/acme/api/pull/101',
            state: 'merged',
          },
        ],
        transitionedSliceIds: ['github:acme/api#2', 'github:acme/web#3'],
        retroTriggered: true,
        ...overrides,
      };
    }

    function blockedRunResult(overrides: Record<string, unknown> = {}) {
      return {
        prdId: 'github:acme/prd#1',
        finalState: 'blocked',
        delivered: false,
        awaitingMerge: false,
        blocked: true,
        iterations: 2,
        steps: [
          { iteration: 1, phase: 'check', outcome: 'failed', detail: 'Missing FR-002 slice' },
        ],
        integrationRequests: [],
        transitionedSliceIds: [],
        retroTriggered: false,
        reason: 'Entry contract check failed',
        ...overrides,
      };
    }

    it('runs end-to-end orchestration to awaitingMerge, prints phase updates, and leaves exitCode at 0', async () => {
      mocks.runPrdLifecycle.mockImplementationOnce(async (options: { onPhase?: (event: { iteration: number; phase: string; state: string; message: string }) => void }) => {
        options.onPhase?.({ iteration: 1, phase: 'check', state: 'executing', message: 'Verifying PRD entry contract' });
        options.onPhase?.({ iteration: 1, phase: 'publish', state: 'awaiting_merge', message: 'Opened integration MR' });
        return awaitingMergeRunResult();
      });

      await invoke(['run', '--id', 'github:acme/prd#1']);

      expect(mocks.runPrdLifecycle).toHaveBeenCalledWith(expect.objectContaining({
        prdId: 'github:acme/prd#1',
        signal: expect.any(AbortSignal),
        onPhase: expect.any(Function),
      }));
      expect(mocks.success).toHaveBeenCalledWith('PRD github:acme/prd#1 awaiting merge (awaiting_merge)');
      expect(mocks.warning).not.toHaveBeenCalled();

      const details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('[iter 1] check (executing): Verifying PRD entry contract');
      expect(details).toContain('[iter 1] publish (awaiting_merge): Opened integration MR');
      expect(details).toContain('Iterations: 1; steps: 3');
      expect(details).toContain('Delivered: no; awaiting merge: yes; blocked: no');
      expect(details).toContain('Reason: Integration MRs opened; awaiting human merge');
      expect(details).toContain('Integration requests (1):');
      expect(details).toContain('  acme/api [open] 101 (https://github.com/acme/api/pull/101)');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('forwards --watch, --retro, --config, and numeric orchestration flags through to delivered', async () => {
      mocks.runPrdLifecycle.mockResolvedValueOnce(deliveredRunResult());

      await invoke([
        'run',
        '--id', 'github:acme/prd#1',
        '--config', '.afk/prd.yml',
        '--watch',
        '--max-concurrent', '4',
        '--poll-interval', '5000',
        '--max-iterations', '12',
        '--retro',
      ]);

      expect(mocks.runPrdLifecycle).toHaveBeenCalledWith(expect.objectContaining({
        prdId: 'github:acme/prd#1',
        configPath: '.afk/prd.yml',
        watch: true,
        maxConcurrent: 4,
        pollIntervalMs: 5000,
        maxIterations: 12,
        triggerRetro: true,
        signal: expect.any(AbortSignal),
      }));
      expect(mocks.success).toHaveBeenCalledWith('PRD github:acme/prd#1 delivered (delivered)');

      const details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('Delivered: yes; awaiting merge: no; blocked: no');
      expect(details).toContain('Retro triggered: yes');
      expect(details).toContain('Transitioned slices: github:acme/api#2, github:acme/web#3');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('sets exitCode = 1 and prints warnings when PRD orchestration is blocked', async () => {
      mocks.runPrdLifecycle.mockResolvedValueOnce(blockedRunResult());

      await invoke(['run', '--id', 'github:acme/prd#1']);

      expect(mocks.success).not.toHaveBeenCalled();
      const warnings = mocks.warning.mock.calls.map(call => String(call[0]));
      expect(warnings).toContain('PRD github:acme/prd#1 orchestration blocked (blocked)');
      expect(warnings).toContain('Reason: Entry contract check failed');
      expect(process.exitCode).toBe(1);
    });

    it('emits JSON output when --json is passed, suppresses phase logs, and preserves exitCode = 1 on blocked', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const awaiting = awaitingMergeRunResult();
      mocks.runPrdLifecycle.mockImplementationOnce(async (options: { onPhase?: (event: { iteration: number; phase: string; state: string; message: string }) => void }) => {
        options.onPhase?.({ iteration: 1, phase: 'check', state: 'executing', message: 'Should not render in --json mode' });
        return awaiting;
      });

      await invoke(['run', '--id', 'github:acme/prd#1', '--json']);

      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(awaiting);
      expect(mocks.success).not.toHaveBeenCalled();
      expect(mocks.warning).not.toHaveBeenCalled();
      expect(mocks.detail).not.toHaveBeenCalled();
      expect(process.exitCode ?? 0).toBe(0);

      const blocked = blockedRunResult();
      mocks.runPrdLifecycle.mockResolvedValueOnce(blocked);

      await invoke(['run', '--id', 'github:acme/prd#1', '--json']);

      expect(JSON.parse(String(logSpy.mock.calls[1][0]))).toEqual(blocked);
      expect(mocks.warning).not.toHaveBeenCalled();
      expect(mocks.detail).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('validates required --id, non-empty --config, and numeric flags before calling runPrdLifecycle', async () => {
      const program = new Command().name('afk').exitOverride();
      registerPrdCommands(program);
      program.configureOutput({ writeErr: () => {} });

      await expect(program.parseAsync(['node', 'afk', 'prd', 'run'])).rejects.toThrow();

      await expect(invoke([
        'run',
        '--id', 'github:acme/prd#1',
        '--config', '   ',
      ])).rejects.toThrow('--config');

      await expect(invoke([
        'run',
        '--id', 'github:acme/prd#1',
        '--max-concurrent', 'not-a-number',
      ])).rejects.toThrow('--max-concurrent');

      await expect(invoke([
        'run',
        '--id', 'github:acme/prd#1',
        '--max-concurrent', '0',
      ])).rejects.toThrow('--max-concurrent');

      await expect(invoke([
        'run',
        '--id', 'github:acme/prd#1',
        '--max-concurrent', '1.5',
      ])).rejects.toThrow('--max-concurrent');

      await expect(invoke([
        'run',
        '--id', 'github:acme/prd#1',
        '--poll-interval', '-10',
      ])).rejects.toThrow('--poll-interval');

      await expect(invoke([
        'run',
        '--id', 'github:acme/prd#1',
        '--poll-interval', 'abc',
      ])).rejects.toThrow('--poll-interval');

      await expect(invoke([
        'run',
        '--id', 'github:acme/prd#1',
        '--max-iterations', '0',
      ])).rejects.toThrow('--max-iterations');

      await expect(invoke([
        'run',
        '--id', 'github:acme/prd#1',
        '--max-iterations', '2.5',
      ])).rejects.toThrow('--max-iterations');

      expect(mocks.runPrdLifecycle).not.toHaveBeenCalled();
    });

    it('wires SIGINT/SIGTERM to AbortController signal and cleans up listeners', async () => {
      const beforeCounts = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
      let capturedSignal: AbortSignal | undefined;

      mocks.runPrdLifecycle.mockImplementationOnce(async (options: { signal?: AbortSignal }) => {
        capturedSignal = options.signal;
        expect(options.signal?.aborted).toBe(false);
        process.emit('SIGINT', 'SIGINT');
        expect(options.signal?.aborted).toBe(true);
        return awaitingMergeRunResult({ awaitingMerge: false, finalState: 'executing', reason: 'Interrupted' });
      });

      await invoke(['run', '--id', 'github:acme/prd#1']);

      expect(capturedSignal?.aborted).toBe(true);
      expect([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]).toEqual(beforeCounts);

      mocks.runPrdLifecycle.mockImplementationOnce(async (options: { signal?: AbortSignal }) => {
        capturedSignal = options.signal;
        expect(options.signal?.aborted).toBe(false);
        process.emit('SIGTERM', 'SIGTERM');
        expect(options.signal?.aborted).toBe(true);
        return awaitingMergeRunResult({ awaitingMerge: false, finalState: 'executing', reason: 'Interrupted' });
      });

      await invoke(['run', '--id', 'github:acme/prd#1']);

      expect(capturedSignal?.aborted).toBe(true);
      expect([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]).toEqual(beforeCounts);

      mocks.runPrdLifecycle.mockRejectedValueOnce(new Error('orchestrator failure'));
      await expect(invoke(['run', '--id', 'github:acme/prd#1'])).rejects.toThrow('orchestrator failure');
      expect([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]).toEqual(beforeCounts);
    });

    it('forwards context.pluginRuntime from registerPrdCommands to runPrdLifecycle when provided', async () => {
      const pluginRuntime = { listProviders: vi.fn(() => []) } as unknown as NonNullable<CommandRegistrationContext['pluginRuntime']>;
      mocks.runPrdLifecycle.mockResolvedValueOnce(awaitingMergeRunResult());

      await invoke(['run', '--id', 'github:acme/prd#1'], { pluginRuntime });

      expect(mocks.runPrdLifecycle).toHaveBeenCalledWith(expect.objectContaining({
        prdId: 'github:acme/prd#1',
        pluginRuntime,
      }));
    });

    it('reports daemon status/stop cleanly when no daemon is running and stops an active daemon PID', async () => {
      const home = mkdtempSync(join(tmpdir(), 'afk-prd-daemon-home-'));
      const originalHome = process.env.HOME;
      process.env.HOME = home;
      try {
        await invoke(['run', 'status', '--id', 'github:acme/prd#1']);
        expect(mocks.warning).toHaveBeenCalledWith('PRD run github:acme/prd#1: no daemon state found');

        const runDir = join(home, '.afk', 'prd-runs', encodeURIComponent('github:acme/prd#1'));
        const { mkdirSync } = await import('node:fs');
        mkdirSync(runDir, { recursive: true });
        writeFileSync(join(runDir, 'prd.pid'), `${process.pid}\n`, 'utf8');
        writeFileSync(join(runDir, 'status.json'), JSON.stringify({ id: 'github:acme/prd#1', state: 'running', pid: process.pid }), 'utf8');

        mocks.detail.mockClear();
        await invoke(['run', 'status', '--id', 'github:acme/prd#1']);
        const details = mocks.detail.mock.calls.map(call => String(call[0]));
        expect(details).toContain('State: running');
        expect(details).toContain(`PID: ${process.pid}`);

        const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
        await invoke(['run', 'stop', '--id', 'github:acme/prd#1']);
        expect(killSpy).toHaveBeenCalledWith(process.pid, 'SIGTERM');
        expect(mocks.success).toHaveBeenCalledWith(`PRD run github:acme/prd#1: stop requested (pid=${process.pid})`);
      } finally {
        if (originalHome === undefined) delete process.env.HOME;
        else process.env.HOME = originalHome;
        rmSync(home, { recursive: true, force: true });
      }
    });
  });

  describe('init subcommand', () => {
    it('creates .afk/prd.yml from detected package.json scripts and parses cleanly', async () => {
      const root = mkdtempSync(join(tmpdir(), 'afk-prd-init-local-'));
      try {
        writeFileSync(
          join(root, 'package.json'),
          JSON.stringify({
            name: 'demo-app',
            scripts: {
              dev: 'vite dev',
              'test:e2e': 'playwright test',
            },
          }),
          'utf8',
        );
        vi.spyOn(process, 'cwd').mockReturnValue(root);

        await invoke(['init']);

        const targetPath = join(root, '.afk', 'prd.yml');
        expect(existsSync(targetPath)).toBe(true);
        const loaded = await loadPrdProjectConfig({ workspaceRoot: root, configPath: targetPath });
        expect(loaded).toEqual({
          e2eMode: 'local',
          local: {
            startCommand: ['pnpm', 'dev'],
            healthTimeoutMs: 30_000,
            verificationCommands: [['pnpm', 'test:e2e']],
          },
        });
        expect(mocks.success).toHaveBeenCalledWith(`Created PRD config at ${targetPath} (e2eMode: local)`);
        const details = mocks.detail.mock.calls.map(call => String(call[0]));
        expect(details).toContain('Start command: pnpm dev');
        expect(details).toContain('Verification commands: pnpm test:e2e');
        expect(process.exitCode ?? 0).toBe(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('supports --mode staging, --path, --force, and --json output', async () => {
      const root = mkdtempSync(join(tmpdir(), 'afk-prd-init-staging-'));
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'acme/web' }), 'utf8');
        vi.spyOn(process, 'cwd').mockReturnValue(root);

        await invoke(['init', '--mode', 'staging', '--path', 'config/prd-staging.yaml', '--json']);

        const customPath = join(root, 'config', 'prd-staging.yaml');
        expect(existsSync(customPath)).toBe(true);
        const firstPayload = JSON.parse(String(logSpy.mock.calls[0][0])) as {
          path: string;
          e2eMode: string;
          created: boolean;
          config: { e2eMode: string; staging?: { environmentName: string } };
        };
        expect(firstPayload.path).toBe(customPath);
        expect(firstPayload.e2eMode).toBe('staging');
        expect(firstPayload.created).toBe(true);
        expect(firstPayload.config.staging?.environmentName).toBe('staging');
        expect(mocks.success).not.toHaveBeenCalled();

        await expect(
          invoke(['init', '--path', 'config/prd-staging.yaml']),
        ).rejects.toThrow(/already exists.*--force/);

        await invoke(['init', '--mode', 'local', '--path', 'config/prd-staging.yaml', '--force', '--json']);

        const overwritePayload = JSON.parse(String(logSpy.mock.calls[1][0])) as {
          path: string;
          e2eMode: string;
          created: boolean;
          config: { e2eMode: string };
        };
        expect(overwritePayload.path).toBe(customPath);
        expect(overwritePayload.e2eMode).toBe('local');
        expect(overwritePayload.created).toBe(false);
        expect(readFileSync(customPath, 'utf8')).toContain('e2eMode: local');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('rejects invalid --mode, empty --path, and non-YAML extensions before writing', async () => {
      const root = mkdtempSync(join(tmpdir(), 'afk-prd-init-invalid-'));
      try {
        vi.spyOn(process, 'cwd').mockReturnValue(root);

        await expect(invoke(['init', '--mode', 'prod'])).rejects.toThrow("Unsupported E2E mode 'prod'");
        await expect(invoke(['init', '--path', '   '])).rejects.toThrow('--path');
        await expect(invoke(['init', '--path', '.afk/prd.json'])).rejects.toThrow(/Unsupported PRD config YAML extension/);
        expect(existsSync(join(root, '.afk', 'prd.yml'))).toBe(false);
        expect(existsSync(join(root, '.afk', 'prd.json'))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});
