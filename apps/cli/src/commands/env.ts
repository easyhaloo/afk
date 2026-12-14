import { Command } from 'commander';
import { EnvironmentLeaseManager } from '@afk/runtime/execution';
import type { CommandRegistrationContext } from '../command-registry.js';
import { detail, handleCommandError, success, warning } from '../output.js';

type EnvironmentLeaseAcquireResult = Awaited<ReturnType<EnvironmentLeaseManager['acquire']>>;
type EnvironmentLeaseInspection = Awaited<ReturnType<EnvironmentLeaseManager['inspect']>>;
type EnvironmentLeaseReleaseResult = Awaited<ReturnType<EnvironmentLeaseManager['releaseByOwner']>>;

function defaultOperatorOwnerId(): string {
  const user = process.env.USER?.trim();
  return `operator:${user && user.length > 0 ? user : 'local'}`;
}

function requireNonEmptyOption(value: string, flag: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${flag} must be a non-empty string`);
  }
  return trimmed;
}

function renderLeaseMetadata(lease: {
  ownerId?: string;
  reason?: string;
  claimId?: string;
  expiresAt?: string;
}): void {
  if (lease.ownerId) detail(`Owner: ${lease.ownerId}`);
  if (lease.reason) detail(`Reason: ${lease.reason}`);
  if (lease.claimId) detail(`Claim ID: ${lease.claimId}`);
  if (lease.expiresAt) detail(`Expires at: ${lease.expiresAt}`);
}

function renderEnvLeaseResult(result: EnvironmentLeaseAcquireResult, reason: string): void {
  if (result.acquired) {
    success(`Acquired lease for environment '${result.handle.environment}'`);
    renderLeaseMetadata({
      ownerId: result.handle.ownerId,
      claimId: result.handle.claimId,
      reason,
    });
    return;
  }

  warning(`Environment '${result.heldBy.environment}' is currently leased`);
  renderLeaseMetadata(result.heldBy);
}

function renderEnvReleaseResult(result: EnvironmentLeaseReleaseResult): void {
  if (result.released) {
    success(`Released lease for environment '${result.environment}'`);
    if (result.reason) detail(`Reason: ${result.reason}`);
    return;
  }

  warning(`Could not release lease for environment '${result.environment}'`);
  if (result.reason) warning(`Reason: ${result.reason}`);
}

function renderEnvStatusResult(status: EnvironmentLeaseInspection): void {
  if (!status.leased) {
    success(`Environment '${status.environment}' is available (not leased)`);
    return;
  }

  warning(`Environment '${status.environment}' is leased`);
  renderLeaseMetadata(status);
}

/**
 * Register `afk prd env` subcommands for managing shared environment leases
 * (`lease`, `release`, `status`) per ADR-0043.
 */
export function registerEnvCommands(program: Command, _composition: CommandRegistrationContext = {}): void {
  const env = program.command('env')
    .description('Manage shared environment leases and status');

  env.command('lease')
    .description('Acquire an exclusive manual lease on a shared environment')
    .requiredOption('--env <name>', 'Environment name (for example, staging)')
    .requiredOption('--reason <text>', 'Reason for holding the environment lease')
    .option('--owner <id>', 'Lease owner identifier (defaults to operator:<user>)')
    .option('--ttl-ms <ms>', 'Lease time-to-live in milliseconds', Number)
    .option('--json', 'Emit JSON result')
    .action(async options => {
      try {
        const environment = requireNonEmptyOption(options.env, '--env');
        const reason = requireNonEmptyOption(options.reason, '--reason');
        const ownerId = options.owner !== undefined
          ? requireNonEmptyOption(options.owner, '--owner')
          : defaultOperatorOwnerId();

        if (options.ttlMs !== undefined && (!Number.isFinite(options.ttlMs) || options.ttlMs <= 0)) {
          throw new Error('--ttl-ms must be a positive number');
        }

        const manager = new EnvironmentLeaseManager();
        const result = await manager.acquire({
          environment,
          ownerId,
          reason,
          ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
        });

        if (options.json) console.log(JSON.stringify(result, null, 2));
        else renderEnvLeaseResult(result, reason);
        if (!result.acquired) process.exitCode = 1;
      } catch (error) {
        handleCommandError(error);
      }
    });

  env.command('release')
    .description('Release an environment lease')
    .requiredOption('--env <name>', 'Environment name (for example, staging)')
    .option('--owner <id>', 'Lease owner identifier (defaults to operator:<user> unless --force is set)')
    .option('--force', 'Force-release the lease regardless of current owner')
    .option('--json', 'Emit JSON result')
    .action(async options => {
      try {
        const environment = requireNonEmptyOption(options.env, '--env');
        const explicitOwner = options.owner !== undefined
          ? requireNonEmptyOption(options.owner, '--owner')
          : undefined;
        const ownerId = explicitOwner ?? (options.force ? undefined : defaultOperatorOwnerId());

        const manager = new EnvironmentLeaseManager();
        const result = await manager.releaseByOwner({
          environment,
          ...(ownerId !== undefined ? { ownerId } : {}),
          ...(options.force ? { force: true } : {}),
        });

        if (options.json) console.log(JSON.stringify(result, null, 2));
        else renderEnvReleaseResult(result);
        if (!result.released) process.exitCode = 1;
      } catch (error) {
        handleCommandError(error);
      }
    });

  env.command('status')
    .description('Inspect the current lease status of a shared environment')
    .requiredOption('--env <name>', 'Environment name (for example, staging)')
    .option('--json', 'Emit JSON result')
    .action(async options => {
      try {
        const environment = requireNonEmptyOption(options.env, '--env');
        const manager = new EnvironmentLeaseManager();
        const status = await manager.inspect(environment);

        if (options.json) console.log(JSON.stringify(status, null, 2));
        else renderEnvStatusResult(status);
      } catch (error) {
        handleCommandError(error);
      }
    });
}
