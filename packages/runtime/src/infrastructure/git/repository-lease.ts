import { hostname } from 'node:os';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { FilesystemClaimLock, type ClaimLease, type ExpiredClaim } from '../../domain/backlog/claim.js';
import { getAfkResourceRegistry, type AfkResourceRegistry } from '../runtime/resource-registry.js';
import { TmuxClient } from '../tmux/tmux.js';

function deadOwner(claim: ExpiredClaim): boolean {
  try {
    const owner = JSON.parse(claim.owner);
    if (owner.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid < 1) return false;
    try { process.kill(owner.pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  } catch { return false; }
}

type LeaseSet = { heartbeat(): Promise<void>; release(): Promise<void>; claimIds?: string[]; retain?(): LeaseSet };
const scope = new AsyncLocalStorage<{ keys: readonly string[]; leases: LeaseSet }>();

export function repositoryClaimIds(): string[] {
  return scope.getStore()?.leases.claimIds ?? [];
}

export async function recoverRepositoryLease(claim: ExpiredClaim, dependencies: {
  registry?: Pick<AfkResourceRegistry, 'listAllActive' | 'markClosed'>;
  tmux?: Pick<TmuxClient, 'sessionStatus' | 'firstPaneId' | 'killSession' | 'sessionOwnership'>;
  dead?: (claim: ExpiredClaim) => boolean;
} = {}): Promise<boolean> {
  if (!(dependencies.dead ?? deadOwner)(claim)) return false;
  const owner = JSON.parse(claim.owner) as { recovery?: string };
  if (owner.recovery !== 'registered-tmux') {
    // A dead local owner with no registered resource claiming this generation
    // is the dead-owner recovery the claim layer already advertises (ADR-0038).
    // Registered sessions still require verified termination before recovery.
    const registry = dependencies.registry ?? getAfkResourceRegistry();
    return !registry.listAllActive().some(resource => {
      const ids = resource.metadata.repositoryClaims;
      return Array.isArray(ids) && ids.includes(claim.claimId);
    });
  }
  const registry = dependencies.registry ?? getAfkResourceRegistry();
  const tmux = dependencies.tmux ?? new TmuxClient();
  for (const resource of registry.listAllActive()) {
    const ids = resource.metadata.repositoryClaims;
    if (!Array.isArray(ids) || !ids.includes(claim.claimId)) continue;
    if (resource.kind !== 'tmux') return false;
    const processOwner = resource.metadata.processOwner;
    const status = await tmux.sessionStatus(resource.name);
    if (status === 'unknown') return false;
    if (status === 'present') {
      if (await tmux.sessionOwnership(resource.name) !== ids.join(',')) return false;
      const pane = resource.metadata.tmuxPaneId;
      const window = resource.metadata.tmuxWindowName;
      if (typeof pane === 'string' && (typeof window !== 'string'
        || await tmux.firstPaneId(resource.name, window) !== pane)) return false;
      if (typeof processOwner === 'string') await tmux.killSession(resource.name, processOwner);
      else await tmux.killSession(resource.name);
      if (await tmux.sessionStatus(resource.name) !== 'missing') return false;
    } else if (typeof processOwner === 'string') {
      await tmux.killSession(resource.name, processOwner);
    }
    registry.markClosed({ ...resource, status: status === 'missing' ? 'missing' : 'closed', detail: 'expired repository lease owner recovered' });
  }
  return true;
}

export function repositoryLeaseKey(key: string): string {
  const normalized = key.startsWith('github:') ? key.toLowerCase() : key;
  return `repositories/${createHash('sha256').update(normalized).digest('hex')}/execution`;
}

export class RepositoryLeases {
  private readonly lock: FilesystemClaimLock;
  constructor(stateRoot?: string) {
    this.lock = new FilesystemClaimLock(stateRoot, { onExpiredClaim: async (_key, claim) => recoverRepositoryLease(claim) });
  }

  async run<Result>(keys: readonly string[], operation: () => Promise<Result>, registeredTmux = false): Promise<Result> {
    const leases = await this.acquire(keys, registeredTmux);
    try {
      const result = await scope.run({ keys, leases }, operation);
      await leases.heartbeat();
      return result;
    } finally {
      await leases.release();
    }
  }

  async active(keys: readonly string[]): Promise<boolean> {
    for (const key of keys) {
      const claim = await this.lock.inspect(repositoryLeaseKey(key));
      if (claim) return true;
    }
    return false;
  }

  async acquire(keys: readonly string[], registeredTmux = false): Promise<LeaseSet> {
    const inherited = scope.getStore();
    if (inherited && keys.every(key => inherited.keys.includes(key))) {
      await inherited.leases.heartbeat();
      return inherited.leases.retain!();
    }
    const leases: ClaimLease[] = [];
    const uniqueKeys = [...new Set(keys)].sort();
    const renew = async () => {
      for (const lease of leases) await lease.heartbeat();
    };
    // Keep one renewal in flight for the shared claim set. A failed renewal
    // stays observable to every owner, including explicit heartbeat checks.
    let renewal: Promise<void> | undefined;
    const heartbeat = () => renewal ??= renew().then(() => { renewal = undefined; });
    const timer = uniqueKeys.length === 0 ? undefined : setInterval(() => {
      if (!leases.length || renewal) return;
      void heartbeat().catch(() => clearInterval(timer));
    }, 10_000);
    timer?.unref();
    const stopRenewal = async () => {
      clearInterval(timer);
      await renewal?.catch(() => {});
    };
    try {
      for (const key of uniqueKeys) {
        const lease = await this.lock.acquire({ key: repositoryLeaseKey(key), owner: JSON.stringify({ pid: process.pid, host: hostname(),
          recovery: registeredTmux ? 'registered-tmux' : 'manual' }), ttlMs: 60_000 });
        if (!lease) throw new Error(`repository is leased by another execution: ${key}`);
        leases.push(lease);
      }
    } catch (error) {
      await stopRenewal();
      await Promise.all(leases.map(lease => lease.release()));
      throw error;
    }
    const claimIds = leases.map(lease => lease.claimId);
    let references = 0;
    let closing = false;
    const retain = (): LeaseSet => {
      if (closing) throw new Error('repository lease is closing or released');
      references++;
      let released = false;
      let releasing: Promise<void> | undefined;
      return {
        claimIds,
        retain: () => {
          if (released || releasing) throw new Error('repository lease handle is closing or released');
          return retain();
        },
        heartbeat: async () => {
          if (released || closing) throw new Error('repository lease has been released');
          await heartbeat();
        },
        release: async () => {
          if (released) return;
          if (references > 1) { references--; released = true; return; }
          return releasing ??= (async () => {
            closing = true;
            await stopRenewal();
            while (leases.length) { await leases[leases.length - 1].release(); leases.pop(); }
            references--;
            released = true;
          })().catch(error => { releasing = undefined; throw error; });
        },
      };
    };
    return retain();
  }
}
