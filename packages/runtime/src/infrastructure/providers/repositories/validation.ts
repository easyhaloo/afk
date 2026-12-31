import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import type {
  ProviderOperationOptions,
  RepositoryPrepareRequest,
  RepositoryProvider,
  RepositoryRef,
  RepositorySnapshot,
  RepositoryWorkspace,
  RepositoryWorkspaceLease,
} from '../../../plugin-sdk/capabilities.js';
import {
  checkAbort,
  type CommandExecutor,
  type CommandRequest,
  type CommandResult,
} from '../dependencies.js';

export const SNAPSHOT_ONLY: RepositoryProvider['capabilities'] = Object.freeze({
  read: true,
  clone: false,
  push: false,
});

export const nativeWorkspaceLeases = new WeakSet<object>();

export function isNativeRepositoryWorkspaceLease(value: unknown): value is RepositoryWorkspaceLease {
  return typeof value === 'object' && value !== null && nativeWorkspaceLeases.has(value);
}

export interface LocalRepositoryConfig {
  readonly name: string;
  /** Absolute path to the local checkout. */
  readonly path: string;
  readonly remoteUrl?: string;
  readonly baseBranch?: string;
  readonly leaseKey?: string;
}

export class RepositoryPreparationCleanupError extends AggregateError {
  readonly allocation: Readonly<Pick<RepositoryWorkspace, 'id' | 'repository' | 'runId'> & { path: string }>;

  constructor(allocation: RepositoryPreparationCleanupError['allocation'], failure: unknown, cleanupError: unknown) {
    super([failure, cleanupError], `repository preparation and cleanup failed; allocation requires recovery: ${allocation.path}`, { cause: failure });
    this.name = 'RepositoryPreparationCleanupError';
    this.allocation = Object.freeze({ id: allocation.id, repository: Object.freeze({ ...allocation.repository }),
      runId: allocation.runId, path: allocation.path });
    Object.defineProperty(this, 'allocation', { writable: false, configurable: false });
  }
}

export function recoveryConfiguration(config: LocalRepositoryConfig): string {
  return createHash('sha256').update(JSON.stringify([config.remoteUrl, config.baseBranch, config.leaseKey])).digest('hex');
}

export async function runRepositoryCommand(executor: CommandExecutor, request: CommandRequest, failureMessage?: string): Promise<CommandResult> {
  checkAbort(request);
  const controller = request.deadlineAt === undefined ? undefined : new AbortController();
  const abort = () => controller?.abort(request.signal?.reason);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expire = () => {
    if (controller?.signal.aborted) return;
    const remaining = request.deadlineAt! - Date.now();
    if (remaining > 0) timer = setTimeout(expire, Math.min(2_147_483_647, remaining));
    else controller?.abort(new Error('Repository command deadline exceeded'));
  };
  if (controller) {
    request.signal?.addEventListener('abort', abort, { once: true });
    if (request.signal?.aborted) abort();
    expire();
  }
  const command = { ...request, signal: controller?.signal ?? request.signal };
  try {
    checkAbort(command);
    const result = await executor(command);
    checkAbort(command);
    return result;
  } catch (error) {
    checkAbort(command);
    if (failureMessage) throw new Error(failureMessage);
    throw error;
  } finally {
    clearTimeout(timer);
    if (controller) request.signal?.removeEventListener('abort', abort);
  }
}

/** Validate the common snapshot shape shared by the remote providers. */
export function validateSnapshot(payload: unknown): RepositorySnapshot {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('repository snapshot response is not an object');
  }
  const record = payload as { commit?: unknown; branch?: unknown; dirty?: unknown };
  const commit = record.commit;
  const branch = record.branch;
  const dirty = record.dirty;
  if (typeof commit !== 'string' || commit.trim().length === 0) {
    throw new Error('repository snapshot is missing a commit');
  }
  if (typeof branch !== 'string' || branch.trim().length === 0) {
    throw new Error('repository snapshot is missing a branch');
  }
  if (typeof dirty !== 'boolean') {
    throw new Error('repository snapshot is missing a dirty flag');
  }
  return { commit: commit.trim(), branch: branch.trim(), dirty };
}

export function assertCurrentWorkspace(repository: RepositoryRef): void {
  if (!repository.url.trim()) throw new Error('repository identifier is required');
  if (repository.ref !== undefined) throw new Error('snapshot of a specific ref is not supported by this workspace provider');
}

export function workspaceIdentity(path: string): string {
  if (realpathSync(path) !== path) throw new Error('repository workspace path changed');
  const directory = lstatSync(path);
  const marker = lstatSync(join(path, '.git'));
  if (!directory.isDirectory() || directory.isSymbolicLink() || !marker.isFile() || marker.isSymbolicLink() || marker.size > 16 * 1024) throw new Error('repository workspace identity changed');
  return JSON.stringify([directory.dev, directory.ino, marker.dev, marker.ino, readFileSync(join(path, '.git'), 'utf8')]);
}

export function missingPath(error: NodeJS.ErrnoException): false {
  if (error.code !== 'ENOENT') throw error;
  return false;
}

export function nativeWorkspaceReader(path: string, options?: ProviderOperationOptions) {
  const deadlineAt = Math.min(options?.deadlineAt ?? Infinity, Date.now() + 5000);
  return (args: string[]) => {
    checkAbort(options);
    const timeout = deadlineAt - Date.now();
    if (timeout < 1) throw new Error('repository snapshot deadline exceeded');
    const output = execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd: path, encoding: 'utf8', timeout, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
    });
    checkAbort(options);
    if (Date.now() >= deadlineAt) throw new Error('repository snapshot deadline exceeded');
    return output;
  };
}

export function nativeWorkspaceSnapshot(path: string, options?: ProviderOperationOptions): RepositorySnapshot {
  const read = nativeWorkspaceReader(path, options);
  if (realpathSync(read(['rev-parse', '--show-toplevel']).trim()) !== path) throw new Error('repository workspace root changed');
  return { commit: read(['rev-parse', 'HEAD']).trim(), branch: read(['rev-parse', '--abbrev-ref', 'HEAD']).trim(),
    dirty: read(['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none']).length > 0 };
}

export type LifecycleResponse = {
  readonly dirty?: unknown;
  readonly id?: unknown;
  readonly repository?: unknown;
  readonly runId?: unknown;
  readonly path?: unknown;
  readonly snapshot?: unknown;
  readonly commit?: unknown;
  readonly branch?: unknown;
  readonly url?: unknown;
  readonly ref?: unknown;
  readonly removed?: unknown;
};

export function record(payload: unknown): LifecycleResponse {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('invalid repository lifecycle response');
  return payload as LifecycleResponse;
}

export function validateIdentifier(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value) || value.includes('..')) throw new Error('invalid repository lifecycle identifier');
}

export function validateBranch(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,255}$/.test(value)
    || value.includes('..') || value.includes('//') || value.endsWith('/') || value.endsWith('.') || value.split('/').some(segment => segment.endsWith('.lock'))) {
    throw new Error('invalid repository lifecycle ref');
  }
}

export function validateRemoteUrl(value: unknown): asserts value is string {
  let url: URL;
  try { url = new URL(typeof value === 'string' ? value : ''); } catch { throw new Error('invalid repository lifecycle URL'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('invalid repository lifecycle URL');
}

export function validateLifecycleSnapshot(payload: unknown): RepositorySnapshot {
  const snapshot = validateSnapshot(payload);
  if (!/^[a-fA-F0-9]{7,64}$/.test(snapshot.commit)) throw new Error('invalid repository lifecycle commit');
  validateBranch(snapshot.branch);
  return snapshot;
}

export function validateWorkspace(payload: unknown, expected: RepositoryPrepareRequest, localPaths: boolean): RepositoryWorkspace {
  const value = record(payload);
  validateIdentifier(value.id);
  const repository = record(value.repository);
  if (value.runId !== expected.runId || repository.url !== expected.repository.url || repository.ref !== expected.repository.ref) {
    throw new Error('repository workspace response does not match request');
  }
  if (value.path !== undefined && (!localPaths || typeof value.path !== 'string' || !isAbsolute(value.path) || value.path.includes('\0'))) throw new Error('invalid repository workspace path');
  const snapshot = validateLifecycleSnapshot(value.snapshot);
  if (snapshot.dirty) throw new Error('prepared repository workspace is dirty');
  return Object.freeze({ id: value.id, repository: Object.freeze({ ...expected.repository }), runId: expected.runId,
    snapshot: Object.freeze(snapshot), ...(typeof value.path === 'string' ? { path: value.path } : {}) });
}
