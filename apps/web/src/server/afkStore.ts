import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { localStoragePaths, requireNodeSqlite } from '@afk/runtime/storage';

const KEY_FILE_NAME = '.afk-master-key';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const MASTER_KEY_SALT = 'afk-sqlite-master-key-v1';

export interface AfkStoreOptions {
  dbPath?: string;
  masterKey?: Buffer | string;
}

export interface AfkStore {
  readonly dbPath: string;
  getSetting<T = unknown>(namespace: string, key: string): T | undefined;
  getAllSettings(namespace: string): Record<string, unknown>;
  setSetting(namespace: string, key: string, value: unknown): void;
  deleteSetting(namespace: string, key: string): void;
  getSecret(namespace: string, key: string): string | undefined;
  setSecret(namespace: string, key: string, plaintext: string): void;
  deleteSecret(namespace: string, key: string): void;
  listSecretKeys(namespace: string): string[];
  getSession<T = unknown>(id: string): T | undefined;
  setSession(id: string, payload: unknown): void;
  deleteSession(id: string): void;
  getConnectorConfig<T = unknown>(namespace: string, connectorId: string): T | undefined;
  getAllConnectorConfigs(namespace: string): Record<string, unknown>;
  setConnectorConfig(namespace: string, connectorId: string, config: unknown): void;
  deleteConnectorConfig(namespace: string, connectorId: string): void;
  close(): void;
}

function normalizeNamespace(namespace: string): string {
  const cleaned = namespace.trim() || 'default';
  return cleaned.slice(0, 128);
}

function assertValidKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > 200) {
    throw new Error('Invalid store key');
  }
  return trimmed;
}

function parseMasterKeyMaterial(input: Buffer | string): Buffer {
  if (Buffer.isBuffer(input)) {
    if (input.length === KEY_BYTES) return input;
    return scryptSync(input, MASTER_KEY_SALT, KEY_BYTES);
  }
  const trimmed = input.trim();
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  return scryptSync(trimmed, MASTER_KEY_SALT, KEY_BYTES);
}

function loadOrCreateMasterKey(dbPath: string, override?: Buffer | string): Buffer {
  if (override !== undefined) return parseMasterKeyMaterial(override);
  const envKey = process.env.AFK_MASTER_KEY?.trim();
  if (envKey) return parseMasterKeyMaterial(envKey);

  const keyPath = join(dirname(dbPath), KEY_FILE_NAME);
  if (existsSync(keyPath)) {
    const raw = readFileSync(keyPath, 'utf8').trim();
    if (raw) return parseMasterKeyMaterial(raw);
  }
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  const generated = randomBytes(KEY_BYTES);
  writeFileSync(keyPath, `${generated.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(keyPath, 0o600); } catch { /* Best-effort on non-POSIX filesystems. */ }
  return generated;
}

export function defaultAfkDbPath(): string {
  return join(localStoragePaths().root, 'afk.sqlite');
}

export function openAfkStore(options: AfkStoreOptions = {}): AfkStore {
  const dbPath = options.dbPath ?? defaultAfkDbPath();
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const masterKey = loadOrCreateMasterKey(dbPath, options.masterKey);
  const { DatabaseSync } = requireNodeSqlite<typeof import('node:sqlite')>(createRequire(import.meta.url));
  const db = new DatabaseSync(dbPath);
  try { chmodSync(dbPath, 0o600); } catch { /* Best-effort on non-POSIX filesystems. */ }

  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      namespace TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (namespace, key)
    );
    CREATE TABLE IF NOT EXISTS encrypted_secrets (
      namespace TEXT NOT NULL,
      key TEXT NOT NULL,
      ciphertext TEXT NOT NULL,
      iv TEXT NOT NULL,
      auth_tag TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (namespace, key)
    );
    CREATE TABLE IF NOT EXISTS console_sessions (
      id TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS connector_configs (
      namespace TEXT NOT NULL,
      connector_id TEXT NOT NULL,
      config_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (namespace, connector_id)
    );
  `);

  function encryptSecret(plaintext: string): { ciphertext: string; iv: string; authTag: string } {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', masterKey, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      ciphertext: encrypted.toString('base64'),
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
    };
  }

  function decryptSecret(ciphertext: string, iv: string, authTag: string): string {
    const decipher = createDecipheriv('aes-256-gcm', masterKey, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(authTag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  }

  return {
    dbPath,

    getSetting<T = unknown>(namespace: string, key: string): T | undefined {
      const row = db
        .prepare('SELECT value_json FROM app_settings WHERE namespace = ? AND key = ?')
        .get(normalizeNamespace(namespace), assertValidKey(key)) as { value_json?: string } | undefined;
      if (!row?.value_json) return undefined;
      try {
        return JSON.parse(row.value_json) as T;
      } catch {
        return undefined;
      }
    },

    getAllSettings(namespace: string): Record<string, unknown> {
      const rows = db
        .prepare('SELECT key, value_json FROM app_settings WHERE namespace = ? ORDER BY key ASC')
        .all(normalizeNamespace(namespace)) as Array<{ key: string; value_json: string }>;
      const out: Record<string, unknown> = {};
      for (const row of rows) {
        try {
          out[row.key] = JSON.parse(row.value_json);
        } catch {
          // Skip malformed entries rather than crashing reads.
        }
      }
      return out;
    },

    setSetting(namespace: string, key: string, value: unknown): void {
      db.prepare(
        `INSERT INTO app_settings (namespace, key, value_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(namespace, key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      ).run(normalizeNamespace(namespace), assertValidKey(key), JSON.stringify(value), Date.now());
    },

    deleteSetting(namespace: string, key: string): void {
      db.prepare('DELETE FROM app_settings WHERE namespace = ? AND key = ?')
        .run(normalizeNamespace(namespace), assertValidKey(key));
    },

    getSecret(namespace: string, key: string): string | undefined {
      const row = db
        .prepare('SELECT ciphertext, iv, auth_tag FROM encrypted_secrets WHERE namespace = ? AND key = ?')
        .get(normalizeNamespace(namespace), assertValidKey(key)) as
        | { ciphertext: string; iv: string; auth_tag: string }
        | undefined;
      if (!row) return undefined;
      try {
        return decryptSecret(row.ciphertext, row.iv, row.auth_tag);
      } catch {
        return undefined;
      }
    },

    setSecret(namespace: string, key: string, plaintext: string): void {
      const ns = normalizeNamespace(namespace);
      const validKey = assertValidKey(key);
      if (!plaintext) {
        db.prepare('DELETE FROM encrypted_secrets WHERE namespace = ? AND key = ?').run(ns, validKey);
        return;
      }
      const { ciphertext, iv, authTag } = encryptSecret(plaintext);
      db.prepare(
        `INSERT INTO encrypted_secrets (namespace, key, ciphertext, iv, auth_tag, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(namespace, key) DO UPDATE SET
           ciphertext = excluded.ciphertext,
           iv = excluded.iv,
           auth_tag = excluded.auth_tag,
           updated_at = excluded.updated_at`,
      ).run(ns, validKey, ciphertext, iv, authTag, Date.now());
    },

    deleteSecret(namespace: string, key: string): void {
      db.prepare('DELETE FROM encrypted_secrets WHERE namespace = ? AND key = ?')
        .run(normalizeNamespace(namespace), assertValidKey(key));
    },

    listSecretKeys(namespace: string): string[] {
      const rows = db
        .prepare('SELECT key FROM encrypted_secrets WHERE namespace = ? ORDER BY key ASC')
        .all(normalizeNamespace(namespace)) as Array<{ key: string }>;
      return rows.map(row => row.key);
    },

    getSession<T = unknown>(id: string): T | undefined {
      const row = db
        .prepare('SELECT payload_json FROM console_sessions WHERE id = ?')
        .get(assertValidKey(id)) as { payload_json?: string } | undefined;
      if (!row?.payload_json) return undefined;
      try {
        return JSON.parse(row.payload_json) as T;
      } catch {
        return undefined;
      }
    },

    setSession(id: string, payload: unknown): void {
      db.prepare(
        `INSERT INTO console_sessions (id, payload_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      ).run(assertValidKey(id), JSON.stringify(payload), Date.now());
    },

    deleteSession(id: string): void {
      db.prepare('DELETE FROM console_sessions WHERE id = ?').run(assertValidKey(id));
    },

    getConnectorConfig<T = unknown>(namespace: string, connectorId: string): T | undefined {
      const row = db
        .prepare('SELECT config_json FROM connector_configs WHERE namespace = ? AND connector_id = ?')
        .get(normalizeNamespace(namespace), assertValidKey(connectorId)) as { config_json?: string } | undefined;
      if (!row?.config_json) return undefined;
      try {
        return JSON.parse(row.config_json) as T;
      } catch {
        return undefined;
      }
    },

    getAllConnectorConfigs(namespace: string): Record<string, unknown> {
      const rows = db
        .prepare('SELECT connector_id, config_json FROM connector_configs WHERE namespace = ? ORDER BY connector_id ASC')
        .all(normalizeNamespace(namespace)) as Array<{ connector_id: string; config_json: string }>;
      const out: Record<string, unknown> = {};
      for (const row of rows) {
        try {
          out[row.connector_id] = JSON.parse(row.config_json);
        } catch {
          // Skip malformed entries.
        }
      }
      return out;
    },

    setConnectorConfig(namespace: string, connectorId: string, config: unknown): void {
      db.prepare(
        `INSERT INTO connector_configs (namespace, connector_id, config_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(namespace, connector_id) DO UPDATE SET
           config_json = excluded.config_json,
           updated_at = excluded.updated_at`,
      ).run(normalizeNamespace(namespace), assertValidKey(connectorId), JSON.stringify(config), Date.now());
    },

    deleteConnectorConfig(namespace: string, connectorId: string): void {
      db.prepare('DELETE FROM connector_configs WHERE namespace = ? AND connector_id = ?')
        .run(normalizeNamespace(namespace), assertValidKey(connectorId));
    },

    close(): void {
      db.close();
    },
  };
}

let defaultStore: AfkStore | undefined;

export function getAfkStore(): AfkStore {
  if (!defaultStore) {
    defaultStore = openAfkStore();
  }
  return defaultStore;
}
