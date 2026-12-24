import { createHash, randomUUID } from 'node:crypto';
import { readPluginConfiguration } from '@afk/runtime/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { oauthProviders, type OAuthConnectorId } from '../builtinOAuthSpecs.js';
import { createConnectorConfig, readConfiguredConnectors } from './connectors.js';
import { BUILTIN_OAUTH_MCP_SPECS, getLoginStatus, handleCallback, invoke, logout, startLogin, status } from './builtinOAuthMcp.js';

const callback = (id: OAuthConnectorId) => `http://127.0.0.1:48731/api/connectors/oauth/${id}/callback`;
function fixture(id: OAuthConnectorId, registration: Record<string, string> = {}) {
  const spec = BUILTIN_OAUTH_MCP_SPECS[id];
  let saved: string | undefined, clock = Date.now(), refreshes = 0;
  const access = randomUUID(), refresh = randomUUID();
  const calls: string[] = [];
  const store = {
    async read() { return saved; },
    async write(value: string) { saved = value; },
    async remove() { saved = undefined; },
  };
  let challenge = '';
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    expect(init?.redirect).toBe('error');
    if (url.endsWith('/.well-known/oauth-authorization-server')) {
      return Response.json({ issuer: spec.issuer, token_endpoint: spec.tokenEndpoint + '/discovered', code_challenge_methods_supported: ['S256'] });
    }
    if (url === spec.registrationEndpoint) {
      expect(JSON.parse(String(init?.body))).toMatchObject({ client_name: 'AFK Web Console', grant_types: id === 'clickup' ? ['authorization_code'] : ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none', redirect_uris: [callback(id)] });
      return Response.json({ client_id: 'public', ...registration }, { status: 201 });
    }
    if (url === spec.tokenEndpoint + '/discovered') {
      const body = new URLSearchParams(String(init?.body));
      expect(body.has('client_secret')).toBe(false);
      expect(body.get('resource')).toBe(spec.resource ?? spec.mcpUrl);
      if (body.get('grant_type') === 'refresh_token') {
        expect(body.get('refresh_token') === refresh).toBe(true);
        refreshes++;
        return Response.json({ access_token: access, expires_in: 3600 });
      }
      expect(body.get('redirect_uri')).toBe(callback(id));
      challenge = createHash('sha256').update(body.get('code_verifier')!).digest('base64url');
      return Response.json({ access_token: access, refresh_token: refresh, expires_in: 120 });
    }
    if (url === spec.revocationEndpoint) throw new Error('offline');
    expect(url).toBe(spec.mcpUrl);
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization') === `Bearer ${access}`).toBe(true);
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    const body = JSON.parse(String(init?.body));
    calls.push(body.method);
    if (body.method === 'initialize') return Response.json({ id: 1, result: { protocolVersion: '2025-06-18' } }, { headers: { 'mcp-session-id': 'session' } });
    expect(headers.get('mcp-session-id')).toBe('session');
    expect(headers.get('mcp-protocol-version')).toBe('2025-06-18');
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const result = body.method === 'tools/list' ? { tools: [{ name: spec.readonlyTools[0] }] } : { content: [{ text: `${access} ${refresh}` }] };
    return new Response(`data: {"method":"progress"}\n\ndata: ${JSON.stringify({ id: 2, result })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  };
  const deps = { store, fetch: transport, now: () => clock };
  async function begin(connectorId?: string) {
    const flow = await startLogin(id, { redirectUri: callback(id), connectorId }, deps);
    const auth = new URL(flow.authorizationUrl);
    const endpoint = new URL(spec.authorizationEndpoint);
    expect(auth.origin + auth.pathname).toBe(endpoint.origin + endpoint.pathname);
    expect(auth.searchParams.get('scope')).toBe(spec.scope ?? null);
    expect(auth.searchParams.get('resource')).toBe(spec.resource ?? spec.mcpUrl);
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
    const params = new URLSearchParams({ state: auth.searchParams.get('state')!, code: 'code' });
    return { flow, params, auth };
  }
  return { deps, begin, calls, advance(ms: number) { clock += ms; }, get refreshes() { return refreshes; },
    get challenge() { return challenge; }, safe(value: unknown) { return ![access, refresh].some(part => JSON.stringify(value).includes(part)); } };
}

it.each([
  ['hugging-face', 'https://huggingface.co/mcp', 'hub_repo_details'],
  ['airtable', 'https://mcp.airtable.com/mcp', 'list_records'],
  ['gitlab', 'https://gitlab.com/api/v4/mcp', 'get_merge_request'],
  ['railway', 'https://mcp.railway.com', 'list-projects'],
  ['clickup', 'https://mcp.clickup.com/mcp', 'clickup_get_task'],
  ['sanity', 'https://mcp.sanity.io', 'get_document'],
  ['amplitude', 'https://mcp.amplitude.com/mcp', 'get_amplitude_charts'],
  ['grafana', 'https://mcp.grafana.com/mcp', 'search_dashboards'],
])('uses the official %s resource and explicit read-only tools', (id, mcpUrl, tool) => {
  const spec = oauthProviders.find(provider => provider.id === id)!;
  expect(spec.mcpUrl).toBe(mcpUrl);
  expect(spec.samplePrompts).toHaveLength(4);
  expect(spec.readonlyTools).toContain(tool);
  expect(spec.readonlyTools.every(name => !/create|update|delete|execute|write|save|deploy-|patch/.test(name))).toBe(true);
});

describe.each(oauthProviders)('$name OAuth', spec => {
  it('binds DCR, PKCE, Keychain state and persisted verification to one connector', async () => {
    const { id, pluginId, name } = spec;
    const f = fixture(id);
    expect(spec.keychainService).toBe(`afk.connector.${id}`);
    const c = createConnectorConfig({ pluginId, name });
    expect(c).toMatchObject({ connectorKind: 'mcp', authMode: 'sso', authStatus: 'unverified', accessLevel: 'readonly' });
    const { flow, params, auth } = await f.begin(c.id);
    expect(getLoginStatus(id, flow.flowId, f.deps).status).toBe('pending');
    const outcomes = await Promise.all([handleCallback(id, params, f.deps), handleCallback(id, params, f.deps)]);
    expect(outcomes.map(o => o.ok)).toEqual([true, false]);
    expect(f.challenge === auth.searchParams.get('code_challenge')).toBe(true);
    expect(getLoginStatus(id, flow.flowId, f.deps).status).toBe('verified');
    const check = () => readConfiguredConnectors().find(item => item.id === c.id)?.authStatus;
    expect(check()).toBe('verified');
    expect(f.safe([readPluginConfiguration(), outcomes, await status(id, f.deps)])).toBe(true);
    const before = f.calls.length;
    expect((await invoke(id, 'tools/call', { name: 'create_issue' }, 'readonly', f.deps)).status).toBe(403);
    expect(f.calls).toHaveLength(before);
    f.advance(130_000);
    const [a, b] = await Promise.all([invoke(id, 'tools/list', {}, 'readonly', f.deps), invoke(id, 'tools/call', { name: spec.readonlyTools[0] }, 'readonly', f.deps)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(f.calls).toContain('tools/call');
    expect(f.refreshes).toBe(1);
    expect(f.safe([a, b])).toBe(true);
    const beforeLogout = f.calls.length;
    await logout(id, c.id, f.deps);
    expect(f.calls.slice(beforeLogout)).toEqual(spec.revocationEndpoint ? [spec.revocationEndpoint] : []);
    expect(await f.deps.store.read() === undefined).toBe(true);
    expect(check()).toBe('failed');
    expect((await status(id, f.deps)).connected).toBe(false);
  });
});

it('rejects invalid redirects, cross-provider state, duplicate code, issuer mismatch and expired flows', async () => {
  const f = fixture('linear');
  await expect(startLogin('linear', { redirectUri: callback('stripe') }, f.deps)).rejects.toThrow('回调');
  const { params, flow } = await f.begin();
  expect((await handleCallback('stripe', params, f.deps)).ok).toBe(false);
  params.append('code', 'extra');
  expect((await handleCallback('linear', params, f.deps)).ok).toBe(false);
  expect(getLoginStatus('linear', flow.flowId, f.deps).status).toBe('failed');
  const second = await f.begin();
  second.params.set('iss', 'https://example.org');
  expect((await handleCallback('linear', second.params, f.deps)).ok).toBe(false);
  const third = await f.begin();
  f.advance(300_001);
  expect((await handleCallback('linear', third.params, f.deps)).ok).toBe(false);
  expect(f.calls).toHaveLength(6);
});

it('rejects foreign discovery endpoints and surfaces only the public DCR status on fallback', async () => {
  const options = { redirectUri: callback('figma') };
  await expect(startLogin('figma', options, { fetch: async () => Response.json({ token_endpoint: 'https://example.org' }) })).rejects.toThrow('元数据');
  await expect(startLogin('figma', options, { fetch: async url => String(url).includes('.well-known')
    ? new Response(null, { status: 404 }) : new Response('private upstream detail', { status: 403 }) })).rejects.toThrow(/^Figma 公共客户端注册失败（HTTP 403）。$/);
});

it('asks for reauthorization on refresh failure and never passes a rejected token to the provider', async () => {
  const f = fixture('stripe');
  const { params } = await f.begin();
  await handleCallback('stripe', params, f.deps);
  f.advance(160_000);
  const result = await invoke('stripe', 'tools/list', {}, 'readonly', { ...f.deps, fetch: async () => Response.json({}, { status: 400 }) });
  expect(result).toMatchObject({ status: 401, error: expect.stringContaining('重新授权') });
  expect(f.calls).not.toContain('initialize');
});

it('uses only the public client ID when Neon explicitly registers method none', async () => {
  const extra = randomUUID();
  const f = fixture('neon', { token_endpoint_auth_method: 'none', client_secret: extra });
  const { flow, params } = await f.begin();
  expect(flow.authorizationUrl.includes(extra)).toBe(false);
  expect((await handleCallback('neon', params, f.deps)).ok).toBe(true);
  expect((await f.deps.store.read())?.includes(extra)).toBe(false);
});

it('rejects confidential or ambiguous registration responses', async () => {
  const client_secret = randomUUID();
  await expect(fixture('linear', { client_secret }).begin()).rejects.toThrow('公共客户端');
  await expect(fixture('linear', { client_secret, token_endpoint_auth_method: 'none' }).begin()).rejects.toThrow('公共客户端');
  await expect(fixture('neon', { client_secret }).begin()).rejects.toThrow('公共客户端');
  await expect(fixture('neon', { client_secret, token_endpoint_auth_method: 'client_secret_post' }).begin()).rejects.toThrow('公共客户端');
});

it('blocks tools that mix reads with writes or accept arbitrary queries in readonly mode', async () => {
  for (const [id, name] of [['square', 'make_api_request'], ['webflow', 'data_pages_tool'], ['neon', 'run_sql'],
    ['prisma', 'execute_sql'], ['zapier', 'execute_zapier_write_action']] as const) {
    const f = fixture(id);
    expect((await invoke(id, 'tools/call', { name }, 'readonly', f.deps)).status).toBe(403);
    expect(f.calls).toHaveLength(0);
  }
});

it('refreshes once on HTTP 401 and does not report a twice-rejected session as connected', async () => {
  const f = fixture('linear');
  const { params } = await f.begin();
  await handleCallback('linear', params, f.deps);
  let attempts = 0;
  const result = await invoke('linear', 'tools/list', {}, 'readonly', {
    ...f.deps, fetch: async (url, init) => {
      if (String(url) !== BUILTIN_OAUTH_MCP_SPECS.linear.mcpUrl) return f.deps.fetch(url, init);
      attempts++;
      return new Response(null, { status: 401 });
    },
  });
  expect(result.status).toBe(401);
  expect([attempts, f.refreshes]).toEqual([2, 1]);
  expect((await status('linear', f.deps)).connected).toBe(false);
});
