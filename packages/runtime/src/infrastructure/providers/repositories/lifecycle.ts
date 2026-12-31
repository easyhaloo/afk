import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, realpathSync, promises as fs } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import type {
  ProviderOperationOptions,
  RepositoryCheckoutRequest,
  RepositoryCleanupResult,
  RepositoryLifecycleOperation,
  RepositoryPrepareRequest,
  RepositoryProvider,
  RepositoryPublication,
  RepositoryPublishRequest,
  RepositoryRef,
  RepositorySnapshot,
  RepositoryWorkspace,
  RepositoryWorkspaceRequest,
} from '../../../plugin-sdk/capabilities.js';
import { RepositoryLeases } from '../../git/repository-lease.js';
import { checkAbort } from '../dependencies.js';
import {
  missingPath,
  nativeWorkspaceReader,
  nativeWorkspaceSnapshot,
  record,
  SNAPSHOT_ONLY,
  validateBranch,
  validateIdentifier,
  validateLifecycleSnapshot,
  validateRemoteUrl,
  validateWorkspace,
  workspaceIdentity,
} from './validation.js';

export interface RepositoryLifecycleConfig {
  readonly repositories: readonly RepositoryRef[];
  readonly operations: readonly RepositoryLifecycleOperation[];
}

export type LifecycleInput = (RepositoryPrepareRequest | RepositoryWorkspaceRequest) & {
  readonly expectedCommit?: string;
  readonly expectedBranch?: string;
  readonly branch?: string;
  readonly ref?: string;
  readonly merge?: false;
};

export type LifecycleRequest = (operation: RepositoryLifecycleOperation | 'snapshot', input: LifecycleInput,
  workspace: RepositoryWorkspace | undefined, options?: ProviderOperationOptions,
  onAllocation?: (rollback: (failure: unknown) => Promise<void>) => void) => Promise<unknown>;

export type OwnedWorkspace = { workspace: RepositoryWorkspace; checkout: boolean; safeCommit: string; busy: boolean; identity?: string };

export class ConfiguredRepositoryLifecycle {
  readonly capabilities: RepositoryProvider['capabilities'];
  private readonly repositories: readonly RepositoryRef[];
  private readonly owned = new Map<string, OwnedWorkspace>();
  private readonly preparing = new Set<string>();

  constructor(config: RepositoryLifecycleConfig, private readonly request: LifecycleRequest, private readonly localPaths = false,
    private readonly identify?: (path: string) => string) {
    this.repositories = config.repositories.map(repository => {
      validateIdentifier(repository.url);
      if (repository.ref !== undefined) validateBranch(repository.ref);
      return { ...repository };
    });
    if (new Set(this.repositories.map(repository => repository.url)).size !== this.repositories.length) throw new Error('duplicate lifecycle repository');
    const operations = new Set(config.operations);
    if ([...operations].some(operation => !['prepare', 'checkout', 'publish', 'cleanup'].includes(operation))) throw new Error('invalid repository lifecycle operation');
    if (operations.size && !operations.has('prepare')) throw new Error('repository lifecycle requires prepare');
    if (operations.has('publish') && !operations.has('checkout')) throw new Error('repository publication requires checkout');
    this.capabilities = Object.freeze({ ...SNAPSHOT_ONLY,
      prepare: operations.has('prepare'), checkout: operations.has('checkout'),
      publish: operations.has('publish'), cleanup: operations.has('cleanup') });
  }

  async prepare(input: RepositoryPrepareRequest, options?: ProviderOperationOptions): Promise<RepositoryWorkspace> {
    this.assertSupported('prepare', options);
    validateIdentifier(input.runId);
    const repository = this.repositories.find(config => config.url === input.repository.url
      && (input.repository.ref === undefined || config.ref === input.repository.ref));
    if (!repository) throw new Error('repository/ref is not configured for lifecycle');
    const key = JSON.stringify([repository.url, input.runId]);
    if (this.preparing.has(key) || [...this.owned.values()].some(entry => entry.workspace.repository.url === repository.url && entry.workspace.runId === input.runId)) {
      throw new Error('repository workspace already prepared for this run');
    }
    this.preparing.add(key);
    let rollback: ((failure: unknown) => Promise<void>) | undefined;
    let workspace: RepositoryWorkspace | undefined;
    try {
      const request = { repository, runId: input.runId };
      workspace = validateWorkspace(await this.request('prepare', request, undefined, options, release => { rollback = release; }), request, this.localPaths);
      if (this.owned.has(workspace.id)) throw new Error('repository workspace response reused an owned identifier');
      this.owned.set(workspace.id, { workspace, checkout: false, safeCommit: workspace.snapshot.commit, busy: false,
        ...(this.identify ? { identity: this.identify(workspace.path!) } : {}) });
      checkAbort(options);
      return workspace;
    } catch (error) {
      if (rollback) {
        await rollback(error);
        if (workspace && this.owned.get(workspace.id)?.workspace === workspace) this.owned.delete(workspace.id);
      }
      throw error;
    } finally { this.preparing.delete(key); }
  }

  checkout(input: RepositoryCheckoutRequest, options?: ProviderOperationOptions): Promise<RepositoryWorkspace> {
    return this.use('checkout', input, options, async owned => {
      if (owned.checkout) throw new Error('repository workspace already checked out');
      const branch = input.branch ?? `afk/${owned.workspace.runId}`;
      const ref = input.ref;
      validateBranch(branch);
      if (ref !== undefined) validateBranch(ref);
      if (branch === owned.workspace.repository.ref) throw new Error('repository checkout cannot target the configured base branch');
      const workspace = validateWorkspace(await this.request('checkout', { workspaceId: owned.workspace.id, branch, ...(ref === undefined ? {} : { ref }) }, owned.workspace, options), owned.workspace, this.localPaths);
      if (workspace.id !== owned.workspace.id) throw new Error('repository checkout changed workspace identity');
      if (workspace.path !== owned.workspace.path || workspace.snapshot.branch !== branch) throw new Error('repository checkout did not create the run branch');
      if (ref === undefined && workspace.snapshot.commit !== owned.workspace.snapshot.commit) throw new Error('repository checkout changed the prepared revision');
      owned.workspace = workspace;
      owned.checkout = true;
      owned.safeCommit = workspace.snapshot.commit;
      return workspace;
    });
  }

  publish(input: RepositoryPublishRequest, options?: ProviderOperationOptions): Promise<RepositoryPublication> {
    return this.use('publish', input, options, async owned => {
      if (!owned.checkout) throw new Error('repository workspace must be checked out before publication');
      const snapshot = await this.cleanSnapshot(owned, options);
      if (input.expectedCommit !== undefined && snapshot.commit !== input.expectedCommit) throw new Error('Repository workspace differs from the verified commit');
      const result = record(await this.request('publish', { workspaceId: owned.workspace.id, expectedCommit: snapshot.commit, expectedBranch: snapshot.branch, merge: false }, owned.workspace, options));
      const publication = validateLifecycleSnapshot({ ...result, dirty: false });
      if (publication.commit !== snapshot.commit || publication.branch !== snapshot.branch) throw new Error('repository publication does not match workspace');
      if (result.url !== undefined) validateRemoteUrl(result.url);
      owned.safeCommit = publication.commit;
      return { commit: publication.commit, branch: publication.branch, ...(typeof result.url === 'string' ? { url: result.url } : {}) };
    });
  }

  cleanup(input: RepositoryWorkspaceRequest, options?: ProviderOperationOptions): Promise<RepositoryCleanupResult> {
    return this.use('cleanup', input, options, async owned => {
      const snapshot = await this.cleanSnapshot(owned, options);
      if (snapshot.commit !== owned.safeCommit) throw new Error('refusing cleanup of unpublished repository work');
      const result = record(await this.request('cleanup', { workspaceId: owned.workspace.id, expectedCommit: snapshot.commit, expectedBranch: snapshot.branch }, owned.workspace, options));
      if (typeof result.removed !== 'boolean') throw new Error('invalid repository cleanup response');
      if (result.removed) this.owned.delete(owned.workspace.id);
      return { removed: result.removed };
    });
  }

  private async cleanSnapshot(owned: OwnedWorkspace, options?: ProviderOperationOptions): Promise<RepositorySnapshot> {
    const snapshot = validateLifecycleSnapshot(await this.request('snapshot', { workspaceId: owned.workspace.id }, owned.workspace, options));
    checkAbort(options);
    if (snapshot.dirty) throw new Error('refusing operation on dirty repository workspace');
    if (snapshot.branch !== owned.workspace.snapshot.branch) throw new Error('repository workspace branch changed');
    return snapshot;
  }

  private async use<Result>(operation: RepositoryLifecycleOperation, input: RepositoryWorkspaceRequest, options: ProviderOperationOptions | undefined,
    execute: (owned: OwnedWorkspace) => Promise<Result>): Promise<Result> {
    this.assertSupported(operation, options);
    return this.withWorkspace(input, options, execute);
  }

  async withWorkspace<Result>(input: RepositoryWorkspaceRequest, options: ProviderOperationOptions | undefined,
    execute: (owned: OwnedWorkspace) => Promise<Result>): Promise<Result> {
    checkAbort(options);
    validateIdentifier(input.workspaceId);
    const owned = this.owned.get(input.workspaceId);
    if (!owned) throw new Error('refusing unowned repository workspace');
    if (owned.busy) throw new Error('repository workspace operation already in progress');
    owned.busy = true;
    try {
      const result = await execute(owned);
      checkAbort(options);
      return result;
    } finally { owned.busy = false; }
  }

  private assertSupported(operation: RepositoryLifecycleOperation, options?: ProviderOperationOptions): void {
    checkAbort(options);
    if (!this.capabilities[operation]) throw new Error(`repository lifecycle does not support ${operation}`);
  }
}

export function requireLifecycle(lifecycle: ConfiguredRepositoryLifecycle | undefined): ConfiguredRepositoryLifecycle {
  if (!lifecycle) throw new Error('repository lifecycle is not configured');
  return lifecycle;
}

export interface MountedLifecycleOptions {
  readonly lifecycle?: RepositoryLifecycleConfig;
  readonly managed?: { workspaceRoot: string; repositories: readonly MountedRepository[] };
}

interface MountedRepository { name: string; gitDirectory: string; leaseKey: string; remoteUrl: string }
interface MountedLease { runId: string; repository: MountedRepository; path: string; common: string; active: boolean; identity?: string }

export class MountedRepositoryLifecycle {
  readonly lifecycle?: ConfiguredRepositoryLifecycle;
  readonly withLifecycleLease?: RepositoryProvider['withLifecycleLease'];
  private readonly mounted = new AsyncLocalStorage<MountedLease>();

  constructor(private readonly options: MountedLifecycleOptions, request: LifecycleRequest) {
    const leases = options.managed && new RepositoryLeases();
    if (options.managed) {
      const { workspaceRoot, repositories } = options.managed;
      const configured = new Map(repositories.map(repo => [repo.name, repo]));
      if (!isAbsolute(workspaceRoot) || !options.lifecycle || configured.size !== repositories.length || configured.size !== options.lifecycle.repositories.length) throw new Error('Invalid managed workspace configuration');
      for (const { url, ref } of options.lifecycle.repositories) {
        validateIdentifier(url);
        const repo = configured.get(url);
        if (!ref || !repo || !isAbsolute(repo.gitDirectory) || !/^(github|gitlab):[a-zA-Z0-9_./:-]+$/.test(repo.leaseKey)) throw new Error('Missing trusted repository mount or lease key');
        validateRemoteUrl(repo.remoteUrl);
      }
      this.withLifecycleLease = async (request, operation, operationOptions) => {
        checkAbort(operationOptions);
        validateIdentifier(request.runId);
        const repository = configured.get(request.repository.url);
        if (!repository || !options.lifecycle!.repositories.some(ref => ref.url === repository.name && (!request.repository.ref || ref.ref === request.repository.ref))) throw new Error('repository/ref is not configured for lifecycle');
        return leases!.run([repository.leaseKey], async () => {
          checkAbort(operationOptions);
          const lease: MountedLease = { repository, runId: request.runId, common: await fs.realpath(repository.gitDirectory), path: join(workspaceRoot, `${repository.name}@${request.runId}`), active: true };
          try { return await this.mounted.run(lease, operation); } finally { lease.active = false; }
        });
      };
    }
    if (options.lifecycle) {
      this.lifecycle = new ConfiguredRepositoryLifecycle(options.lifecycle, async (operation, input, workspace, operationOptions) => {
        const repository = workspace?.repository ?? (input as RepositoryPrepareRequest).repository;
        const send = () => request(operation, input, workspace, operationOptions);
        if (!leases) return send();
        const lease = this.mounted.getStore();
        if (!lease?.active || lease.repository.name !== repository.url || lease.runId !== (workspace?.runId ?? (input as RepositoryPrepareRequest).runId)) throw new Error('Managed workspace requires its active repository lease');
        if (workspace && !lease.identity) throw new Error('Workspace was not prepared under this lease');
        return leases.run([lease.repository.leaseKey], () => this.mountedOperation(lease, operation, input, workspace, send, operationOptions));
      }, !!options.managed);
    }
  }

  private async mountedOperation(lease: MountedLease, operation: RepositoryLifecycleOperation | 'snapshot', input: LifecycleInput,
    workspace: RepositoryWorkspace | undefined, send: () => Promise<unknown>, options?: ProviderOperationOptions): Promise<unknown> {
    const { path, repository } = lease;
    const inspect = () => {
      const identity = workspaceIdentity(path);
      if (lease.identity !== undefined && lease.identity !== identity) throw new Error('Mounted checkout identity changed');
      const read = nativeWorkspaceReader(path, options);
      const common = realpathSync(read(['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
      const admin = realpathSync(read(['rev-parse', '--absolute-git-dir']).trim());
      if (common !== lease.common || dirname(admin) !== join(common, 'worktrees')) throw new Error('Mounted checkout belongs to another repository');
      const backlink = readFileSync(join(admin, 'gitdir'), 'utf8').trimEnd();
      if (realpathSync(resolve(admin, backlink)) !== join(path, '.git')) throw new Error('Mounted checkout registration changed');
      for (const args of [['remote', 'get-url', '--all', 'origin'], ['remote', 'get-url', '--push', '--all', 'origin']]) {
        if (read(args).trimEnd() !== repository.remoteUrl) throw new Error('Mounted repository origin or push destination changed');
      }
      const state = nativeWorkspaceSnapshot(path, options);
      if (state.dirty) throw new Error('refusing operation on dirty repository workspace');
      return { identity, state, read };
    };
    if (operation === 'prepare') {
      if (await fs.realpath(this.options.managed!.workspaceRoot) !== this.options.managed!.workspaceRoot || await fs.lstat(path).then(() => true, missingPath)) throw new Error('Managed workspace path unavailable');
    } else {
      const { state } = inspect();
      if (!workspace || state.branch !== workspace.snapshot.branch || (operation === 'checkout' && state.commit !== workspace.snapshot.commit)
        || (input.expectedCommit !== undefined && (state.commit !== input.expectedCommit || state.branch !== input.expectedBranch))) throw new Error('Mounted checkout revision changed');
    }
    const payload = record(await send());
    if (operation === 'cleanup') {
      if (payload.removed === true && await fs.lstat(path).then(() => true, missingPath)) throw new Error('Workspace cleanup left the mounted checkout in place');
      return payload;
    }
    const { state, identity, read } = inspect();
    const isWorkspace = operation === 'prepare' || operation === 'checkout';
    const reported = isWorkspace ? record(payload.snapshot) : payload;
    if (reported.branch !== state.branch || reported.commit !== state.commit || (operation !== 'publish' && reported.dirty !== state.dirty)) throw new Error('Workspace response differs from mounted checkout');
    if (!isWorkspace) return payload;
    if (payload.path !== undefined && payload.path !== path) throw new Error('Workspace response conflicts with trusted mount');
    const ref = operation === 'prepare' ? (input as RepositoryPrepareRequest).repository.ref : input.ref;
    if (ref && read(['rev-parse', '--verify', `refs/remotes/origin/${ref}^{commit}`]).trim() !== state.commit) throw new Error('Mounted checkout differs from configured source ref');
    lease.identity = identity;
    return { ...payload, path };
  }
}
