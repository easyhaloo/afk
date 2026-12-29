import { createHash, randomBytes } from 'node:crypto';
import type { FetchTransport, OAuthSecretStore } from '@afk/runtime/infrastructure/providers';
import type { ConnectorAccessLevel } from '../model.js';
import { resolveBootstrapCredential } from './bootstrapCredentials.js';
import { READONLY_MCP_METHODS, readMcpJson, requestMcpTool, sanitizeValue } from './connectorGateway.js';
import { createConnectorSecretStore } from './connectorSecretStore.js';
import { recordConnectorVerification } from './connectors.js';
import { redact } from './redact.js';

export const DEFAULT_GITLAB_MCP_URL = 'https://gitlab.com/api/v4/mcp';
export const GITLAB_MCP_SCOPE = 'mcp';

const FLOW_LIFETIME_MS = 5 * 60_000;
const TOKEN_EXPIRY_BUFFER_MS = 15_000;
const CLIENT_NAME = 'AFK Web Console';
const WRITE_TOOL_NAME_PATTERN = /(?:^|_)(?:create|update|delete|remove|write|push|merge|close|reopen|add|edit|modify|set|assign|unassign|approve|reject|publish|archive|unarchive|trigger|cancel|retry|play|post|patch|put)(?:_|$)/i;

export interface GitlabMcpDeps {
  store?: OAuthSecretStore;
  fetch?: FetchTransport;
  now?: () => number;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface GitlabOAuthMetadata {
  mcpUrl: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
  tokenEndpointAuthMethodsSupported?: string[];
  supportsPublicDcr: boolean;
}

export interface GitlabMcpSession {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  clientId: string;
  clientSecret?: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  mcpUrl: string;
  scope?: string;
}

export interface GitlabMcpStatus {
  connected: boolean;
  mcpUrl?: string;
  expiresAt?: string;
  scope?: string;
  error?: string;
}

export interface GitlabMcpInvokeResult {
  ok: boolean;
  status: number;
  data?: unknown;
  error?: string;
}

interface GitlabOAuthFlow {
  flowId: string;
  connectorId: string;
  state?: string;
  verifier: string;
  redirectUri: string;
  clientId: string;
  clientSecret?: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  mcpUrl: string;
  scope?: string;
  expiresAt: number;
  status: 'pending' | 'verified' | 'failed';
  message: string;
}

const flows = new Map<string, GitlabOAuthFlow>();
const pending = new Map<string, Promise<void>>();

const nonce = () => randomBytes(32).toString('base64url');
const currentTime = (deps: GitlabMcpDeps) => (deps.now ?? Date.now)();
const getEnv = (deps: GitlabMcpDeps) => deps.env ?? process.env;

function keychainServiceFor(connectorId: string): string {
  const safeId = connectorId.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  return `afk.connector.gitlab.${safeId}`;
}

function getStore(connectorId: string, deps: GitlabMcpDeps): OAuthSecretStore {
  return deps.store ?? createConnectorSecretStore(keychainServiceFor(connectorId), 'GitLab MCP');
}

async function exclusive<T>(connectorId: string, operation: () => Promise<T>): Promise<T> {
  const previous = pending.get(connectorId);
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  pending.set(connectorId, promise);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (pending.get(connectorId) === promise) pending.delete(connectorId);
  }
}

function pruneFlows(now: number): void {
  for (const [id, flow] of flows) {
    if (flow.expiresAt <= now) flows.delete(id);
  }
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

export function normalizeGitlabMcpUrl(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_GITLAB_MCP_URL;

  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    // Reject obvious non-http schemes like javascript: or ftp:
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?:\/|$))/.test(candidate)) {
      throw new Error('GitLab MCP 地址仅支持 HTTPS（本机回环地址允许 HTTP）。');
    }
    candidate = `https://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('GitLab MCP 地址格式无效。');
  }

  const allowedProtocol = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
  if (!allowedProtocol || parsed.username || parsed.password || parsed.hash) {
    throw new Error('GitLab MCP 地址仅允许无凭据且不含 fragment 的 HTTPS URL（本机回环地址允许 HTTP）。');
  }

  if (parsed.pathname === '/' || parsed.pathname === '') {
    parsed.pathname = '/api/v4/mcp';
  }
  return parsed.href;
}

function validateSameOriginEndpoint(value: unknown, expectedOrigin: string, required: boolean, label: string): string | undefined {
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(`GitLab OAuth 元数据缺少 ${label}。`);
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`GitLab OAuth 元数据中的 ${label} 格式无效。`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`GitLab OAuth 元数据中的 ${label} 地址无效。`);
  }
  if (parsed.origin !== expectedOrigin || parsed.username || parsed.password || parsed.hash) {
    throw new Error(`不可信的 GitLab 授权端点（${label}）。`);
  }
  return parsed.href;
}

function validateLoopbackRedirectUri(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('无效的本机回调地址。');
  }
  if (
    parsed.protocol !== 'http:'
    || !isLoopbackHost(parsed.hostname)
    || !parsed.port
    || parsed.username
    || parsed.password
    || parsed.hash
  ) {
    throw new Error('GitLab OAuth 回调地址须为本机回环地址（127.0.0.1 或 localhost）。');
  }
  return parsed.href;
}

function recordVerificationSafe(connectorId: string | undefined, ok: boolean, deps: GitlabMcpDeps): void {
  if (!connectorId) return;
  try {
    recordConnectorVerification(connectorId, ok, deps.homeDir, deps.env);
  } catch {
    // Keep OAuth flow completion independent from optional local config lookup failures.
  }
}

function sanitizeMessage(error: unknown, fallback: string, secrets: Array<string | undefined>): string {
  let message = redact(error instanceof Error ? error.message : fallback);
  for (const secret of secrets) {
    if (secret && message.includes(secret)) {
      message = message.split(secret).join('[redacted]');
    }
  }
  return message;
}

function isGitlabReadonlyTool(toolName: string): boolean {
  const name = toolName.trim();
  if (!name) return false;
  if (WRITE_TOOL_NAME_PATTERN.test(name)) return false;
  return /^(get|list|read|search|fetch|find)_/i.test(name);
}

export function resetGitlabMcpFlowCache(): void {
  flows.clear();
}

export async function discoverGitlabOAuth(
  mcpUrl: string,
  fetchImpl: FetchTransport = fetch,
): Promise<GitlabOAuthMetadata> {
  const normalizedUrl = normalizeGitlabMcpUrl(mcpUrl);
  const parsed = new URL(normalizedUrl);
  const origin = parsed.origin;
  const pathname = parsed.pathname.startsWith('/') ? parsed.pathname : `/${parsed.pathname}`;

  const protectedResourceUrl = `${origin}/.well-known/oauth-protected-resource${pathname}`;
  const prResponse = await fetchImpl(protectedResourceUrl, {
    redirect: 'error',
    signal: AbortSignal.timeout(8_000),
    headers: { accept: 'application/json' },
  }).catch(() => undefined);

  let authServerOrigin = origin;
  if (prResponse?.ok) {
    const prMeta = await readMcpJson(prResponse, 32 * 1024).catch(() => undefined);
    const servers = prMeta?.authorization_servers;
    if (Array.isArray(servers) && typeof servers[0] === 'string' && servers[0].trim()) {
      const serverUrl = new URL(servers[0]);
      if (serverUrl.origin !== origin) {
        throw new Error('GitLab 受保护资源声明的授权服务器与实例域名不一致。');
      }
      authServerOrigin = serverUrl.origin;
    }
  }

  const authServerUrl = `${authServerOrigin}/.well-known/oauth-authorization-server`;
  const asResponse = await fetchImpl(authServerUrl, {
    redirect: 'error',
    signal: AbortSignal.timeout(8_000),
    headers: { accept: 'application/json' },
  }).catch(() => undefined);

  if (!asResponse?.ok) {
    throw new Error(`无法获取 GitLab OAuth 授权服务器元数据（${asResponse ? `HTTP ${asResponse.status}` : '网络异常'}）。`);
  }

  const meta = await readMcpJson(asResponse, 64 * 1024);
  if (Array.isArray(meta.code_challenge_methods_supported) && !meta.code_challenge_methods_supported.includes('S256')) {
    throw new Error('GitLab OAuth 服务器不支持 PKCE S256。');
  }

  const issuerRaw = typeof meta.issuer === 'string' && meta.issuer.trim() ? meta.issuer.trim() : origin;
  const issuerUrl = new URL(issuerRaw);
  if (issuerUrl.origin !== origin || issuerUrl.username || issuerUrl.password || issuerUrl.hash) {
    throw new Error('GitLab OAuth issuer 与实例域名不一致。');
  }

  const authorizationEndpoint = validateSameOriginEndpoint(meta.authorization_endpoint, origin, true, 'authorization_endpoint')!;
  const tokenEndpoint = validateSameOriginEndpoint(meta.token_endpoint, origin, true, 'token_endpoint')!;
  const revocationEndpoint = validateSameOriginEndpoint(meta.revocation_endpoint, origin, false, 'revocation_endpoint');
  const registrationEndpoint = validateSameOriginEndpoint(meta.registration_endpoint, origin, false, 'registration_endpoint');

  const scopesSupported = Array.isArray(meta.scopes_supported)
    ? meta.scopes_supported.filter((s): s is string => typeof s === 'string')
    : undefined;
  const tokenEndpointAuthMethodsSupported = Array.isArray(meta.token_endpoint_auth_methods_supported)
    ? meta.token_endpoint_auth_methods_supported.filter((m): m is string => typeof m === 'string')
    : undefined;

  const supportsPublicDcr = !tokenEndpointAuthMethodsSupported
    || tokenEndpointAuthMethodsSupported.length === 0
    || tokenEndpointAuthMethodsSupported.includes('none');

  return {
    mcpUrl: normalizedUrl,
    issuer: issuerRaw,
    authorizationEndpoint,
    tokenEndpoint,
    ...(revocationEndpoint ? { revocationEndpoint } : {}),
    ...(registrationEndpoint ? { registrationEndpoint } : {}),
    ...(scopesSupported ? { scopesSupported } : {}),
    ...(tokenEndpointAuthMethodsSupported ? { tokenEndpointAuthMethodsSupported } : {}),
    supportsPublicDcr,
  };
}

async function readSession(connectorId: string, deps: GitlabMcpDeps): Promise<GitlabMcpSession | undefined> {
  const raw = await getStore(connectorId, deps).read();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<GitlabMcpSession>;
    if (
      typeof parsed.accessToken !== 'string' || !parsed.accessToken.trim()
      || typeof parsed.clientId !== 'string' || !parsed.clientId.trim()
      || typeof parsed.tokenEndpoint !== 'string' || !parsed.tokenEndpoint.trim()
      || typeof parsed.mcpUrl !== 'string' || !parsed.mcpUrl.trim()
    ) {
      return undefined;
    }
    return {
      accessToken: parsed.accessToken,
      ...(typeof parsed.refreshToken === 'string' && parsed.refreshToken ? { refreshToken: parsed.refreshToken } : {}),
      ...(typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt) ? { expiresAt: parsed.expiresAt } : {}),
      clientId: parsed.clientId,
      ...(typeof parsed.clientSecret === 'string' && parsed.clientSecret ? { clientSecret: parsed.clientSecret } : {}),
      tokenEndpoint: parsed.tokenEndpoint,
      ...(typeof parsed.revocationEndpoint === 'string' && parsed.revocationEndpoint ? { revocationEndpoint: parsed.revocationEndpoint } : {}),
      mcpUrl: parsed.mcpUrl,
      ...(typeof parsed.scope === 'string' && parsed.scope ? { scope: parsed.scope } : {}),
    };
  } catch {
    return undefined;
  }
}

async function exchangeToken(
  tokenEndpoint: string,
  grant: Record<string, string>,
  deps: GitlabMcpDeps,
): Promise<{ accessToken: string; refreshToken?: string; expiresAt?: number; scope?: string }> {
  const response = await (deps.fetch ?? fetch)(tokenEndpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(grant).toString(),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const payload = await readMcpJson(response, 64 * 1024);
  if (typeof payload.error === 'string' && payload.error) {
    throw new Error(payload.error);
  }
  const accessToken = typeof payload.access_token === 'string' ? payload.access_token.trim() : '';
  if (!accessToken) {
    throw new Error('missing_access_token');
  }
  const ttl = payload.expires_in === undefined ? undefined : Number(payload.expires_in);
  if (ttl !== undefined && (!Number.isFinite(ttl) || ttl <= 0)) {
    throw new Error('invalid_expires_in');
  }
  return {
    accessToken,
    ...(typeof payload.refresh_token === 'string' && payload.refresh_token
      ? { refreshToken: payload.refresh_token }
      : grant.refresh_token ? { refreshToken: grant.refresh_token } : {}),
    ...(ttl ? { expiresAt: currentTime(deps) + Math.min(ttl, 31_536_000) * 1000 } : {}),
    ...(typeof payload.scope === 'string' && payload.scope ? { scope: payload.scope } : {}),
  };
}

async function registerDynamicClient(
  metadata: GitlabOAuthMetadata,
  redirectUri: string,
  fetchImpl: FetchTransport,
): Promise<string> {
  if (!metadata.registrationEndpoint) {
    throw new Error('该 GitLab 实例未提供动态客户端注册端点，请配置 AFK_GITLAB_OAUTH_CLIENT_ID 或改用细粒度 PAT。');
  }
  if (!metadata.supportsPublicDcr) {
    throw new Error('该 GitLab 实例不支持公共客户端（token_endpoint_auth_method=none）动态注册，请配置 AFK_GITLAB_OAUTH_CLIENT_ID 或改用细粒度 PAT。');
  }
  const response = await fetchImpl(metadata.registrationEndpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      client_name: CLIENT_NAME,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  }).catch(() => undefined);

  if (!response?.ok) {
    throw new Error(
      `GitLab 动态客户端注册失败（${response ? `HTTP ${response.status}` : '网络异常'}），请配置 AFK_GITLAB_OAUTH_CLIENT_ID 或改用细粒度 PAT。`,
    );
  }
  const registered = await readMcpJson(response, 32 * 1024).catch(() => undefined);
  const clientId = registered?.client_id;
  if (typeof clientId !== 'string' || !clientId.trim()) {
    throw new Error('GitLab 动态客户端注册未返回有效的 client_id，请配置 AFK_GITLAB_OAUTH_CLIENT_ID 或改用细粒度 PAT。');
  }
  return clientId.trim();
}

async function getValidSession(
  connectorId: string,
  deps: GitlabMcpDeps,
  rejectedToken?: string,
  allowRefresh = true,
): Promise<GitlabMcpSession | undefined> {
  return exclusive(connectorId, async () => {
    const store = getStore(connectorId, deps);
    const session = await readSession(connectorId, deps);
    if (!session) return undefined;
    const now = currentTime(deps);
    if (
      session.accessToken !== rejectedToken
      && (!session.expiresAt || session.expiresAt > now + TOKEN_EXPIRY_BUFFER_MS)
    ) {
      return session;
    }
    if (allowRefresh && session.refreshToken) {
      try {
        const refreshed = await exchangeToken(session.tokenEndpoint, {
          grant_type: 'refresh_token',
          refresh_token: session.refreshToken,
          client_id: session.clientId,
          ...(session.clientSecret ? { client_secret: session.clientSecret } : {}),
        }, deps);
        const next: GitlabMcpSession = {
          ...session,
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken ?? session.refreshToken,
          ...(refreshed.expiresAt !== undefined ? { expiresAt: refreshed.expiresAt } : {}),
          ...(refreshed.scope ? { scope: refreshed.scope } : {}),
        };
        await store.write(JSON.stringify(next));
        return next;
      } catch {
        // Fall through to mark disconnected without exposing upstream errors.
      }
    }
    recordVerificationSafe(connectorId, false, deps);
    if (rejectedToken || !session.refreshToken) {
      await store.remove();
    }
    return undefined;
  });
}

export async function getGitlabMcpStatus(
  connectorId: string,
  deps: GitlabMcpDeps = {},
): Promise<GitlabMcpStatus> {
  try {
    const session = await getValidSession(connectorId, deps);
    if (!session) return { connected: false };
    return {
      connected: true,
      mcpUrl: session.mcpUrl,
      ...(session.expiresAt ? { expiresAt: new Date(session.expiresAt).toISOString() } : {}),
      ...(session.scope ? { scope: session.scope } : {}),
    };
  } catch (error) {
    return { connected: false, error: sanitizeMessage(error, '读取 GitLab MCP 状态失败。', []) };
  }
}

export async function startGitlabOAuthLogin(
  options: {
    connectorId: string;
    mcpUrl?: string;
    redirectUri: string;
    clientId?: string;
    clientSecret?: string;
    scope?: string;
  },
  deps: GitlabMcpDeps = {},
): Promise<{ flowId: string; authorizationUrl: string; usedDcr: boolean }> {
  const connectorId = options.connectorId.trim();
  if (!connectorId) throw new Error('缺少 GitLab 连接器 ID。');
  const now = currentTime(deps);
  pruneFlows(now);
  const redirectUri = validateLoopbackRedirectUri(options.redirectUri);
  const mcpUrl = normalizeGitlabMcpUrl(options.mcpUrl);
  const fetchImpl = deps.fetch ?? fetch;
  const metadata = await discoverGitlabOAuth(mcpUrl, fetchImpl);

  const env = getEnv(deps);
  const fixedClientId = options.clientId?.trim() || resolveBootstrapCredential('AFK_GITLAB_OAUTH_CLIENT_ID', env);
  const clientSecret = options.clientSecret?.trim() || resolveBootstrapCredential('AFK_GITLAB_OAUTH_CLIENT_SECRET', env);

  let clientId: string;
  let usedDcr = false;
  if (fixedClientId) {
    // Prefer fixed clientId and skip /register completely.
    clientId = fixedClientId;
  } else {
    clientId = await registerDynamicClient(metadata, redirectUri, fetchImpl);
    usedDcr = true;
  }

  const flowId = nonce();
  const state = nonce();
  const verifier = nonce();
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const scope = options.scope?.trim() || GITLAB_MCP_SCOPE;

  const authUrl = new URL(metadata.authorizationEndpoint);
  authUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();

  flows.set(connectorId, {
    flowId,
    connectorId,
    state,
    verifier,
    redirectUri,
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    tokenEndpoint: metadata.tokenEndpoint,
    ...(metadata.revocationEndpoint ? { revocationEndpoint: metadata.revocationEndpoint } : {}),
    mcpUrl: metadata.mcpUrl,
    scope,
    expiresAt: now + FLOW_LIFETIME_MS,
    status: 'pending',
    message: '等待 GitLab 授权…',
  });

  return { flowId, authorizationUrl: authUrl.href, usedDcr };
}

export async function finishGitlabOAuthCallback(
  options: { connectorId: string; state?: string; code?: string; error?: string },
  deps: GitlabMcpDeps = {},
): Promise<{ ok: boolean; message: string; error?: string }> {
  const connectorId = options.connectorId.trim();
  const now = currentTime(deps);
  pruneFlows(now);
  const flow = flows.get(connectorId);
  const state = options.state?.trim();
  if (!flow || !flow.state || !state || state !== flow.state || flow.expiresAt <= now) {
    return { ok: false, message: '授权状态无效、已使用或已过期。', error: 'invalid_state' };
  }
  delete flow.state; // One-time consumption before any await.

  const fail = (message: string, code: string) => {
    flow.status = 'failed';
    flow.message = message;
    flow.verifier = '';
    flow.clientSecret = undefined;
    return { ok: false, message, error: code };
  };

  const code = options.code?.trim();
  if (options.error || !code || code.length > 4096) {
    return fail('GitLab 授权已取消或回调参数无效。', options.error || 'invalid_code');
  }

  return exclusive(connectorId, async () => {
    try {
      const exchanged = await exchangeToken(flow.tokenEndpoint, {
        grant_type: 'authorization_code',
        code,
        client_id: flow.clientId,
        redirect_uri: flow.redirectUri,
        code_verifier: flow.verifier,
        ...(flow.clientSecret ? { client_secret: flow.clientSecret } : {}),
      }, deps);

      if (flows.get(connectorId) !== flow || flow.expiresAt <= currentTime(deps)) {
        return fail('授权会话已过期。', 'expired');
      }

      const session: GitlabMcpSession = {
        accessToken: exchanged.accessToken,
        ...(exchanged.refreshToken ? { refreshToken: exchanged.refreshToken } : {}),
        ...(exchanged.expiresAt !== undefined ? { expiresAt: exchanged.expiresAt } : {}),
        clientId: flow.clientId,
        ...(flow.clientSecret ? { clientSecret: flow.clientSecret } : {}),
        tokenEndpoint: flow.tokenEndpoint,
        ...(flow.revocationEndpoint ? { revocationEndpoint: flow.revocationEndpoint } : {}),
        mcpUrl: flow.mcpUrl,
        ...(exchanged.scope ?? flow.scope ? { scope: exchanged.scope ?? flow.scope } : {}),
      };
      await getStore(connectorId, deps).write(JSON.stringify(session));
      recordVerificationSafe(connectorId, true, deps);
      flow.status = 'verified';
      flow.message = '已认证';
      return { ok: true, message: 'GitLab 授权成功，可以关闭此窗口。' };
    } catch (error) {
      const message = sanitizeMessage(error, 'GitLab 令牌交换失败。', [flow.clientSecret, flow.verifier]);
      return fail(`GitLab 授权失败：${message}`, 'oauth_error');
    } finally {
      flow.verifier = '';
      flow.clientSecret = undefined;
    }
  });
}

export function getGitlabOAuthLoginStatus(
  connectorId: string,
  flowId: string,
  deps: GitlabMcpDeps = {},
): { status: 'pending' | 'verified' | 'failed'; message: string } {
  const now = currentTime(deps);
  pruneFlows(now);
  const flow = flows.get(connectorId.trim());
  if (!flow || flow.flowId !== flowId || flow.expiresAt <= now) {
    return { status: 'failed', message: '授权会话已过期，请重试。' };
  }
  return { status: flow.status, message: flow.message };
}

export async function disconnectGitlabMcp(
  connectorId: string,
  deps: GitlabMcpDeps = {},
): Promise<void> {
  const id = connectorId.trim();
  flows.delete(id);
  await exclusive(id, async () => {
    const store = getStore(id, deps);
    const session = await readSession(id, deps).catch(() => undefined);
    await store.remove();
    recordVerificationSafe(id, false, deps);
    if (!session?.revocationEndpoint) return;
    try {
      await (deps.fetch ?? fetch)(session.revocationEndpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: session.clientId,
          token: session.refreshToken ?? session.accessToken,
          token_type_hint: session.refreshToken ? 'refresh_token' : 'access_token',
          ...(session.clientSecret ? { client_secret: session.clientSecret } : {}),
        }).toString(),
      });
    } catch {
      // Local disconnect must succeed even when upstream revocation fails.
    }
  });
}

export async function invokeGitlabMcpAction(
  connectorId: string,
  method: 'tools/list' | 'tools/call',
  params: Record<string, unknown> = {},
  access: ConnectorAccessLevel = 'readonly',
  options: { mcpUrl?: string; token?: string; deps?: GitlabMcpDeps } = {},
): Promise<GitlabMcpInvokeResult> {
  if (method !== 'tools/list' && method !== 'tools/call' && !READONLY_MCP_METHODS.has(method)) {
    return { ok: false, status: 400, error: '不支持的 GitLab MCP 调用方式。' };
  }
  if (method === 'tools/call' && access !== 'readwrite') {
    const toolName = typeof params.name === 'string' ? params.name : '';
    if (!isGitlabReadonlyTool(toolName)) {
      return { ok: false, status: 403, error: '当前 GitLab MCP 连接器已配置为只读，已阻止写入或未知操作。' };
    }
  }

  const deps = options.deps ?? {};
  const explicitToken = options.token?.trim();

  let targetUrl: string;
  try {
    targetUrl = normalizeGitlabMcpUrl(options.mcpUrl);
  } catch (error) {
    return { ok: false, status: 400, error: error instanceof Error ? error.message : 'GitLab MCP 地址无效。' };
  }

  const fetchImpl = deps.fetch ?? fetch;
  if (explicitToken) {
    try {
      const payload = await requestMcpTool(targetUrl, explicitToken, method, params, fetchImpl, AbortSignal.timeout(20_000));
      return { ok: true, status: 200, data: sanitizeValue(payload, explicitToken) };
    } catch (error) {
      if (error === 401) return { ok: false, status: 401, error: 'GitLab PAT 令牌无效或已过期。' };
      if (typeof error === 'number') return { ok: false, status: error === 403 ? 403 : 502, error: `GitLab MCP 调用失败（HTTP ${error}）。` };
      return { ok: false, status: 502, error: 'GitLab MCP 调用失败。' };
    }
  }

  try {
    let session = await getValidSession(connectorId, deps);
    for (let attempt = 0; session && attempt < 2; attempt++) {
      const callUrl = options.mcpUrl?.trim() ? targetUrl : session.mcpUrl;
      try {
        const payload = await requestMcpTool(callUrl, session.accessToken, method, params, fetchImpl, AbortSignal.timeout(20_000));
        const sanitized = sanitizeValue(sanitizeValue(payload, session.accessToken), session.refreshToken);
        return { ok: true, status: 200, data: sanitized };
      } catch (error) {
        if (error !== 401) throw error;
        session = await getValidSession(connectorId, deps, session.accessToken, attempt === 0);
      }
    }
    return { ok: false, status: 401, error: '请在设置中重新授权 GitLab MCP 或配置细粒度 PAT。' };
  } catch (error) {
    if (typeof error === 'number') {
      return { ok: false, status: error === 403 ? 403 : 502, error: `GitLab MCP 调用失败（HTTP ${error}）。` };
    }
    return { ok: false, status: 502, error: 'GitLab MCP 调用失败。' };
  }
}
