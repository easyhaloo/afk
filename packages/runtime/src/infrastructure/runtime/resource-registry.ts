import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { openSqlite, requireNodeSqlite, type SqliteDatabase } from '../storage/sqlite.js';

export type AfkResourceKind = 'tmux' | 'container' | 'isolate-service';
export type AfkResourceOrigin = 'local-sandbox' | 'container-sandbox' | 'isolate';
export type AfkResourceStatus = 'active' | 'closed' | 'missing' | 'failed';

export interface AfkResourceMetadata {
  [key: string]: unknown;
}

export interface AfkResourceRecord {
  id: string;
  resourceKey: string;
  workspacePath: string;
  runId?: string;
  worktreePath: string;
  kind: AfkResourceKind;
  origin: AfkResourceOrigin;
  engine?: 'docker' | 'podman';
  name: string;
  externalId?: string;
  status: AfkResourceStatus;
  detail?: string;
  metadata: AfkResourceMetadata;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
}

export interface RegisterAfkResource {
  workspacePath: string;
  runId?: string;
  worktreePath: string;
  kind: AfkResourceKind;
  origin: AfkResourceOrigin;
  engine?: 'docker' | 'podman';
  name: string;
  externalId?: string;
  detail?: string;
  metadata?: AfkResourceMetadata;
}

export interface AfkResourceRegistryOptions {
  databasePath?: string;
}

type ResourceRow = {
  id: string;
  resource_key: string;
  workspace_path: string;
  run_id: string | null;
  worktree_path: string;
  kind: AfkResourceKind;
  origin: AfkResourceOrigin;
  engine: 'docker' | 'podman' | null;
  name: string;
  external_id: string | null;
  status: AfkResourceStatus;
  detail: string | null;
  metadata_json: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
};

/**
 * Durable local ownership registry for resources created by AFK.
 *
 * It intentionally stores only AFK-created resource identities. Consumers must
 * query this registry first and then inspect each recorded resource by exact
 * name/ID; they must never infer ownership from global docker or tmux listings.
 */
export class AfkResourceRegistry {
  readonly databasePath: string;
  private readonly db: SqliteDatabase;

  constructor(options: AfkResourceRegistryOptions = {}) {
    this.databasePath = resolve(options.databasePath ?? join(homedir(), '.afk', 'storage', 'afk.sqlite'));
    this.db = openSqlite({
      file: this.databasePath,
      durability: 'FULL',
      schemaKey: 'resources',
      schema: `
        CREATE TABLE IF NOT EXISTS afk_schema_migrations (
          version INTEGER PRIMARY KEY,
          applied_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS afk_resources (
          id TEXT PRIMARY KEY,
          resource_key TEXT NOT NULL UNIQUE,
          workspace_path TEXT NOT NULL,
          run_id TEXT,
          worktree_path TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('tmux', 'container', 'isolate-service')),
          origin TEXT NOT NULL CHECK(origin IN ('local-sandbox', 'container-sandbox', 'isolate')),
          engine TEXT CHECK(engine IN ('docker', 'podman')),
          name TEXT NOT NULL,
          external_id TEXT,
          status TEXT NOT NULL CHECK(status IN ('active', 'closed', 'missing', 'failed')),
          detail TEXT,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          closed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS afk_resources_workspace_active_idx
          ON afk_resources(workspace_path, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS afk_resources_run_idx
          ON afk_resources(run_id, updated_at DESC);
      `,
      initialize(database) {
        database.prepare('INSERT OR IGNORE INTO afk_schema_migrations(version, applied_at) VALUES (?, ?)').run(1, new Date().toISOString());
      },
    });
  }

  register(input: RegisterAfkResource): AfkResourceRecord {
    const workspacePath = resolve(input.workspacePath);
    const worktreePath = resolve(input.worktreePath);
    const resourceKey = resourceKeyFor({ ...input, workspacePath, worktreePath });
    const now = new Date().toISOString();
    const id = randomUUID();
    const metadata = JSON.stringify(input.metadata ?? {});
    this.db.prepare(`
      INSERT INTO afk_resources (
        id, resource_key, workspace_path, run_id, worktree_path, kind, origin,
        engine, name, external_id, status, detail, metadata_json, created_at, updated_at, closed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, NULL)
      ON CONFLICT(resource_key) DO UPDATE SET
        run_id = excluded.run_id,
        engine = excluded.engine,
        external_id = excluded.external_id,
        status = 'active',
        detail = excluded.detail,
        metadata_json = excluded.metadata_json,
        updated_at = excluded.updated_at,
        closed_at = NULL
    `).run(
      id,
      resourceKey,
      workspacePath,
      input.runId ?? null,
      worktreePath,
      input.kind,
      input.origin,
      input.engine ?? null,
      input.name,
      input.externalId ?? null,
      input.detail ?? null,
      metadata,
      now,
      now,
    );
    const record = this.getByKey(resourceKey);
    if (!record) throw new Error(`failed to persist AFK resource '${input.name}'`);
    return record;
  }

  listActive(workspacePath: string): AfkResourceRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM afk_resources
      WHERE workspace_path = ? AND status = 'active'
      ORDER BY updated_at DESC, name ASC
    `).all(resolve(workspacePath)) as ResourceRow[];
    return rows.map(rowToRecord);
  }

  listAllActive(): AfkResourceRecord[] {
    return (this.db.prepare("SELECT * FROM afk_resources WHERE status = 'active' ORDER BY updated_at DESC").all() as ResourceRow[]).map(rowToRecord);
  }

  listByRun(runId: string): AfkResourceRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM afk_resources
      WHERE run_id = ?
      ORDER BY updated_at DESC, name ASC
    `).all(runId) as ResourceRow[];
    return rows.map(rowToRecord);
  }

  markClosed(input: Pick<RegisterAfkResource, 'workspacePath' | 'worktreePath' | 'kind' | 'origin' | 'name'> & { status?: Extract<AfkResourceStatus, 'closed' | 'missing' | 'failed'>; detail?: string }): void {
    const resourceKey = resourceKeyFor({ ...input, workspacePath: resolve(input.workspacePath), worktreePath: resolve(input.worktreePath) });
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE afk_resources
      SET status = ?, detail = COALESCE(?, detail), updated_at = ?, closed_at = ?
      WHERE resource_key = ? AND status = 'active'
    `).run(input.status ?? 'closed', input.detail ?? null, now, now, resourceKey);
  }

  closeActiveForWorktree(workspacePath: string, worktreePath: string, origin: AfkResourceOrigin): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE afk_resources
      SET status = 'closed', updated_at = ?, closed_at = ?
      WHERE workspace_path = ? AND worktree_path = ? AND origin = ? AND status = 'active'
    `).run(now, now, resolve(workspacePath), resolve(worktreePath), origin);
  }

  private getByKey(resourceKey: string): AfkResourceRecord | undefined {
    const row = this.db.prepare('SELECT * FROM afk_resources WHERE resource_key = ?').get(resourceKey) as ResourceRow | undefined;
    return row ? rowToRecord(row) : undefined;
  }
}

let defaultRegistry: AfkResourceRegistry | undefined;

export interface ActiveRunResource {
  kind: 'tmux' | 'container';
  name: string;
  engine?: 'docker' | 'podman';
  externalId?: string;
  worktreePath?: string;
  metadataJson?: string;
}

/**
 * Open an existing resource registry database in read-only mode (without
 * creating or migrating schema) and return active local-sandbox tmux or
 * container-sandbox container resources owned by `runId`.
 */
export function listActiveRunResources(databasePath: string, runId: string): ActiveRunResource[] {
  if (!lstatSync(databasePath).isFile()) {
    throw new Error('Resource registry is not a regular file');
  }
  const { DatabaseSync } = requireNodeSqlite<{
    DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase;
  }>(createRequire(import.meta.url));
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const rows = db.prepare(`
      SELECT kind, name, engine, external_id, worktree_path, metadata_json FROM afk_resources
      WHERE run_id = ? AND status = 'active' AND (
        (kind = 'tmux' AND origin = 'local-sandbox') OR
        (kind = 'container' AND origin = 'container-sandbox')
      )
    `).all(runId) as Array<{
      kind: 'tmux' | 'container';
      name: string;
      engine: 'docker' | 'podman' | null;
      external_id: string | null;
      worktree_path: string | null;
      metadata_json: string | null;
    }>;
    return rows.map(row => ({
      kind: row.kind,
      name: row.name,
      ...(row.engine ? { engine: row.engine } : {}),
      ...(row.external_id ? { externalId: row.external_id } : {}),
      ...(row.worktree_path ? { worktreePath: row.worktree_path } : {}),
      ...(row.metadata_json ? { metadataJson: row.metadata_json } : {}),
    }));
  } finally {
    db.close();
  }
}

export function getAfkResourceRegistry(): AfkResourceRegistry {
  defaultRegistry ??= new AfkResourceRegistry();
  return defaultRegistry;
}

/** Map an AFK-managed `.worktrees/<name>` child back to its project workspace. */
export function workspaceRootForWorktree(worktreePath: string): string {
  const absolute = resolve(worktreePath);
  const marker = `${join('/', '.worktrees')}/`;
  const normalized = absolute.replaceAll('\\', '/');
  const index = normalized.indexOf(marker);
  return index >= 0 ? normalized.slice(0, index) : absolute;
}

function resourceKeyFor(input: Pick<RegisterAfkResource, 'workspacePath' | 'worktreePath' | 'kind' | 'origin' | 'name'>): string {
  return createHash('sha256')
    .update([input.workspacePath, input.worktreePath, input.kind, input.origin, input.name].join('\u0000'))
    .digest('hex');
}

function rowToRecord(row: ResourceRow): AfkResourceRecord {
  let metadata: AfkResourceMetadata = {};
  try {
    const parsed = JSON.parse(row.metadata_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed as AfkResourceMetadata;
  } catch {
    // Older/corrupt metadata must not make environment discovery fail.
  }
  return {
    id: row.id,
    resourceKey: row.resource_key,
    workspacePath: row.workspace_path,
    runId: row.run_id ?? undefined,
    worktreePath: row.worktree_path,
    kind: row.kind,
    origin: row.origin,
    engine: row.engine ?? undefined,
    name: row.name,
    externalId: row.external_id ?? undefined,
    status: row.status,
    detail: row.detail ?? undefined,
    metadata,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at ?? undefined,
  };
}
