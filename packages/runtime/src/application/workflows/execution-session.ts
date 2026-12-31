import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { hostname } from 'node:os';
import { constants } from 'node:fs';
import { lstat, open, readFile, rename, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { workspaceDataDirectory } from '../../infrastructure/workspace.js';
import type { ResolvedExecutionManifest } from './execution-manifest.js';

export type LockHandle = FileHandle;
export type ProcessStatus = 'alive' | 'dead' | 'unknown';

export interface LockIdentity {
  pid: number;
  host: string;
  processStart: string;
}

export interface LockProbe {
  identity(): Promise<LockIdentity | undefined>;
  status(pid: number): Promise<ProcessStatus>;
  start?(pid: number): Promise<string | undefined>;
}

interface LockOwner extends LockIdentity {
  version: 1;
  workItemId: string;
  executionId: string;
  nonce: string;
}

const execFileAsync = promisify(execFile);
export const executionIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const defaultLockProbe: LockProbe = {
  async start(pid) {
    try {
      const { stdout } = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)]);
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  },
  async identity() {
    const processStart = await this.start!(process.pid);
    return processStart ? { pid: process.pid, host: hostname(), processStart } : undefined;
  },
  async status(pid) {
    try {
      process.kill(pid, 0);
      return 'alive';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'dead';
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return 'alive';
      return 'unknown';
    }
  },
};

function validIdentity(value: unknown): value is LockIdentity {
  if (!value || typeof value !== 'object') return false;
  const identity = value as Partial<LockIdentity>;
  return Number.isSafeInteger(identity.pid) && identity.pid! > 0
    && typeof identity.host === 'string' && identity.host.length > 0 && identity.host.length <= 255
    && typeof identity.processStart === 'string' && identity.processStart.trim() === identity.processStart
    && identity.processStart.length > 0 && identity.processStart.length <= 128;
}

function parseLockOwner(raw: string, workItemId: string, host: string): LockOwner {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`cannot verify lock owner identity for ${workItemId}`);
  }
  if (!validIdentity(value)) throw new Error(`cannot verify lock owner identity for ${workItemId}`);
  const owner = value as LockOwner;
  if (Object.keys(owner).sort().join(',') !== 'executionId,host,nonce,pid,processStart,version,workItemId'
    || owner.version !== 1 || owner.host !== host || owner.workItemId !== workItemId
    || !executionIdPattern.test(owner.executionId) || !uuidPattern.test(owner.nonce)) {
    throw new Error(`cannot verify lock owner identity for ${workItemId}`);
  }
  return owner;
}

export async function releaseLock(lock: LockHandle, lockPath: string): Promise<void> {
  try {
    const [owned, current] = await Promise.all([lock.stat(), lstat(lockPath)]);
    if (owned.dev === current.dev && owned.ino === current.ino) await unlink(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  } finally {
    await lock.close();
  }
}

async function recoverDeadLock(lockPath: string, workItemId: string, identity: LockIdentity, probe: LockProbe): Promise<void> {
  const guardPath = `${lockPath}.recovery`;
  let guard: FileHandle;
  try {
    guard = await open(guardPath, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`active attempt recovery already exists for ${workItemId}`);
    throw error;
  }
  try {
    const before = await lstat(lockPath);
    if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > 1024) {
      throw new Error(`cannot verify lock owner identity for ${workItemId}`);
    }
    const owner = parseLockOwner(await readFile(lockPath, 'utf8'), workItemId, identity.host);
    const status = await probe.status(owner.pid);
    if (status === 'alive') {
      const currentStart = await probe.start?.(owner.pid);
      if (!currentStart || currentStart === owner.processStart) throw new Error(`active attempt already exists for ${workItemId}`);
    } else if (status !== 'dead') throw new Error(`cannot verify lock owner identity for ${workItemId}`);
    const after = await lstat(lockPath);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size) {
      throw new Error(`cannot verify lock owner identity for ${workItemId}`);
    }
    await rename(lockPath, `${lockPath}.stale-${randomUUID()}`);
  } finally {
    await guard.close();
    await unlink(guardPath);
  }
}

export async function acquireLock(lockPath: string, workItemId: string, executionId: string, probe: LockProbe): Promise<LockHandle> {
  const identity = await probe.identity();
  if (!validIdentity(identity)) throw new Error(`cannot verify current process identity for ${workItemId}`);
  let lock: LockHandle;
  try {
    lock = await open(lockPath, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    await recoverDeadLock(lockPath, workItemId, identity, probe);
    try {
      lock = await open(lockPath, 'wx');
    } catch (retryError) {
      if ((retryError as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`active attempt already exists for ${workItemId}`);
      throw retryError;
    }
  }
  try {
    const owner: LockOwner = { version: 1, ...identity, workItemId, executionId, nonce: randomUUID() };
    await lock.writeFile(JSON.stringify(owner));
    await lock.sync();
    return lock;
  } catch (error) {
    await releaseLock(lock, lockPath);
    throw error;
  }
}

export async function openExecutionJournal(journalPath: string, workItemId: string, executionId: string): Promise<FileHandle> {
  try {
    return await open(journalPath, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  let journal: FileHandle | undefined;
  try {
    const before = await lstat(journalPath);
    const maxBytes = 64 * 1024;
    if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > maxBytes) {
      throw new Error('journal must be a nonempty regular file of at most 64 KiB with one link');
    }
    journal = await open(journalPath, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const unchanged = (stat: typeof before) => stat.isFile() && stat.nlink === 1
      && stat.dev === before.dev && stat.ino === before.ino && stat.size === before.size
      && stat.mtimeMs === before.mtimeMs && stat.ctimeMs === before.ctimeMs;
    if (!unchanged(await journal.stat())) throw new Error('journal changed while opening');
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await journal.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== before.size || !unchanged(await journal.stat()) || !unchanged(await lstat(journalPath))) {
      throw new Error('journal changed while reading');
    }
    const contents = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead));
    if (!contents.endsWith('\n')) throw new Error('partial journal record');
    let previous: string | undefined;
    for (const line of contents.slice(0, -1).split('\n')) {
      const entry = JSON.parse(line) as {
        executionId?: unknown; workItemId?: unknown; phase?: unknown; at?: unknown; reason?: unknown;
      } | null;
      if (!entry || Array.isArray(entry) || JSON.stringify(entry) !== line
        || entry.executionId !== executionId || entry.workItemId !== workItemId
        || typeof entry.at !== 'string' || new Date(entry.at).toISOString() !== entry.at
        || (entry.phase !== 'requested' && entry.phase !== 'failed')
        || Object.keys(entry).sort().join(',') !== (entry.phase === 'requested'
          ? 'at,executionId,phase,workItemId' : 'at,executionId,phase,reason,workItemId')
        || (entry.phase === 'failed' && (previous !== 'requested' || typeof entry.reason !== 'string'))) {
        throw new Error('journal is not an intact pre-implementation attempt with matching identity');
      }
      previous = entry.phase;
    }
    return journal;
  } catch (error) {
    await journal?.close();
    throw new Error(`cannot safely retry execution journal ${executionId}`, { cause: error });
  }
}

export async function journalPublication(
  manifest: ResolvedExecutionManifest,
  executionId: string,
  workItemId: string,
): Promise<{ requested: boolean; published?: { id: string; url: string } }> {
  let contents: string;
  try {
    contents = await readFile(join(workspaceDataDirectory(manifest.workspaceRoot), 'executions', `${executionId}.jsonl`), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { requested: false };
    throw error;
  }
  let publication: { id: string; url: string } | undefined;
  let requested = false;
  for (const line of contents.split('\n').filter(Boolean)) {
    const entry = JSON.parse(line) as { executionId: string; workItemId: string; phase: string; at: string; [key: string]: unknown };
    if (entry.phase === 'publication_requested') {
      if (entry.executionId !== executionId || entry.workItemId !== workItemId) throw new Error('publication journal identity mismatch');
      requested = true;
    }
    if (entry.phase !== 'published') continue;
    if (entry.executionId !== executionId || entry.workItemId !== workItemId
      || typeof entry.changeId !== 'string' || !entry.changeId
      || typeof entry.changeUrl !== 'string' || !entry.changeUrl.startsWith('https://')) {
      throw new Error('publication journal identity mismatch');
    }
    if (publication && (publication.id !== entry.changeId || publication.url !== entry.changeUrl)) {
      throw new Error('conflicting publication journal records');
    }
    publication = { id: entry.changeId, url: entry.changeUrl };
  }
  return { requested, ...(publication ? { published: publication } : {}) };
}
