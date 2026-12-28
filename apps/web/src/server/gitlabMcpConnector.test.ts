import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FetchTransport, OAuthSecretStore } from '@afk/runtime/infrastructure/providers';
import {
  DEFAULT_GITLAB_MCP_URL,
  GITLAB_MCP_SCOPE,
  discoverGitlabOAuth,
  disconnectGitlabMcp,
  finishGitlabOAuthCallback,
  getGitlabMcpStatus,
  getGitlabOAuthLoginStatus,
  invokeGitlabMcpAction,
  normalizeGitlabMcpUrl,
  resetGitlabMcpFlowCache,
  startGitlabOAuthLogin,
} from './gitlabMcpConnector.js';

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

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function wisgitMetadata(overrides: Record<string, unknown> = {}) {
  return {
    issuer: 'https://wisgit.qihoo.net',
    authorization_endpoint: 'https://wisgit.qihoo.net/oauth/authorize',
    token_endpoint: 'https://wisgit.qihoo.net/oauth/token',
    revocation_endpoint: 'https://wisgit.qihoo.net/oauth/revoke',
    registration_endpoint: 'https://wisgit.qihoo.net/oauth/register',
    scopes_supported: ['api', 'read_api', 'mcp'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    ...overrides,
  };
}

describe('gitlabMcpConnector', () => {
  beforeEach(() => {
    resetGitlabMcpFlowCache();
  });

  describe('normalizeGitlabMcpUrl', () => {
    it('normalizes empty, hostname, origin, and full MCP URLs', () => {
      expect(normalizeGitlabMcpUrl()).toBe(DEFAULT_GITLAB_MCP_URL);
      expect(normalizeGitlabMcpUrl('   ')).toBe(DEFAULT_GITLAB_MCP_URL);
      expect(normalizeGitlabMcpUrl('wisgit.qihoo.net')).toBe('https://wisgit.qihoo.net/api/v4/mcp');
      expect(normalizeGitlabMcpUrl('https://wisgit.qihoo.net')).toBe('https://wisgit.qihoo.net/api/v4/mcp');
      expect(normalizeGitlabMcpUrl('https://wisgit.qihoo.net/')).toBe('https://wisgit.qihoo.net/api/v4/mcp');
      expect(normalizeGitlabMcpUrl('https://wisgit.qihoo.net/api/v4/mcp')).toBe('https://wisgit.qihoo.net/api/v4/mcp');
      expect(normalizeGitlabMcpUrl('https://wisgit.qihoo.net/api/v4/orbit/mcp')).toBe(
        'https://wisgit.qihoo.net/api/v4/orbit/mcp',
      );
      expect(normalizeGitlabMcpUrl('http://127.0.0.1:8080/api/v4/mcp')).toBe('http://127.0.0.1:8080/api/v4/mcp');
    });

    it('rejects non-https remote URLs, credentials, and fragments', () => {
      expect(() => normalizeGitlabMcpUrl('http://wisgit.qihoo.net/api/v4/mcp')).toThrow();
      expect(() => normalizeGitlabMcpUrl('https://user:pass@wisgit.qihoo.net/api/v4/mcp')).toThrow();
      expect(() => normalizeGitlabMcpUrl('https://wisgit.qihoo.net/api/v4/mcp#section')).toThrow();
      expect(() => normalizeGitlabMcpUrl('ftp://wisgit.qihoo.net/api/v4/mcp')).toThrow();
    });
  });

  describe('discoverGitlabOAuth', () => {
    it('sends Accept: application/json and detects supportsPublicDcr: false', async () => {
      const requests: Array<{ url: string; accept: string | null }> = [];
      const fetchMock = mockFetch(async (input, init) => {
        const url = String(input);
        requests.push({ url, accept: new Headers(init?.headers).get('accept') });
        if (url === 'https://wisgit.qihoo.net/.well-known/oauth-protected-resource/api/v4/mcp') {
          return jsonResponse({
            resource: 'https://wisgit.qihoo.net/api/v4/mcp',
            authorization_servers: ['https://wisgit.qihoo.net'],
          });
        }
        if (url === 'https://wisgit.qihoo.net/.well-known/oauth-authorization-server') {
          return jsonResponse(wisgitMetadata());
        }
        return jsonResponse({ error: 'not found' }, 404);
      });

      const meta = await discoverGitlabOAuth('wisgit.qihoo.net', fetchMock);
      expect(requests.map(r => r.url)).toEqual([
        'https://wisgit.qihoo.net/.well-known/oauth-protected-resource/api/v4/mcp',
        'https://wisgit.qihoo.net/.well-known/oauth-authorization-server',
      ]);
      expect(requests.every(r => r.accept === 'application/json')).toBe(true);
      expect(meta).toMatchObject({
        mcpUrl: 'https://wisgit.qihoo.net/api/v4/mcp',
        issuer: 'https://wisgit.qihoo.net',
        authorizationEndpoint: 'https://wisgit.qihoo.net/oauth/authorize',
        tokenEndpoint: 'https://wisgit.qihoo.net/oauth/token',
        revocationEndpoint: 'https://wisgit.qihoo.net/oauth/revoke',
        registrationEndpoint: 'https://wisgit.qihoo.net/oauth/register',
        supportsPublicDcr: false,
      });
    });

    it('rejects authorization endpoints on a different origin', async () => {
      const fetchMock = mockFetch(async (input) => {
        if (String(input).includes('oauth-protected-resource')) {
          return jsonResponse({ authorization_servers: ['https://wisgit.qihoo.net'] });
        }
        return jsonResponse(wisgitMetadata({ authorization_endpoint: 'https://evil.example/oauth/authorize' }));
      });
      await expect(discoverGitlabOAuth('https://wisgit.qihoo.net/api/v4/mcp', fetchMock)).rejects.toThrow();
    });
  });

  describe('startGitlabOAuthLogin', () => {
    it('uses fixed clientId and skips /register completely', async () => {
      const calledUrls: string[] = [];
      const fetchMock = mockFetch(async (input) => {
        const url = String(input);
        calledUrls.push(url);
        if (url.includes('oauth-protected-resource')) {
          return jsonResponse({ authorization_servers: ['https://wisgit.qihoo.net'] });
        }
        if (url.includes('oauth-authorization-server')) {
          return jsonResponse(wisgitMetadata());
        }
        throw new Error(`Unexpected call to ${url}`);
      });

      const started = await startGitlabOAuthLogin(
        {
          connectorId: 'gitlab-wisgit',
          mcpUrl: 'wisgit.qihoo.net',
          redirectUri: 'http://127.0.0.1:4321/api/connectors/oauth/gitlab/callback',
          clientId: 'gl_fixed_app_id',
        },
        { fetch: fetchMock, env: {} },
      );

      expect(started.usedDcr).toBe(false);
      expect(calledUrls.some(url => url.includes('/register'))).toBe(false);
      const authUrl = new URL(started.authorizationUrl);
      expect(`${authUrl.origin}${authUrl.pathname}`).toBe('https://wisgit.qihoo.net/oauth/authorize');
      expect(authUrl.searchParams.get('client_id')).toBe('gl_fixed_app_id');
      expect(authUrl.searchParams.get('scope')).toBe(GITLAB_MCP_SCOPE);
      expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    });

    it('falls back to DCR when clientId is omitted and reports a clear Chinese error on failure', async () => {
      const fetchMock = mockFetch(async (input) => {
        const url = String(input);
        if (url.includes('oauth-protected-resource')) {
          return jsonResponse({ authorization_servers: ['https://gitlab.example.com'] });
        }
        if (url.includes('oauth-authorization-server')) {
          return jsonResponse(
            wisgitMetadata({
              issuer: 'https://gitlab.example.com',
              authorization_endpoint: 'https://gitlab.example.com/oauth/authorize',
              token_endpoint: 'https://gitlab.example.com/oauth/token',
              revocation_endpoint: 'https://gitlab.example.com/oauth/revoke',
              registration_endpoint: 'https://gitlab.example.com/oauth/register',
              token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
            }),
          );
        }
        if (url === 'https://gitlab.example.com/oauth/register') {
          return jsonResponse({ error: 'registration_disabled' }, 403);
        }
        return jsonResponse({}, 404);
      });

      await expect(
        startGitlabOAuthLogin(
          {
            connectorId: 'gitlab-self',
            mcpUrl: 'gitlab.example.com',
            redirectUri: 'http://127.0.0.1:4321/api/connectors/oauth/gitlab/callback',
          },
          { fetch: fetchMock, env: {} },
        ),
      ).rejects.toThrow(/AFK_GITLAB_OAUTH_CLIENT_ID.*PAT/);
    });
  });

  describe('callback, refresh, and PAT invocation', () => {
    it('exchanges authorization code with PKCE code_verifier and saves session', async () => {
      const store = createMemoryStore();
      const fetchMock = mockFetch(async (input, init) => {
        const url = String(input);
        if (url.includes('oauth-protected-resource')) {
          return jsonResponse({ authorization_servers: ['https://wisgit.qihoo.net'] });
        }
        if (url.includes('oauth-authorization-server')) {
          return jsonResponse(wisgitMetadata());
        }
        if (url === 'https://wisgit.qihoo.net/oauth/token') {
          const body = new URLSearchParams(String(init?.body));
          expect(body.get('grant_type')).toBe('authorization_code');
          expect(body.get('code')).toBe('gl_code_456');
          expect(body.get('code_verifier')).toBeTruthy();
          expect(body.get('client_id')).toBe('gl_fixed_app_id');
          return jsonResponse({
            access_token: 'gl_access_token_1',
            refresh_token: 'gl_refresh_token_1',
            expires_in: 3600,
            scope: 'mcp',
          });
        }
        return jsonResponse({}, 200);
      });

      const started = await startGitlabOAuthLogin(
        {
          connectorId: 'gitlab-wisgit',
          mcpUrl: 'wisgit.qihoo.net',
          redirectUri: 'http://127.0.0.1:4321/api/connectors/oauth/gitlab/callback',
          clientId: 'gl_fixed_app_id',
        },
        { fetch: fetchMock, store, env: {} },
      );

      const state = new URL(started.authorizationUrl).searchParams.get('state')!;
      const finished = await finishGitlabOAuthCallback(
        { connectorId: 'gitlab-wisgit', state, code: 'gl_code_456' },
        { fetch: fetchMock, store, env: {} },
      );
      expect(finished.ok).toBe(true);
      expect(getGitlabOAuthLoginStatus('gitlab-wisgit', started.flowId).status).toBe('verified');
      expect(await getGitlabMcpStatus('gitlab-wisgit', { store, env: {} })).toMatchObject({
        connected: true,
        mcpUrl: 'https://wisgit.qihoo.net/api/v4/mcp',
        scope: 'mcp',
      });

      await disconnectGitlabMcp('gitlab-wisgit', { fetch: fetchMock, store, env: {} });
      expect(store.value).toBeUndefined();
    });

    it('invokes MCP endpoint with explicit PAT and Authorization: Bearer', async () => {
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
          result: { tools: [{ name: 'get_project', description: 'Read project info' }] },
        });
      });

      const result = await invokeGitlabMcpAction(
        'gitlab-wisgit',
        'tools/list',
        {},
        'readonly',
        {
          mcpUrl: 'wisgit.qihoo.net',
          token: 'glpat_test_pat_123',
          deps: { fetch: fetchMock, env: {} },
        },
      );

      expect(result.ok).toBe(true);
      expect(seenUrls.every(url => url === 'https://wisgit.qihoo.net/api/v4/mcp')).toBe(true);
      expect(seenAuth.every(auth => auth === 'Bearer glpat_test_pat_123')).toBe(true);
    });
  });
});
