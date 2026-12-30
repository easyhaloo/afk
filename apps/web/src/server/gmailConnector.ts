import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getGmailMessage,
  GMAIL_READONLY_SCOPE,
  GMAIL_SEND_SCOPE,
  GoogleOAuthCredentialProvider,
  listGmailLabels,
  listGmailMessages,
  sendGmailMessage,
  type FetchTransport,
  type GmailLabel,
  type GmailMessageDetail,
  type GmailMessageSummary,
  type OAuthSecretStore,
} from '@afk/runtime/infrastructure/providers';
import type { ConnectorAccessLevel } from '../model.js';
import { resolveBootstrapCredential } from './bootstrapCredentials.js';
import { createConnectorSecretStore } from './connectorSecretStore.js';
import { recordConnectorVerification } from './connectors.js';
import { redact } from './redact.js';

export const GMAIL_CONNECTOR_SCOPES = [
  'openid',
  'email',
  GMAIL_READONLY_SCOPE,
  GMAIL_SEND_SCOPE,
] as const;

export const GMAIL_READONLY_SCOPES = [
  'openid',
  'email',
  GMAIL_READONLY_SCOPE,
] as const;

export interface GmailStatus {
  connected: boolean;
  email?: string;
  expiresAt?: string;
  scopes: string[];
  hasReadonly: boolean;
  hasSend: boolean;
}

export type GmailAction = 'list_messages' | 'get_message' | 'list_labels' | 'send_message';

export interface GmailInvokeResult {
  ok: boolean;
  status: number;
  data?: {
    messages?: readonly GmailMessageSummary[];
    message?: GmailMessageDetail;
    labels?: readonly GmailLabel[];
    sentId?: string;
  };
  error?: string;
}

export interface GmailConnectorDeps {
  store?: OAuthSecretStore;
  fetch?: FetchTransport;
  signal?: AbortSignal;
  openBrowser?: (url: string) => Promise<void>;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

function normalizeScope(scope: string): string {
  return scope === 'email' ? 'https://www.googleapis.com/auth/userinfo.email' : scope;
}

function hasScope(scopes: readonly string[], target: string): boolean {
  const set = new Set(scopes.map(normalizeScope));
  return set.has(normalizeScope(target));
}

function createProvider(deps: GmailConnectorDeps = {}, scopes: readonly string[] = GMAIL_CONNECTOR_SCOPES, returnUrl?: string) {
  return new GoogleOAuthCredentialProvider({
    scopes,
    lockKey: 'connector.gmail',
    store: deps.store ?? createConnectorSecretStore('afk.connector.gmail', 'Gmail'),
    ...(returnUrl ? { returnUrl } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.openBrowser ? { openBrowser: deps.openBrowser } : {}),
    ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
  });
}

export function resolveGoogleClientFile(explicitPath?: string, env: NodeJS.ProcessEnv = process.env): string {
  const candidate = (explicitPath ?? resolveBootstrapCredential('AFK_GOOGLE_CLIENT_FILE', env) ?? '').trim();
  if (!candidate) {
    throw new Error('未配置 Google OAuth 客户端 JSON 路径（可填写路径、设置环境变量 AFK_GOOGLE_CLIENT_FILE，或写入 afk.sqlite bootstrap 命名空间）。');
  }
  return candidate;
}

/**
 * Resolve a readable Google OAuth client JSON file path for login:
 *   1. Explicit path argument
 *   2. Existing file referenced by `AFK_GOOGLE_CLIENT_FILE`
 *   3. Materialize `AFK_GOOGLE_CLIENT_JSON` from env / `afk.sqlite` into a 0o600 temp file and remove it afterwards
 */
export async function withGoogleClientFile<T>(
  explicitPath: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  run: (clientFilePath: string) => Promise<T>,
  options: { store?: Parameters<typeof resolveBootstrapCredential>[2] } = {},
): Promise<T> {
  const trimmedExplicit = explicitPath?.trim();
  if (trimmedExplicit) {
    return run(trimmedExplicit);
  }

  const effectiveEnv = env ?? process.env;
  const configuredPath = resolveBootstrapCredential('AFK_GOOGLE_CLIENT_FILE', effectiveEnv, options.store);
  if (configuredPath && existsSync(configuredPath)) {
    return run(configuredPath);
  }

  const inlineJson = resolveBootstrapCredential('AFK_GOOGLE_CLIENT_JSON', effectiveEnv, options.store);
  if (inlineJson) {
    const dir = mkdtempSync(join(tmpdir(), 'afk-google-oauth-'));
    const tempFile = join(dir, 'client.json');
    try {
      writeFileSync(tempFile, inlineJson, { encoding: 'utf8', mode: 0o600 });
      return await run(tempFile);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  if (configuredPath) {
    return run(configuredPath);
  }
  throw new Error('未配置 Google OAuth 客户端 JSON（可填写路径、设置 AFK_GOOGLE_CLIENT_FILE，或写入 afk.sqlite 的 AFK_GOOGLE_CLIENT_JSON）。');
}

export async function getGmailConnectorStatus(deps: GmailConnectorDeps = {}): Promise<GmailStatus> {
  const provider = createProvider(deps);
  const status = await provider.status();
  if (!status.connected) {
    return { connected: false, scopes: [], hasReadonly: false, hasSend: false };
  }
  const scopes = [...(await provider.grantedScopes())];
  return {
    connected: true,
    ...(status.email ? { email: status.email } : {}),
    ...(status.expiresAt ? { expiresAt: status.expiresAt } : {}),
    scopes,
    hasReadonly: hasScope(scopes, GMAIL_READONLY_SCOPE),
    hasSend: hasScope(scopes, GMAIL_SEND_SCOPE),
  };
}

export async function loginGmailConnector(
  options: { clientFile?: string; accessLevel?: ConnectorAccessLevel; connectorId?: string; returnUrl?: string } = {},
  deps: GmailConnectorDeps = {},
): Promise<GmailStatus> {
  const scopes = options.accessLevel === 'readonly' ? GMAIL_READONLY_SCOPES : GMAIL_CONNECTOR_SCOPES;
  const provider = createProvider(deps, scopes, options.returnUrl);
  await withGoogleClientFile(options.clientFile, deps.env, clientFile => provider.login(clientFile));
  if (options.connectorId) {
    try {
      recordConnectorVerification(options.connectorId, true, deps.homeDir, deps.env);
    } catch {
      // Do not fail login if optional config record update cannot run.
    }
  }
  return getGmailConnectorStatus(deps);
}

export async function logoutGmailConnector(deps: GmailConnectorDeps = {}): Promise<void> {
  const provider = createProvider(deps);
  await provider.logout();
}

export async function invokeGmailAction(
  action: GmailAction,
  params: Record<string, unknown> = {},
  accessLevel: ConnectorAccessLevel = 'readonly',
  deps: GmailConnectorDeps = {},
): Promise<GmailInvokeResult> {
  if (action === 'send_message' && accessLevel !== 'readwrite') {
    return {
      ok: false,
      status: 403,
      error: '当前 Gmail 连接器已配置为只读权限，已拦截发信操作。',
    };
  }
  const provider = createProvider(deps, action === 'send_message' ? [GMAIL_SEND_SCOPE] : [GMAIL_READONLY_SCOPE]);
  const options = { fetch: deps.fetch, options: { signal: deps.signal } };
  try {
    switch (action) {
      case 'list_messages': {
        const query = typeof params.query === 'string' ? params.query : undefined;
        const maxResults = typeof params.maxResults === 'number' ? params.maxResults : 5;
        const messages = await listGmailMessages(provider, { query, maxResults }, options);
        return {
          ok: true,
          status: 200,
          data: {
            messages: messages.map(m => ({
              ...m,
              ...(m.subject ? { subject: redact(m.subject) } : {}),
              ...(m.from ? { from: redact(m.from) } : {}),
              ...(m.snippet ? { snippet: redact(m.snippet).slice(0, 300) } : {}),
            })),
          },
        };
      }
      case 'get_message': {
        const id = typeof params.id === 'string' ? params.id.trim() : '';
        if (!id) return { ok: false, status: 400, error: '缺少邮件 ID。' };
        const message = await getGmailMessage(provider, id, options);
        return {
          ok: true,
          status: 200,
          data: {
            message: {
              ...message,
              ...(message.subject ? { subject: redact(message.subject) } : {}),
              ...(message.from ? { from: redact(message.from) } : {}),
              ...(message.snippet ? { snippet: redact(message.snippet).slice(0, 300) } : {}),
              body: redact(message.body).slice(0, 4000),
            },
          },
        };
      }
      case 'list_labels': {
        const labels = await listGmailLabels(provider, options);
        return { ok: true, status: 200, data: { labels } };
      }
      case 'send_message': {
        const to = typeof params.to === 'string' ? params.to.trim() : '';
        const subject = typeof params.subject === 'string' ? params.subject.trim() : '';
        const body = typeof params.body === 'string' ? params.body : '';
        if (!to || !body) return { ok: false, status: 400, error: '收件人与邮件正文不能为空。' };
        const sent = await sendGmailMessage(provider, { to, subject, body }, options);
        return { ok: true, status: 200, data: { sentId: sent.id } };
      }
      default:
        return { ok: false, status: 400, error: '不支持的 Gmail 操作。' };
    }
  } catch (error) {
    const raw = error instanceof Error ? error.message : 'Gmail 调用失败。';
    const message = redact(raw);
    if (/not connected|expired|revoked|sign in again/i.test(raw)) {
      return { ok: false, status: 401, error: 'Gmail 尚未授权或授权已过期，请在设置中重新使用 Google SSO 登录。' };
    }
    if (/does not grant|denied|403/i.test(raw)) {
      return { ok: false, status: 403, error: 'Gmail 权限不足，请在设置中重新授权所需权限。' };
    }
    return { ok: false, status: 502, error: message };
  }
}
