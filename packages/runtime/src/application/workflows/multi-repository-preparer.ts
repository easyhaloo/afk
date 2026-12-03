import { workspaceDataDirectory } from '../../infrastructure/workspace.js';
import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { simpleGit, type SimpleGit } from 'simple-git';
import type { BranchHandle } from '../../domain/branches/types.js';
import type { WorkflowRunRepository } from './run-request.js';
import type { ExecutionCleanupOwnership, RunOutcomeStatus } from './resource-scope.js';
import { assertWorkspaceOwnershipAvailable } from './resource-scope.js';
import { gitLabCloneUrl } from '../../shared/gitlab-project.js';
import { isAncestorCommit } from '../../infrastructure/git/git-ancestry.js';
import { RepositoryStore } from '../../infrastructure/git/repository-store.js';
import { RepositoryLeases } from '../../infrastructure/git/repository-lease.js';
import { DependencyPool } from '../../infrastructure/git/dependency-pool.js';
import { loadReclamationConfig } from '../../infrastructure/config/manager.js';

export type RepositoryTargetState = 'missing' | 'empty' | 'nonempty';

export interface RepositoryGitSnapshot {
  branch?: string;
  head: string;
  status: string;
  workingBranchExisted: boolean;
  workingBranchHead?: string;
}

export interface MultiRepositoryPreparerDependencies {
  filesystem: {
    validateRepositoryPath(workspaceRoot: string, repoRoot: string): Promise<void>;
    inspectTarget(repoRoot: string): Promise<RepositoryTargetState>;
    removeTarget(repoRoot: string): Promise<void>;
  };
  lock: {
    acquire(workspaceRoot: string): Promise<{ release(): Promise<void> }>;
  };
  repositoryStore: Pick<RepositoryStore, 'ensureCheckout' | 'ownsCheckout'>;
  repositoryLeases?: Pick<RepositoryLeases, 'acquire'>;
  dependencies?: Pick<DependencyPool, 'attach' | 'capture' | 'release'>;
  git: {
    isRepository(repoRoot: string): Promise<boolean>;
    originUrl(repoRoot: string): Promise<string>;
    capture(repoRoot: string, workingBranch: string): Promise<RepositoryGitSnapshot>;
    recoverDirty?(repoRoot: string): Promise<string>;
    restoreRecovery?(repoRoot: string, recovery: string): Promise<void>;
    fetchBase(repoRoot: string, baseBranch: string): Promise<void>;
    prepareWorkingBranch(repoRoot: string, baseBranch: string, workingBranch: string): Promise<void>;
    finalize(repoRoot: string, workingBranch: string): Promise<void>;
    restore(repoRoot: string, snapshot: RepositoryGitSnapshot, workingBranch: string): Promise<void>;
  };
}

export interface PreparedRepository extends WorkflowRunRepository {
  handle: BranchHandle;
  createdByRun: boolean;
  managedByStore?: boolean;
  original: RepositoryGitSnapshot;
}

interface RepositoryCleanupProgress {
  cleanupStarted: boolean;
  finalized: Set<PreparedRepository>;
  captured: Set<PreparedRepository>;
  dependenciesReleased: Set<PreparedRepository>;
  cleaned: Set<PreparedRepository>;
}

export interface PreparedRepositorySet {
  publish?(verified?: { path: string; commit: string }): Promise<void>;
  heartbeat?(): Promise<void>;
  repositories: PreparedRepository[];
  primary: PreparedRepository;
  finish(outcome: { status: RunOutcomeStatus }): Promise<void>;
  /**
   * Give the workspace back without finalizing it: restore or remove each
   * checkout and drop the lock. For a phase that only borrows the workspace
   * (QA) and must never push the implementation branch.
   */
  release(): Promise<void>;
}

export interface MultiRepositoryPreparationService {
  prepare(repositories: readonly WorkflowRunRepository[], workspaceRoot: string, ownership?: ExecutionCleanupOwnership): Promise<PreparedRepositorySet>;
}

export interface WorkspaceLockDependencies {
  ensureDirectory(path: string): Promise<void>;
  isSymbolicLink(path: string): Promise<boolean>;
  createDirectory(path: string): Promise<void>;
  writeOwner(path: string, contents: string): Promise<void>;
  readOwner(path: string): Promise<string>;
  statDirectory(path: string): Promise<{ ino: number; birthtimeMs: number; mtimeMs: number }>;
  rename(from: string, to: string): Promise<void>;
  removeDirectory(path: string): Promise<void>;
  processAlive(pid: number): Promise<boolean>;
  pid: number;
  now(): Date;
  ownerId(): string;
  uniqueId(): string;
  initializationGraceMs: number;
}

export class MultiRepositoryPreparer implements MultiRepositoryPreparationService {
  constructor(private readonly dependencies: MultiRepositoryPreparerDependencies = defaultDependencies()) {}

  async prepare(repositories: readonly WorkflowRunRepository[], workspaceRoot: string, ownership?: ExecutionCleanupOwnership): Promise<PreparedRepositorySet> {
    const primaryCount = repositories.filter(repository => repository.primary).length;
    if (primaryCount !== 1) throw new Error('repositories must contain exactly one primary repository');
    if (new Set(repositories.map(repository => repository.workingBranch)).size !== 1) {
      throw new Error('repositories must use the same working branch');
    }

    await assertWorkspaceOwnershipAvailable(workspaceRoot, repositories, ownership?.claims);
    const lock = await this.dependencies.lock.acquire(workspaceRoot);
    let repositoryLeases: Awaited<ReturnType<RepositoryLeases['acquire']>> | undefined;
    let nativeReleased = false;
    let lockReleased = false;
    const release = async () => {
      if (!nativeReleased) { await repositoryLeases?.release(); nativeReleased = true; }
      if (!lockReleased) { await lock.release(); lockReleased = true; }
    };
    const prepared: PreparedRepository[] = [];
    try {
      repositoryLeases = await this.dependencies.repositoryLeases?.acquire(repositories.map(repository => `${repository.platform}:${repository.projectKey}`));
      for (const repository of repositories) {
        await this.dependencies.filesystem.validateRepositoryPath(workspaceRoot, repository.repoRoot);
      }
      for (const repository of repositories) prepared.push(await this.prepareOne(repository));
      await repositoryLeases?.heartbeat();
    } catch (error) {
      await this.cleanup(prepared, error);
      try { await release(); } catch { /* preserve the preparation error */ }
      throw error;
    }

    const primary = prepared.find(repository => repository.primary)!;
    let finishPromise: Promise<void> | undefined;
    let releasePromise: Promise<void> | undefined;
    let ownedTerminal: Promise<void> | undefined;
    let ownedComplete = false;
    const progress: RepositoryCleanupProgress = { cleanupStarted: false, finalized: new Set(), captured: new Set(), dependenciesReleased: new Set(), cleaned: new Set() };
    const finishOwned = (operation: () => Promise<void>): Promise<void> => {
      ownership!.assertClosed();
      if (ownedComplete) return Promise.resolve();
      return ownedTerminal ??= operation().then(release).then(() => { ownedComplete = true; }, error => {
        ownedTerminal = undefined;
        throw error;
      });
    };
    return {
      repositories: prepared,
      primary,
      ...(repositoryLeases ? { heartbeat: repositoryLeases.heartbeat } : {}),
      finish: async outcome => {
        if (ownership) return finishOwned(() => this.finish(prepared, outcome.status, progress));
        finishPromise ??= this.finish(prepared, outcome.status).then(
          () => release(),
          async error => {
            try { await release(); } catch { /* preserve the terminal error */ }
            throw error;
          },
        );
        return finishPromise;
      },
      release: async () => {
        if (ownership) return finishOwned(() => {
          progress.cleanupStarted = true;
          return this.cleanup(prepared, undefined, progress);
        });
        releasePromise ??= this.cleanup(prepared).then(
          () => release(),
          async error => {
            try { await release(); } catch { /* preserve the terminal error */ }
            throw error;
          },
        );
        return releasePromise;
      },
    };
  }

  private async prepareOne(repository: WorkflowRunRepository): Promise<PreparedRepository> {
    const targetState = await this.dependencies.filesystem.inspectTarget(repository.repoRoot);
    const createdByRun = targetState !== 'nonempty';
    let original: RepositoryGitSnapshot | undefined;
    let branchPreparationStarted = false;
    let recovery: string | undefined;
    try {
      if (createdByRun) {
        await this.dependencies.repositoryStore.ensureCheckout(cloneUrl(repository), repository.repoRoot, repository.baseBranch,
          { createBaseline: repository.prdBaseline === true });
      } else if (!await this.dependencies.git.isRepository(repository.repoRoot)) {
        throw new Error(`repository target is not a git repository: ${repository.repoRoot}`);
      }
      if (!await this.dependencies.git.isRepository(repository.repoRoot)) {
        throw new Error(`repository checkout is not a git repository: ${repository.repoRoot}`);
      }
      assertRepositoryOrigin(repository, await this.dependencies.git.originUrl(repository.repoRoot));

      original = await this.dependencies.git.capture(repository.repoRoot, repository.workingBranch);
      if (original.status) {
        if (!await this.dependencies.repositoryStore.ownsCheckout(repository.repoRoot) || !this.dependencies.git.recoverDirty) {
          throw new Error(`repository has uncommitted changes: ${repository.repoRoot}`);
        }
        recovery = await this.dependencies.git.recoverDirty(repository.repoRoot);
        original = await this.dependencies.git.capture(repository.repoRoot, repository.workingBranch);
      }
      await this.dependencies.git.fetchBase(repository.repoRoot, repository.baseBranch);
      if (repository.sourceBranch && repository.sourceBranch !== repository.baseBranch) {
        await this.dependencies.git.fetchBase(repository.repoRoot, repository.sourceBranch);
      }
      branchPreparationStarted = true;
      await this.dependencies.git.prepareWorkingBranch(
        repository.repoRoot,
        repository.baseBranch,
        repository.workingBranch,
      );
      if (recovery) await this.dependencies.git.restoreRecovery!(repository.repoRoot, recovery);
      await this.dependencies.dependencies?.attach(repository.repoRoot);
      return {
        ...repository,
        handle: {
          branch: repository.workingBranch,
          path: repository.repoRoot,
          isNewBranch: !original.workingBranchExisted,
        },
        createdByRun,
        managedByStore: await this.dependencies.repositoryStore.ownsCheckout(repository.repoRoot),
        original,
      };
    } catch (error) {
      if (createdByRun) {
        await this.dependencies.filesystem.removeTarget(repository.repoRoot).catch(() => undefined);
      } else if (original && branchPreparationStarted && !recovery) {
        await this.dependencies.git.restore(repository.repoRoot, original, repository.workingBranch).catch(() => undefined);
      }
      throw error;
    }
  }

  private async finish(repositories: PreparedRepository[], status: RunOutcomeStatus, progress?: RepositoryCleanupProgress): Promise<void> {
    if (progress?.cleanupStarted) return this.cleanup(repositories, undefined, progress);
    const errors: unknown[] = [];
    if (status !== 'success') {
      for (const repository of repositories) {
        try {
          if (repository.managedByStore) {
            if (!progress?.captured.has(repository)) {
              await this.dependencies.dependencies?.capture(repository.repoRoot);
              progress?.captured.add(repository);
            }
            if (!progress?.dependenciesReleased.has(repository)) {
              await this.dependencies.dependencies?.release(repository.repoRoot, true);
              progress?.dependenciesReleased.add(repository);
            }
          }
        } catch (error) { errors.push(error); }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'multiple repository cleanups failed');
      return;
    }
    for (const repository of repositories) {
      try {
        if (!progress?.finalized.has(repository)) {
          await this.dependencies.git.finalize(repository.repoRoot, repository.workingBranch);
          progress?.finalized.add(repository);
        }
        if (repository.managedByStore && !progress?.captured.has(repository)) {
          await this.dependencies.dependencies?.capture(repository.repoRoot);
          progress?.captured.add(repository);
        }
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'multiple repository finalizations failed');
    if (progress) progress.cleanupStarted = true;
    await this.cleanup(repositories, undefined, progress);
  }

  private async cleanup(repositories: PreparedRepository[], initialError?: unknown, progress?: RepositoryCleanupProgress): Promise<void> {
    let firstError = initialError;
    for (const repository of [...repositories].reverse()) {
      try {
        if (progress?.cleaned.has(repository)) continue;
        if (initialError !== undefined && repository.managedByStore && !repository.createdByRun) continue;
        if (repository.managedByStore && !progress?.dependenciesReleased.has(repository)) {
          await this.dependencies.dependencies?.release(repository.repoRoot);
          progress?.dependenciesReleased.add(repository);
        }
        if (repository.createdByRun || repository.managedByStore) await this.dependencies.filesystem.removeTarget(repository.repoRoot);
        else await this.dependencies.git.restore(repository.repoRoot, repository.original, repository.workingBranch);
        progress?.cleaned.add(repository);
      } catch (error) {
        firstError ??= error;
      }
    }
    if (initialError === undefined && firstError !== undefined) throw firstError;
  }
}

export function cloneUrl(repository: Pick<WorkflowRunRepository, 'platform' | 'projectKey' | 'providerHost' | 'cloneUrl'>): string {
  // The manifest may name the clone URL explicitly — the geelib project key
  // does not name one, and even on github/gitlab the manifest URL is more
  // authoritative than a derived one.
  if (repository.cloneUrl) return repository.cloneUrl;
  if (repository.platform === 'github') return `https://github.com/${repository.projectKey}.git`;
  // A geelib item's repository is hosted on its git platform; the geelib
  // project key does not name a clone URL. A readable error beats silently
  // cloning the gitlab.com rendering of a numeric key.
  if (repository.platform === 'geelib') {
    throw new Error(
      `A geelib work item's repository is hosted on its git platform, so its clone URL is not derivable from the geelib project key '${repository.projectKey}'. `
      + 'Set repositories[*].cloneUrl in the execution manifest, or prepare the execution checkout from the hosted repository before the run.',
    );
  }
  return gitLabCloneUrl(repository.projectKey, repository.providerHost);
}

export function assertRepositoryOrigin(
  repository: Pick<WorkflowRunRepository, 'platform' | 'projectKey' | 'providerHost' | 'cloneUrl'>,
  originUrl: string,
): void {
  // When the manifest names the clone URL explicitly, the origin only has to
  // live on the same host: https and ssh clone URLs of one repository differ
  // in protocol and sometimes in path, and neither difference is a mismatch.
  if (repository.cloneUrl) {
    const expected = parseRemoteIdentity(repository.cloneUrl);
    const actual = parseRemoteIdentity(originUrl);
    if (!expected || !actual || actual.host !== expected.host) {
      throw new Error(`repository origin does not match ${repository.platform}:${repository.projectKey}`);
    }
    return;
  }
  // The checkout of a geelib item was prepared from the hosted repository, so
  // its origin cannot be compared against a URL derived from the geelib key;
  // it is only required to be a usable git remote.
  if (repository.platform === 'geelib') {
    if (!parseRemoteIdentity(originUrl)) {
      throw new Error(`repository origin is not a usable git remote for ${repository.platform}:${repository.projectKey}`);
    }
    return;
  }
  const expected = parseRemoteIdentity(cloneUrl(repository));
  const actual = parseRemoteIdentity(originUrl);
  const expectedPath = repository.platform === 'github' ? expected?.path.toLowerCase() : expected?.path;
  const actualPath = repository.platform === 'github' ? actual?.path.toLowerCase() : actual?.path;
  if (!actual || actual.host !== expected?.host || actualPath !== expectedPath) {
    throw new Error(`repository origin does not match ${repository.platform}:${repository.projectKey}`);
  }
}

function parseRemoteIdentity(value: string): { host: string; path: string } | null {
  const remote = value.trim();
  const scp = /^git@([^:/\s]+):([^\s]+)$/.exec(remote);
  if (scp) return remoteIdentity(scp[1], scp[2]);
  try {
    const url = new URL(remote);
    if (!['https:', 'http:', 'ssh:'].includes(url.protocol) || url.password || url.search || url.hash) return null;
    if (url.username && !(url.protocol === 'ssh:' && url.username === 'git')) return null;
    return remoteIdentity(url.host, url.pathname);
  } catch {
    return null;
  }
}

function remoteIdentity(host: string, rawPath: string): { host: string; path: string } | null {
  const path = rawPath.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (!host || !path || path.split('/').some(segment => !segment || segment === '.' || segment === '..')) return null;
  return { host: host.toLowerCase(), path };
}

/**
 * The real filesystem and git dependencies.
 *
 * Exported so that the behaviour of a real repository — a branch that has
 * unpublished work, a branch that does not — is covered by a test rather than
 * by a mock that agrees with whatever the code does.
 */
export function defaultDependencies(): MultiRepositoryPreparerDependencies {
  const repositoryStore = new RepositoryStore();
  return {
    filesystem: {
      validateRepositoryPath,
      inspectTarget: async repoRoot => {
        try {
          const stat = await fs.stat(repoRoot);
          if (!stat.isDirectory()) return 'nonempty';
          return (await fs.readdir(repoRoot)).length === 0 ? 'empty' : 'nonempty';
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
          throw error;
        }
      },
      removeTarget: repoRoot => repositoryStore.removeCheckout(repoRoot),
    },
    lock: {
      acquire: acquireWorkspaceLock,
    },
    repositoryStore,
    repositoryLeases: new RepositoryLeases(),
    dependencies: new DependencyPool(undefined, loadReclamationConfig().dependencyPoolBudget),
    git: {
      isRepository: async repoRoot => {
        try {
          return await simpleGit(repoRoot).checkIsRepo();
        } catch {
          return false;
        }
      },
      originUrl: repoRoot => simpleGit(repoRoot).raw(['config', '--get', 'remote.origin.url']),
      recoverDirty: repoRoot => repositoryStore.withCheckoutLock(repoRoot, async () => {
        const git = simpleGit(repoRoot);
        await git.raw(['stash', 'push', '--include-untracked', '--message', `afk-recovery-${randomUUID()}`]);
        return (await git.revparse(['refs/stash'])).trim();
      }),
      restoreRecovery: (repoRoot, recovery) => repositoryStore.withCheckoutLock(repoRoot, async () => {
        await simpleGit(repoRoot).raw(['stash', 'apply', '--index', recovery]);
      }),
      capture: async (repoRoot, workingBranch) => {
        const git = simpleGit(repoRoot);
        const branch = (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
        const head = (await git.revparse(['HEAD'])).trim();
        const status = (await git.raw(['status', '--porcelain=v1'])).trim();
        const workingBranchHead = await localBranchHead(git, workingBranch);
        return {
          ...(branch === 'HEAD' ? {} : { branch }),
          head,
          status: withoutRuntimeArtifacts(status),
          workingBranchExisted: workingBranchHead !== undefined,
          ...(workingBranchHead ? { workingBranchHead } : {}),
        };
      },
      fetchBase: (repoRoot, baseBranch) => repositoryStore.withCheckoutLock(repoRoot, async () => {
        const git = simpleGit(repoRoot);
        await git.raw(['fetch', 'origin', `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`]);
        await git.revparse([`origin/${baseBranch}`]);
      }),
      prepareWorkingBranch: (repoRoot, baseBranch, workingBranch) => repositoryStore.withCheckoutLock(repoRoot, async () => {
        const git = simpleGit(repoRoot);
        // A published working branch is the previous attempt's work. A retry
        // has to continue it: starting from the base again would make the
        // agent redo the work under a different commit, and the push would
        // then be rejected as a non-fast-forward.
        if (await localBranchHead(git, workingBranch)) {
          await git.raw(['checkout', workingBranch]);
          await reconcilePublishedBranch(git, workingBranch);
        } else if (await fetchRemoteBranch(git, workingBranch)) {
          await git.raw(['checkout', '-B', workingBranch, `origin/${workingBranch}`]);
        } else {
          await git.raw(['checkout', '-b', workingBranch, `origin/${baseBranch}`]);
        }
      }),
      finalize: (repoRoot, workingBranch) => repositoryStore.withCheckoutLock(repoRoot, async () => {
        const git = simpleGit(repoRoot);
        await git.push('origin', workingBranch, ['--set-upstream']);
      }),
      restore: (repoRoot, snapshot, workingBranch) => repositoryStore.withCheckoutLock(repoRoot, () => restoreRepository(repoRoot, snapshot, workingBranch)),
    },
  };
}

async function validateRepositoryPath(workspaceRoot: string, repoRoot: string): Promise<void> {
  const absoluteWorkspace = resolve(workspaceRoot);
  await fs.mkdir(absoluteWorkspace, { recursive: true });
  const absoluteRepository = resolve(repoRoot);
  assertInsideWorkspace(absoluteWorkspace, absoluteRepository, repoRoot);

  const workspaceRealPath = await fs.realpath(absoluteWorkspace);
  const relativeRepository = relative(absoluteWorkspace, absoluteRepository);
  let current = absoluteWorkspace;
  for (const segment of relativeRepository.split(/[\\/]+/).filter(Boolean)) {
    current = join(current, segment);
    try {
      if ((await fs.lstat(current)).isSymbolicLink()) {
        throw new Error(`repository path contains a symbolic link: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw error;
    }
  }

  try {
    const repositoryRealPath = await fs.realpath(absoluteRepository);
    assertInsideWorkspace(workspaceRealPath, repositoryRealPath, repoRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function assertInsideWorkspace(workspaceRoot: string, target: string, label: string): void {
  const relativeTarget = relative(workspaceRoot, target);
  if (relativeTarget === '..' || relativeTarget.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(relativeTarget)) {
    throw new Error(`repository path escapes execution workspace: ${label}`);
  }
}

export async function acquireWorkspaceLock(
  workspaceRoot: string,
  dependencies: WorkspaceLockDependencies = defaultWorkspaceLockDependencies(),
): Promise<{ release(): Promise<void> }> {
  const afkDirectory = workspaceDataDirectory(workspaceRoot);
  await dependencies.ensureDirectory(afkDirectory);
  if (await dependencies.isSymbolicLink(afkDirectory)) {
    throw new Error(`execution workspace lock directory must not be a symbolic link: ${afkDirectory}`);
  }
  const lockDirectory = join(afkDirectory, 'multi-repository-preparation.lock');
  const ownerPath = join(lockDirectory, 'owner.json');
  const token = dependencies.ownerId();
  const ownerContents = JSON.stringify({
    pid: dependencies.pid,
    startedAt: dependencies.now().toISOString(),
    token,
  });
  const maxAttempts = 6;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await dependencies.createDirectory(lockDirectory);
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      const inspection = await inspectWorkspaceLock(dependencies, lockDirectory, ownerPath);
      if (inspection.state === 'missing') continue;
      if (inspection.state === 'active') {
        throw new Error(`workspace preparation is already locked: ${workspaceRoot}`);
      }
      const tombstoneDirectory = join(afkDirectory, `multi-repository-preparation.stale-${inspection.generation}`);
      try {
        await dependencies.rename(lockDirectory, tombstoneDirectory);
      } catch (renameError) {
        if (hasCode(renameError, 'ENOENT') || hasCode(renameError, 'EEXIST') || hasCode(renameError, 'ENOTEMPTY')) continue;
        throw renameError;
      }
      continue;
    }

    try {
      await dependencies.writeOwner(ownerPath, ownerContents);
    } catch (error) {
      await moveFailedOwnerLockToTombstone(dependencies, afkDirectory, lockDirectory, token);
      throw error;
    }

    let releasePromise: Promise<void> | undefined;
    return {
      release: () => {
        releasePromise ??= releaseOwnedLock(dependencies, lockDirectory, ownerPath, token);
        return releasePromise;
      },
    };
  }
  throw new Error(`workspace preparation lock changed while acquiring: ${workspaceRoot}`);
}

function defaultWorkspaceLockDependencies(): WorkspaceLockDependencies {
  return {
    ensureDirectory: async path => { await fs.mkdir(path, { recursive: true }); },
    isSymbolicLink: async path => (await fs.lstat(path)).isSymbolicLink(),
    createDirectory: async path => { await fs.mkdir(path); },
    writeOwner: (path, contents) => fs.writeFile(path, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 }),
    readOwner: path => fs.readFile(path, 'utf8'),
    statDirectory: async path => {
      const stat = await fs.stat(path);
      return { ino: stat.ino, birthtimeMs: stat.birthtimeMs, mtimeMs: stat.mtimeMs };
    },
    rename: (from, to) => fs.rename(from, to),
    removeDirectory: path => fs.rm(path, { recursive: true, force: true }),
    processAlive: async pid => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if (hasCode(error, 'EPERM')) return true;
        if (hasCode(error, 'ESRCH')) return false;
        throw error;
      }
    },
    pid: process.pid,
    now: () => new Date(),
    ownerId: randomUUID,
    uniqueId: randomUUID,
    initializationGraceMs: 30_000,
  };
}

async function inspectWorkspaceLock(
  dependencies: WorkspaceLockDependencies,
  lockDirectory: string,
  ownerPath: string,
): Promise<{ state: 'active' } | { state: 'missing' } | { state: 'stale'; generation: string }> {
  let ownerContents: string | undefined;
  try {
    ownerContents = await dependencies.readOwner(ownerPath);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }

  const owner = ownerContents === undefined ? undefined : parseWorkspaceLock(ownerContents);
  if (owner) {
    return await dependencies.processAlive(owner.pid)
      ? { state: 'active' }
      : { state: 'stale', generation: workspaceLockGeneration(`owner:${owner.token}`) };
  }

  try {
    const stat = await dependencies.statDirectory(lockDirectory);
    if (dependencies.now().getTime() - stat.mtimeMs < dependencies.initializationGraceMs) return { state: 'active' };
    return {
      state: 'stale',
      generation: workspaceLockGeneration(`stat:${stat.ino}:${stat.birthtimeMs}:${stat.mtimeMs}`),
    };
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return { state: 'missing' };
    throw error;
  }
}

function workspaceLockGeneration(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

function parseWorkspaceLock(contents: string): { pid: number; startedAt: string; token: string } | undefined {
  try {
    const value = JSON.parse(contents) as { pid?: unknown; startedAt?: unknown; token?: unknown };
    if (!Number.isSafeInteger(value.pid) || (value.pid as number) <= 0) return undefined;
    if (typeof value.startedAt !== 'string' || !Number.isFinite(Date.parse(value.startedAt))) return undefined;
    if (typeof value.token !== 'string' || !value.token) return undefined;
    return { pid: value.pid as number, startedAt: value.startedAt, token: value.token };
  } catch {
    return undefined;
  }
}

async function releaseOwnedLock(
  dependencies: WorkspaceLockDependencies,
  lockDirectory: string,
  ownerPath: string,
  token: string,
): Promise<void> {
  let ownerContents: string;
  try {
    ownerContents = await dependencies.readOwner(ownerPath);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return;
    throw error;
  }
  if (parseWorkspaceLock(ownerContents)?.token !== token) return;
  await moveLockDirectoryForCleanup(dependencies, lockDirectory, 'release');
}

async function moveLockDirectoryForCleanup(
  dependencies: WorkspaceLockDependencies,
  lockDirectory: string,
  purpose: 'failed' | 'release',
): Promise<void> {
  const maxAttempts = 4;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const destination = `${lockDirectory}.${purpose}-${dependencies.uniqueId()}`;
    try {
      await dependencies.rename(lockDirectory, destination);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return;
      if (hasCode(error, 'EEXIST')) continue;
      throw error;
    }
    await dependencies.removeDirectory(destination);
    return;
  }
  throw new Error(`workspace preparation lock could not be moved for ${purpose}`);
}

async function moveFailedOwnerLockToTombstone(
  dependencies: WorkspaceLockDependencies,
  afkDirectory: string,
  lockDirectory: string,
  token: string,
): Promise<void> {
  const tombstoneDirectory = join(
    afkDirectory,
    `multi-repository-preparation.stale-${workspaceLockGeneration(`owner:${token}`)}`,
  );
  try {
    await dependencies.rename(lockDirectory, tombstoneDirectory);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return;
    throw error;
  }
}

function hasCode(error: unknown, code: string): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === code;
}

/**
 * AFK's own runtime artifacts in a worktree.
 *
 * The completion signal the agent writes and the `.afk/` directory the QA
 * runner reads are process state. Counting them as uncommitted changes made
 * the preparer refuse a checkout that only carried them, which locked the
 * work item out of every later attempt. The `.worktrees/` directory is the
 * same thing: AFK keeps its worktrees inside the checkout, and Git reports
 * them as the user's uncommitted work.
 */
const RUNTIME_ARTIFACTS = ['.afk-signal.json', '.afk-signal.json.tmp', '.afk', '.worktrees'];

function withoutRuntimeArtifacts(status: string): string {
  if (!status) return '';
  const remaining = status
    .split('\n')
    .filter(line => line.trim().length > 0)
    .filter(line => {
      const path = line.slice(3).split(' -> ').pop()?.trim() ?? '';
      return !RUNTIME_ARTIFACTS.some(artifact => path === artifact || path.startsWith(`${artifact}/`));
    });
  return remaining.join('\n');
}

async function localBranchHead(git: SimpleGit, branch: string): Promise<string | undefined> {
  try {
    return (await git.revparse([`refs/heads/${branch}`])).trim();
  } catch {
    return undefined;
  }
}

/**
 * Fetch a remote branch and report whether it exists.
 *
 * The remote-tracking ref is written explicitly: a plain `git fetch origin
 * <branch>` does not always update `refs/remotes/origin/<branch>`.
 */
async function fetchRemoteBranch(git: SimpleGit, branch: string): Promise<boolean> {
  await git.raw(['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]).catch(() => undefined);
  try {
    await git.revparse([`refs/remotes/origin/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

/** The commit a published branch points at. */
async function remoteBranchHead(git: SimpleGit, branch: string): Promise<string | undefined> {
  try {
    return (await git.revparse([`refs/remotes/origin/${branch}`])).trim();
  } catch {
    return undefined;
  }
}

async function reconcilePublishedBranch(git: SimpleGit, branch: string): Promise<void> {
  if (!await fetchRemoteBranch(git, branch)) return;
  const localHead = await localBranchHead(git, branch);
  const remoteHead = await remoteBranchHead(git, branch);
  if (!localHead || !remoteHead || localHead === remoteHead) return;
  if (await isAncestorCommit(git, localHead, remoteHead)) {
    await git.raw(['merge', '--ff-only', `origin/${branch}`]);
    return;
  }
  if (await isAncestorCommit(git, remoteHead, localHead)) return;
  try {
    await git.raw(['merge', `origin/${branch}`, '--no-edit']);
  } catch (error) {
    // Leave the working tree as it was: a half-finished merge would be
    // published as if it were work.
    await git.raw(['merge', '--abort']).catch(() => undefined);
    throw error;
  }
}

async function restoreRepository(
  repoRoot: string,
  snapshot: RepositoryGitSnapshot,
  workingBranch: string,
): Promise<void> {
  const git = simpleGit(repoRoot);
  // Discard the agent's uncommitted edits before switching branches. A
  // checkout refuses to run while local modifications would be overwritten,
  // and that refusal turned a finished implementation into a failed run.
  await git.raw(['reset', '--hard']);
  await git.raw(['clean', '-fd']);
  if (snapshot.branch) await git.raw(['checkout', snapshot.branch]);
  else await git.raw(['checkout', '--detach', snapshot.head]);
  await git.raw(['reset', '--hard', snapshot.head]);

  if (snapshot.branch !== workingBranch) {
    if (snapshot.workingBranchExisted && snapshot.workingBranchHead) {
      await git.raw(['branch', '-f', workingBranch, snapshot.workingBranchHead]);
    } else {
      await git.raw(['branch', '-D', workingBranch]).catch(() => undefined);
    }
  }
  await git.raw(['clean', '-fd']);
}
