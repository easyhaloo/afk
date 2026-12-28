import { createRequire } from 'node:module';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface SqliteStatement {
  run(...parameters: unknown[]): unknown;
  get(...parameters: unknown[]): { [column: string]: unknown } | undefined;
  all(...parameters: unknown[]): Array<{ [column: string]: unknown }>;
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

export function transaction<Result>(database: SqliteDatabase, operation: () => Result): Result {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Load `node:sqlite` without the runtime's experimental warning.
 *
 * `node:sqlite` is still experimental on the supported Node baseline, and
 * Node prints a warning the first time the module is loaded. That warning is
 * about this implementation detail, not about the caller's command, and it
 * would pollute the stderr that the CLI reserves for machine-readable
 * output. Only that single warning is dropped, and only while the module
 * loads — every other warning still reaches the runtime.
 */
export function requireNodeSqlite<T>(requireNode: ReturnType<typeof createRequire>): T {
  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, type?: string, ...rest: unknown[]) => {
    if (type === 'ExperimentalWarning' && typeof warning === 'string' && warning.includes('SQLite')) return;
    return (emitWarning as (...arguments_: unknown[]) => void).call(process, warning, type, ...rest);
  }) as unknown as typeof process.emitWarning;
  try {
    return requireNode(`node:${'sqlite'}`) as T;
  } finally {
    process.emitWarning = emitWarning;
  }
}

/**
 * One schema step between two stored versions.
 *
 * A migration runs inside the same transaction as the initialization, so a
 * database that fails to migrate keeps its previous schema instead of a
 * half-applied one.
 */
export interface SqliteMigration {
  /** The stored version this step upgrades from. */
  from: number;
  /** The stored version this step produces. */
  to: number;
  /**
   * Run with foreign-key enforcement disabled, then re-enabled and
   * integrity-checked. Only a migration that rebuilds referenced tables
   * (SQLite cannot alter a CHECK constraint) needs this; the migration is
   * still atomic, and a leftover violation fails the open.
   */
  foreignKeys?: 'off';
  migrate: (database: SqliteDatabase) => void;
}

/**
 * Bring an older database up to the expected version.
 *
 * The steps must chain: each one starts where the previous one ended.
 */
function applyMigrations(
  database: SqliteDatabase,
  from: number,
  to: number,
  migrations: readonly SqliteMigration[],
  schemaKey?: string,
): void {
  let version = from;
  while (version < to) {
    const migration = migrations.find(candidate => candidate.from === version);
    if (!migration) throw new Error(`No AFK storage schema migration from version ${version}`);
    migration.migrate(database);
    version = migration.to;
    if (schemaKey) {
      database.prepare(
        `INSERT INTO afk_module_versions (module, version) VALUES (?, ?)
         ON CONFLICT(module) DO UPDATE SET version = excluded.version`,
      ).run(schemaKey, version);
    } else {
      database.exec(`PRAGMA user_version = ${version}`);
    }
  }
}

export function openSqlite(options: {
  file: string;
  schema: string;
  durability?: 'NORMAL' | 'FULL';
  /** The schema version this database is expected to hold. Defaults to 1. */
  version?: number;
  /** Optional module identifier for sharing one SQLite file across multiple schemas. */
  schemaKey?: string;
  /** The steps that bring an older database up to `version`. */
  migrations?: readonly SqliteMigration[];
  initialize?: (database: SqliteDatabase) => void;
}): SqliteDatabase {
  const requireNode = createRequire(import.meta.url);
  let Sqlite: new (path: string) => SqliteDatabase;
  try {
    Sqlite = requireNodeSqlite<{ DatabaseSync: typeof Sqlite }>(requireNode).DatabaseSync;
  } catch {
    throw new Error('AFK SQLite storage requires a Node runtime with node:sqlite support (tested on Node 22.16+)');
  }
  const expectedVersion = options.version ?? 1;
  const schemaKey = options.schemaKey;
  if (options.file !== ':memory:') mkdirSync(dirname(options.file), { recursive: true, mode: 0o700 });
  const database = new Sqlite(options.file);
  const readVersion = (): number => {
    if (!schemaKey) return Number(database.prepare('PRAGMA user_version').get()?.user_version);
    const hasTable = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'afk_module_versions'").get();
    if (hasTable) {
      const row = database.prepare('SELECT version FROM afk_module_versions WHERE module = ?').get(schemaKey);
      if (row?.version !== undefined) return Number(row.version);
    }
    const firstTable = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)/i.exec(options.schema)?.[1];
    if (firstTable && database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(firstTable)) {
      return Number(database.prepare('PRAGMA user_version').get()?.user_version);
    }
    return 0;
  };
  try {
    if (options.file !== ':memory:' && process.platform !== 'win32') chmodSync(options.file, 0o600);
    database.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;`);
    const version = readVersion();
    if (version > expectedVersion) throw new Error(`Unsupported AFK storage schema version: ${version}`);
    database.exec('PRAGMA busy_timeout = 0');
    const deadline = performance.now() + 3000;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    let retryDelay = 25;
    for (;;) {
      try {
        database.exec('PRAGMA journal_mode = WAL');
        break;
      } catch (error) {
        const failure = error as { code?: string; errcode?: number };
        const remaining = deadline - performance.now();
        if (failure.code !== 'ERR_SQLITE_ERROR' || ![5, 261, 773].includes(failure.errcode ?? -1) || remaining <= 0) throw error;
        Atomics.wait(pause, 0, 0, Math.min(retryDelay * (0.5 + Math.random() * 0.5), remaining));
        retryDelay = Math.min(retryDelay * 2, 250);
      }
    }
    database.exec(`PRAGMA busy_timeout = 3000; PRAGMA synchronous = ${options.durability ?? 'NORMAL'};`);
    const pendingMigrations = (options.migrations ?? []).filter(migration => migration.from >= version);
    const needsForeignKeysOff = pendingMigrations.some(migration => migration.foreignKeys === 'off');
    const run = () => transaction(database, () => {
      if (schemaKey) {
        database.exec('CREATE TABLE IF NOT EXISTS afk_module_versions (module TEXT PRIMARY KEY, version INTEGER NOT NULL)');
      }
      const lockedVersion = readVersion();
      if (lockedVersion > expectedVersion) throw new Error(`Unsupported AFK storage schema version: ${lockedVersion}`);
      if (lockedVersion === 0) {
        database.exec(options.schema);
        if (schemaKey) {
          database.prepare(
            `INSERT INTO afk_module_versions (module, version) VALUES (?, ?)
             ON CONFLICT(module) DO UPDATE SET version = excluded.version`,
          ).run(schemaKey, expectedVersion);
        } else {
          database.exec(`PRAGMA user_version = ${expectedVersion}`);
        }
      } else {
        applyMigrations(database, lockedVersion, expectedVersion, options.migrations ?? [], schemaKey);
      }
      options.initialize?.(database);
    });
    if (needsForeignKeysOff) {
      // A migration that rebuilds referenced tables needs foreign-key
      // enforcement off for its DDL. The pragma is a no-op inside an open
      // transaction, so it is toggled around the migration's own
      // transaction — which still makes the step atomic — and enforcement
      // is restored with a full integrity check afterwards.
      database.exec('PRAGMA foreign_keys = OFF;');
      try {
        run();
        const violations = database.prepare('PRAGMA foreign_key_check').all();
        if (violations.length > 0) {
          throw new Error(`AFK storage migration left foreign-key violations in: ${[...new Set(violations.map(entry => String(entry.table)))].join(', ')}`);
        }
      } finally {
        database.exec('PRAGMA foreign_keys = ON;');
      }
    } else {
      run();
    }
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
