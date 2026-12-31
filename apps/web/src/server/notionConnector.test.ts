import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FetchTransport, OAuthSecretStore } from '@afk/runtime/infrastructure/providers';
import {
  getNotionConnectorStatus,
  getNotionLoginStatus,
  handleNotionCallback,
  invokeNotionAction,
  logoutNotionConnector,
  resetNotionFlowCache,
  startNotionSso,
} from './notionConnector.js';

function createMemoryStore(): OAuthSecretStore & { value?: string } {
  const store: OAuthSecretStore & { value?: string } = {
    value: undefined,
    async read() { return store.value; },
    async write(v: string) { store.value = v; },
    async remove() { store.value = undefined; },
  };
  return store;
}

describe('notionConnector', () => {
  beforeEach(() => {
    resetNotionFlowCache();
  });

  it('registers dynamically, completes PKCE callback, persists session, and reports status', async () => {
    const store = createMemoryStore();
    const fetchMock: FetchTransport = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/register')) {
        return new Response(JSON.stringify({ client_id: 'dyn-notion-client' }), { status: 201 });
      }
      if (url.endsWith('/token')) {
        return new Response(JSON.stringify({
          access_token: 'ntn_access_secret',
          refresh_token: 'ntn_refresh_secret',
          expires_in: 3600,
          workspace_name: 'AFK Team',
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const started = await startNotionSso(
      { redirectUri: 'http://127.0.0.1:48731/api/connectors/notion/callback', returnUrl: 'http://127.0.0.1:48731/' },
      { store, fetch: fetchMock, now: () => 1_700_000_000_000 },
    );
    const authUrl = new URL(started.authorizationUrl);
    const state = authUrl.searchParams.get('state')!;
    expect(authUrl.searchParams.get('client_id')).toBe('dyn-notion-client');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(getNotionLoginStatus(started.flowId, { now: () => 1_700_000_001_000 }).status).toBe('pending');

    const cb = await handleNotionCallback(
      new URLSearchParams({ code: 'auth-code-123', state }),
      { store, fetch: fetchMock, now: () => 1_700_000_001_000 },
    );
    expect(cb.ok).toBe(true);
    expect(cb.returnUrl).toBe('http://127.0.0.1:48731/');
    expect(getNotionLoginStatus(started.flowId, { now: () => 1_700_000_002_000 }).status).toBe('verified');

    // Replaying the same state must fail.
    const replay = await handleNotionCallback(
      new URLSearchParams({ code: 'auth-code-123', state }),
      { store, fetch: fetchMock, now: () => 1_700_000_002_000 },
    );
    expect(replay.ok).toBe(false);

    const status = await getNotionConnectorStatus({ store });
    expect(status).toMatchObject({ connected: true, workspaceName: 'AFK Team' });

    await logoutNotionConnector(undefined, { store, fetch: fetchMock });
    expect(await getNotionConnectorStatus({ store })).toEqual({ connected: false });
  });

  it.each(['application/json', 'text/event-stream'])('sanitizes %s tool listings before returning them', async type => {
    const store = createMemoryStore();
    const accessToken = 'opaque-test-value';
    await store.write(JSON.stringify({ accessToken, clientId: 'public', expiresAt: Date.now() + 3600_000 }));
    const data = JSON.stringify({ id: 1, result: { tools: [{ name: 'notion-search', description: accessToken, api_key: 'private' }] } });
    const fetch = async () => new Response(type === 'application/json' ? data : `data: {"method":"notifications/progress"}\n\ndata: ${data}\n\n`, { headers: { 'content-type': type } });
    const res = await invokeNotionAction('tools/list', {}, 'readonly', { store, fetch });
    expect(res.data).toEqual({ id: 1, result: { tools: [{ name: 'notion-search', description: '[redacted]', api_key: '[redacted]' }] } });
  });

  it.each(['notion-create-pages', 'unknown-tool'])('blocks %s when accessLevel is readonly', async name => {
    const store = createMemoryStore();
    const res = await invokeNotionAction(
      'tools/call',
      { name, arguments: {} },
      'readonly',
      { store },
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe(403);
    expect(res.error).toContain('只读');
  });

  it('rejects non-loopback redirect URIs', async () => {
    await expect(
      startNotionSso({ redirectUri: 'https://evil.example/cb' }),
    ).rejects.toThrow(/本机回环地址/);
  });
});
