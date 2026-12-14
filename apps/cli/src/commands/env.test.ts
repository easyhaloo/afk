import { afterEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

const mocks = vi.hoisted(() => ({
  acquire: vi.fn(),
  inspect: vi.fn(),
  releaseByOwner: vi.fn(),
  detail: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
}));

vi.mock('@afk/runtime/execution', async importOriginal => ({
  ...(await importOriginal<typeof import('@afk/runtime/execution')>()),
  EnvironmentLeaseManager: class {
    acquire = mocks.acquire;
    inspect = mocks.inspect;
    releaseByOwner = mocks.releaseByOwner;
  },
}));

vi.mock('../output.js', () => ({
  handleCommandError: (error: unknown) => { throw error; },
  success: mocks.success,
  warning: mocks.warning,
  detail: mocks.detail,
}));

import { registerEnvCommands } from './env.js';
import { registerPrdCommands } from './prd.js';
import { COMMANDS } from '../command-registry.js';

async function invoke(argv: string[]): Promise<void> {
  const program = new Command().name('afk').exitOverride();
  registerPrdCommands(program);
  await program.parseAsync(['node', 'afk', 'prd', 'env', ...argv]);
}

async function invokeSilently(argv: string[]): Promise<void> {
  const program = new Command().name('afk').exitOverride();
  registerPrdCommands(program);
  program.configureOutput({ writeErr: () => {} });
  await program.parseAsync(['node', 'afk', 'prd', 'env', ...argv]);
}

describe('env CLI', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    process.exitCode = 0;
  });

  it('is mounted under prd in the v2 command registry rather than top-level', async () => {
    expect(COMMANDS.find(candidate => candidate.names.includes('env'))).toBeUndefined();
    const prdEntry = COMMANDS.find(candidate => candidate.names.includes('prd'));
    expect(prdEntry).toBeDefined();
    expect(await prdEntry?.loader()).toBe(registerPrdCommands);

    const program = new Command().name('afk').exitOverride();
    registerPrdCommands(program);
    const prd = program.commands.find(command => command.name() === 'prd');
    expect(prd?.commands.map(command => command.name())).toContain('env');

    const standalone = new Command().name('afk').exitOverride();
    registerEnvCommands(standalone);
    expect(standalone.commands.map(command => command.name())).toContain('env');
  });

  describe('lease subcommand', () => {
    it('acquires a lease with default operator:<user> owner and prints summary', async () => {
      vi.stubEnv('USER', 'alice');
      mocks.acquire.mockResolvedValueOnce({
        acquired: true,
        handle: {
          environment: 'staging',
          ownerId: 'operator:alice',
          claimId: 'claim-123',
        },
      });

      await invoke(['lease', '--env', 'staging', '--reason', 'manual integration debug']);

      expect(mocks.acquire).toHaveBeenCalledWith({
        environment: 'staging',
        ownerId: 'operator:alice',
        reason: 'manual integration debug',
      });
      expect(mocks.success).toHaveBeenCalledWith("Acquired lease for environment 'staging'");
      expect(mocks.warning).not.toHaveBeenCalled();

      const details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('Owner: operator:alice');
      expect(details).toContain('Claim ID: claim-123');
      expect(details).toContain('Reason: manual integration debug');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('falls back to operator:local when USER is unset and forwards explicit --owner and --ttl-ms', async () => {
      vi.stubEnv('USER', '');
      mocks.acquire.mockResolvedValueOnce({
        acquired: true,
        handle: {
          environment: 'staging',
          ownerId: 'operator:local',
          claimId: 'claim-456',
        },
      });

      await invoke(['lease', '--env', 'staging', '--reason', 'hotfix check']);
      expect(mocks.acquire).toHaveBeenNthCalledWith(1, {
        environment: 'staging',
        ownerId: 'operator:local',
        reason: 'hotfix check',
      });

      mocks.acquire.mockResolvedValueOnce({
        acquired: true,
        handle: {
          environment: 'staging',
          ownerId: 'ci-bot',
          claimId: 'claim-789',
        },
      });

      await invoke([
        'lease',
        '--env', 'staging',
        '--reason', 'smoke verification',
        '--owner', 'ci-bot',
        '--ttl-ms', '60000',
      ]);
      expect(mocks.acquire).toHaveBeenNthCalledWith(2, {
        environment: 'staging',
        ownerId: 'ci-bot',
        reason: 'smoke verification',
        ttlMs: 60000,
      });
    });

    it('prints holder info and sets exitCode = 1 when environment is already leased', async () => {
      mocks.acquire.mockResolvedValueOnce({
        acquired: false,
        heldBy: {
          environment: 'staging',
          leased: true,
          ownerId: 'prd:github:acme/prd#31',
          reason: 'PRD staging E2E verification',
          claimId: 'claim-999',
          expiresAt: '2026-12-11T09:00:00Z',
        },
      });

      await invoke(['lease', '--env', 'staging', '--reason', 'manual check']);

      expect(mocks.success).not.toHaveBeenCalled();
      expect(mocks.warning).toHaveBeenCalledWith("Environment 'staging' is currently leased");

      const details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('Owner: prd:github:acme/prd#31');
      expect(details).toContain('Reason: PRD staging E2E verification');
      expect(details).toContain('Claim ID: claim-999');
      expect(details).toContain('Expires at: 2026-12-11T09:00:00Z');
      expect(process.exitCode).toBe(1);
    });

    it('emits JSON output for lease acquisition and contention', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const acquired = {
        acquired: true,
        handle: { environment: 'staging', ownerId: 'operator:alice', claimId: 'claim-1' },
      };
      const contested = {
        acquired: false,
        heldBy: { environment: 'staging', leased: true, ownerId: 'prd:1' },
      };

      mocks.acquire.mockResolvedValueOnce(acquired);
      await invoke(['lease', '--env', 'staging', '--reason', 'debug', '--owner', 'operator:alice', '--json']);
      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(acquired);
      expect(mocks.success).not.toHaveBeenCalled();
      expect(process.exitCode ?? 0).toBe(0);

      mocks.acquire.mockResolvedValueOnce(contested);
      await invoke(['lease', '--env', 'staging', '--reason', 'debug', '--owner', 'operator:alice', '--json']);
      expect(JSON.parse(String(logSpy.mock.calls[1][0]))).toEqual(contested);
      expect(mocks.warning).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('validates required flags, non-empty strings, and positive --ttl-ms before calling acquire', async () => {
      await expect(invokeSilently(['lease', '--env', 'staging'])).rejects.toThrow();
      await expect(invokeSilently(['lease', '--reason', 'debug'])).rejects.toThrow();
      await expect(invoke(['lease', '--env', '  ', '--reason', 'debug'])).rejects.toThrow('--env');
      await expect(invoke(['lease', '--env', 'staging', '--reason', '  '])).rejects.toThrow('--reason');
      await expect(invoke(['lease', '--env', 'staging', '--reason', 'debug', '--owner', '  '])).rejects.toThrow('--owner');
      await expect(invoke(['lease', '--env', 'staging', '--reason', 'debug', '--ttl-ms', '0'])).rejects.toThrow('--ttl-ms');
      await expect(invoke(['lease', '--env', 'staging', '--reason', 'debug', '--ttl-ms', 'abc'])).rejects.toThrow('--ttl-ms');

      expect(mocks.acquire).not.toHaveBeenCalled();
    });
  });

  describe('release subcommand', () => {
    it('releases lease by default operator:<user> owner when --owner and --force are omitted', async () => {
      vi.stubEnv('USER', 'alice');
      mocks.releaseByOwner.mockResolvedValueOnce({
        released: true,
        environment: 'staging',
        reason: 'Released by owner operator:alice',
      });

      await invoke(['release', '--env', 'staging']);

      expect(mocks.releaseByOwner).toHaveBeenCalledWith({
        environment: 'staging',
        ownerId: 'operator:alice',
      });
      expect(mocks.success).toHaveBeenCalledWith("Released lease for environment 'staging'");
      expect(mocks.detail).toHaveBeenCalledWith('Reason: Released by owner operator:alice');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('supports explicit --owner and --force flags', async () => {
      mocks.releaseByOwner.mockResolvedValueOnce({
        released: true,
        environment: 'staging',
      });

      await invoke(['release', '--env', 'staging', '--force']);
      expect(mocks.releaseByOwner).toHaveBeenNthCalledWith(1, {
        environment: 'staging',
        force: true,
      });

      mocks.releaseByOwner.mockResolvedValueOnce({
        released: true,
        environment: 'staging',
      });

      await invoke(['release', '--env', 'staging', '--owner', 'custom-owner', '--force']);
      expect(mocks.releaseByOwner).toHaveBeenNthCalledWith(2, {
        environment: 'staging',
        ownerId: 'custom-owner',
        force: true,
      });
    });

    it('sets exitCode = 1 when release returns released: false', async () => {
      mocks.releaseByOwner.mockResolvedValueOnce({
        released: false,
        environment: 'staging',
        reason: 'Lease held by prd:github:acme/prd#31',
      });

      await invoke(['release', '--env', 'staging', '--owner', 'operator:alice']);

      expect(mocks.success).not.toHaveBeenCalled();
      const warnings = mocks.warning.mock.calls.map(call => String(call[0]));
      expect(warnings).toContain("Could not release lease for environment 'staging'");
      expect(warnings).toContain('Reason: Lease held by prd:github:acme/prd#31');
      expect(process.exitCode).toBe(1);
    });

    it('emits JSON output for release and preserves exitCode', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const released = { released: true, environment: 'staging' };
      const failed = { released: false, environment: 'staging', reason: 'not owner' };

      mocks.releaseByOwner.mockResolvedValueOnce(released);
      await invoke(['release', '--env', 'staging', '--owner', 'operator:alice', '--json']);
      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(released);
      expect(process.exitCode ?? 0).toBe(0);

      mocks.releaseByOwner.mockResolvedValueOnce(failed);
      await invoke(['release', '--env', 'staging', '--owner', 'operator:alice', '--json']);
      expect(JSON.parse(String(logSpy.mock.calls[1][0]))).toEqual(failed);
      expect(process.exitCode).toBe(1);
    });

    it('validates --env and --owner and propagates manager errors', async () => {
      await expect(invokeSilently(['release'])).rejects.toThrow();
      await expect(invoke(['release', '--env', ' '])).rejects.toThrow('--env');
      await expect(invoke(['release', '--env', 'staging', '--owner', ' '])).rejects.toThrow('--owner');
      expect(mocks.releaseByOwner).not.toHaveBeenCalled();

      mocks.releaseByOwner.mockRejectedValueOnce(new Error('lease store unreadable'));
      await expect(invoke(['release', '--env', 'staging'])).rejects.toThrow('lease store unreadable');
    });
  });

  describe('status subcommand', () => {
    it('prints available state when environment is not leased', async () => {
      mocks.inspect.mockResolvedValueOnce({
        environment: 'staging',
        leased: false,
      });

      await invoke(['status', '--env', 'staging']);

      expect(mocks.inspect).toHaveBeenCalledWith('staging');
      expect(mocks.success).toHaveBeenCalledWith("Environment 'staging' is available (not leased)");
      expect(mocks.warning).not.toHaveBeenCalled();
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('prints active lease details when environment is leased', async () => {
      mocks.inspect.mockResolvedValueOnce({
        environment: 'staging',
        leased: true,
        ownerId: 'operator:alice',
        reason: 'manual integration test',
        claimId: 'claim-abc',
        expiresAt: '2026-12-11T10:00:00Z',
      });

      await invoke(['status', '--env', 'staging']);

      expect(mocks.warning).toHaveBeenCalledWith("Environment 'staging' is leased");
      const details = mocks.detail.mock.calls.map(call => String(call[0]));
      expect(details).toContain('Owner: operator:alice');
      expect(details).toContain('Reason: manual integration test');
      expect(details).toContain('Claim ID: claim-abc');
      expect(details).toContain('Expires at: 2026-12-11T10:00:00Z');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('emits JSON status report when --json is passed', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const status = {
        environment: 'staging',
        leased: true,
        ownerId: 'prd:github:acme/prd#1',
        claimId: 'claim-1',
      };
      mocks.inspect.mockResolvedValueOnce(status);

      await invoke(['status', '--env', 'staging', '--json']);

      expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(status);
      expect(mocks.warning).not.toHaveBeenCalled();
      expect(mocks.detail).not.toHaveBeenCalled();
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('validates --env and propagates inspect errors', async () => {
      await expect(invokeSilently(['status'])).rejects.toThrow();
      await expect(invoke(['status', '--env', ' '])).rejects.toThrow('--env');
      expect(mocks.inspect).not.toHaveBeenCalled();

      mocks.inspect.mockRejectedValueOnce(new Error('environment unknown'));
      await expect(invoke(['status', '--env', 'staging'])).rejects.toThrow('environment unknown');
    });
  });
});
