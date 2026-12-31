import { createHash, randomBytes } from 'node:crypto';
import { runExclusiveConnectorAuth } from './connectorLock.js';
import { createConnectorSecretStore } from './connectorSecretStore.js';
import type { FetchTransport, OAuthSecretStore } from '@afk/runtime/infrastructure/providers';
import type { ConnectorAccessLevel } from '../model.js';
import { READONLY_MCP_METHODS, readResponseWithLimit, rpcResponse, sanitizeValue } from './connectorGateway.js';
import { recordConnectorVerification } from './connectors.js';
import { redact } from './redact.js';

export const NOTION_MCP_URL = 'https://mcp.notion.com/mcp';
export const NOTION_AUTH_ENDPOINT = 'https://mcp.notion.com/authorize';
export const NOTION_TOKEN_ENDPOINT = 'https://mcp.notion.com/token';
export const NOTION_REGISTER_ENDPOINT = 'https://mcp.notion.com/register';

const KEYCHAIN_SERVICE = 'afk.connector.notion';
const FLOW_LIFETIME_MS = 5 * 60_000;
export const NOTION_READONLY_TOOLS = new Set(['notion-search', 'notion-fetch', 'notion-get-comments', 'notion-get-teams', 'notion-get-users']);

export interface NotionSession {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  clientId: string;
  workspaceName?: string;
}

export interface NotionStatus {
  connected: boolean;
  workspaceName?: string;
  expiresAt?: string;
  error?: string;
}

export interface NotionInvokeResult {
  ok: boolean;
  status: number;
  data?: unknown;
  error?: string;
}

export interface NotionConnectorDeps {
  store?: OAuthSecretStore;
  fetch?: FetchTransport;
  now?: () => number;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

type NotionFlow = {
  id: string;
  state?: string;
  verifier: string;
  redirectUri: string;
  returnUrl?: string;
  clientId: string;
  connectorId?: string;
  expiresAt: number;
  status: 'pending' | 'verified' | 'failed';
  error?: string;
};

const defaultStore = createConnectorSecretStore(KEYCHAIN_SERVICE, 'Notion');
const flows = new Map<string, NotionFlow>();
const clientIdCache = new Map<string, string>();

const nonce = () => randomBytes(32).toString('base64url');

function safeLoopbackReturnUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' || parsed.username || parsed.password) return undefined;
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function pruneFlows(now: number): void {
  for (const [key, flow] of flows) {
    if (flow.expiresAt <= now) flows.delete(key);
  }
}

async function readSession(deps: NotionConnectorDeps = {}): Promise<NotionSession | undefined> {
  const store = deps.store ?? defaultStore;
  const raw = await store.read();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<NotionSession>;
    if (typeof parsed.accessToken !== 'string' || !parsed.accessToken.trim()) return undefined;
    if (typeof parsed.clientId !== 'string' || !parsed.clientId.trim()) return undefined;
    if (typeof parsed.expiresAt !== 'number' || !Number.isFinite(parsed.expiresAt)) return undefined;
    return {
      accessToken: parsed.accessToken,
      ...(typeof parsed.refreshToken === 'string' && parsed.refreshToken ? { refreshToken: parsed.refreshToken } : {}),
      expiresAt: parsed.expiresAt,
      clientId: parsed.clientId,
      ...(typeof parsed.workspaceName === 'string' && parsed.workspaceName ? { workspaceName: parsed.workspaceName } : {}),
    };
  } catch {
    return undefined;
  }
}

async function registerClient(redirectUri: string, fetchImpl: FetchTransport): Promise<string> {
  const cached = clientIdCache.get(redirectUri);
  if (cached) return cached;
  const response = await fetchImpl(NOTION_REGISTER_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'AFK Web Console',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Notion 动态客户端注册失败（HTTP ${response.status}）。`);
  }
  const body = await readResponseWithLimit(response, 32 * 1024);
  if ('tooLarge' in body) throw new Error('Notion 客户端注册响应过大。');
  const parsed = JSON.parse(body.text) as { client_id?: unknown };
  if (typeof parsed.client_id !== 'string' || !parsed.client_id.trim()) {
    throw new Error('Notion 客户端注册未返回有效的 client_id。');
  }
  clientIdCache.set(redirectUri, parsed.client_id);
  return parsed.client_id;
}

export function resetNotionFlowCache(): void {
  flows.clear();
  clientIdCache.clear();
}

export async function getNotionConnectorStatus(deps: NotionConnectorDeps = {}): Promise<NotionStatus> {
  const session = await readSession(deps);
  if (!session) return { connected: false };
  return {
    connected: true,
    ...(session.workspaceName ? { workspaceName: session.workspaceName } : {}),
    expiresAt: new Date(session.expiresAt).toISOString(),
  };
}

export async function startNotionSso(
  options: { redirectUri: string; returnUrl?: string; connectorId?: string },
  deps: NotionConnectorDeps = {},
): Promise<{ flowId: string; authorizationUrl: string }> {
  const now = (deps.now ?? Date.now)();
  pruneFlows(now);
  const redirectUri = safeLoopbackReturnUrl(options.redirectUri);
  if (!redirectUri) throw new Error('Notion SSO 回调地址须为本机回环地址。');
  const fetchImpl = deps.fetch ?? fetch;
  const clientId = await registerClient(redirectUri, fetchImpl);
  const flowId = nonce();
  const state = nonce();
  const verifier = nonce();
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authUrl = new URL(NOTION_AUTH_ENDPOINT);
  authUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();

  flows.set(flowId, {
    id: flowId,
    state,
    verifier,
    redirectUri,
    returnUrl: safeLoopbackReturnUrl(options.returnUrl),
    clientId,
    ...(options.connectorId ? { connectorId: options.connectorId } : {}),
    expiresAt: now + FLOW_LIFETIME_MS,
    status: 'pending',
  });
  return { flowId, authorizationUrl: authUrl.toString() };
}

export function getNotionLoginStatus(flowId: string, deps: NotionConnectorDeps = {}): { status: 'pending' | 'verified' | 'failed'; message: string } {
  const now = (deps.now ?? Date.now)();
  pruneFlows(now);
  const flow = flows.get(flowId);
  if (!flow) return { status: 'failed', message: 'Notion SSO 授权会话已过期，请重试。' };
  if (flow.status === 'verified') return { status: 'verified', message: '已认证' };
  if (flow.status === 'failed') return { status: 'failed', message: flow.error ?? 'Notion SSO 授权失败，请重试。' };
  return { status: 'pending', message: '等待 Notion SSO 授权…' };
}

export async function handleNotionCallback(
  params: URLSearchParams,
  deps: NotionConnectorDeps = {},
): Promise<{ ok: boolean; returnUrl?: string; error?: string }> {
  const now = (deps.now ?? Date.now)();
  pruneFlows(now);
  const state = params.get('state');
  if (!state || params.getAll('state').length !== 1) {
    return { ok: false, error: '无效的授权状态参数。' };
  }
  const flow = [...flows.values()].find(item => item.state === state);
  if (!flow) return { ok: false, error: '授权会话已过期或已使用，请返回设置重试。' };
  delete flow.state; // One-time consumption before any await.

  const code = params.get('code');
  if (!code || params.has('error') || params.getAll('code').length !== 1 || code.length > 4096) {
    flow.status = 'failed';
    flow.error = 'Notion 授权已取消或返回错误。';
    return { ok: false, returnUrl: flow.returnUrl, error: flow.error };
  }

  const fetchImpl = deps.fetch ?? fetch;
  const store = deps.store ?? defaultStore;
  try {
    const response = await fetchImpl(NOTION_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: flow.clientId,
        redirect_uri: flow.redirectUri,
        code_verifier: flow.verifier,
      }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      flow.status = 'failed';
      flow.error = `Notion 令牌交换失败（HTTP ${response.status}）。`;
      return { ok: false, returnUrl: flow.returnUrl, error: flow.error };
    }
    const body = await readResponseWithLimit(response, 64 * 1024);
    if ('tooLarge' in body) {
      flow.status = 'failed';
      flow.error = 'Notion 令牌响应过大。';
      return { ok: false, returnUrl: flow.returnUrl, error: flow.error };
    }
    const payload = JSON.parse(body.text) as {
      access_token?: unknown;
      refresh_token?: unknown;
      expires_in?: unknown;
      workspace_name?: unknown;
    };
    if (typeof payload.access_token !== 'string' || !payload.access_token.trim()) {
      flow.status = 'failed';
      flow.error = 'Notion 未返回有效访问令牌。';
      return { ok: false, returnUrl: flow.returnUrl, error: flow.error };
    }
    const ttl = typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in) && payload.expires_in > 0
      ? Math.min(payload.expires_in, 86_400 * 30)
      : 3600;
    const session: NotionSession = {
      accessToken: payload.access_token,
      ...(typeof payload.refresh_token === 'string' && payload.refresh_token ? { refreshToken: payload.refresh_token } : {}),
      expiresAt: now + ttl * 1000,
      clientId: flow.clientId,
      ...(typeof payload.workspace_name === 'string' && payload.workspace_name.trim() ? { workspaceName: payload.workspace_name.trim() } : {}),
    };
    await store.write(JSON.stringify(session));
    if (flow.connectorId) {
      try { recordConnectorVerification(flow.connectorId, true, deps.homeDir, deps.env); } catch { /* ignore */ }
    }
    flow.status = 'verified';
    return { ok: true, returnUrl: flow.returnUrl };
  } catch (error) {
    flow.status = 'failed';
    flow.error = redact(error instanceof Error ? error.message : 'Notion 授权失败。');
    return { ok: false, returnUrl: flow.returnUrl, error: flow.error };
  } finally {
    flow.verifier = '';
  }
}

export async function logoutNotionConnector(connectorId?: string, deps: NotionConnectorDeps = {}): Promise<void> {
  return runExclusiveConnectorAuth(`notion:${connectorId ?? 'default'}`, async () => {
    const store = deps.store ?? defaultStore;
    const session = await readSession(deps);
    if (session) {
      const fetchImpl = deps.fetch ?? fetch;
      try {
        await fetchImpl(NOTION_TOKEN_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            token: session.refreshToken ?? session.accessToken,
            client_id: session.clientId,
          }).toString(),
          signal: AbortSignal.timeout(8_000),
        });
      } catch {
        // Best-effort revocation; always delete local store record.
      }
    }
    await store.remove();
    if (connectorId) {
      try { recordConnectorVerification(connectorId, false, deps.homeDir, deps.env); } catch { /* ignore */ }
    }
  });
}

async function getValidAccessToken(deps: NotionConnectorDeps = {}): Promise<string> {
  const now = (deps.now ?? Date.now)();
  const cached = await readSession(deps);
  if (!cached) throw new Error('Notion 尚未授权，请在设置中使用 Notion SSO 登录。');
  if (cached.expiresAt > now + 60_000) return cached.accessToken;
  return runExclusiveConnectorAuth('notion:default', async () => {
    const currentNow = (deps.now ?? Date.now)();
    const session = await readSession(deps);
    if (!session) throw new Error('Notion 尚未授权，请在设置中使用 Notion SSO 登录。');
    if (session.expiresAt > currentNow + 60_000) return session.accessToken;
    if (!session.refreshToken) throw new Error('Notion 授权已过期，请在设置中重新使用 Notion SSO 登录。');

    const fetchImpl = deps.fetch ?? fetch;
    const store = deps.store ?? defaultStore;
    const response = await fetchImpl(NOTION_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: session.refreshToken,
        client_id: session.clientId,
      }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error('Notion 授权已过期，请在设置中重新使用 Notion SSO 登录。');
    const body = await readResponseWithLimit(response, 64 * 1024);
    if ('tooLarge' in body) throw new Error('Notion 刷新令牌响应过大。');
    const payload = JSON.parse(body.text) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown };
    if (typeof payload.access_token !== 'string' || !payload.access_token.trim()) {
      throw new Error('Notion 授权已过期，请在设置中重新登录。');
    }
    const ttl = typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in) && payload.expires_in > 0
      ? Math.min(payload.expires_in, 86_400 * 30)
      : 3600;
    const next: NotionSession = {
      ...session,
      accessToken: payload.access_token,
      ...(typeof payload.refresh_token === 'string' && payload.refresh_token ? { refreshToken: payload.refresh_token } : {}),
      expiresAt: currentNow + ttl * 1000,
    };
    await store.write(JSON.stringify(next));
    return next.accessToken;
  });
}

export async function invokeNotionAction(
  method: string,
  params: Record<string, unknown> = {},
  accessLevel: ConnectorAccessLevel = 'readonly',
  deps: NotionConnectorDeps = {},
): Promise<NotionInvokeResult> {
  const toolName = typeof params.name === 'string' ? params.name : '';
  const read = READONLY_MCP_METHODS.has(method) || (method === 'tools/call' && NOTION_READONLY_TOOLS.has(toolName));
  if (accessLevel !== 'readwrite' && !read) {
    return {
      ok: false,
      status: 403,
      error: '当前 Notion 连接器已配置为只读权限，已拦截写入操作。',
    };
  }
  try {
    const token = await getValidAccessToken(deps);
    const fetchImpl = deps.fetch ?? fetch;
    const response = await fetchImpl(NOTION_MCP_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      redirect: 'error',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return {
        ok: false,
        status: response.status === 401 ? 401 : 502,
        error: response.status === 401 ? 'Notion 授权已失效，请在设置中重新登录。' : `Notion 调用失败（HTTP ${response.status}）。`,
      };
    }
    return { ok: true, status: 200, data: sanitizeValue(await rpcResponse(response, 1), token) };
  } catch (error) {
    const isAuth = error instanceof Error && /尚未授权|已过期|重新登录/.test(error.message);
    return { ok: false, status: isAuth ? 401 : 502, error: isAuth ? '请在设置中重新授权 Notion。' : 'Notion 调用失败。' };
  }
}
