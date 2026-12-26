import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createConnectorSso, forgetSso, ssoCredential } from './connectorSso.js';
import { createConnectorConfig, readConfiguredConnectors, updateConnectorConfig } from './connectors.js';
import { startConsole } from './http.js';

const id = 'sso-docs';
const url = 'https://docs.example.org/rpc';
const redirect = 'http://127.0.0.1:48731/api/connectors/sso/callback';
const env = {
  AFK_CONNECTOR_SSO_AUTHORIZATION_URL: 'https://login.example.org/authorize',
  AFK_CONNECTOR_SSO_TOKEN_URL: 'https://login.example.org/token',
  AFK_CONNECTOR_SSO_CLIENT_ID: 'web', AFK_CONNECTOR_SSO_RESOURCE_URL: url,
};
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'afk-sso-'));
  vi.stubEnv('HOME', home);
  expect(homedir()).toBe(home);
  createConnectorConfig({ id, pluginId: 'mcp.custom', name: '文档', authMode: 'sso', transport: 'http', url }, home);
});
afterEach(() => {
  forgetSso(id);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('uses separate state and flow IDs, consumes state before exchange, and expires the in-memory grant', async () => {
  vi.useFakeTimers();
  const token = randomBytes(32).toString('hex');
  const exchange = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ access_token: token, expires_in: 15 }));
  const sso = createConnectorSso(env, exchange);
  const { authorizationUrl, flowId } = await sso.start(id, redirect);
  const params = new URL(authorizationUrl).searchParams;
  const state = params.get('state')!;
  expect(state).toHaveLength(43);
  expect(state).not.toBe(flowId);
  expect(params.has('code_verifier')).toBe(false);
  expect(await sso.callback(new URLSearchParams({ state: flowId, code: 'bad' }))).toBe(false);
  expect(sso.status(flowId).status).toBe('pending');
  const callback = new URLSearchParams({ state, code: 'ok' });
  expect(await Promise.all([sso.callback(callback), sso.callback(callback)])).toEqual([true, false]);
  expect(exchange).toHaveBeenCalledTimes(1);
  const [target, init] = exchange.mock.calls[0];
  expect(target).toBe(env.AFK_CONNECTOR_SSO_TOKEN_URL);
  expect(init?.redirect).toBe('error');
  const verifier = (init?.body as URLSearchParams).get('code_verifier')!;
  expect(verifier).toHaveLength(43);
  expect(params.get('code_challenge')).toBe(createHash('sha256').update(verifier).digest('base64url'));
  expect(sso.status(flowId)).toEqual({ status: 'verified', message: '已认证' });
  expect(readConfiguredConnectors()[0]).toMatchObject({ authStatus: 'verified', lastVerifiedAt: expect.any(String) });
  updateConnectorConfig(id, { enabled: false }, home);
  expect(readConfiguredConnectors()[0]).toMatchObject({ enabled: false, authStatus: 'verified' });
  updateConnectorConfig(id, { enabled: true }, home);
  expect(readConfiguredConnectors()[0]).toMatchObject({ enabled: true, authStatus: 'verified' });
  expect(ssoCredential(id, `${url}/other`)).toBeUndefined();
  expect(readFileSync(join(home, '.afk/plugins.yml'), 'utf8').includes(token)).toBe(false);
  vi.advanceTimersByTime(15_000);
  expect(readConfiguredConnectors()[0].authStatus).toBe('failed');
  expect(ssoCredential(id, url)).toBeUndefined();
});

const metadata = {
  issuer: 'https://docs.example.org', authorization_endpoint: 'https://docs.example.org/authorize',
  token_endpoint: 'https://docs.example.org/token', registration_endpoint: 'https://docs.example.org/register',
  code_challenge_methods_supported: ['S256'],
};

it('discovers from the resource origin and registers only a public PKCE client', async () => {
  const request = vi.fn<Parameters<typeof fetch>, Promise<Response>>()
    .mockResolvedValueOnce(Response.json(metadata))
    .mockResolvedValueOnce(Response.json({ client_id: 'dynamic' }, { status: 201 }));
  const flow = await createConnectorSso({}, request).start(id, redirect);
  expect(request).toHaveBeenNthCalledWith(1, `${metadata.issuer}/.well-known/oauth-authorization-server`, expect.objectContaining({ redirect: 'error' }));
  expect(request).toHaveBeenNthCalledWith(2, metadata.registration_endpoint, expect.objectContaining({ method: 'POST', redirect: 'error' }));
  expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toMatchObject({
    redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'],
  });
  const auth = new URL(flow.authorizationUrl);
  expect(auth.searchParams.get('client_id')).toBe('dynamic');
  expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
  expect(readFileSync(join(home, '.afk/plugins.yml'), 'utf8')).not.toContain('dynamic');
});

it('can discover endpoints for an existing client without registering', async () => {
  const request = vi.fn(async () => Response.json(metadata));
  const flow = await createConnectorSso({ AFK_CONNECTOR_SSO_CLIENT_ID: 'existing' }, request).start(id, redirect);
  expect(new URL(flow.authorizationUrl).searchParams.get('client_id')).toBe('existing');
  expect(request).toHaveBeenCalledTimes(1);
});

it.each([
  { issuer: 'https://other.example.org' }, { token_endpoint: 'https://other.example.org/token' },
  { registration_endpoint: 'http://127.0.0.1/register' }, { registration_endpoint: undefined },
  { code_challenge_methods_supported: ['plain'] },
])('rejects unsafe or unsupported metadata before registration: %j', async invalid => {
  const request = vi.fn(async () => Response.json({ ...metadata, ...invalid }));
  await expect(createConnectorSso({}, request).start(id, redirect)).rejects.toThrow(/SSO/);
  expect(request).toHaveBeenCalledTimes(1);
});

it('rejects expired, denied or superseded flows and never accepts a changed resource', async () => {
  vi.useFakeTimers();
  const exchange = vi.fn(async () => Response.json({ access_token: randomBytes(32).toString('hex') }));
  const sso = createConnectorSso(env, exchange);
  async function begin() {
    const flow = await sso.start(id, redirect);
    const state = new URL(flow.authorizationUrl).searchParams.get('state')!;
    return new URLSearchParams({ state, code: 'ok' });
  }
  const expired = await begin();
  vi.advanceTimersByTime(300_000);
  expect(await sso.callback(expired)).toBe(false);
  const old = await begin(), denied = await begin();
  denied.set('error', 'access_denied');
  expect(await sso.callback(old)).toBe(false);
  expect(await sso.callback(denied)).toBe(false);
  expect(exchange).not.toHaveBeenCalled();
  const changed = await begin();
  updateConnectorConfig(id, { url: 'https://other.example.org/rpc' });
  expect(await sso.callback(changed)).toBe(false);
  await expect(begin()).rejects.toThrow(/资源/);
});

it.each(['http://example.org', 'http://[::1]', 'https://user@example.org', 'file:///tmp', 'https://example.org/#fragment'])(
  'rejects untrusted authorization and exchange endpoints: %s', async raw => {
    for (const key of ['AFK_CONNECTOR_SSO_AUTHORIZATION_URL', 'AFK_CONNECTOR_SSO_TOKEN_URL']) {
      await expect(createConnectorSso({ ...env, [key]: raw }).start(id, redirect)).rejects.toThrow(/SSO/);
    }
  },
);

it('requires an active session and CSRF for start, and a session for status even on a local console', async () => {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const app = await startConsole({
    snapshot: async () => ({ projects: [], tasks: [], runs: [], updatedAt: '' }),
    taskDetails: async () => undefined, workspace: async () => undefined, content: async () => undefined,
  }, 0, { skipAuth: true, sessionFile: join(home, 'session.json') });
  try {
    const origin = new URL(app.url).origin;
    const base = `${origin}/api/connectors/sso`;
    const { session, csrf } = await (await fetch(`${origin}/api/session`, { method: 'POST', headers: { origin } })).json();
    const start = (authorization: string, key: string) => fetch(`${base}/start`, {
      method: 'POST', headers: { authorization, 'x-afk-csrf': key, 'content-type': 'application/json' },
      body: JSON.stringify({ connectorId: id }),
    });
    expect((await start('', csrf)).status).toBe(401);
    expect((await start(`Bearer ${session}`, 'wrong')).status).toBe(403);
    expect((await start(`Bearer ${session}`, csrf)).status).toBe(200);
    expect((await fetch(`${base}/status?flowId=unknown`)).status).toBe(401);
    expect((await fetch(`${base}/callback?state=unknown&code=abc`)).status).toBe(400);
  } finally { app.server.close(); }
});
