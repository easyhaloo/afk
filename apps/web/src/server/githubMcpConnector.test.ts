import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FetchTransport, OAuthSecretStore } from '@afk/runtime/infrastructure/providers';
import {
  GITHUB_AUTH_ENDPOINT,
  GITHUB_DEVICE_CODE_ENDPOINT,
  GITHUB_MCP_READONLY_URL,
  GITHUB_MCP_URL,
  GITHUB_READONLY_SCOPES,
  GITHUB_TOKEN_ENDPOINT,
  disconnectGithubMcp,
  finishGithubOAuthCallback,
  getGithubMcpStatus,
  getGithubOAuthLoginStatus,
  invokeGithubMcpAction,
  pollGithubDeviceFlow,
  resetGithubMcpFlowCache,
  resolveGithubMcpUrl,
  startGithubDeviceFlow,
  startGithubOAuthLogin,
} from './githubMcpConnector.js';

function createMemoryStore(): OAuthSecretStore & { value?: string } {
  const store: OAuthSecretStore & { value?: string } = {
    value: undefined,
    async read() { return store.value; },
    async write(next: string) { store.value = next; },
    async remove() { store.value = undefined; },
  };
  return store;
}

function mockFetch(impl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
  return (impl ? vi.fn(impl) : vi.fn()) as unknown as FetchTransport & ReturnType<typeof vi.fn>;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('githubMcpConnector', () => {
  beforeEach(() => {
    resetGithubMcpFlowCache();
  });

  describe('resolveGithubMcpUrl', () => {
    it('routes readonly and readwrite to the official endpoints by default', () => {
      expect(resolveGithubMcpUrl('readonly')).toBe(GITHUB_MCP_READONLY_URL);
      expect(resolveGithubMcpUrl('readwrite')).toBe(GITHUB_MCP_URL);
    });

    it('accepts valid custom https enterprise endpoints', () => {
      expect(resolveGithubMcpUrl('readonly', 'https://copilot.example.com/mcp/readonly')).toBe(
        'https://copilot.example.com/mcp/readonly',
      );
      expect(resolveGithubMcpUrl('readwrite', 'https://copilot.example.com/mcp/')).toBe(
        'https://copilot.example.com/mcp/',
      );
    });

    it('rejects non-https, credentialed, or fragment custom URLs', () => {
      expect(() => resolveGithubMcpUrl('readonly', 'http://copilot.example.com/mcp')).toThrow();
      expect(() => resolveGithubMcpUrl('readonly', 'https://user:pass@copilot.example.com/mcp')).toThrow();
      expect(() => resolveGithubMcpUrl('readonly', 'https://copilot.example.com/mcp#frag')).toThrow();
      expect(() => resolveGithubMcpUrl('readonly', 'not a url')).toThrow();
    });
  });

  describe('OAuth login with fixed clientId (no /register)', () => {
    it('builds authorization URL using fixed clientId without calling /register', async () => {
      const fetchMock = mockFetch();
      const result = await startGithubOAuthLogin(
        {
          redirectUri: 'http://127.0.0.1:4321/api/connectors/oauth/github/callback',
          clientId: 'Iv1.fixedclient123',
        },
        { fetch: fetchMock, env: {} },
      );

      expect(fetchMock).not.toHaveBeenCalled();
      const url = new URL(result.authorizationUrl);
      expect(`${url.origin}${url.pathname}`).toBe(GITHUB_AUTH_ENDPOINT);
      expect(url.searchParams.get('client_id')).toBe('Iv1.fixedclient123');
      expect(url.searchParams.get('scope')).toBe(GITHUB_READONLY_SCOPES);
      expect(url.searchParams.get('state')).toBeTruthy();
      expect(getGithubOAuthLoginStatus(result.flowId).status).toBe('pending');
    });

    it('reads AFK_GITHUB_OAUTH_CLIENT_ID from env when omitted', async () => {
      const result = await startGithubOAuthLogin(
        { redirectUri: 'http://127.0.0.1:4321/api/connectors/oauth/github/callback' },
        { env: { AFK_GITHUB_OAUTH_CLIENT_ID: 'Iv1.fromenv' } },
      );
      const url = new URL(result.authorizationUrl);
      expect(url.searchParams.get('client_id')).toBe('Iv1.fromenv');
    });

    it('returns a clear Chinese error when clientId is missing', async () => {
      await expect(
        startGithubOAuthLogin(
          { redirectUri: 'http://127.0.0.1:4321/api/connectors/oauth/github/callback' },
          { env: {} },
        ),
      ).rejects.toThrow(/AFK_GITHUB_OAUTH_CLIENT_ID.*PAT/);
    });

    it('exchanges callback code for token and writes to Keychain store', async () => {
      const store = createMemoryStore();
      const fetchMock = mockFetch(async (input, init) => {
        expect(String(input)).toBe(GITHUB_TOKEN_ENDPOINT);
        const headers = new Headers(init?.headers);
        expect(headers.get('accept')).toBe('application/json');
        expect(init?.method).toBe('POST');
        return jsonResponse({
          access_token: 'gho_test_secret_token_value',
          token_type: 'bearer',
          scope: 'read:user repo',
        });
      });

      const started = await startGithubOAuthLogin(
        {
          redirectUri: 'http://127.0.0.1:4321/api/connectors/oauth/github/callback',
          clientId: 'Iv1.fixedclient123',
        },
        { fetch: fetchMock, store, env: {} },
      );
      const state = new URL(started.authorizationUrl).searchParams.get('state')!;
      const callback = await finishGithubOAuthCallback(
        { state, code: 'oauth_code_123' },
        { fetch: fetchMock, store, env: {} },
      );

      expect(callback.ok).toBe(true);
      expect(getGithubOAuthLoginStatus(started.flowId).status).toBe('verified');
      expect(store.value).toBeTruthy();
      expect(JSON.parse(store.value!)).toMatchObject({
        accessToken: 'gho_test_secret_token_value',
        tokenType: 'bearer',
        scope: 'read:user repo',
      });
      expect(await getGithubMcpStatus({ store, env: {} })).toMatchObject({
        connected: true,
        mode: 'oauth',
      });

      // State is single-use.
      const replay = await finishGithubOAuthCallback(
        { state, code: 'oauth_code_123' },
        { fetch: fetchMock, store, env: {} },
      );
      expect(replay.ok).toBe(false);

      await disconnectGithubMcp({ store, env: {} });
      expect(store.value).toBeUndefined();
      expect(await getGithubMcpStatus({ store, env: {} })).toEqual({ connected: false });
    });

    it('detects env token in getGithubMcpStatus when Keychain is empty', async () => {
      const store = createMemoryStore();
      expect(await getGithubMcpStatus({ store, env: { GITHUB_TOKEN: 'ghp_env' } })).toEqual({
        connected: true,
        mode: 'env',
      });
    });
  });

  describe('Device Flow', () => {
    it('starts device flow, handles pending/slow_down, and persists token on success', async () => {
      const store = createMemoryStore();
      let pollCount = 0;
      const fetchMock = mockFetch(async (input) => {
        const url = String(input);
        if (url === GITHUB_DEVICE_CODE_ENDPOINT) {
          return jsonResponse({
            device_code: 'dev_code_abc',
            user_code: 'WDJB-MJHT',
            verification_uri: 'https://github.com/login/device',
            expires_in: 900,
            interval: 5,
          });
        }
        if (url === GITHUB_TOKEN_ENDPOINT) {
          pollCount += 1;
          if (pollCount === 1) return jsonResponse({ error: 'authorization_pending' });
          if (pollCount === 2) return jsonResponse({ error: 'slow_down' });
          return jsonResponse({
            access_token: 'gho_device_token_xyz',
            token_type: 'bearer',
            scope: GITHUB_READONLY_SCOPES,
          });
        }
        return jsonResponse({ error: 'unexpected_url' }, 500);
      });

      const started = await startGithubDeviceFlow(
        { clientId: 'Iv1.deviceclient' },
        { fetch: fetchMock, store, env: {} },
      );
      expect(started.userCode).toBe('WDJB-MJHT');
      expect(started.verificationUri).toBe('https://github.com/login/device');

      const pending1 = await pollGithubDeviceFlow(started.flowId, { fetch: fetchMock, store, env: {} });
      expect(pending1).toMatchObject({ status: 'pending', interval: 5 });

      const pending2 = await pollGithubDeviceFlow(started.flowId, { fetch: fetchMock, store, env: {} });
      expect(pending2).toMatchObject({ status: 'pending', interval: 10 });

      const done = await pollGithubDeviceFlow(started.flowId, { fetch: fetchMock, store, env: {} });
      expect(done.status).toBe('verified');
      expect(JSON.parse(store.value!).accessToken).toBe('gho_device_token_xyz');
    });
  });

  describe('invokeGithubMcpAction', () => {
    it('sends Authorization: Bearer with explicit PAT and hits readonly endpoint', async () => {
      const seenAuth: Array<string | null> = [];
      const seenUrls: string[] = [];
      const fetchMock = mockFetch(async (input, init) => {
        seenUrls.push(String(input));
        seenAuth.push(new Headers(init?.headers).get('authorization'));
        const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
        if (body.method === 'initialize') {
          return jsonResponse({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } });
        }
        if (body.method === 'notifications/initialized') {
          return new Response(null, { status: 202 });
        }
        return jsonResponse({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: [{ name: 'get_me', description: 'Current user' }] },
        });
      });

      const result = await invokeGithubMcpAction(
        'tools/list',
        {},
        'readonly',
        { token: 'github_pat_explicit_123', deps: { fetch: fetchMock, env: {} } },
      );

      expect(result.ok).toBe(true);
      expect(result.status).toBe(200);
      expect(seenUrls.every(url => url === GITHUB_MCP_READONLY_URL)).toBe(true);
      expect(seenAuth.every(auth => auth === 'Bearer github_pat_explicit_123')).toBe(true);
    });

    it('blocks write tool calls when access is readonly', async () => {
      const fetchMock = mockFetch();
      const result = await invokeGithubMcpAction(
        'tools/call',
        { name: 'create_issue', arguments: { title: 'x' } },
        'readonly',
        { token: 'github_pat_explicit_123', deps: { fetch: fetchMock, env: {} } },
      );

      expect(result.ok).toBe(false);
      expect(result.status).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
