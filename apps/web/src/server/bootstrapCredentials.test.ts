import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { openAfkStore } from './afkStore.js';
import {
  deleteBootstrapCredential,
  listStoredBootstrapCredentialKeys,
  persistBootstrapEnvToStore,
  resolveBootstrapCredential,
  writeBootstrapCredential,
} from './bootstrapCredentials.js';

function withTempStore(fn: (store: ReturnType<typeof openAfkStore>) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'afk-bootstrap-creds-'));
  const store = openAfkStore({ dbPath: join(dir, 'afk.sqlite'), masterKey: 'test-master-key-bootstrap' });
  try {
    fn(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('persistBootstrapEnvToStore encrypts supported env vars and skips empty or unchanged entries', () => {
  withTempStore(store => {
    const env: NodeJS.ProcessEnv = {
      AFK_GITHUB_OAUTH_CLIENT_ID: 'gh-client-123',
      AFK_GITHUB_OAUTH_CLIENT_SECRET: 'gh-secret-456',
      AFK_GOOGLE_CLIENT_FILE: '   ',
      UNRELATED_VAR: 'ignored',
    };

    const first = persistBootstrapEnvToStore(env, store);
    expect(first).toEqual(['AFK_GITHUB_OAUTH_CLIENT_ID', 'AFK_GITHUB_OAUTH_CLIENT_SECRET']);
    expect(listStoredBootstrapCredentialKeys(store)).toEqual([
      'AFK_GITHUB_OAUTH_CLIENT_ID',
      'AFK_GITHUB_OAUTH_CLIENT_SECRET',
    ]);

    const second = persistBootstrapEnvToStore(env, store);
    expect(second).toEqual([]);
  });
});

test('resolveBootstrapCredential prefers env over store and isolates custom env without explicit store', () => {
  withTempStore(store => {
    writeBootstrapCredential('AFK_GITHUB_OAUTH_CLIENT_ID', 'stored-id', store);
    writeBootstrapCredential('AFK_GITHUB_OAUTH_CLIENT_SECRET', 'stored-secret', store);

    expect(resolveBootstrapCredential('AFK_GITHUB_OAUTH_CLIENT_ID', {}, { store })).toBe('stored-id');
    expect(
      resolveBootstrapCredential('AFK_GITHUB_OAUTH_CLIENT_ID', { AFK_GITHUB_OAUTH_CLIENT_ID: 'env-id' }, { store }),
    ).toBe('env-id');
    expect(resolveBootstrapCredential('AFK_GITHUB_OAUTH_CLIENT_SECRET', {})).toBeUndefined();

    deleteBootstrapCredential('AFK_GITHUB_OAUTH_CLIENT_SECRET', store);
    expect(resolveBootstrapCredential('AFK_GITHUB_OAUTH_CLIENT_SECRET', {}, { store })).toBeUndefined();
  });
});
