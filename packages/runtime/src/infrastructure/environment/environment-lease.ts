import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { FilesystemClaimLock, type FilesystemClaimLockOptions } from '../../domain/backlog/claim.js';

export const DEFAULT_ENVIRONMENT_LEASE_TTL_MS = 30 * 60 * 1000;

export interface EnvironmentLeaseStatus {
  environment: string;
  leased: boolean;
  ownerId?: string;
  reason?: string;
  claimId?: string;
  expiresAt?: string;
}

export interface EnvironmentLeaseHandle {
  environment: string;
  ownerId: string;
  claimId: string;
  heartbeat(): Promise<void>;
  release(): Promise<void>;
}

export interface EnvironmentLeaseAcquireInput {
  environment: string;
  ownerId: string;
  ttlMs?: number;
  reason?: string;
}

export type EnvironmentLeaseAcquireResult =
  | { acquired: true; handle: EnvironmentLeaseHandle }
  | { acquired: false; heldBy: EnvironmentLeaseStatus };

export interface EnvironmentLeaseReleaseInput {
  environment: string;
  ownerId?: string;
  force?: boolean;
}

export interface EnvironmentLeaseReleaseResult {
  released: boolean;
  environment: string;
  reason?: string;
}

export interface EnvironmentLeaseManagerOptions {
  stateRoot?: string;
  defaultTtlMs?: number;
  gateTimeoutMs?: number;
  gateRetryMs?: number;
  gateStaleMs?: number;
  incompleteClaimGraceMs?: number;
}

interface StoredEnvironmentLeaseOwner {
  environment: string;
  ownerId: string;
  reason?: string;
}

interface RawStoredEnvironmentLeaseOwner {
  environment?: unknown;
  ownerId?: unknown;
  reason?: unknown;
}

function resolveEnvLeaseRoot(stateRoot?: string): string {
  if (stateRoot !== undefined) {
    return resolve(stateRoot);
  }
  const stateDir = process.env.AFK_STATE_DIR ?? join(homedir(), '.afk', 'state');
  return join(resolve(stateDir), 'env-leases');
}

function normalizeEnvironmentName(environment: string): string {
  const normalized = environment.trim();
  if (!normalized) {
    throw new Error('environment name must not be empty');
  }
  return normalized;
}

function normalizeOwnerId(ownerId: string): string {
  const normalized = ownerId.trim();
  if (!normalized) {
    throw new Error('environment lease ownerId must not be empty');
  }
  return normalized;
}

function positiveTtlMs(ttlMs: number): number {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error('environment lease ttlMs must be a positive number');
  }
  return ttlMs;
}

export function environmentLeaseKey(environment: string): string {
  const normalized = normalizeEnvironmentName(environment);
  return `environments/${createHash('sha256').update(normalized).digest('hex')}/lease`;
}

function serializeLeaseOwner(metadata: StoredEnvironmentLeaseOwner): string {
  return JSON.stringify(metadata);
}

function parseLeaseOwner(rawOwner: string): { ownerId: string; reason?: string } {
  try {
    const parsed = JSON.parse(rawOwner) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const candidate = parsed as RawStoredEnvironmentLeaseOwner;
      if (typeof candidate.ownerId === 'string' && candidate.ownerId.trim().length > 0) {
        const reason =
          typeof candidate.reason === 'string' && candidate.reason.trim().length > 0
            ? candidate.reason.trim()
            : undefined;
        return {
          ownerId: candidate.ownerId.trim(),
          ...(reason !== undefined ? { reason } : {}),
        };
      }
    }
  } catch {
    // Fall back to treating rawOwner as a plain owner identifier.
  }
  return { ownerId: rawOwner };
}

/**
 * Durable single-host exclusive lease manager for shared staging environments.
 * Reuses `FilesystemClaimLock` with an isolated `env-leases` state root and
 * allows expired leases to be safely reclaimed once their TTL elapses.
 */
export class EnvironmentLeaseManager {
  private readonly lock: FilesystemClaimLock;
  private readonly defaultTtlMs: number;

  constructor(
    stateRootOrOptions?: string | EnvironmentLeaseManagerOptions,
    extraOptions?: EnvironmentLeaseManagerOptions,
  ) {
    const options: EnvironmentLeaseManagerOptions =
      typeof stateRootOrOptions === 'string'
        ? { ...extraOptions, stateRoot: stateRootOrOptions }
        : { ...stateRootOrOptions, ...extraOptions };

    const lockOptions: FilesystemClaimLockOptions = {
      ...(options.gateTimeoutMs !== undefined ? { gateTimeoutMs: options.gateTimeoutMs } : {}),
      ...(options.gateRetryMs !== undefined ? { gateRetryMs: options.gateRetryMs } : {}),
      ...(options.gateStaleMs !== undefined ? { gateStaleMs: options.gateStaleMs } : {}),
      ...(options.incompleteClaimGraceMs !== undefined
        ? { incompleteClaimGraceMs: options.incompleteClaimGraceMs }
        : {}),
      // Expired staging leases (past maxOccupancyMs / ttlMs) can be reclaimed.
      onExpiredClaim: async () => true,
    };

    this.lock = new FilesystemClaimLock(resolveEnvLeaseRoot(options.stateRoot), lockOptions);
    this.defaultTtlMs = positiveTtlMs(options.defaultTtlMs ?? DEFAULT_ENVIRONMENT_LEASE_TTL_MS);
  }

  async acquire(input: EnvironmentLeaseAcquireInput): Promise<EnvironmentLeaseAcquireResult> {
    const environment = normalizeEnvironmentName(input.environment);
    const ownerId = normalizeOwnerId(input.ownerId);
    const ttlMs = positiveTtlMs(input.ttlMs ?? this.defaultTtlMs);
    const reason = input.reason?.trim() || undefined;
    const key = environmentLeaseKey(environment);
    const owner = serializeLeaseOwner({
      environment,
      ownerId,
      ...(reason !== undefined ? { reason } : {}),
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      const lease = await this.lock.acquire({ key, owner, ttlMs });
      if (lease) {
        return {
          acquired: true,
          handle: {
            environment,
            ownerId,
            claimId: lease.claimId,
            heartbeat: () => lease.heartbeat(),
            release: () => lease.release(),
          },
        };
      }

      const heldBy = await this.inspect(environment);
      if (heldBy.leased) {
        return {
          acquired: false,
          heldBy,
        };
      }
    }

    return {
      acquired: false,
      heldBy: await this.inspect(environment),
    };
  }

  async inspect(environmentInput: string): Promise<EnvironmentLeaseStatus> {
    const environment = normalizeEnvironmentName(environmentInput);
    const claim = await this.lock.inspect(environmentLeaseKey(environment));
    if (!claim || Date.parse(claim.expiresAt) <= Date.now()) {
      return {
        environment,
        leased: false,
      };
    }

    const metadata = parseLeaseOwner(claim.owner);
    return {
      environment,
      leased: true,
      ownerId: metadata.ownerId,
      ...(metadata.reason !== undefined ? { reason: metadata.reason } : {}),
      claimId: claim.claimId,
      expiresAt: claim.expiresAt,
    };
  }

  async releaseByOwner(input: EnvironmentLeaseReleaseInput): Promise<EnvironmentLeaseReleaseResult> {
    const environment = normalizeEnvironmentName(input.environment);
    const key = environmentLeaseKey(environment);
    const claim = await this.lock.inspect(key);

    if (!claim) {
      return {
        released: false,
        environment,
        reason: 'no active lease',
      };
    }

    const metadata = parseLeaseOwner(claim.owner);
    const expired = Date.parse(claim.expiresAt) <= Date.now();
    const requestedOwner = input.ownerId?.trim();

    if (expired) {
      if (input.force || (requestedOwner !== undefined && metadata.ownerId === requestedOwner)) {
        await this.lock.invalidate(key);
        return {
          released: true,
          environment,
          reason: `cleared expired lease previously held by '${metadata.ownerId}'`,
        };
      }
      return {
        released: false,
        environment,
        reason: 'no active lease (existing lease expired)',
      };
    }

    if (!input.force) {
      if (!requestedOwner) {
        return {
          released: false,
          environment,
          reason: 'ownerId or force: true is required to release an active lease',
        };
      }
      if (metadata.ownerId !== requestedOwner) {
        return {
          released: false,
          environment,
          reason: `lease is held by '${metadata.ownerId}', not '${requestedOwner}'`,
        };
      }
    }

    await this.lock.invalidate(key);
    return {
      released: true,
      environment,
      reason: input.force
        ? `force-released lease held by '${metadata.ownerId}'`
        : `released lease held by '${metadata.ownerId}'`,
    };
  }
}
