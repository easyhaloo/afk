import type { SqliteDatabase, SqliteMigration } from './sqlite.js';

const INVENTORY_IDENTIFIERS = [
  'inventory_meta',
  'sync_scopes_v3',
  'repositories_v3',
  'sync_scopes_v4',
  'repositories_v4',
  'sync_scopes',
  'repositories',
  'work_items',
  'work_item_sources',
  'work_item_repositories',
  'work_item_dependencies',
  'work_item_tags',
  'work_item_steps',
  'work_item_run_receipts',
  'work_item_run_repositories',
  'sync_diagnostics',
  'legacy_imports',
  'work_item_search',
  'repository_search',
  'idx_repositories_catalog',
  'idx_items_recent',
  'idx_items_state_recent',
  'idx_items_project_recent',
  'idx_items_mode_recent',
  'idx_items_parent',
  'idx_items_kind',
  'idx_sources_project',
  'idx_tags_lookup',
  'idx_dependencies_target',
  'idx_run_receipts_recent',
  'idx_diagnostics_scope_attempt',
  'work_items_search_delete',
  'repositories_search_delete',
] as const;

const INVENTORY_ID_REGEX = new RegExp(`\\b(${INVENTORY_IDENTIFIERS.join('|')})\\b`, 'g');

export function prefixInventorySql(sql: string, prefix: string): string {
  if (!prefix) return sql;
  return sql.replace(INVENTORY_ID_REGEX, match => `${prefix}${match}`);
}

export function inventoryTablePrefix(namespaceKey: string): string {
  if (!/^[a-f\d]{64}$/.test(namespaceKey)) {
    throw new Error('Inventory namespace key must be a SHA-256 hex string');
  }
  return `inv_${namespaceKey.slice(0, 16)}_`;
}

export function buildInventorySchema(prefix = ''): string {
  return prefixInventorySql(INVENTORY_SCHEMA, prefix);
}

export function buildInventoryMigrations(prefix = ''): readonly SqliteMigration[] {
  if (!prefix) return INVENTORY_MIGRATIONS;
  return INVENTORY_MIGRATIONS.map(migration => ({
    ...migration,
    migrate: (database: SqliteDatabase): void => {
      const wrapped: SqliteDatabase = {
        exec: (sql: string) => database.exec(prefixInventorySql(sql, prefix)),
        prepare: (sql: string) => database.prepare(prefixInventorySql(sql, prefix)),
        close: () => database.close(),
      };
      migration.migrate(wrapped);
    },
  }));
}

export const INVENTORY_SCHEMA = `
CREATE TABLE inventory_meta (
 singleton INTEGER PRIMARY KEY CHECK (singleton = 1), namespace_key TEXT NOT NULL CHECK (length(namespace_key) = 64), namespace_kind TEXT NOT NULL CHECK (namespace_kind IN ('authenticated','legacy_unverified')), revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0), created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0)
) STRICT;
CREATE TABLE sync_scopes (
 id INTEGER PRIMARY KEY, platform TEXT NOT NULL CHECK (platform IN ('github','gitlab','geelib')), provider_plugin_id TEXT NOT NULL DEFAULT '', connector_id TEXT NOT NULL DEFAULT '', host_key TEXT NOT NULL, scope_kind TEXT NOT NULL CHECK (scope_kind IN ('catalog','issues')), project_key TEXT NOT NULL DEFAULT '', attempt_seq INTEGER NOT NULL DEFAULT 0 CHECK (attempt_seq >= 0), published_seq INTEGER NOT NULL DEFAULT 0 CHECK (published_seq <= attempt_seq), last_attempt_at_ms INTEGER, last_success_at_ms INTEGER, last_status TEXT NOT NULL DEFAULT 'never' CHECK (last_status IN ('never','running','success','partial','failed','interrupted')), CHECK ((scope_kind='catalog' AND project_key='') OR (scope_kind='issues' AND project_key <> '')), UNIQUE(provider_plugin_id,connector_id,platform,host_key,scope_kind,project_key)
) STRICT;
CREATE TABLE repositories (
 id INTEGER PRIMARY KEY, platform TEXT NOT NULL CHECK (platform IN ('github','gitlab','geelib')), provider_plugin_id TEXT NOT NULL DEFAULT '', connector_id TEXT NOT NULL DEFAULT '', project_key TEXT NOT NULL, host_key TEXT NOT NULL, provider_host TEXT, provider_project_id TEXT, name TEXT NOT NULL, default_branch TEXT, web_url TEXT, description TEXT, language TEXT, visibility TEXT, license TEXT, stars INTEGER, forks INTEGER, branch_count INTEGER, open_pull_count INTEGER, open_issue_count INTEGER, provider_updated_at TEXT, catalog_scope_id INTEGER NOT NULL REFERENCES sync_scopes(id) ON DELETE RESTRICT, catalog_listed INTEGER NOT NULL DEFAULT 0 CHECK (catalog_listed IN (0,1)), last_listed_seq INTEGER NOT NULL DEFAULT 0, observed_at_ms INTEGER NOT NULL, UNIQUE(provider_plugin_id,connector_id,platform,project_key)
) STRICT;
CREATE TABLE work_items (
 row_id INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, owner_repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT, issue_number INTEGER NOT NULL CHECK (issue_number > 0), origin_scope_id INTEGER NOT NULL REFERENCES sync_scopes(id) ON DELETE RESTRICT, title TEXT NOT NULL CHECK (length(title)>0), description TEXT, managed INTEGER NOT NULL CHECK (managed IN (0,1)), execution_eligible INTEGER NOT NULL CHECK (execution_eligible IN (0,1) AND execution_eligible <= managed), state TEXT NOT NULL, kind TEXT, execution_mode TEXT NOT NULL, parent_id TEXT, branch_name TEXT NOT NULL, provider_ref TEXT NOT NULL, web_url TEXT, owner TEXT, priority TEXT, provider_updated_at TEXT, sort_updated_at TEXT GENERATED ALWAYS AS (coalesce(provider_updated_at,'')) STORED, sources_present INTEGER NOT NULL DEFAULT 0, repositories_present INTEGER NOT NULL DEFAULT 0, execution_plan_present INTEGER NOT NULL DEFAULT 0, runs_present INTEGER NOT NULL DEFAULT 0, is_present INTEGER NOT NULL DEFAULT 1, last_seen_seq INTEGER NOT NULL DEFAULT 0, observed_at_ms INTEGER NOT NULL
) STRICT;
CREATE TABLE work_item_sources (work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE, position INTEGER NOT NULL, source_id TEXT NOT NULL, source_type TEXT NOT NULL, title TEXT NOT NULL, reference TEXT NOT NULL, role TEXT, platform TEXT, provider_plugin_id TEXT NOT NULL DEFAULT '', connector_id TEXT NOT NULL DEFAULT '', project_key TEXT, issue_number INTEGER, web_url TEXT, PRIMARY KEY(work_item_id,position)) STRICT;
CREATE TABLE work_item_repositories (work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE, position INTEGER NOT NULL, repository_id INTEGER NOT NULL REFERENCES repositories(id) ON DELETE RESTRICT, association_id TEXT, role TEXT, checkout_path TEXT, base_branch TEXT NOT NULL, PRIMARY KEY(work_item_id,position)) STRICT;
CREATE TABLE work_item_dependencies (work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE, position INTEGER NOT NULL, depends_on_id TEXT NOT NULL, PRIMARY KEY(work_item_id,position)) STRICT;
CREATE TABLE work_item_tags (work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE, position INTEGER NOT NULL, tag TEXT NOT NULL, PRIMARY KEY(work_item_id,position)) STRICT;
CREATE TABLE work_item_steps (work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE, position INTEGER NOT NULL, step_id TEXT NOT NULL, title TEXT NOT NULL, detail TEXT, status TEXT, PRIMARY KEY(work_item_id,position)) STRICT;
CREATE TABLE work_item_run_receipts (row_id INTEGER PRIMARY KEY, work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE, run_id TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, completed_at TEXT, workflow TEXT, working_branch TEXT, workspace_path TEXT, pid INTEGER, error TEXT, repositories_present INTEGER NOT NULL DEFAULT 0, projection_source TEXT NOT NULL, observed_at_ms INTEGER NOT NULL, UNIQUE(work_item_id,run_id)) STRICT;
CREATE TABLE work_item_run_repositories (run_receipt_row_id INTEGER NOT NULL REFERENCES work_item_run_receipts(row_id) ON DELETE CASCADE, position INTEGER NOT NULL, platform TEXT NOT NULL, project_key TEXT NOT NULL, provider_host TEXT, provider_project_id TEXT, name TEXT NOT NULL, checkout_path TEXT NOT NULL, base_branch TEXT NOT NULL, role TEXT, PRIMARY KEY(run_receipt_row_id,position)) STRICT;
CREATE TABLE sync_diagnostics (id INTEGER PRIMARY KEY, sync_scope_id INTEGER NOT NULL REFERENCES sync_scopes(id) ON DELETE CASCADE, attempt_seq INTEGER NOT NULL, platform TEXT NOT NULL, project_key TEXT, code TEXT NOT NULL, message TEXT NOT NULL, retryable INTEGER NOT NULL, observed_at_ms INTEGER NOT NULL) STRICT;
CREATE TABLE legacy_imports (source_key TEXT PRIMARY KEY, source_sha256 TEXT NOT NULL, imported_at_ms INTEGER NOT NULL, status TEXT NOT NULL, imported_items INTEGER NOT NULL, rejected_entries INTEGER NOT NULL) STRICT;
CREATE VIRTUAL TABLE work_item_search USING fts5(search_text, tokenize='trigram');
CREATE VIRTUAL TABLE repository_search USING fts5(search_text, tokenize='trigram');
CREATE INDEX idx_repositories_catalog ON repositories(catalog_scope_id,catalog_listed,platform,project_key);
CREATE INDEX idx_items_recent ON work_items(is_present,sort_updated_at DESC,id ASC);
CREATE INDEX idx_items_state_recent ON work_items(is_present,state,sort_updated_at DESC,id ASC);
CREATE INDEX idx_items_project_recent ON work_items(owner_repository_id,is_present,sort_updated_at DESC,id ASC);
CREATE INDEX idx_items_mode_recent ON work_items(is_present,execution_mode,sort_updated_at DESC,id ASC);
CREATE INDEX idx_items_parent ON work_items(parent_id);
CREATE INDEX idx_items_kind ON work_items(kind);
CREATE INDEX idx_sources_project ON work_item_sources(platform,project_key,work_item_id);
CREATE INDEX idx_tags_lookup ON work_item_tags(tag,work_item_id);
CREATE INDEX idx_dependencies_target ON work_item_dependencies(depends_on_id,work_item_id);
CREATE INDEX idx_run_receipts_recent ON work_item_run_receipts(work_item_id,started_at DESC,run_id ASC);
CREATE INDEX idx_diagnostics_scope_attempt ON sync_diagnostics(sync_scope_id,attempt_seq);
CREATE TRIGGER work_items_search_delete AFTER DELETE ON work_items BEGIN DELETE FROM work_item_search WHERE rowid=old.row_id; END;
CREATE TRIGGER repositories_search_delete AFTER DELETE ON repositories BEGIN DELETE FROM repository_search WHERE rowid=old.id; END;
`;

/**
 * The schema version the mirror is written at.
 *
 * Version 2 added the role column: a PRD anchor is a container and has no
 * lifecycle position, so the mirror stores it with an empty state and the
 * role in its own column.
 */
export const INVENTORY_SCHEMA_VERSION = 6;

/**
 * The steps that bring an older mirror up to the current version.
 *
 * The mirror is a cache of what the providers reported, so it is migrated in
 * place: the rows stay, and the new column is empty for everything stored
 * before the role existed.
 */
export const INVENTORY_MIGRATIONS = [
  {
    from: 1,
    to: 2,
    migrate: (database: SqliteDatabase): void => {
      database.exec('ALTER TABLE work_items ADD COLUMN kind TEXT');
      database.exec('CREATE INDEX IF NOT EXISTS idx_items_kind ON work_items(kind)');
    },
  },
  {
    /**
     * Version 3 widens the platform CHECK to geelib. SQLite cannot alter a
     * CHECK, so both constrained tables are rebuilt around copied rows. The
     * mirror is a cache: the rows themselves are provider reports and are
     * carried over unchanged. `work_item_sources` and the other platform
     * columns have no CHECK and keep their values as they are.
     */
    from: 2,
    to: 3,
    foreignKeys: 'off',
    migrate: (database: SqliteDatabase): void => {
      database.exec(`
        CREATE TABLE sync_scopes_v3 (
          id INTEGER PRIMARY KEY, platform TEXT NOT NULL CHECK (platform IN ('github','gitlab','geelib')), host_key TEXT NOT NULL, scope_kind TEXT NOT NULL CHECK (scope_kind IN ('catalog','issues')), project_key TEXT NOT NULL DEFAULT '', attempt_seq INTEGER NOT NULL DEFAULT 0 CHECK (attempt_seq >= 0), published_seq INTEGER NOT NULL DEFAULT 0 CHECK (published_seq <= attempt_seq), last_attempt_at_ms INTEGER, last_success_at_ms INTEGER, last_status TEXT NOT NULL DEFAULT 'never' CHECK (last_status IN ('never','running','success','partial','failed','interrupted')), CHECK ((scope_kind='catalog' AND project_key='') OR (scope_kind='issues' AND project_key <> '')), UNIQUE(platform,host_key,scope_kind,project_key)
        ) STRICT;
        CREATE TABLE repositories_v3 (
          id INTEGER PRIMARY KEY, platform TEXT NOT NULL CHECK (platform IN ('github','gitlab','geelib')), project_key TEXT NOT NULL, host_key TEXT NOT NULL, provider_host TEXT, provider_project_id TEXT, name TEXT NOT NULL, default_branch TEXT, web_url TEXT, catalog_scope_id INTEGER NOT NULL REFERENCES sync_scopes_v3(id) ON DELETE RESTRICT, catalog_listed INTEGER NOT NULL DEFAULT 0 CHECK (catalog_listed IN (0,1)), last_listed_seq INTEGER NOT NULL DEFAULT 0, observed_at_ms INTEGER NOT NULL, UNIQUE(platform,project_key)
        ) STRICT;
        INSERT INTO sync_scopes_v3(id,platform,host_key,scope_kind,project_key,attempt_seq,published_seq,last_attempt_at_ms,last_success_at_ms,last_status) SELECT id,platform,host_key,scope_kind,project_key,attempt_seq,published_seq,last_attempt_at_ms,last_success_at_ms,last_status FROM sync_scopes;
        INSERT INTO repositories_v3(id,platform,project_key,host_key,provider_host,provider_project_id,name,default_branch,web_url,catalog_scope_id,catalog_listed,last_listed_seq,observed_at_ms) SELECT id,platform,project_key,host_key,provider_host,provider_project_id,name,default_branch,web_url,catalog_scope_id,catalog_listed,last_listed_seq,observed_at_ms FROM repositories;
        DROP TABLE repositories;
        DROP TABLE sync_scopes;
        ALTER TABLE sync_scopes_v3 RENAME TO sync_scopes;
        ALTER TABLE repositories_v3 RENAME TO repositories;
      `);
    },
  },
  {
    /** Store provider implementation and configured connector identity with each mirror scope. */
    from: 3,
    to: 4,
    foreignKeys: 'off',
    migrate: (database: SqliteDatabase): void => {
      database.exec(`
        CREATE TABLE sync_scopes_v4 (
          id INTEGER PRIMARY KEY, platform TEXT NOT NULL CHECK (platform IN ('github','gitlab','geelib')), provider_plugin_id TEXT NOT NULL DEFAULT '', connector_id TEXT NOT NULL DEFAULT '', host_key TEXT NOT NULL, scope_kind TEXT NOT NULL CHECK (scope_kind IN ('catalog','issues')), project_key TEXT NOT NULL DEFAULT '', attempt_seq INTEGER NOT NULL DEFAULT 0 CHECK (attempt_seq >= 0), published_seq INTEGER NOT NULL DEFAULT 0 CHECK (published_seq <= attempt_seq), last_attempt_at_ms INTEGER, last_success_at_ms INTEGER, last_status TEXT NOT NULL DEFAULT 'never' CHECK (last_status IN ('never','running','success','partial','failed','interrupted')), CHECK ((scope_kind='catalog' AND project_key='') OR (scope_kind='issues' AND project_key <> '')), UNIQUE(provider_plugin_id,connector_id,platform,host_key,scope_kind,project_key)
        ) STRICT;
        CREATE TABLE repositories_v4 (
          id INTEGER PRIMARY KEY, platform TEXT NOT NULL CHECK (platform IN ('github','gitlab','geelib')), provider_plugin_id TEXT NOT NULL DEFAULT '', connector_id TEXT NOT NULL DEFAULT '', project_key TEXT NOT NULL, host_key TEXT NOT NULL, provider_host TEXT, provider_project_id TEXT, name TEXT NOT NULL, default_branch TEXT, web_url TEXT, catalog_scope_id INTEGER NOT NULL REFERENCES sync_scopes_v4(id) ON DELETE RESTRICT, catalog_listed INTEGER NOT NULL DEFAULT 0 CHECK (catalog_listed IN (0,1)), last_listed_seq INTEGER NOT NULL DEFAULT 0, observed_at_ms INTEGER NOT NULL, UNIQUE(provider_plugin_id,connector_id,platform,project_key)
        ) STRICT;
        INSERT INTO sync_scopes_v4 SELECT id, platform, '', '', host_key, scope_kind, project_key, attempt_seq, published_seq, last_attempt_at_ms, last_success_at_ms, last_status FROM sync_scopes;
        INSERT INTO repositories_v4 SELECT id, platform, '', '', project_key, host_key, provider_host, provider_project_id, name, default_branch, web_url, catalog_scope_id, catalog_listed, last_listed_seq, observed_at_ms FROM repositories;
        DROP TABLE repositories;
        DROP TABLE sync_scopes;
        ALTER TABLE sync_scopes_v4 RENAME TO sync_scopes;
        ALTER TABLE repositories_v4 RENAME TO repositories;
      `);
    },
  },
  {
    /** Preserve the provider and connector identity of every external source. */
    from: 4,
    to: 5,
    migrate: (database: SqliteDatabase): void => {
      database.exec("ALTER TABLE work_item_sources ADD COLUMN provider_plugin_id TEXT NOT NULL DEFAULT ''");
      database.exec("ALTER TABLE work_item_sources ADD COLUMN connector_id TEXT NOT NULL DEFAULT ''");
    },
  },
  {
    /** Store optional GitHub/GitLab repository metadata for richer catalog views. */
    from: 5,
    to: 6,
    migrate: (database: SqliteDatabase): void => {
      database.exec('ALTER TABLE repositories ADD COLUMN description TEXT');
      database.exec('ALTER TABLE repositories ADD COLUMN language TEXT');
      database.exec('ALTER TABLE repositories ADD COLUMN visibility TEXT');
      database.exec('ALTER TABLE repositories ADD COLUMN license TEXT');
      database.exec('ALTER TABLE repositories ADD COLUMN stars INTEGER');
      database.exec('ALTER TABLE repositories ADD COLUMN forks INTEGER');
      database.exec('ALTER TABLE repositories ADD COLUMN branch_count INTEGER');
      database.exec('ALTER TABLE repositories ADD COLUMN open_pull_count INTEGER');
      database.exec('ALTER TABLE repositories ADD COLUMN open_issue_count INTEGER');
      database.exec('ALTER TABLE repositories ADD COLUMN provider_updated_at TEXT');
    },
  },
] as const satisfies readonly SqliteMigration[];
