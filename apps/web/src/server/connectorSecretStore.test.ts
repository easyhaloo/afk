import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OAuthSecretStore } from '@afk/runtime/infrastructure/providers';
import { openAfkStore, type AfkStore } from './afkStore.js';
import { SqliteConnectorSecretStore } from './connectorSecretStore.js';

describe('SqliteConnectorSecretStore', () => {
  let dir: string;
  let dbPath: string;
  let store: AfkStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'afk-connector-secret-test-'));
    dbPath = join(dir, 'afk.sqlite');
    store = openAfkStore({ dbPath });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('migrates legacy fallback secret into encrypted afk.sqlite on first read', async () => {
    const legacyToken = JSON.stringify({ accessToken: 'legacy-oauth-token-123' });
    const fallback: OAuthSecretStore = {
      read: vi.fn(async () => legacyToken),
      write: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    };
    const secretStore = new SqliteConnectorSecretStore('afk.connector.github', fallback, () => store);

    expect(await secretStore.read()).toBe(legacyToken);
    expect(fallback.read).toHaveBeenCalledTimes(1);

    // Second read comes directly from afk.sqlite without touching fallback.
    expect(await secretStore.read()).toBe(legacyToken);
    expect(fallback.read).toHaveBeenCalledTimes(1);

    // Plaintext token never appears inside afk.sqlite.
    const rawDb = readFileSync(dbPath);
    expect(rawDb.includes(Buffer.from('legacy-oauth-token-123', 'utf8'))).toBe(false);
  });

  it('writes and removes encrypted secrets cleanly', async () => {
    const removeFallback = vi.fn(async () => undefined);
    const fallback: OAuthSecretStore = {
      read: vi.fn(async () => undefined),
      write: vi.fn(async () => undefined),
      remove: removeFallback,
    };
    const secretStore = new SqliteConnectorSecretStore('afk.connector.notion', fallback, () => store);

    await secretStore.write('{"accessToken":"new-token"}');
    expect(await secretStore.read()).toBe('{"accessToken":"new-token"}');
    expect(store.listSecretKeys('connectors')).toEqual(['afk.connector.notion']);

    await secretStore.remove();
    expect(await secretStore.read()).toBeUndefined();
    expect(removeFallback).toHaveBeenCalledTimes(1);
  });
});
