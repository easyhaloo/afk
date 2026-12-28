import { createHash, randomBytes } from 'node:crypto';
import type { FetchTransport, OAuthSecretStore } from '@afk/runtime/infrastructure/providers';
import { BUILTIN_OAUTH_MCP_SPECS, type OAuthConnectorId } from '../builtinOAuthSpecs.js';
import type { ConnectorAccessLevel } from '../model.js';
import { readMcpJson as json, requestMcpTool, sanitizeValue } from './connectorGateway.js';
import { createConnectorSecretStore } from './connectorSecretStore.js';
import { readConfiguredConnectors, recordConnectorVerification } from './connectors.js';

export { BUILTIN_OAUTH_MCP_SPECS };
type Spec = typeof BUILTIN_OAUTH_MCP_SPECS[OAuthConnectorId];
interface Deps { fetch?: FetchTransport; store?: OAuthSecretStore; now?: () => number; homeDir?: string }
interface Client {
  clientId: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  connectorId?: string;
}
interface Flow extends Client {
  flowId: string;
  state?: string;
  verifier: string;
  redirectUri: string;
  expiresAt: number;
  status: 'pending' | 'failed' | 'verified';
  message: string;
}
interface Session extends Client { accessToken: string; refreshToken?: string; expiresAt?: number }
const flows = new Map<OAuthConnectorId, Flow>();
const nonce = () => randomBytes(32).toString('base64url');
const now = (deps: Deps) => (deps.now ?? Date.now)();
const keychain = (spec: Spec, deps: Deps) => deps.store ?? createConnectorSecretStore(spec.keychainService, spec.name);
const clientName = 'AFK Web Console';

// Serialize rotating refresh tokens, callback writes and disconnects per Keychain service.
const pending = new Map<OAuthConnectorId, Promise<void>>();
async function exclusive<T>(id: OAuthConnectorId, operation: () => Promise<T>): Promise<T> {
  const previous = pending.get(id);
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  pending.set(id, promise);
  await previous;
  try { return await operation(); } finally {
    release();
    if (pending.get(id) === promise) pending.delete(id);
  }
}

function endpoint(value: unknown, fallback: string) {
  if (value === undefined) return fallback;
  if (typeof value === 'string') {
    const url = new URL(value);
    if (url.origin === new URL(fallback).origin && !url.username && !url.password && !url.hash) return url.href;
  }
  throw new Error('不可信的授权端点。');
}

async function discover(spec: Spec, transport: FetchTransport) {
  const url = new URL('/.well-known/oauth-authorization-server', spec.mcpUrl);
  const response = await transport(url, { redirect: 'error', signal: AbortSignal.timeout(6000) }).catch(() => undefined);
  if (!response?.ok) return spec;
  const meta = await json(response);
  if ((meta.issuer !== undefined && meta.issuer !== spec.issuer) ||
      (Array.isArray(meta.code_challenge_methods_supported) && !meta.code_challenge_methods_supported.includes('S256'))) {
    throw new Error('授权服务器元数据不匹配。');
  }
  return {
    authorizationEndpoint: endpoint(meta.authorization_endpoint, spec.authorizationEndpoint),
    registrationEndpoint: endpoint(meta.registration_endpoint, spec.registrationEndpoint),
    tokenEndpoint: endpoint(meta.token_endpoint, spec.tokenEndpoint),
    revocationEndpoint: spec.revocationEndpoint && endpoint(meta.revocation_endpoint, spec.revocationEndpoint),
  };
}

export async function startLogin(id: OAuthConnectorId, options: { redirectUri: string; connectorId?: string }, deps: Deps = {}) {
  const spec = BUILTIN_OAUTH_MCP_SPECS[id];
  const { redirectUri, connectorId } = options;
  const redirect = new URL(redirectUri);
  if (redirect.protocol !== 'http:' || redirect.hostname !== '127.0.0.1' || !redirect.port ||
      redirectUri !== `${redirect.origin}/api/connectors/oauth/${id}/callback`) throw new Error('无效的本机回调地址。');
  const transport = deps.fetch ?? fetch;
  const endpoints = await discover(spec, transport).catch(() => { throw new Error(`${spec.name} 授权服务器元数据无效。`); });
  const registration = await transport(endpoints.registrationEndpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri],
      grant_types: spec.authorizationCodeOnly ? ['authorization_code'] : ['authorization_code', 'refresh_token'],
      response_types: ['code'], token_endpoint_auth_method: 'none' }),
  }).catch(() => undefined);
  if (!registration?.ok) throw new Error(`${spec.name} 公共客户端注册失败（${registration ? `HTTP ${registration.status}` : '网络异常'}）。`);
  const registered = await json(registration).catch(() => undefined);
  const clientId = registered?.client_id;
  // Neon also issues a credential for explicit public registrations. Never retain or send it.
  const method = registered?.token_endpoint_auth_method;
  const ignoreExtra = spec.ignoreExtraSecretForPublicClient && method === 'none';
  if (typeof clientId !== 'string' || !clientId.trim() || (method !== undefined && method !== 'none') ||
      (registered?.client_secret !== undefined && !ignoreExtra)) {
    throw new Error(`${spec.name} 未返回可用的公共客户端。`);
  }
  const flowId = nonce(), verifier = nonce(), state = nonce();
  const auth = new URL(endpoints.authorizationEndpoint);
  auth.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    resource: spec.resource ?? spec.mcpUrl, ...(spec.scope && { scope: spec.scope }),
  }).toString();
  flows.set(id, { flowId, state, verifier, redirectUri, clientId, connectorId, tokenEndpoint: endpoints.tokenEndpoint,
    revocationEndpoint: endpoints.revocationEndpoint, expiresAt: now(deps) + 300_000, status: 'pending', message: `等待 ${spec.name} 授权…` });
  return { flowId, authorizationUrl: auth.href };
}

export function getLoginStatus(id: OAuthConnectorId, flowId: string, deps: Deps = {}) {
  const flow = flows.get(id);
  if (!flow || flow.flowId !== flowId || flow.expiresAt <= now(deps)) return { status: 'failed', message: '授权会话已过期，请重试。' };
  return { status: flow.status, message: flow.message };
}

function form(url: string, data: Record<string, string>, deps: Deps) {
  return (deps.fetch ?? fetch)(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data).toString() });
}

async function exchange(spec: Spec, client: Client, grant: Record<string, string>, deps: Deps): Promise<Session> {
  const response = await form(endpoint(client.tokenEndpoint, spec.tokenEndpoint), {
    ...grant, client_id: client.clientId, resource: spec.resource ?? spec.mcpUrl,
  }, deps);
  if (!response.ok) throw new Error('令牌请求失败。');
  const result = await json(response);
  if (typeof result.access_token !== 'string' || !result.access_token.trim() || result.error) throw new Error('未返回有效令牌。');
  const ttl = Number(result.expires_in);
  if (result.expires_in !== undefined && (!Number.isFinite(ttl) || ttl <= 0)) throw new Error('令牌有效期错误。');
  return { clientId: client.clientId, connectorId: client.connectorId, tokenEndpoint: client.tokenEndpoint,
    revocationEndpoint: client.revocationEndpoint, accessToken: result.access_token,
    refreshToken: typeof result.refresh_token === 'string' && result.refresh_token ? result.refresh_token : grant.refresh_token,
    expiresAt: ttl ? now(deps) + Math.min(ttl, 31536000) * 1000 : undefined };
}

function verify(spec: Spec, connectorId: string | undefined, ok: boolean, deps: Deps) {
  if (!connectorId) return;
  const connector = readConfiguredConnectors(deps.homeDir).find(c => c.id === connectorId && c.providerPluginId === spec.pluginId);
  if (connector) recordConnectorVerification(connectorId, ok, deps.homeDir);
  else if (ok) throw new Error('连接器配置已变更。');
}

export async function handleCallback(id: OAuthConnectorId, params: URLSearchParams, deps: Deps = {}) {
  const spec = BUILTIN_OAUTH_MCP_SPECS[id];
  const flow = flows.get(id);
  if (!flow?.state || flow.expiresAt <= now(deps) || params.getAll('state').length !== 1 || params.get('state') !== flow.state) {
    return { ok: false, message: '授权状态无效、已使用或已过期。' };
  }
  delete flow.state;
  const code = params.get('code');
  const fail = (message: string) => {
    flow.status = 'failed';
    flow.message = message;
    return { ok: false, message };
  };
  if (!code?.trim() || code.length > 4096 || params.has('error') || params.getAll('code').length !== 1 ||
      (params.has('iss') && (params.getAll('iss').length !== 1 || params.get('iss') !== spec.issuer))) {
    return fail(`${spec.name} 授权已取消或回调无效。`);
  }
  return exclusive(id, async () => {
    try {
      const session = await exchange(spec, flow, { grant_type: 'authorization_code', code, code_verifier: flow.verifier, redirect_uri: flow.redirectUri }, deps);
      if (flows.get(id) !== flow || flow.expiresAt <= now(deps)) return fail('授权会话已过期。');
      const store = keychain(spec, deps);
      await store.write(JSON.stringify(session));
      try { verify(spec, flow.connectorId, true, deps); } catch (error) {
        await store.remove();
        throw error;
      }
      flow.status = 'verified';
      flow.message = '已认证';
      return { ok: true, message: `${spec.name} 授权成功，可以关闭此窗口。` };
    } catch { return fail(`${spec.name} 授权失败，请检查 macOS 钥匙串后重新授权。`); }
  });
}

async function readSession(store: OAuthSecretStore): Promise<Session | undefined> {
  const raw = await store.read();
  if (!raw) return;
  const data = JSON.parse(raw);
  if (typeof data?.accessToken === 'string' && data.accessToken && typeof data.clientId === 'string') return data;
}

function validSession(spec: Spec, deps: Deps, rejected?: string, retry = true) {
  return exclusive(spec.id, async () => {
    const store = keychain(spec, deps);
    const session = await readSession(store);
    if (!session) return;
    if (session.connectorId && !readConfiguredConnectors(deps.homeDir).some(c =>
      c.id === session.connectorId && c.providerPluginId === spec.pluginId && c.authStatus === 'verified')) return;
    if (session.accessToken !== rejected && (!session.expiresAt || session.expiresAt > now(deps) + 15_000)) return session;
    if (retry && session.refreshToken) {
      try {
        const next = await exchange(spec, session, { grant_type: 'refresh_token', refresh_token: session.refreshToken }, deps);
        await store.write(JSON.stringify(next));
        return next;
      } catch { /* Do not expose upstream error bodies or Keychain data. */ }
    }
    verify(spec, session.connectorId, false, deps);
    if (rejected || !session.refreshToken) await store.remove();
  });
}

export async function status(id: OAuthConnectorId, deps: Deps = {}) {
  const session = await validSession(BUILTIN_OAUTH_MCP_SPECS[id], deps);
  return { connected: !!session, ...(session?.expiresAt && { expiresAt: new Date(session.expiresAt).toISOString() }) };
}

export async function logout(id: OAuthConnectorId, connectorId?: string, deps: Deps = {}) {
  flows.delete(id);
  const spec = BUILTIN_OAUTH_MCP_SPECS[id];
  await exclusive(id, async () => {
    const store = keychain(spec, deps);
    const session = await readSession(store).catch(() => undefined);
    await store.remove();
    verify(spec, connectorId ?? session?.connectorId, false, deps);
    if (!session || !spec.revocationEndpoint) return;
    try {
      const url = endpoint(session.revocationEndpoint, spec.revocationEndpoint);
      const token_type_hint = session.refreshToken ? 'refresh_token' : 'access_token';
      await form(url, { client_id: session.clientId, token: session.refreshToken ?? session.accessToken, token_type_hint,
        ...(url === session.tokenEndpoint && { grant_type: 'revoke_token' }) }, deps);
    } catch { /* Local disconnect must succeed even when revocation is unavailable. */ }
  });
}

export async function invoke(id: OAuthConnectorId, method: string, params: Record<string, unknown> = {},
  accessLevel: ConnectorAccessLevel = 'readonly', deps: Deps = {}) {
  const spec = BUILTIN_OAUTH_MCP_SPECS[id];
  if (method !== 'tools/list' && method !== 'tools/call') return { ok: false, status: 400, error: '不支持的调用方式。' };
  if (method === 'tools/call' && accessLevel !== 'readwrite' && (typeof params.name !== 'string' || !spec.readonlyTools.includes(params.name))) {
    return { ok: false, status: 403, error: `${spec.name} 当前只读，已阻止写入或未知操作。` };
  }
  const unauthorized = { ok: false, status: 401, error: `请在设置中重新授权 ${spec.name}。` };
  try {
    let session = await validSession(spec, deps);
    for (let attempt = 0; session && attempt < 2; attempt++) {
      try {
        const payload = await requestMcpTool(spec.mcpUrl, session.accessToken, method, params, deps.fetch ?? fetch, AbortSignal.timeout(20_000));
        const data = sanitizeValue(sanitizeValue(payload, session.accessToken), session.refreshToken);
        return { ok: true, status: 200, data };
      } catch (error) {
        if (error !== 401) throw error;
        session = await validSession(spec, deps, session.accessToken, attempt === 0);
      }
    }
    return unauthorized;
  } catch {
    return { ok: false, status: 502, error: `${spec.name} 调用失败。` };
  }
}
