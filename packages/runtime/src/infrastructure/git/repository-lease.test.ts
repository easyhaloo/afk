import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RepositoryLeases, repositoryClaimIds, recoverRepositoryLease } from './repository-lease.js';
describe('RepositoryLeases', () => {
  it('cleans detached processes before recovering a claim whose session is missing', async () => {
    const claim = { claimId: 'generation-1', owner: '{"recovery":"registered-tmux"}',
      createdAt: '', heartbeatAt: '', expiresAt: '', ttlMs: 1000 };
    const processOwner = 'cba99491-bc0b-4ea6-8199-99a5e2e35b57';
    const resource = { kind: 'tmux', name: 'owned-session', metadata: { repositoryClaims: [claim.claimId], processOwner } };
    const registry = { listAllActive: vi.fn(() => [resource]), markClosed: vi.fn() };
    const tmux = { sessionStatus: vi.fn().mockResolvedValue('missing'), firstPaneId: vi.fn(), sessionOwnership: vi.fn(),
      killSession: vi.fn().mockRejectedValueOnce(new Error('process observation failed')) };
    const dependencies = { registry: registry as never, tmux, dead: () => true };
    await expect(recoverRepositoryLease(claim, dependencies)).rejects.toThrow('process observation failed');
    expect(registry.markClosed).not.toHaveBeenCalled();
    await expect(recoverRepositoryLease(claim, dependencies)).resolves.toBe(true);
    expect(tmux.killSession).toHaveBeenCalledTimes(2);
    expect(tmux.killSession).toHaveBeenLastCalledWith('owned-session', processOwner);
    expect(registry.markClosed).toHaveBeenCalledOnce();
  });

  it('recovers only registered sessions with the expired generation ownership token', async () => {
    const claim = { claimId: 'generation-1', owner: JSON.stringify({ recovery: 'registered-tmux' }),
      createdAt: '', heartbeatAt: '', expiresAt: '', ttlMs: 1000 };
    const resource = { kind: 'tmux', name: 'owned-session', metadata: { repositoryClaims: [claim.claimId], tmuxPaneId: '%19', tmuxWindowName: 'main' } };
    const registry = { listAllActive: vi.fn(() => [resource]), markClosed: vi.fn() };
    const tmux = { sessionStatus: vi.fn().mockResolvedValueOnce('present').mockResolvedValue('missing'),
      firstPaneId: vi.fn(async () => '%19'), sessionOwnership: vi.fn(async () => 'generation-1'), killSession: vi.fn() };
    expect(await recoverRepositoryLease(claim, { registry: registry as never, tmux, dead: () => true })).toBe(true);
    expect(tmux.killSession).toHaveBeenCalledWith('owned-session');
    expect(registry.markClosed).toHaveBeenCalledOnce();
    registry.markClosed.mockClear();
    tmux.killSession.mockClear();
    tmux.sessionStatus.mockResolvedValue('present');
    tmux.sessionOwnership.mockResolvedValue('generation-2');
    expect(await recoverRepositoryLease(claim, { registry: registry as never, tmux, dead: () => true })).toBe(false);
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(registry.markClosed).not.toHaveBeenCalled();
    expect(await recoverRepositoryLease({ ...claim, owner: '{"recovery":"manual"}' }, { registry: registry as never, tmux, dead: () => true })).toBe(false);
    expect(await recoverRepositoryLease(claim, { registry: registry as never, tmux, dead: () => false })).toBe(false);
  });

  it('recovers a dead manual owner only when no registered resource claims the generation', async () => {
    const claim = { claimId: 'generation-2', owner: JSON.stringify({ pid: 4242, host: 'localhost', recovery: 'manual' }),
      createdAt: '', heartbeatAt: '', expiresAt: '', ttlMs: 1000 };
    const emptyRegistry = { listAllActive: vi.fn(() => []), markClosed: vi.fn() };
    expect(await recoverRepositoryLease(claim, { registry: emptyRegistry as never, dead: () => true })).toBe(true);
    const otherClaim = { kind: 'tmux', name: 'other-run', metadata: { repositoryClaims: ['generation-3'] } };
    const unrelated = { listAllActive: vi.fn(() => [otherClaim]), markClosed: vi.fn() };
    expect(await recoverRepositoryLease(claim, { registry: unrelated as never, dead: () => true })).toBe(true);
    const claimed = { kind: 'tmux', name: 'owned-session', metadata: { repositoryClaims: ['generation-2'] } };
    const busy = { listAllActive: vi.fn(() => [claimed]), markClosed: vi.fn() };
    expect(await recoverRepositoryLease(claim, { registry: busy as never, dead: () => true })).toBe(false);
    expect(await recoverRepositoryLease(claim, { registry: emptyRegistry as never, dead: () => false })).toBe(false);
    expect(emptyRegistry.markClosed).not.toHaveBeenCalled();
  });

  it('binds nested phases to the same repository generations', async () => {
    const root = await mkdtemp(join(tmpdir(), 'afk-repo-lease-scope-'));
    try {
      const manager = new RepositoryLeases(root);
      expect(repositoryClaimIds()).toEqual([]);
      await manager.run(['github:acme/api'], async () => {
        const ids = repositoryClaimIds();
        expect(ids).toHaveLength(1);
        const borrowed = await manager.acquire(['github:acme/api']);
        expect(borrowed.claimIds).toEqual(ids);
        await borrowed.release();
        expect(await manager.active(['github:acme/api'])).toBe(true);
      });
      expect(await manager.active(['github:acme/api'])).toBe(false);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it('keeps one renewal timer until the last inherited owner releases its handle', async () => {
    const root = await mkdtemp(join(tmpdir(), 'afk-repo-lease-retained-'));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const manager = new RepositoryLeases(root);
      const keys = ['github:acme/api'];
      const borrowed = await manager.run(keys, async () => {
        const handle = await manager.acquire(keys);
        expect(vi.getTimerCount()).toBe(1);
        return handle;
      });
      try {
        expect(vi.getTimerCount()).toBe(1);
        await expect(borrowed.heartbeat()).resolves.toBeUndefined();
      } finally {
        await borrowed.release();
      }
      expect(vi.getTimerCount()).toBe(0);
      expect(await manager.active(keys)).toBe(false);
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('serializes overlapping repositories and releases partial acquisitions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'afk-repo-leases-'));
    try {
      const manager = new RepositoryLeases(root);
      const first = await manager.acquire(['github:acme/api']);
      const independent = await manager.acquire(['github:acme/web']);
      await expect(manager.acquire(['github:acme/aaa', 'github:acme/api'])).rejects.toThrow('leased');
      const partial = await manager.acquire(['github:acme/aaa']);
      await first.heartbeat();
      await first.release();
      await expect(first.heartbeat()).rejects.toThrow('released');
      const next = await manager.acquire(['github:acme/api']);
      await Promise.all([partial.release(), independent.release(), next.release()]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
