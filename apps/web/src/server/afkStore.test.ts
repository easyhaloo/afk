import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openAfkStore, type AfkStore } from './afkStore.js';

describe('afkStore', () => {
  let dir: string;
  let dbPath: string;
  let store: AfkStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'afk-store-test-'));
    dbPath = join(dir, 'afk.sqlite');
    store = openAfkStore({ dbPath });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('persists and reads settings per namespace', () => {
    store.setSetting('ns1', 'theme', 'dark');
    store.setSetting('ns1', 'browser_settings', { version: 1, planner: 'claude' });
    store.setSetting('ns2', 'theme', 'light');

    expect(store.getSetting('ns1', 'theme')).toBe('dark');
    expect(store.getSetting('ns2', 'theme')).toBe('light');
    expect(store.getAllSettings('ns1')).toEqual({
      browser_settings: { version: 1, planner: 'claude' },
      theme: 'dark',
    });

    store.deleteSetting('ns1', 'theme');
    expect(store.getSetting('ns1', 'theme')).toBeUndefined();
  });

  it('encrypts secrets with AES-256-GCM and never stores plaintext in afk.sqlite', () => {
    const secret = 'sk-super-secret-value-for-test-only';
    store.setSecret('ns1', 'agent.claude.apiKey', secret);

    expect(store.listSecretKeys('ns1')).toEqual(['agent.claude.apiKey']);
    expect(store.getSecret('ns1', 'agent.claude.apiKey')).toBe(secret);
    expect(store.getSecret('ns2', 'agent.claude.apiKey')).toBeUndefined();

    const rawDb = readFileSync(dbPath);
    expect(rawDb.includes(Buffer.from(secret, 'utf8'))).toBe(false);

    // Reopening with the generated master key file decrypts cleanly.
    store.close();
    store = openAfkStore({ dbPath });
    expect(store.getSecret('ns1', 'agent.claude.apiKey')).toBe(secret);

    // Empty value deletes the secret.
    store.setSecret('ns1', 'agent.claude.apiKey', '');
    expect(store.listSecretKeys('ns1')).toEqual([]);
    expect(store.getSecret('ns1', 'agent.claude.apiKey')).toBeUndefined();
  });

  it('persists console sessions and connector configs in the same afk.sqlite database', () => {
    store.setSession('default', { session: 's1', csrf: 'c1', expiresAt: 123456 });
    expect(store.getSession('default')).toEqual({ session: 's1', csrf: 'c1', expiresAt: 123456 });
    store.deleteSession('default');
    expect(store.getSession('default')).toBeUndefined();

    store.setConnectorConfig('ns1', 'gh-1', { host: 'github.com', accessLevel: 'readonly' });
    expect(store.getConnectorConfig('ns1', 'gh-1')).toEqual({ host: 'github.com', accessLevel: 'readonly' });
    expect(store.getAllConnectorConfigs('ns1')).toEqual({
      'gh-1': { host: 'github.com', accessLevel: 'readonly' },
    });
    store.deleteConnectorConfig('ns1', 'gh-1');
    expect(store.getAllConnectorConfigs('ns1')).toEqual({});
  });
});
