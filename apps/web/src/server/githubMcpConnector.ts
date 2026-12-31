import { randomBytes } from 'node:crypto';
import type { FetchTransport, OAuthSecretStore } from '@afk/runtime/infrastructure/providers';
import type { ConnectorAccessLevel } from '../model.js';
import { resolveBootstrapCredential } from './bootstrapCredentials.js';
import { READONLY_MCP_METHODS, readMcpJson, requestMcpTool, sanitizeValue } from './connectorGateway.js';
import { createConnectorSecretStore } from './connectorSecretStore.js';
import { recordConnectorVerification } from './connectors.js';
import { redact } from './redact.js';

export const GITHUB_MCP_URL = 'https://api.githubcopilot.com/mcp/';
export const GITHUB_MCP_READONLY_URL = 'https://api.githubcopilot.com/mcp/readonly';
export const GITHUB_AUTH_ENDPOINT = 'https://github.com/login/oauth/authorize';
export const GITHUB_TOKEN_ENDPOINT = 'https://github.com/login/oauth/access_token';
export const GITHUB_DEVICE_CODE_ENDPOINT = 'https://github.com/login/device/code';
export const GITHUB_READONLY_SCOPES = 'read:user read:org repo';

const KEYCHAIN_SERVICE = 'afk.connector.github-mcp';
const FLOW_LIFETIME_MS = 5 * 60_000;
const DEVICE_FLOW_DEFAULT_LIFETIME_MS = 15 * 60_000;
const DEFAULT_DEVICE_INTERVAL_SEC = 5;

/**
 * Known read-only tool names exposed by the official GitHub MCP server.
 * When `accessLevel !== 'readwrite'`, requests are also routed to
 * `GITHUB_MCP_READONLY_URL` so the server enforces read-only access remotely.
 */
export const GITHUB_READONLY_TOOLS: ReadonlySet<string> = new Set([
  'get_me',
  'get_file_contents',
  'get_commit',
  'get_issue',
  'get_issue_comments',
  'get_pull_request',
  'get_pull_request_comments',
  'get_pull_request_files',
  'get_pull_request_reviews',
  'get_pull_request_status',
  'get_pull_request_diff',
  'get_tag',
  'get_release_by_tag',
  'get_latest_release',
  'get_label',
  'list_branches',
  'list_commits',
  'list_issues',
  'list_issue_types',
  'list_pull_requests',
  'list_releases',
  'list_tags',
  'list_notifications',
  'list_starred_repositories',
  'list_workflows',
  'list_workflow_runs',
  'list_workflow_jobs',
  'search_code',
  'search_issues',
  'search_pull_requests',
  'search_repositories',
  'search_users',
  'issue_read',
  'pull_request_read',
]);

const GITHUB_READONLY_PREFIXES = ['get_', 'list_', 'search_', 'read_', 'fetch_'] as const;
const WRITE_TOOL_NAME_PATTERN = /(?:^|_)(?:create|update|delete|remove|write|push|merge|close|reopen|add|edit|modify|set|assign|unassign|fork|star|unstar|dismiss|approve|trigger|cancel|rerun|submit|reply|post|patch|put)(?:_|$)/i;

export interface GithubMcpDeps {
  store?: OAuthSecretStore;
  fetch?: FetchTransport;
  now?: () => number;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface GithubMcpSession {
  accessToken: string;
  tokenType?: string;
  scope?: string;
  connectorId?: string;
  createdAt: number;
}

export interface GithubMcpStatus {
  connected: boolean;
  mode?: 'oauth' | 'env';
  scope?: string;
  connectorId?: string;
  error?: string;
}

export interface GithubMcpInvokeResult {
  ok: boolean;
  status: number;
  data?: unknown;
  error?: string;
}

interface GithubOAuthFlow {
  flowId: string;
  state?: string;
  redirectUri: string;
  clientId: string;
  clientSecret?: string;
  connectorId?: string;
  expiresAt: number;
  status: 'pending' | 'verified' | 'failed';
  message: string;
}

interface GithubDeviceFlow {
  flowId: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  clientId: string;
  connectorId?: string;
  intervalSec: number;
  expiresAt: number;
  status: 'pending' | 'verified' | 'failed';
  message: string;
}

const defaultStore = createConnectorSecretStore(KEYCHAIN_SERVICE, 'GitHub MCP');
const oauthFlows = new Map<string, GithubOAuthFlow>();
const deviceFlows = new Map<string, GithubDeviceFlow>();

const nonce = () => randomBytes(32).toString('base64url');
const currentTime = (deps: GithubMcpDeps) => (deps.now ?? Date.now)();
const getStore = (deps: GithubMcpDeps) => deps.store ?? defaultStore;
const getEnv = (deps: GithubMcpDeps) => deps.env ?? process.env;

function pruneFlows(now: number): void {
  for (const [id, flow] of oauthFlows) {
    if (flow.expiresAt <= now) oauthFlows.delete(id);
  }
  for (const [id, flow] of deviceFlows) {
    if (flow.expiresAt <= now) deviceFlows.delete(id);
  }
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
    || (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost')
    || !parsed.port
    || parsed.username
    || parsed.password
    || parsed.hash
  ) {
    throw new Error('GitHub OAuth 回调地址须为本机回环地址（127.0.0.1 或 localhost）。');
  }
  return parsed.href;
}

function resolveClientId(explicit: string | undefined, deps: GithubMcpDeps): string {
  const clientId = explicit?.trim() || resolveBootstrapCredential('AFK_GITHUB_OAUTH_CLIENT_ID', getEnv(deps));
  if (!clientId) {
    throw new Error('未配置 GitHub OAuth Client ID：请在环境变量中设置 AFK_GITHUB_OAUTH_CLIENT_ID（或写入 afk.sqlite bootstrap 命名空间），或改用 GitHub PAT 令牌方式连接。');
  }
  return clientId;
}

export function isGithubReadonlyTool(toolName: string): boolean {
  const name = toolName.trim();
  if (!name) return false;
  if (GITHUB_READONLY_TOOLS.has(name)) return true;
  if (WRITE_TOOL_NAME_PATTERN.test(name)) return false;
  return GITHUB_READONLY_PREFIXES.some(prefix => name.startsWith(prefix));
}

export function resolveGithubMcpUrl(accessLevel: ConnectorAccessLevel, customUrl?: string): string {
  const trimmed = customUrl?.trim();
  if (!trimmed) {
    return accessLevel === 'readwrite' ? GITHUB_MCP_URL : GITHUB_MCP_READONLY_URL;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('GitHub MCP 端点 URL 格式无效。');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
    throw new Error('GitHub MCP 自定义端点仅允许无凭据且不含 fragment 的 HTTPS URL。');
  }
  return parsed.href;
}

async function readSession(deps: GithubMcpDeps): Promise<GithubMcpSession | undefined> {
  const raw = await getStore(deps).read();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<GithubMcpSession>;
    if (typeof parsed.accessToken !== 'string' || !parsed.accessToken.trim()) return undefined;
    return {
      accessToken: parsed.accessToken,
      ...(typeof parsed.tokenType === 'string' && parsed.tokenType ? { tokenType: parsed.tokenType } : {}),
      ...(typeof parsed.scope === 'string' && parsed.scope ? { scope: parsed.scope } : {}),
      ...(typeof parsed.connectorId === 'string' && parsed.connectorId ? { connectorId: parsed.connectorId } : {}),
      createdAt: typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt) ? parsed.createdAt : 0,
    };
  } catch {
    return undefined;
  }
}

function recordVerificationSafe(connectorId: string | undefined, ok: boolean, deps: GithubMcpDeps): void {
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

export function resetGithubMcpFlowCache(): void {
  oauthFlows.clear();
  deviceFlows.clear();
}

export async function getGithubMcpStatus(deps: GithubMcpDeps = {}): Promise<GithubMcpStatus> {
  try {
    const session = await readSession(deps);
    if (session) {
      return {
        connected: true,
        mode: 'oauth',
        ...(session.scope ? { scope: session.scope } : {}),
        ...(session.connectorId ? { connectorId: session.connectorId } : {}),
      };
    }
    const env = getEnv(deps);
    const hasEnvToken = Boolean(
      resolveBootstrapCredential('AFK_GITHUB_MCP_TOKEN', env)
      || resolveBootstrapCredential('GITHUB_TOKEN', env)
      || resolveBootstrapCredential('GH_TOKEN', env),
    );
    if (hasEnvToken) {
      return { connected: true, mode: 'env' };
    }
    return { connected: false };
  } catch (error) {
    return { connected: false, error: sanitizeMessage(error, '读取 GitHub MCP 状态失败。', []) };
  }
}

export async function startGithubOAuthLogin(
  options: { redirectUri: string; clientId?: string; clientSecret?: string; connectorId?: string; scope?: string },
  deps: GithubMcpDeps = {},
): Promise<{ flowId: string; authorizationUrl: string }> {
  const now = currentTime(deps);
  pruneFlows(now);
  const redirectUri = validateLoopbackRedirectUri(options.redirectUri);
  const clientId = resolveClientId(options.clientId, deps);
  const clientSecret = options.clientSecret?.trim()
    || resolveBootstrapCredential('AFK_GITHUB_OAUTH_CLIENT_SECRET', getEnv(deps));
  const scope = options.scope?.trim() || GITHUB_READONLY_SCOPES;

  // GitHub does not support dynamic client registration (/register); always use fixed clientId.
  const flowId = nonce();
  const state = nonce();
  const authUrl = new URL(GITHUB_AUTH_ENDPOINT);
  authUrl.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope,
    state,
  }).toString();

  oauthFlows.set(flowId, {
    flowId,
    state,
    redirectUri,
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    ...(options.connectorId?.trim() ? { connectorId: options.connectorId.trim() } : {}),
    expiresAt: now + FLOW_LIFETIME_MS,
    status: 'pending',
    message: '等待 GitHub 授权…',
  });

  return { flowId, authorizationUrl: authUrl.href };
}

export async function finishGithubOAuthCallback(
  options: { state?: string; code?: string; error?: string },
  deps: GithubMcpDeps = {},
): Promise<{ ok: boolean; message: string; error?: string }> {
  const now = currentTime(deps);
  pruneFlows(now);
  const state = options.state?.trim();
  if (!state) {
    return { ok: false, message: '授权状态参数缺失。', error: 'missing_state' };
  }
  const flow = [...oauthFlows.values()].find(item => item.state === state);
  if (!flow || flow.expiresAt <= now) {
    return { ok: false, message: '授权会话无效、已使用或已过期。', error: 'invalid_state' };
  }
  delete flow.state; // One-time consumption before any await.

  const fail = (message: string, code: string) => {
    flow.status = 'failed';
    flow.message = message;
    flow.clientSecret = undefined;
    return { ok: false, message, error: code };
  };

  const code = options.code?.trim();
  if (options.error || !code || code.length > 4096) {
    return fail('GitHub 授权已取消或回调参数无效。', options.error || 'invalid_code');
  }

  const fetchImpl = deps.fetch ?? fetch;
  const form = new URLSearchParams({
    client_id: flow.clientId,
    code,
    redirect_uri: flow.redirectUri,
    ...(flow.clientSecret ? { client_secret: flow.clientSecret } : {}),
  });

  try {
    const response = await fetchImpl(GITHUB_TOKEN_ENDPOINT, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    });
    if (!response.ok) {
      return fail(`GitHub 令牌交换失败（HTTP ${response.status}）。`, 'token_exchange_failed');
    }
    const payload = await readMcpJson(response, 64 * 1024);
    if (typeof payload.error === 'string' && payload.error) {
      return fail('GitHub 授权令牌交换被拒绝，请检查 Client ID/Secret 配置后重试。', payload.error);
    }
    const accessToken = payload.access_token;
    if (typeof accessToken !== 'string' || !accessToken.trim()) {
      return fail('GitHub 未返回有效的访问令牌。', 'missing_access_token');
    }
    const session: GithubMcpSession = {
      accessToken: accessToken.trim(),
      ...(typeof payload.token_type === 'string' && payload.token_type ? { tokenType: payload.token_type } : {}),
      ...(typeof payload.scope === 'string' && payload.scope ? { scope: payload.scope } : {}),
      ...(flow.connectorId ? { connectorId: flow.connectorId } : {}),
      createdAt: now,
    };
    await getStore(deps).write(JSON.stringify(session));
    recordVerificationSafe(flow.connectorId, true, deps);
    flow.status = 'verified';
    flow.message = '已认证';
    return { ok: true, message: 'GitHub 授权成功，可以关闭此窗口。' };
  } catch (error) {
    const message = sanitizeMessage(error, 'GitHub 授权失败，请检查网络和钥匙串后重试。', [flow.clientSecret]);
    return fail(`GitHub 授权失败：${message}`, 'oauth_error');
  } finally {
    flow.clientSecret = undefined;
  }
}

export function getGithubOAuthLoginStatus(
  flowId: string,
  deps: GithubMcpDeps = {},
): { status: 'pending' | 'verified' | 'failed'; message: string } {
  const now = currentTime(deps);
  pruneFlows(now);
  const flow = oauthFlows.get(flowId);
  if (!flow || flow.expiresAt <= now) {
    return { status: 'failed', message: '授权会话已过期，请重试。' };
  }
  return { status: flow.status, message: flow.message };
}

export async function startGithubDeviceFlow(
  options: { clientId?: string; scope?: string; connectorId?: string } = {},
  deps: GithubMcpDeps = {},
): Promise<{
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}> {
  const now = currentTime(deps);
  pruneFlows(now);
  const clientId = resolveClientId(options.clientId, deps);
  const scope = options.scope?.trim() || GITHUB_READONLY_SCOPES;
  const fetchImpl = deps.fetch ?? fetch;

  const response = await fetchImpl(GITHUB_DEVICE_CODE_ENDPOINT, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ client_id: clientId, scope }).toString(),
  });
  if (!response.ok) {
    throw new Error(`GitHub 设备授权启动失败（HTTP ${response.status}）。`);
  }
  const payload = await readMcpJson(response, 32 * 1024);
  if (typeof payload.error === 'string' && payload.error) {
    throw new Error('GitHub 设备授权请求被拒绝，请确认 OAuth App 已启用 Device Flow。');
  }
  const deviceCode = typeof payload.device_code === 'string' ? payload.device_code.trim() : '';
  const userCode = typeof payload.user_code === 'string' ? payload.user_code.trim() : '';
  const verificationUri = typeof payload.verification_uri === 'string' ? payload.verification_uri.trim() : '';
  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error('GitHub 未返回有效的设备授权信息。');
  }
  const parsedUri = new URL(verificationUri);
  if (parsedUri.protocol !== 'https:' || parsedUri.username || parsedUri.password) {
    throw new Error('GitHub 返回了不可信的设备验证地址。');
  }
  const expiresIn = typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in) && payload.expires_in > 0
    ? Math.min(payload.expires_in, 1800)
    : DEVICE_FLOW_DEFAULT_LIFETIME_MS / 1000;
  const interval = typeof payload.interval === 'number' && Number.isFinite(payload.interval) && payload.interval > 0
    ? Math.min(payload.interval, 60)
    : DEFAULT_DEVICE_INTERVAL_SEC;

  const flowId = nonce();
  deviceFlows.set(flowId, {
    flowId,
    deviceCode,
    userCode,
    verificationUri: parsedUri.href,
    clientId,
    ...(options.connectorId?.trim() ? { connectorId: options.connectorId.trim() } : {}),
    intervalSec: interval,
    expiresAt: now + expiresIn * 1000,
    status: 'pending',
    message: '请在浏览器中输入验证码完成 GitHub 授权…',
  });

  return { flowId, userCode, verificationUri: parsedUri.href, expiresIn, interval };
}

export async function pollGithubDeviceFlow(
  flowId: string,
  deps: GithubMcpDeps = {},
): Promise<{ status: 'pending' | 'verified' | 'failed'; message: string; interval?: number }> {
  const now = currentTime(deps);
  pruneFlows(now);
  const flow = deviceFlows.get(flowId);
  if (!flow || flow.expiresAt <= now) {
    return { status: 'failed', message: 'GitHub 设备授权会话已过期，请重新发起。' };
  }
  if (flow.status !== 'pending') {
    return { status: flow.status, message: flow.message };
  }

  const fetchImpl = deps.fetch ?? fetch;
  try {
    const response = await fetchImpl(GITHUB_TOKEN_ENDPOINT, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: flow.clientId,
        device_code: flow.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }).toString(),
    });
    if (!response.ok) {
      return { status: 'failed', message: `GitHub 设备授权轮询失败（HTTP ${response.status}）。` };
    }
    const payload = await readMcpJson(response, 64 * 1024);
    const err = typeof payload.error === 'string' ? payload.error : '';
    if (err === 'authorization_pending') {
      return { status: 'pending', message: flow.message, interval: flow.intervalSec };
    }
    if (err === 'slow_down') {
      flow.intervalSec = Math.min(flow.intervalSec + 5, 60);
      return { status: 'pending', message: flow.message, interval: flow.intervalSec };
    }
    if (err === 'expired_token' || err === 'access_denied' || err) {
      flow.status = 'failed';
      flow.message = err === 'access_denied'
        ? 'GitHub 设备授权已被拒绝。'
        : err === 'expired_token'
          ? 'GitHub 设备授权码已过期，请重新发起。'
          : 'GitHub 设备授权失败，请重试。';
      return { status: 'failed', message: flow.message };
    }

    const accessToken = typeof payload.access_token === 'string' ? payload.access_token.trim() : '';
    if (!accessToken) {
      flow.status = 'failed';
      flow.message = 'GitHub 未返回有效的访问令牌。';
      return { status: 'failed', message: flow.message };
    }

    const session: GithubMcpSession = {
      accessToken,
      ...(typeof payload.token_type === 'string' && payload.token_type ? { tokenType: payload.token_type } : {}),
      ...(typeof payload.scope === 'string' && payload.scope ? { scope: payload.scope } : {}),
      ...(flow.connectorId ? { connectorId: flow.connectorId } : {}),
      createdAt: now,
    };
    await getStore(deps).write(JSON.stringify(session));
    recordVerificationSafe(flow.connectorId, true, deps);
    flow.status = 'verified';
    flow.message = '已认证';
    return { status: 'verified', message: '已认证' };
  } catch (error) {
    const message = sanitizeMessage(error, 'GitHub 设备授权失败。', [flow.deviceCode]);
    flow.status = 'failed';
    flow.message = message;
    return { status: 'failed', message };
  }
}

export async function disconnectGithubMcp(deps: GithubMcpDeps = {}): Promise<void> {
  oauthFlows.clear();
  deviceFlows.clear();
  const store = getStore(deps);
  const session = await readSession(deps).catch(() => undefined);
  await store.remove();
  recordVerificationSafe(session?.connectorId, false, deps);
}

export async function invokeGithubMcpAction(
  method: 'tools/list' | 'tools/call',
  params: Record<string, unknown> = {},
  access: ConnectorAccessLevel = 'readonly',
  options: { mcpUrl?: string; token?: string; deps?: GithubMcpDeps } = {},
): Promise<GithubMcpInvokeResult> {
  if (method !== 'tools/list' && method !== 'tools/call' && !READONLY_MCP_METHODS.has(method)) {
    return { ok: false, status: 400, error: '不支持的 GitHub MCP 调用方式。' };
  }
  if (method === 'tools/call' && access !== 'readwrite') {
    const toolName = typeof params.name === 'string' ? params.name : '';
    if (!isGithubReadonlyTool(toolName)) {
      return { ok: false, status: 403, error: '当前 GitHub MCP 连接器已配置为只读，已阻止写入或未知操作。' };
    }
  }

  let targetUrl: string;
  try {
    targetUrl = resolveGithubMcpUrl(access, options.mcpUrl);
  } catch (error) {
    return { ok: false, status: 400, error: error instanceof Error ? error.message : 'GitHub MCP 端点 URL 无效。' };
  }

  const deps = options.deps ?? {};
  const explicitToken = options.token?.trim();
  const session = explicitToken ? undefined : await readSession(deps).catch(() => undefined);
  const token = explicitToken || session?.accessToken;
  if (!token) {
    return { ok: false, status: 401, error: '请在设置中授权 GitHub MCP 或配置 PAT 令牌。' };
  }

  const fetchImpl = deps.fetch ?? fetch;
  try {
    const payload = await requestMcpTool(targetUrl, token, method, params, fetchImpl, AbortSignal.timeout(20_000));
    return { ok: true, status: 200, data: sanitizeValue(payload, token) };
  } catch (error) {
    if (error === 401) {
      return { ok: false, status: 401, error: 'GitHub MCP 授权已失效，请在设置中重新登录或更新 PAT。' };
    }
    if (typeof error === 'number') {
      return { ok: false, status: error === 403 ? 403 : 502, error: `GitHub MCP 调用失败（HTTP ${error}）。` };
    }
    return { ok: false, status: 502, error: 'GitHub MCP 调用失败。' };
  }
}
