import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { EnvironmentLeaseManager } from './environment-lease.js';

describe('EnvironmentLeaseManager', () => {
  const tempRoots: string[] = [];

  async function createManager(): Promise<{ manager: EnvironmentLeaseManager; root: string }> {
    const root = await mkdtemp(join(tmpdir(), 'afk-env-lease-'));
    tempRoots.push(root);
    return {
      manager: new EnvironmentLeaseManager(root),
      root,
    };
  }

  afterEach(async () => {
    await Promise.all(tempRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  it('acquires an exclusive lease, reports contention with heldBy, and allows re-acquire after release', async () => {
    const { manager } = await createManager();

    expect(await manager.inspect('staging-shared')).toEqual({
      environment: 'staging-shared',
      leased: false,
    });

    const first = await manager.acquire({
      environment: 'staging-shared',
      ownerId: 'github:acme/prd#27',
      ttlMs: 60_000,
      reason: 'prd-staging-e2e',
    });
    expect(first.acquired).toBe(true);
    if (!first.acquired) return;

    expect(first.handle.environment).toBe('staging-shared');
    expect(first.handle.ownerId).toBe('github:acme/prd#27');
    expect(first.handle.claimId).toBeTruthy();

    const status = await manager.inspect('staging-shared');
    expect(status).toEqual({
      environment: 'staging-shared',
      leased: true,
      ownerId: 'github:acme/prd#27',
      reason: 'prd-staging-e2e',
      claimId: first.handle.claimId,
      expiresAt: expect.any(String),
    });

    const contender = await manager.acquire({
      environment: 'staging-shared',
      ownerId: 'github:acme/prd#28',
      ttlMs: 60_000,
      reason: 'prd-staging-e2e',
    });
    expect(contender).toEqual({
      acquired: false,
      heldBy: status,
    });

    await first.handle.heartbeat();
    await first.handle.release();
    await expect(first.handle.heartbeat()).rejects.toThrow(/released/);

    expect(await manager.inspect('staging-shared')).toEqual({
      environment: 'staging-shared',
      leased: false,
    });

    const second = await manager.acquire({
      environment: 'staging-shared',
      ownerId: 'github:acme/prd#28',
      ttlMs: 60_000,
      reason: 'prd-staging-e2e',
    });
    expect(second.acquired).toBe(true);
    if (second.acquired) {
      expect(second.handle.ownerId).toBe('github:acme/prd#28');
      await second.handle.release();
    }
  });

  it('isolates leases across distinct environments and permits concurrent acquisition', async () => {
    const { manager } = await createManager();

    const [euLease, usLease] = await Promise.all([
      manager.acquire({ environment: 'staging-eu', ownerId: 'prd#1', ttlMs: 60_000 }),
      manager.acquire({ environment: 'staging-us', ownerId: 'prd#2', ttlMs: 60_000 }),
    ]);

    expect(euLease.acquired).toBe(true);
    expect(usLease.acquired).toBe(true);

    if (euLease.acquired) await euLease.handle.release();
    if (usLease.acquired) await usLease.handle.release();
  });

  it('allows only one winner under concurrent acquisition contention for the same environment', async () => {
    const { manager } = await createManager();

    const [a, b] = await Promise.all([
      manager.acquire({ environment: 'staging-shared', ownerId: 'prd#101', ttlMs: 60_000 }),
      manager.acquire({ environment: 'staging-shared', ownerId: 'prd#102', ttlMs: 60_000 }),
    ]);

    const acquired = [a, b].filter(result => result.acquired);
    const rejected = [a, b].filter(result => !result.acquired);
    expect(acquired).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    if (acquired[0]?.acquired && !rejected[0]?.acquired) {
      expect(rejected[0].heldBy.leased).toBe(true);
      expect(rejected[0].heldBy.ownerId).toBe(acquired[0].handle.ownerId);
      await acquired[0].handle.release();
    }
  });

  it('reclaims expired leases after ttlMs elapses', async () => {
    const { manager } = await createManager();

    const first = await manager.acquire({
      environment: 'staging-ttl',
      ownerId: 'prd#10',
      ttlMs: 40,
      reason: 'short-ttl',
    });
    expect(first.acquired).toBe(true);

    await delay(70);

    expect(await manager.inspect('staging-ttl')).toEqual({
      environment: 'staging-ttl',
      leased: false,
    });

    const second = await manager.acquire({
      environment: 'staging-ttl',
      ownerId: 'prd#11',
      ttlMs: 60_000,
    });
    expect(second.acquired).toBe(true);
    if (second.acquired) {
      expect(second.handle.ownerId).toBe('prd#11');
      await second.handle.release();
    }
    if (first.acquired) {
      // Stale owner release must not clear the successor lease.
      await first.handle.release();
    }

    const afterStaleRelease = await manager.inspect('staging-ttl');
    expect(afterStaleRelease.leased).toBe(false);
  });

  it('supports operator releaseByOwner with owner validation and force override', async () => {
    const { manager } = await createManager();

    expect(await manager.releaseByOwner({ environment: 'staging-ops', ownerId: 'operator' })).toEqual({
      released: false,
      environment: 'staging-ops',
      reason: 'no active lease',
    });

    const leased = await manager.acquire({
      environment: 'staging-ops',
      ownerId: 'github:acme/prd#55',
      ttlMs: 60_000,
      reason: 'manual-lease',
    });
    expect(leased.acquired).toBe(true);

    // Missing ownerId and force=false
    const missingOwner = await manager.releaseByOwner({ environment: 'staging-ops' });
    expect(missingOwner.released).toBe(false);
    expect(missingOwner.reason).toContain('ownerId or force: true');

    // Wrong ownerId without force
    const wrongOwner = await manager.releaseByOwner({
      environment: 'staging-ops',
      ownerId: 'github:acme/prd#99',
    });
    expect(wrongOwner.released).toBe(false);
    expect(wrongOwner.reason).toContain('github:acme/prd#55');

    // Matching ownerId succeeds
    const ownerRelease = await manager.releaseByOwner({
      environment: 'staging-ops',
      ownerId: 'github:acme/prd#55',
    });
    expect(ownerRelease).toEqual({
      released: true,
      environment: 'staging-ops',
      reason: expect.stringContaining('github:acme/prd#55'),
    });
    expect((await manager.inspect('staging-ops')).leased).toBe(false);

    // Re-lease and test operator force release
    const reLeased = await manager.acquire({
      environment: 'staging-ops',
      ownerId: 'github:acme/prd#56',
      ttlMs: 60_000,
    });
    expect(reLeased.acquired).toBe(true);

    const forceRelease = await manager.releaseByOwner({
      environment: 'staging-ops',
      force: true,
    });
    expect(forceRelease).toEqual({
      released: true,
      environment: 'staging-ops',
      reason: expect.stringContaining('force-released'),
    });
    expect((await manager.inspect('staging-ops')).leased).toBe(false);

    if (leased.acquired) await leased.handle.release();
    if (reLeased.acquired) await reLeased.handle.release();
  });

  it('defaults to join(AFK_STATE_DIR, "env-leases") when no explicit stateRoot is passed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'afk-env-state-dir-'));
    tempRoots.push(root);
    const previousStateDir = process.env.AFK_STATE_DIR;
    process.env.AFK_STATE_DIR = root;

    try {
      const manager = new EnvironmentLeaseManager();
      const acquired = await manager.acquire({
        environment: 'default-staging',
        ownerId: 'prd#1',
        ttlMs: 60_000,
      });
      expect(acquired.acquired).toBe(true);
      if (acquired.acquired) {
        await acquired.handle.release();
      }
    } finally {
      if (previousStateDir === undefined) delete process.env.AFK_STATE_DIR;
      else process.env.AFK_STATE_DIR = previousStateDir;
    }
  });
});
