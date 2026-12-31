import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { promises as fs } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';

import type {
  ProviderOperationOptions,
  RepositoryCheckoutRequest,
  RepositoryCleanupResult,
  RepositoryPrepareRequest,
  RepositoryProvider,
  RepositoryPublication,
  RepositoryPublishRequest,
  RepositoryRef,
  RepositorySnapshot,
  RepositoryWorkspace,
  RepositoryWorkspaceRequest,
} from '../../../plugin-sdk/capabilities.js';
import { RepositoryStore } from '../../git/repository-store.js';
import { RepositoryLeases, repositoryClaimIds } from '../../git/repository-lease.js';
import { withWorkspaceOwnershipAvailable } from '../../runtime/workspace-ownership.js';
import { RepositoryRecoveryJournal, type RepositoryRecoveryRecord } from '../repository-recovery.js';
import { checkAbort, executeCommand, type CommandExecutor, type CommandResult } from '../dependencies.js';
import { ConfiguredRepositoryLifecycle, requireLifecycle } from './lifecycle.js';
import {
  assertCurrentWorkspace,
  nativeWorkspaceLeases,
  nativeWorkspaceSnapshot,
  recoveryConfiguration,
  RepositoryPreparationCleanupError,
  runRepositoryCommand,
  SNAPSHOT_ONLY,
  validateBranch,
  validateIdentifier,
  validateRemoteUrl,
  workspaceIdentity,
  type LocalRepositoryConfig,
} from './validation.js';

export interface MultiRepositoryProviderOptions {
  readonly repositories: readonly LocalRepositoryConfig[];
  /** Defaults to the real `git` process via {@link executeCommand}. */
  readonly git?: CommandExecutor;
  readonly managed?: {
    readonly workspaceRoot: string;
    readonly store?: Pick<RepositoryStore, 'ensureCheckout' | 'ownsCheckout' | 'withCheckoutLock'>
      & Partial<Pick<RepositoryStore, 'removeCheckout'>>;
    readonly leases?: Pick<RepositoryLeases, 'run'>;
    readonly leaseStateRoot?: string;
  };
}

export class MultiRepositoryProvider implements RepositoryProvider {
  readonly id = 'multi-repository';
  readonly capabilities: RepositoryProvider['capabilities'];
  readonly withLifecycleLease?: RepositoryProvider['withLifecycleLease'];
  readonly withWorkspaceLease?: RepositoryProvider['withWorkspaceLease'];

  private readonly git: CommandExecutor;
  private readonly byName = new Map<string, LocalRepositoryConfig>();
  private readonly lifecycle?: ConfiguredRepositoryLifecycle;
  private readonly recovery?: RepositoryRecoveryJournal;
  private readonly recover?: (id: string) => Promise<RepositoryCleanupResult>;

  constructor(options: MultiRepositoryProviderOptions) {
    this.git = options.git ?? executeCommand;
    for (const config of options.repositories) {
      if (!config.name.trim() || !config.path.trim()) throw new Error('repository name and path are required');
      if (this.byName.has(config.name)) throw new Error(`duplicate repository name: ${config.name}`);
      this.byName.set(config.name, { ...config });
    }
    this.capabilities = SNAPSHOT_ONLY;
    if (options.managed) {
      if (!isAbsolute(options.managed.workspaceRoot)) throw new Error('managed workspace root must be absolute');
      const root = resolve(options.managed.workspaceRoot);
      const store = options.managed.store ?? new RepositoryStore();
      const leases = options.managed.leases ?? new RepositoryLeases(options.managed.leaseStateRoot);
      const journal = this.recovery = new RepositoryRecoveryJournal(root, options.managed.leaseStateRoot);
      const nativeWorkspace = this.git === executeCommand && store instanceof RepositoryStore && leases instanceof RepositoryLeases;
      for (const config of this.byName.values()) {
        validateRemoteUrl(config.remoteUrl);
        validateBranch(config.baseBranch);
        if (!config.leaseKey || !/^(github|gitlab):[a-zA-Z0-9_./:-]+$/.test(config.leaseKey)) throw new Error('managed repository requires a canonical lease key');
      }
      this.recover = async id => {
        const record = await journal.get(id);
        const config = this.byName.get(record.allocation.repository.url);
        if (!config || record.leaseKey !== config.leaseKey || record.allocation.repository.ref !== config.baseBranch
          || record.configurationDigest !== recoveryConfiguration(config)) {
          throw new Error('Repository recovery differs from configured ownership');
        }
        if (record.phase === 'closed' && !record.reservationRemoval) return { removed: true };
        await journal.allowRecovery(record);
        return leases.run([record.leaseKey], async () => {
          const current = await journal.get(id);
          if (current.phase === 'closed' && !current.reservationRemoval) return { removed: true };
          if (JSON.stringify(current) !== JSON.stringify(record)) throw new Error('Repository recovery record changed');
          if (current.phase === 'closed') {
            await journal.bindOwner(id);
            await journal.settleReservation(id);
            return { removed: true };
          }
          await journal.claimRecovery(id);
          try {
            const path = record.allocation.path;
            const metadata = await fs.lstat(path).catch(error => {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
              throw error;
            });
            if (!metadata) {
              if (record.phase === 'intent') await journal.close(id);
              else if (record.reservationRemoval) await journal.settleReservation(id);
              else {
                if (!record.removal) throw new Error('Repository recovery allocation disappeared');
                const common = record.removal.common.path;
                if (!await store.ownsCheckout(common)) throw new Error('Repository recovery Store is not owned');
                await store.withCheckoutLock(common, async () => {
                  if (!await store.ownsCheckout(common)) throw new Error('Repository recovery Store is not owned');
                  await journal.assertRemovalComplete(record);
                  await journal.close(id);
                });
              }
              return { removed: true };
            }
            await journal.assertIdentity(record);
            if (!record.marker) {
              if ((await fs.readdir(path)).length) throw new Error('Repository recovery allocation ownership is unknown');
              await journal.removeReservation(id);
              return { removed: true };
            } else {
              if (!record.safeCommit || !store.removeCheckout) throw new Error('Repository recovery requires safe Store removal');
              await store.removeCheckout(path, { force: false, beforeRemove: async () => {
                await journal.assertIdentity(record);
                if (!await store.ownsCheckout(path)) throw new Error('Repository recovery checkout is not owned');
                const commit = (await executeCommand({ command: 'git', args: ['rev-parse', '--verify', 'HEAD'], cwd: path })).stdout.trim();
                if (commit !== record.safeCommit) throw new Error('Repository recovery refuses unpublished commits');
                await journal.removing(id);
              } });
            }
            await journal.close(id);
            return { removed: true };
          } catch (failure) {
            try { if ((await journal.get(id)).phase !== 'closed') await journal.retain(id); }
            catch (recordError) { throw new RepositoryPreparationCleanupError(record.allocation, failure, recordError); }
            throw failure;
          }
        });
      };
      this.withLifecycleLease = async (request, operation, operationOptions) => {
        checkAbort(operationOptions);
        validateIdentifier(request.runId);
        const config = this.byName.get(request.repository.url);
        if (!config || (request.repository.ref !== undefined && request.repository.ref !== config.baseBranch)) {
          throw new Error('repository/ref is not configured for lifecycle');
        }
        return leases.run([config.leaseKey!], async () => {
          checkAbort(operationOptions);
          return operation();
        });
      };
      this.lifecycle = new ConfiguredRepositoryLifecycle({
        repositories: [...this.byName.values()].map(config => ({ url: config.name, ref: config.baseBranch })),
        operations: ['prepare', 'checkout', 'publish', 'cleanup'],
      }, async (operation, input, workspace, operationOptions, onAllocation) => {
        const repository = workspace?.repository ?? (input as RepositoryPrepareRequest).repository;
        const config = this.byName.get(repository.url)!;
        let preparationFailure: { error: unknown } | undefined;
        return leases.run([config.leaseKey!], async () => {
          checkAbort(operationOptions);
          if (operation === 'prepare') {
            try {
            await fs.mkdir(root, { recursive: true });
            const parent = await fs.realpath(root);
            const id = randomUUID();
            const path = join(parent, id);
            const allocation = { id, repository, runId: (input as RepositoryPrepareRequest).runId, path };
            await journal.begin(allocation, config.leaseKey!, recoveryConfiguration(config));
            let reserved = false;
            let directoryIdentity: { dev: number; ino: number } | undefined;
            const identity = async () => {
              const directory = await fs.lstat(path);
              const marker = await fs.lstat(join(path, '.git'));
              if (!directory.isDirectory() || directory.isSymbolicLink() || !marker.isFile() || marker.isSymbolicLink()) {
                throw new Error('refusing replaced repository allocation');
              }
              if (directory.dev !== directoryIdentity?.dev || directory.ino !== directoryIdentity.ino) {
                throw new Error('refusing replaced repository allocation');
              }
              return JSON.stringify([directory.dev, directory.ino, marker.dev, marker.ino, await fs.readFile(join(path, '.git'), 'utf8')]);
            };
            let allocatedIdentity: string | undefined;
            onAllocation?.(async failure => {
              try {
                await leases.run([config.leaseKey!], async () => {
                  await journal.bindOwner(id);
                  const directory = await fs.lstat(path).catch(error => {
                    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
                    throw error;
                  });
                  if (!directory) {
                    if (reserved) throw new Error('repository allocation disappeared before cleanup');
                    await journal.close(id);
                    return;
                  }
                  if (!allocatedIdentity && directoryIdentity && directory.dev === directoryIdentity.dev && directory.ino === directoryIdentity.ino
                    && directory.isDirectory() && !directory.isSymbolicLink() && (await fs.readdir(path)).length === 0) {
                    await journal.removeReservation(id);
                    return;
                  }
                  const beforeRemove = async () => {
                    if (!allocatedIdentity || await identity() !== allocatedIdentity || await fs.realpath(path) !== path
                      || await fs.realpath(root) !== parent) throw new Error('refusing replaced repository allocation');
                    if (!await store.ownsCheckout(path)) throw new Error('refusing unowned repository allocation');
                    await journal.removing(id);
                  };
                  if (store.removeCheckout) {
                    await store.removeCheckout(path, { force: false, beforeRemove });
                  } else {
                    await store.withCheckoutLock(path, async () => {
                      await beforeRemove();
                      if ((await this.run(path, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none'])).stdout.trim()) {
                        throw new Error('refusing cleanup of dirty repository allocation');
                      }
                      const entries = (await this.run(path, ['worktree', 'list', '--porcelain', '-z'])).stdout.split('\0');
                      if (entries.some(entry => entry.startsWith(`worktree ${path}${sep}`))) throw new Error('refusing workspace with nested worktrees');
                      await beforeRemove();
                      await this.run(path, ['worktree', 'remove', path]);
                    });
                  }
                  await journal.close(id);
                });
              } catch (cleanupError) {
                try { if ((await journal.get(id)).phase !== 'closed') await journal.retain(id); }
                catch (recordError) { throw new RepositoryPreparationCleanupError(allocation, failure, new AggregateError([cleanupError, recordError], 'Repository cleanup and recovery record update failed')); }
                throw new RepositoryPreparationCleanupError(allocation, failure, cleanupError);
              }
            });
            await fs.mkdir(path);
            reserved = true;
            directoryIdentity = await fs.lstat(path);
            await journal.reserved(id);
            await store.ensureCheckout(config.remoteUrl!, path, config.baseBranch!);
            allocatedIdentity = await identity();
            await journal.owned(id);
            return { ...allocation, snapshot: await this.snapshotPath(path, operationOptions) };
            } catch (error) {
              preparationFailure = { error };
              throw error;
            }
          }
          await journal.bindOwner(workspace!.id);
          const path = workspace!.path!;
          const realPath = await fs.realpath(path);
          if (realPath !== path || !realPath.startsWith(`${await fs.realpath(root)}${sep}`)) throw new Error('refusing relocated repository workspace');
          if (!await store.ownsCheckout(path)) throw new Error('refusing unowned repository workspace');
          return store.withCheckoutLock(path, async () => {
            checkAbort(operationOptions);
            if (operation === 'snapshot') return this.snapshotPath(path, operationOptions);
            if (operation === 'checkout') {
              const branch = input.branch!;
              let commit = workspace!.snapshot.commit;
              const current = await this.snapshotPath(path, operationOptions);
              if (current.dirty || current.commit !== commit || current.branch !== workspace!.snapshot.branch) throw new Error('repository workspace changed before checkout');
              if (input.ref !== undefined) {
                await this.assertPushDestination(path, config.remoteUrl!, operationOptions);
                await this.run(path, ['-c', 'http.followRedirects=false', 'fetch', '--no-tags', '--no-recurse-submodules', '--',
                  config.remoteUrl!, `refs/heads/${input.ref}`], operationOptions);
                commit = (await this.run(path, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], operationOptions)).stdout.trim();
                if (!/^[a-f0-9]{7,64}$/i.test(commit)) throw new Error('invalid repository checkout source commit');
              }
              const existing = (await this.run(path, ['for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`], operationOptions)).stdout.trim();
              if (existing && existing !== commit) throw new Error('repository checkout target revision conflicts with requested source');
              await this.run(path, existing ? ['switch', branch] : ['switch', '-c', branch, commit], operationOptions);
              const snapshot = await this.snapshotPath(path, operationOptions);
              if (snapshot.commit !== commit || snapshot.branch !== branch) throw new Error('repository checkout differs from requested revision or branch');
              return { ...workspace, snapshot };
            }
            const current = await this.snapshotPath(path, operationOptions);
            if (current.dirty || current.commit !== input.expectedCommit || current.branch !== input.expectedBranch) throw new Error('repository workspace changed before operation');
            if (operation === 'publish') {
              if (current.branch !== workspace!.snapshot.branch) throw new Error('refusing to publish an unowned branch');
              await this.assertPushDestination(path, config.remoteUrl!, operationOptions);
              await this.run(path, ['-c', 'http.followRedirects=false', 'push', '--no-follow-tags', '--recurse-submodules=no', '--',
                config.remoteUrl!, `${current.commit}:refs/heads/${current.branch}`], operationOptions);
              await journal.published(workspace!.id, current.commit);
              return { branch: current.branch, commit: current.commit };
            }
            const worktrees = (await this.run(path, ['worktree', 'list', '--porcelain', '-z'], operationOptions)).stdout.split('\0');
            if (worktrees.some(entry => entry.startsWith(`worktree ${realPath}${sep}`))) throw new Error('refusing workspace with nested worktrees');
            await journal.assertIdentity(await journal.get(workspace!.id));
            await journal.removing(workspace!.id);
            await this.run(path, ['worktree', 'remove', path], operationOptions);
            await journal.close(workspace!.id);
            return { removed: true };
          }).catch(async failure => {
            const record = await journal.get(workspace!.id);
            if (record.phase === 'removing') await journal.retain(workspace!.id);
            throw failure;
          });
        }).catch(error => {
          if (preparationFailure && preparationFailure.error !== error) {
            throw new AggregateError([preparationFailure.error, error], 'repository preparation and lease release failed', { cause: preparationFailure.error });
          }
          throw error;
        });
      }, true, nativeWorkspace ? workspaceIdentity : undefined);
      this.capabilities = { ...this.lifecycle.capabilities, clone: true, push: true, recovery: true };
      if (nativeWorkspace) {
        this.withWorkspaceLease = (request, operation, operationOptions) => requireLifecycle(this.lifecycle).withWorkspace(request, operationOptions, async owned => {
          if (!isAbsolute(request.path) || request.path !== owned.workspace.path || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(request.expectedCommit)) {
            throw new Error('repository workspace binding changed');
          }
          const config = this.byName.get(owned.workspace.repository.url)!;
          const [platform, ...project] = config.leaseKey!.split(':');
          return leases.run([config.leaseKey!], () => withWorkspaceOwnershipAvailable(request.path,
            [{ platform, projectKey: project.join(':') }], () => store.withCheckoutLock(request.path, async () => {
              checkAbort(operationOptions);
              if (!await store.ownsCheckout(request.path) || workspaceIdentity(request.path) !== owned.identity) throw new Error('repository workspace ownership changed');
              const claimIds = repositoryClaimIds();
              if (!claimIds.length) throw new Error('repository workspace lease unavailable');
              const within = AsyncLocalStorage.snapshot();
              let closed = false;
              const readSnapshot = () => {
                checkAbort(operationOptions);
                if (closed) throw new Error('repository workspace lease is closed');
                if (JSON.stringify(within(repositoryClaimIds)) !== JSON.stringify(claimIds)
                  || workspaceIdentity(request.path) !== owned.identity) throw new Error('repository workspace lease changed');
                const snapshot = nativeWorkspaceSnapshot(request.path, operationOptions);
                if (snapshot.dirty || snapshot.commit !== request.expectedCommit || snapshot.branch !== owned.workspace.snapshot.branch) throw new Error('repository workspace changed');
                return snapshot;
              };
              const snapshot = readSnapshot();
              const lease = Object.freeze({
                workspace: Object.freeze({ ...owned.workspace, repository: Object.freeze({ ...owned.workspace.repository }), snapshot: Object.freeze(snapshot) }),
                leaseId: createHash('sha256').update(JSON.stringify(claimIds)).digest('hex'), readSnapshot,
              });
              nativeWorkspaceLeases.add(lease);
              try { return await operation(lease); } finally { closed = true; }
            })));
        });
      }
    }
  }

  async snapshot(repository: RepositoryRef, options?: ProviderOperationOptions): Promise<RepositorySnapshot> {
    checkAbort(options);
    assertCurrentWorkspace(repository);
    const config = this.lookup(repository);
    return this.snapshotPath(config.path, options);
  }

  async listRecoveryAllocations(): Promise<RepositoryRecoveryRecord[]> {
    if (!this.recovery) throw new Error('Repository recovery requires managed lifecycle');
    return this.recovery.list();
  }

  async recoverAllocation(id: string): Promise<RepositoryCleanupResult> {
    if (!this.recover) throw new Error('Repository recovery requires managed lifecycle');
    return this.recover(id);
  }

  private async snapshotPath(path: string, options?: ProviderOperationOptions): Promise<RepositorySnapshot> {
    const commit = (await this.run(path, ['rev-parse', 'HEAD'], options)).stdout.trim();
    if (!commit) throw new Error('repository has no HEAD commit');
    const branch = (await this.run(path, ['rev-parse', '--abbrev-ref', 'HEAD'], options)).stdout.trim();
    const status = (await this.run(path, ['status', '--porcelain', '--untracked-files=all', '--ignored'], options)).stdout;
    return { commit, branch: branch || 'HEAD', dirty: status.trim().length > 0 };
  }

  private async assertPushDestination(path: string, remoteUrl: string, options?: ProviderOperationOptions): Promise<void> {
    const configuration = (await this.run(path, ['config', '--null', '--list'], options)).stdout.split('\0');
    for (const entry of configuration) {
      const separator = entry.indexOf('\n');
      if (separator !== -1 && /^url\..*\.(insteadof|pushinsteadof)$/i.test(entry.slice(0, separator))
        && remoteUrl.startsWith(entry.slice(separator + 1))) throw new Error('repository URL rewrite is not permitted');
    }
    const configuredOrigins = configuration.filter(entry => entry.startsWith('remote.origin.url\n'));
    if (configuredOrigins.length !== 1 || configuredOrigins[0] !== `remote.origin.url\n${remoteUrl}`) throw new Error('repository origin changed');
    const configuredPushUrls = configuration.filter(entry => entry.startsWith('remote.origin.pushurl\n'));
    if (configuredPushUrls.length > 1 || (configuredPushUrls.length === 1 && configuredPushUrls[0] !== `remote.origin.pushurl\n${remoteUrl}`)) {
      throw new Error('repository push destination changed');
    }
    const origins = (await this.run(path, ['remote', 'get-url', '--all', 'origin'], options)).stdout.replace(/\r?\n$/, '').split(/\r?\n/);
    if (origins.length !== 1 || origins[0] !== remoteUrl) throw new Error('repository origin changed');
    const destinations = (await this.run(path, ['remote', 'get-url', '--push', '--all', 'origin'], options)).stdout.replace(/\r?\n$/, '').split(/\r?\n/);
    if (destinations.length !== 1 || destinations[0] !== remoteUrl) throw new Error('repository push destination changed');
  }

  async prepare(request: RepositoryPrepareRequest, options?: ProviderOperationOptions): Promise<RepositoryWorkspace> {
    return requireLifecycle(this.lifecycle).prepare(request, options);
  }

  async checkout(request: RepositoryCheckoutRequest, options?: ProviderOperationOptions): Promise<RepositoryWorkspace> {
    return requireLifecycle(this.lifecycle).checkout(request, options);
  }

  async publish(request: RepositoryPublishRequest, options?: ProviderOperationOptions): Promise<RepositoryPublication> {
    return requireLifecycle(this.lifecycle).publish(request, options);
  }

  async cleanup(request: RepositoryWorkspaceRequest, options?: ProviderOperationOptions): Promise<RepositoryCleanupResult> {
    return requireLifecycle(this.lifecycle).cleanup(request, options);
  }

  private lookup(repository: RepositoryRef): LocalRepositoryConfig {
    const byName = this.byName.get(repository.url);
    if (byName) return byName;
    const byPath = [...this.byName.values()].find(config => config.path === repository.url);
    if (byPath) return byPath;
    throw new Error('repository is not configured for snapshot');
  }

  private async run(cwd: string, args: readonly string[], options?: ProviderOperationOptions): Promise<CommandResult> {
    return runRepositoryCommand(this.git, { command: 'git', args, cwd, signal: options?.signal, deadlineAt: options?.deadlineAt });
  }
}
