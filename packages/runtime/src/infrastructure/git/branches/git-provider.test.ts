import { describe, expect, it, afterEach, beforeEach } from 'vitest';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { simpleGit } from 'simple-git';
import { GitBranchProvider } from './git-provider.js';
import type { BacklogItem } from '../../../domain/backlog/index.js';
import { _clearPreparedWorktreesForTest } from '../../../domain/branches/base.js';

const cleanupPaths: string[] = [];

afterEach(async () => {
  await Promise.all(cleanupPaths.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

beforeEach(() => _clearPreparedWorktreesForTest());

async function repository(): Promise<{ repoPath: string; remotePath: string }> {
  const repoPath = await mkdtemp(join(tmpdir(), 'afk-git-provider-'));
  const remotePath = await mkdtemp(join(tmpdir(), 'afk-git-provider-remote-'));
  cleanupPaths.push(repoPath, remotePath);

  const git = simpleGit(repoPath);
  await git.init();
  await git.addConfig('user.email', 'test@example.com');
  await git.addConfig('user.name', 'Test');
  await writeFile(join(repoPath, 'README.md'), 'base\n');
  await git.add('README.md');
  await git.commit('base');
  await git.raw(['branch', '-M', 'main']);

  await simpleGit(remotePath).init(true);
  await git.addRemote('origin', remotePath);
  await git.push('origin', 'main');
  return { repoPath, remotePath };
}

it('allows only the owned untracked QA context while preparing the agent', async () => {
  const { repoPath } = await repository();
  const provider = new GitBranchProvider(repoPath);
  const owned = '.afk/backlog-context-owned.md';
  const plugin = '.afk/plugin-context.md';
  const git = simpleGit(repoPath);
  const verified = (await git.revparse(['HEAD'])).trim();
  await mkdir(join(repoPath, '.afk'));
  await writeFile(join(repoPath, owned), 'acceptance criteria');
  await writeFile(join(repoPath, plugin), 'plugin context');
  await expect(provider.verificationRevision(repoPath, 'main', [owned, plugin])).resolves.toBe(verified);
  await expect(provider.verificationRevision(repoPath, 'main', [owned])).rejects.toThrow(/clean/);
  await expect(provider.verificationRevision(repoPath, 'main')).rejects.toThrow(/clean/);
  await writeFile(join(repoPath, 'unrelated'), 'other work');
  await expect(provider.verificationRevision(repoPath, 'main', [owned, plugin])).rejects.toThrow(/clean/);
  await rm(join(repoPath, 'unrelated'));
  await git.add(owned);
  await expect(provider.verificationRevision(repoPath, 'main', [owned, plugin])).rejects.toThrow(/clean/);
});

function item(): BacklogItem {
  return {
    id: '42',
    title: 'Remote-backed backlog',
    dependsOn: [],
    state: 'in_progress',
    executionMode: 'afk',
    tags: [],
    branchName: 'afk/backlog-42',
    providerRef: 'github:org/repo#42',
  };
}

describe('GitBranchProvider', () => {
  it('creates a backlog worktree from the latest remote backlog branch', async () => {
    const { repoPath, remotePath } = await repository();
    const publisherPath = await mkdtemp(join(tmpdir(), 'afk-git-provider-publisher-'));
    cleanupPaths.push(publisherPath);
    const publisher = simpleGit(publisherPath);
    await publisher.clone(remotePath, publisherPath);
    await publisher.addConfig('user.email', 'test@example.com');
    await publisher.addConfig('user.name', 'Test');
    await publisher.checkoutLocalBranch('afk/backlog-42', 'origin/main');
    await writeFile(join(publisherPath, 'child-result.txt'), 'merged child result\n');
    await publisher.add('child-result.txt');
    const { commit } = await publisher.commit('child result');
    await publisher.push('origin', 'afk/backlog-42');

    const provider = new GitBranchProvider(repoPath);
    const handle = await provider.createBranch(item(), 'main');
    const worktreeGit = simpleGit(handle.worktreePath);

    await expect(worktreeGit.revparse(['HEAD'])).resolves.toContain(commit);
    await expect(worktreeGit.raw(['show', 'HEAD:child-result.txt'])).resolves.toContain('merged child result');
  });

  it('reuses an existing local backlog branch after a prior interrupted run', async () => {
    const { repoPath } = await repository();
    const git = simpleGit(repoPath);
    await git.checkoutLocalBranch('afk/backlog-42', 'main');
    await writeFile(join(repoPath, 'interrupted-work.txt'), 'preserve this work\n');
    await git.add('interrupted-work.txt');
    await git.commit('interrupted work');
    await git.checkout('main');

    const provider = new GitBranchProvider(repoPath);
    const handle = await provider.createBranch(item(), 'main');
    const worktreeGit = simpleGit(handle.worktreePath);

    expect(handle.branchName).toBe('afk/backlog-42');
    await expect(worktreeGit.raw(['show', 'HEAD:interrupted-work.txt'])).resolves.toContain('preserve this work');
  });

  it('integrates remote child results that arrive before the parent branch is pushed', async () => {
    const { repoPath, remotePath } = await repository();
    const publisherPath = await mkdtemp(join(tmpdir(), 'afk-git-provider-publisher-'));
    cleanupPaths.push(publisherPath);
    const publisher = simpleGit(publisherPath);
    await publisher.clone(remotePath, publisherPath);
    await publisher.addConfig('user.email', 'test@example.com');
    await publisher.addConfig('user.name', 'Test');
    await publisher.checkoutLocalBranch('afk/backlog-42', 'origin/main');
    await writeFile(join(publisherPath, 'first-child.txt'), 'first child\n');
    await publisher.add('first-child.txt');
    await publisher.commit('first child');
    await publisher.push('origin', 'afk/backlog-42');

    const provider = new GitBranchProvider(repoPath);
    const handle = await provider.createBranch(item(), 'main');
    const worktreeGit = simpleGit(handle.worktreePath);
    await worktreeGit.addConfig('user.email', 'test@example.com');
    await worktreeGit.addConfig('user.name', 'Test');
    await writeFile(join(handle.worktreePath, 'parent-work.txt'), 'parent work\n');
    await worktreeGit.add('parent-work.txt');
    await worktreeGit.commit('parent work');

    await writeFile(join(publisherPath, 'second-child.txt'), 'second child\n');
    await publisher.add('second-child.txt');
    await publisher.commit('second child');
    await publisher.push('origin', 'afk/backlog-42');

    const preparedHead = await provider.preparePush(handle.branchName, handle.worktreePath);
    expect(preparedHead).toBe((await worktreeGit.revparse(['HEAD'])).trim());
    expect(preparedHead).not.toBe((await publisher.revparse(['HEAD'])).trim());
    await provider.push(handle.branchName, handle.worktreePath);
    const remote = simpleGit(remotePath);

    expect((await remote.revparse(['afk/backlog-42'])).trim()).toBe(preparedHead);
    await expect(remote.raw(['show', 'afk/backlog-42:parent-work.txt'])).resolves.toContain('parent work');
    await expect(remote.raw(['show', 'afk/backlog-42:second-child.txt'])).resolves.toContain('second child');
  });

  it('publishes new branches and later local commits without changing the prepared revision', async () => {
    const { repoPath, remotePath } = await repository();
    const provider = new GitBranchProvider(repoPath);
    const handle = await provider.createBranch(item(), 'main');
    const remote = simpleGit(remotePath);
    const worktreeGit = simpleGit(handle.worktreePath);

    const initialHead = await provider.preparePush(handle.branchName, handle.worktreePath);
    await expect(remote.revparse([handle.branchName])).rejects.toThrow();
    await provider.push(handle.branchName, handle.worktreePath);
    expect((await remote.revparse([handle.branchName])).trim()).toBe(initialHead);

    await writeFile(join(handle.worktreePath, 'parent-work.txt'), 'parent work\n');
    const { sha } = await provider.commit(handle.worktreePath, 'parent work');
    expect(await provider.preparePush(handle.branchName, handle.worktreePath)).toBe(sha);
    await provider.push(handle.branchName, handle.worktreePath);
    await provider.push(handle.branchName, handle.worktreePath);
    expect((await worktreeGit.revparse(['HEAD'])).trim()).toBe(sha);
    expect((await remote.revparse([handle.branchName])).trim()).toBe(sha);
  });

  it('fast-forwards remote changes explicitly before verification', async () => {
    const { repoPath, remotePath } = await repository();
    const provider = new GitBranchProvider(repoPath);
    const handle = await provider.createBranch(item(), 'main');
    await provider.push(handle.branchName, handle.worktreePath);
    const publisherPath = await mkdtemp(join(tmpdir(), 'afk-git-provider-publisher-'));
    cleanupPaths.push(publisherPath);
    const publisher = simpleGit(publisherPath);
    await publisher.clone(remotePath, publisherPath);
    await publisher.checkout(handle.branchName);
    await publisher.addConfig('user.email', 'test@example.com');
    await publisher.addConfig('user.name', 'Test');
    await writeFile(join(publisherPath, 'child-work.txt'), 'child work\n');
    await publisher.add('child-work.txt');
    await publisher.commit('child work');
    await publisher.push('origin', handle.branchName);
    const remoteHead = (await publisher.revparse(['HEAD'])).trim();

    expect(await provider.preparePush(handle.branchName, handle.worktreePath)).toBe(remoteHead);
    await expect(readFile(join(handle.worktreePath, 'child-work.txt'), 'utf8')).resolves.toBe('child work\n');
    await provider.push(handle.branchName, handle.worktreePath);
    expect((await simpleGit(remotePath).revparse([handle.branchName])).trim()).toBe(remoteHead);
  });

  it.each(['ahead', 'diverged'] as const)('rejects a remote that is %s after verification without changing the verified revision', async state => {
    const { repoPath, remotePath } = await repository();
    const provider = new GitBranchProvider(repoPath);
    const handle = await provider.createBranch(item(), 'main');
    await provider.push(handle.branchName, handle.worktreePath);
    const publisherPath = await mkdtemp(join(tmpdir(), 'afk-git-provider-publisher-'));
    cleanupPaths.push(publisherPath);
    const publisher = simpleGit(publisherPath);
    await publisher.clone(remotePath, publisherPath);
    await publisher.checkout(handle.branchName);
    await publisher.addConfig('user.email', 'test@example.com');
    await publisher.addConfig('user.name', 'Test');
    if (state === 'diverged') {
      await writeFile(join(handle.worktreePath, 'parent-work.txt'), 'parent work\n');
      await provider.commit(handle.worktreePath, 'parent work');
    }
    const verifiedHead = await provider.preparePush(handle.branchName, handle.worktreePath);

    await writeFile(join(publisherPath, 'unverified-work.txt'), 'unverified work\n');
    await publisher.add('unverified-work.txt');
    await publisher.commit('remote advances after verification');
    await publisher.push('origin', handle.branchName);
    const remoteHead = (await publisher.revparse(['HEAD'])).trim();

    await expect(provider.push(handle.branchName, handle.worktreePath)).rejects.toThrow();
    expect((await simpleGit(handle.worktreePath).revparse(['HEAD'])).trim()).toBe(verifiedHead);
    const remote = simpleGit(remotePath);
    expect((await remote.revparse([handle.branchName])).trim()).toBe(remoteHead);
    await expect(remote.raw(['show', `${handle.branchName}:parent-work.txt`])).rejects.toThrow();
    await expect(readFile(join(handle.worktreePath, 'unverified-work.txt'), 'utf8')).rejects.toThrow();
  });

  it('creates QA worktrees from a remote-only parent branch', async () => {
    const { repoPath, remotePath } = await repository();
    const publisherPath = await mkdtemp(join(tmpdir(), 'afk-git-provider-publisher-'));
    cleanupPaths.push(publisherPath);
    const publisher = simpleGit(publisherPath);
    await publisher.clone(remotePath, publisherPath);
    await publisher.addConfig('user.email', 'test@example.com');
    await publisher.addConfig('user.name', 'Test');
    await publisher.checkoutLocalBranch('afk/backlog-42', 'origin/main');
    await writeFile(join(publisherPath, 'parent-result.txt'), 'parent baseline\n');
    await publisher.add('parent-result.txt');
    await publisher.commit('parent baseline');
    await publisher.push('origin', 'afk/backlog-42');

    const provider = new GitBranchProvider(repoPath);
    const child: BacklogItem = { ...item(), id: '43', branchName: 'afk/backlog-43' };
    const handle = await provider.createVerificationWorktree(child, 'afk/backlog-42');

    expect(handle.branchName).toBe('afk/backlog-43');
    await expect(simpleGit(handle.worktreePath).raw(['show', 'HEAD:parent-result.txt'])).resolves.toContain('parent baseline');
  });

  it('lets the next verification take over the worktree a failed attempt kept for evidence', async () => {
    const { repoPath } = await repository();
    const provider = new GitBranchProvider(repoPath);
    const child: BacklogItem = { ...item(), id: '43', branchName: 'afk/backlog-43' };

    const first = await provider.createVerificationWorktree(child, 'main');
    // The attempt failed: the worktree stays for the evidence it holds.
    await provider.cleanup(first.worktreePath, { preserve: true });
    await writeFile(join(first.worktreePath, 'evidence.txt'), 'why it failed\n');

    // The claim belongs to the attempt, so the next attempt of the same item
    // takes the worktree over instead of refusing to prepare it.
    const second = await provider.createVerificationWorktree(child, 'main');

    expect(second.worktreePath).toBe(first.worktreePath);
    expect(second.branchName).toBe('afk/backlog-43');
    await expect(simpleGit(second.worktreePath).revparse(['--abbrev-ref', 'HEAD']))
      .resolves.toContain('afk/backlog-43');
  });

  it('refuses to take the shared branch out of a manually created worktree', async () => {
    const { repoPath } = await repository();
    const provider = new GitBranchProvider(repoPath);
    const backlog = item();
    const manual = join(repoPath, 'manual');
    await simpleGit(repoPath).raw(['worktree', 'add', '-b', backlog.branchName, manual, 'main']);
    await writeFile(join(manual, 'unfinished.txt'), 'local changes');

    await expect(provider.createVerificationWorktree(backlog, 'main')).rejects.toThrow(manual);
    expect((await simpleGit(manual).revparse(['--abbrev-ref', 'HEAD'])).trim()).toBe(backlog.branchName);
    await expect(readFile(join(manual, 'unfinished.txt'), 'utf8')).resolves.toBe('local changes');
  });

  it('keeps a preserved worktree usable as the evidence it was kept for', async () => {
    const { repoPath } = await repository();
    const provider = new GitBranchProvider(repoPath);
    const child: BacklogItem = { ...item(), id: '43', branchName: 'afk/backlog-43' };

    const handle = await provider.createVerificationWorktree(child, 'main');
    await provider.cleanup(handle.worktreePath, { preserve: true });

    await expect(readFile(join(handle.worktreePath, 'README.md'), 'utf8')).resolves.toContain('base');
  });

  it('keeps AFK\'s own worktree directory out of the commit', async () => {
    const { repoPath } = await repository();
    const provider = new GitBranchProvider(repoPath);
    // AFK keeps its worktrees inside the checkout. The agent stages whatever
    // it finds, and Git stages a nested worktree as a submodule pointer — a
    // change request that carries a submodule nobody can clone.
    await simpleGit(repoPath).raw(['worktree', 'add', '-b', 'feature/scratch', join(repoPath, '.worktrees', 'scratch'), 'main']);
    await writeFile(join(repoPath, 'result.txt'), 'the work\n');
    await simpleGit(repoPath).raw(['add', '-A']);

    const { sha } = await provider.commit(repoPath, 'agent: staged everything');

    expect(sha).not.toBe('');
    const files = (await simpleGit(repoPath).raw(['show', '--name-only', '--format='])).split('\n').filter(Boolean);
    expect(files).toContain('result.txt');
    expect(files.some(file => file.startsWith('.worktrees'))).toBe(false);
  });

  it('publishes the work when the checkout ignores its own worktree directory', async () => {
    const { repoPath } = await repository();
    const provider = new GitBranchProvider(repoPath);
    // ADR-0030 keeps AFK's worktrees out of the repository's view by writing
    // them into the checkout's local ignore file. Git refuses to add a path
    // that is ignored, so naming that path in the add's pathspec fails the
    // whole commit — and the item publishes nothing at all.
    await simpleGit(repoPath).raw(['worktree', 'add', '-b', 'feature/scratch', join(repoPath, '.worktrees', 'scratch'), 'main']);
    const excludePath = (await simpleGit(repoPath).raw(['rev-parse', '--git-path', 'info/exclude'])).trim();
    await writeFile(isAbsolute(excludePath) ? excludePath : join(repoPath, excludePath), '# AFK\'s own worktrees\n.worktrees/\n');
    await writeFile(join(repoPath, 'result.txt'), 'the work\n');

    const { sha } = await provider.commit(repoPath, 'agent: staged everything');

    expect(sha).not.toBe('');
    const files = (await simpleGit(repoPath).raw(['show', '--name-only', '--format='])).split('\n').filter(Boolean);
    expect(files).toContain('result.txt');
    expect(files.some(file => file.startsWith('.worktrees'))).toBe(false);
  });

  it('drops a worktree directory that an earlier attempt already tracked', async () => {
    const { repoPath } = await repository();
    const provider = new GitBranchProvider(repoPath);
    await simpleGit(repoPath).raw(['worktree', 'add', '-b', 'feature/scratch', join(repoPath, '.worktrees', 'scratch'), 'main']);
    await simpleGit(repoPath).raw(['add', '-A']);
    await simpleGit(repoPath).commit('agent: staged everything');
    expect((await simpleGit(repoPath).raw(['ls-files', '.worktrees'])).trim()).not.toBe('');

    await provider.commit(repoPath, 'agent: staged everything again');

    expect((await simpleGit(repoPath).raw(['ls-files', '.worktrees'])).trim()).toBe('');
  });

  it('shares repository dependencies with QA worktrees', async () => {
    const { repoPath } = await repository();
    await writeFile(join(repoPath, '.git/info/exclude'), 'node_modules/\nkeep-local\n');
    await mkdir(join(repoPath, 'node_modules'), { recursive: true });
    await writeFile(join(repoPath, 'node_modules', 'marker.txt'), 'shared\n');
    await mkdir(join(repoPath, 'node_modules', '.pnpm'), { recursive: true });

    const provider = new GitBranchProvider(repoPath);
    const handle = await provider.createVerificationWorktree(item(), 'main');

    // pnpm refuses a task run state directory that is a symlink, so the
    // worktree keeps a real node_modules whose entries point at the checkout.
    await expect(lstat(join(handle.worktreePath, 'node_modules'))).resolves.toSatisfy(stat => stat.isDirectory());
    await expect(lstat(join(handle.worktreePath, 'node_modules', 'marker.txt'))).resolves.toSatisfy(stat => stat.isSymbolicLink());
    await expect(lstat(join(handle.worktreePath, 'node_modules', '.pnpm'))).resolves.toSatisfy(stat => stat.isSymbolicLink());
    await expect(readFile(join(handle.worktreePath, 'node_modules', 'marker.txt'), 'utf8')).resolves.toBe('shared\n');
    await writeFile(join(handle.worktreePath, 'fixture.txt'), 'fixture\n');
    await provider.commit(handle.worktreePath, 'verify fixture');
    await expect(simpleGit(handle.worktreePath).raw(['ls-tree', '--name-only', 'HEAD']))
      .resolves.toBe('README.md\nfixture.txt\n');
    await expect(readFile(join(repoPath, '.git/info/exclude'), 'utf8')).resolves.toContain('keep-local\n');
  });

  it('keeps pnpm task run state out of the shared dependency directory', async () => {
    const { repoPath } = await repository();
    await mkdir(join(repoPath, 'node_modules', '.pnpm-task-run-state-v1'), { recursive: true });
    await writeFile(join(repoPath, 'node_modules', '.pnpm-workspace-state-v1.json'), '{"main":true}\n');
    await writeFile(join(repoPath, 'node_modules', 'marker.txt'), 'shared\n');

    const provider = new GitBranchProvider(repoPath);
    const handle = await provider.createVerificationWorktree(item(), 'main');
    const target = join(handle.worktreePath, 'node_modules');

    await expect(lstat(target)).resolves.toSatisfy(stat => stat.isDirectory());
    await expect(lstat(join(target, '.pnpm-task-run-state-v1'))).rejects.toThrow();
    await expect(lstat(join(target, '.pnpm-workspace-state-v1.json'))).rejects.toThrow();
    await expect(readFile(join(target, 'marker.txt'), 'utf8')).resolves.toBe('shared\n');
  });

  it('returns the full local commit SHA and leaves an unchanged repository without a new commit', async () => {
    const { repoPath } = await repository();
    const git = simpleGit(repoPath);
    const provider = new GitBranchProvider(repoPath);
    const base = (await git.revparse(['HEAD'])).trim();
    expect((await provider.commit(repoPath, 'no changes')).sha).toBe('');
    expect((await git.revparse(['HEAD'])).trim()).toBe(base);
    await writeFile(join(repoPath, 'result.txt'), 'result\n');
    const { sha } = await provider.commit(repoPath, 'QA result');
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(sha).toBe((await git.revparse(['HEAD'])).trim());
    expect(sha).not.toBe(base);
  });

  it('keeps the runtime artifacts out of the commit', async () => {
    const { repoPath } = await repository();
    const git = simpleGit(repoPath);
    await writeFile(join(repoPath, 'result.txt'), 'result\n');
    await writeFile(join(repoPath, '.afk-signal.json'), '{"type":"goal_complete"}\n');
    await mkdir(join(repoPath, '.afk'), { recursive: true });
    await writeFile(join(repoPath, '.afk', 'artifacts.txt'), '/tmp/evidence.log\n');

    await new GitBranchProvider(repoPath).commit(repoPath, 'implementation');

    const files = (await git.raw(['show', '--name-only', '--format='])).split('\n').filter(Boolean);
    expect(files).toEqual(['result.txt']);
  });

  it('commits a pending merge even when the merged trees are identical', async () => {
    const { repoPath } = await repository();
    const git = simpleGit(repoPath);
    await git.checkoutLocalBranch('empty-change');
    await git.raw(['commit', '--allow-empty', '-m', 'branch marker']);
    await git.checkout('main');
    await git.merge(['empty-change', '--no-ff', '--no-commit']);
    expect((await git.status()).isClean()).toBe(true);
    const { sha } = await new GitBranchProvider(repoPath).commit(repoPath, 'QA merge');
    expect(sha).toBe((await git.revparse(['HEAD'])).trim());
    expect((await git.raw(['rev-list', '--parents', '-n', '1', 'HEAD'])).trim().split(' ')).toHaveLength(3);
  });

  it('leaves a binary leftover out of the commit and reports it', async () => {
    const { repoPath } = await repository();
    const git = simpleGit(repoPath);
    await writeFile(join(repoPath, 'result.txt'), 'result\n');
    await writeFile(join(repoPath, 'notes.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

    const commit = await new GitBranchProvider(repoPath).commit(repoPath, 'implementation');

    expect(commit.skippedBinaryFiles).toEqual(['notes.bin']);
    const files = (await git.raw(['show', '--name-only', '--format='])).split('\n').filter(Boolean);
    expect(files).toEqual(['result.txt']);
    // The working tree keeps the change: nothing is lost, it just does not
    // travel into the change request.
    expect((await git.raw(['status', '--porcelain']))).toContain('notes.bin');
  });

  it('reports the files that conflict when the feature branch meets the baseline', async () => {
    const { repoPath } = await repository();
    const git = simpleGit(repoPath);
    await writeFile(join(repoPath, 'shared.txt'), 'base\n');
    await git.add('shared.txt');
    await git.commit('shared');
    await git.raw(['branch', '-M', 'main']);
    await git.push('origin', 'main');

    await git.checkoutLocalBranch('afk/backlog-42');
    await writeFile(join(repoPath, 'shared.txt'), 'feature\n');
    await git.add('shared.txt');
    await git.commit('feature change');
    await git.push('origin', 'afk/backlog-42');

    await git.checkout('main');
    await writeFile(join(repoPath, 'shared.txt'), 'baseline moved on\n');
    await git.add('shared.txt');
    await git.commit('baseline change');
    await git.push('origin', 'main');

    const provider = new GitBranchProvider(repoPath);
    const merge = await provider.mergeFeatureIntoBaseline(repoPath, 'main', 'afk/backlog-42');

    expect(merge.merged).toBe(false);
    expect(merge.conflicts).toEqual(['shared.txt']);
    // The merge stays in progress so the caller can resolve it in place.
    expect(await provider.listUnresolvedConflicts(repoPath)).toEqual(['shared.txt']);
  });

  it.each(['clean', 'ignored file', 'later commit', 'hook change'] as const)(
    'restores only the unchanged automatic QA merge (%s)', async (scenario) => {
    const { repoPath } = await repository();
    const git = simpleGit(repoPath);
    await git.checkoutLocalBranch('afk/backlog-42');
    await writeFile(join(repoPath, 'feature.txt'), 'feature\n');
    await git.add('feature.txt');
    await git.commit('feature change');
    await git.push('origin', 'afk/backlog-42');

    await git.checkout('main');
    await writeFile(join(repoPath, 'baseline.txt'), 'baseline\n');
    await git.add('baseline.txt');
    await git.commit('baseline change');
    await git.push('origin', 'main');

    const provider = new GitBranchProvider(repoPath);
    const prepared = join(repoPath, '.git', 'qa-prepared');
    const hook = join(repoPath, '.git', 'hooks', 'pre-commit');
    await writeFile(hook, '#!/bin/sh\ntest -f .git/qa-prepared\n', { mode: 0o755 });
    const merge = await provider.mergeFeatureIntoBaseline(repoPath, 'main', 'afk/backlog-42', async () => {
      expect(await readFile(join(repoPath, 'feature.txt'), 'utf8')).toBe('feature\n');
      await writeFile(prepared, 'prepared in the merged tree');
      if (scenario === 'hook change') {
        await writeFile(join(repoPath, 'hook-output.txt'), 'keep hook output\n');
        await git.add('hook-output.txt');
      }
    });

    expect(merge).toMatchObject({ merged: true, conflicts: [], inputs: {
      baseline: (await git.revparse(['HEAD^1'])).trim(),
      feature: (await git.revparse(['HEAD^2'])).trim(),
      tree: (await git.revparse(['HEAD^{tree}'])).trim(),
    } });
    expect((await git.status()).isClean()).toBe(true);
    expect((await git.revparse(['HEAD^2'])).trim()).toBe((await git.revparse(['origin/afk/backlog-42'])).trim());
    expect(await provider.listUnresolvedConflicts(repoPath)).toEqual([]);

    const original = (await git.revparse(['HEAD^1'])).trim();
    const verified = (await git.revparse(['HEAD'])).trim();
    if (scenario === 'hook change') {
      expect(merge.restorePreparedCheckout).toBeUndefined();
      expect(await git.raw(['show', 'HEAD:hook-output.txt'])).toBe('keep hook output\n');
      return;
    }
    expect(merge.restorePreparedCheckout).toBeTypeOf('function');
    if (scenario === 'ignored file') {
      await writeFile(join(repoPath, '.git', 'info', 'exclude'), 'ignored.txt\n');
      await writeFile(join(repoPath, 'ignored.txt'), 'preserve\n');
    } else if (scenario === 'later commit') {
      await git.raw(['commit', '--allow-empty', '-m', 'new work']);
    }
    const current = (await git.revparse(['HEAD'])).trim();
    await merge.restorePreparedCheckout!({ branch: 'main', commit: original }, verified);
    expect((await git.revparse(['HEAD'])).trim()).toBe(scenario === 'clean' ? original : current);
    if (scenario === 'ignored file') expect(await readFile(join(repoPath, 'ignored.txt'), 'utf8')).toBe('preserve\n');
  });
});
