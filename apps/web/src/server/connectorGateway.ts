import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Connector } from '../model.js';
import { ENV_VAR_PATTERN, validateMcpHttpUrl } from './connectorTest.js';
import { ssoCredential } from './connectorSso.js';
import { redact } from './redact.js';

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_TTL_MS = 30 * 60_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const TOKEN_BYTES = 32;

const READONLY_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const READONLY_MCP_METHODS: ReadonlySet<string> = new Set([
  'tools/list',
  'resources/list',
  'resources/read',
  'initialize',
  'ping',
]);

const WRITE_VERBS = new Set([
  'create',
  'update',
  'delete',
  'remove',
  'write',
  'post',
  'put',
  'patch',
  'push',
  'merge',
  'close',
  'reopen',
  'send',
  'execute',
  'exec',
  'run',
  'trigger',
  'deploy',
  'add',
  'edit',
  'modify',
  'set',
  'drop',
  'destroy',
  'cancel',
  'approve',
  'reject',
  'publish',
  'archive',
  'unarchive',
  'assign',
  'unassign',
]);

const BLOCKED_REQUEST_HEADERS = new Set([
  'authorization',
  'host',
  'content-length',
  'cookie',
  'proxy-authorization',
  'connection',
  'transfer-encoding',
]);

export interface GatewayInvokeRequest {
  method?: string;
  action?: string;
  params?: unknown;
  path?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface GatewayInvokeResult {
  ok: boolean;
  status: number;
  durationMs: number;
  data?: unknown;
  error?: string;
}

export interface CreateGatewaySessionInput {
  connectorIds: string[];
  connectors: Connector[];
  ttlMs?: number;
}

export interface GatewaySession {
  token: string;
  allowedConnectors: Connector[];
  expiresAt: number;
  revoke(): void;
}

export interface ConnectorGatewayOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  streamableMcp?: boolean;
}

export interface ConnectorGateway {
  createSession(input: CreateGatewaySessionInput): GatewaySession;
  invoke(token: string, connectorId: string, request: GatewayInvokeRequest, signal?: AbortSignal): Promise<GatewayInvokeResult>;
  activeSessions(): number;
}

interface StoredSession {
  tokenBuffer: Buffer;
  allowed: Map<string, Connector>;
  expiresAt: number;
  revoked: boolean;
}

function tokenizeAction(action: string): string[] {
  return action
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function isWriteOperation(action: string, method?: string): boolean {
  const normalizedAction = action.trim().toLowerCase();
  if (READONLY_MCP_METHODS.has(normalizedAction)) {
    return false;
  }
  const tokens = tokenizeAction(action);
  if (tokens.some(token => WRITE_VERBS.has(token))) {
    return true;
  }
  if (method !== undefined && method.trim() !== '') {
    const normalizedMethod = method.trim().toUpperCase();
    if (!READONLY_HTTP_METHODS.has(normalizedMethod)) {
      return true;
    }
  }
  return false;
}

function sanitizeText(text: string, secret?: string): string {
  let result = redact(text);
  if (secret && result.includes(secret)) {
    result = result.split(secret).join('[redacted]');
  }
  return result;
}

export function sanitizeValue(value: unknown, secret?: string, maxChars = Infinity): unknown {
  if (typeof value === 'string') {
    const text = sanitizeText(value, secret);
    return text.length > maxChars ? `${text.slice(0, maxChars)}…[truncated]` : text;
  }
  if (Array.isArray(value)) {
    return value.map(item => sanitizeValue(item, secret, maxChars));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[sanitizeText(key, secret)] = /token|secret|password|authorization|api[_-]?key|cookie/i.test(key)
        ? '[redacted]' : sanitizeValue(entry, secret, maxChars);
    }
    return out;
  }
  return value;
}

function safeTokenEquals(a: Buffer, b: Buffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

function resolveTargetUrl(baseUrl: string, path?: string): string | undefined {
  if (!path) return baseUrl;
  const trimmed = path.trim();
  if (!trimmed) return baseUrl;
  if (trimmed.length > 512 || /[\s\\\0\r\n]/.test(trimmed) || trimmed.startsWith('//')) {
    return undefined;
  }
  try {
    const base = new URL(baseUrl);
    const resolved = new URL(trimmed, base);
    if (resolved.origin !== base.origin) return undefined;
    if (resolved.username || resolved.password) return undefined;
    return resolved.href;
  } catch {
    return undefined;
  }
}

export function isWriteRequest(request: GatewayInvokeRequest): boolean {
  const action = typeof request.action === 'string' ? request.action.trim() : '';
  const method = request.method?.trim().toUpperCase();
  // A read-only action label must not authorize an arbitrary POST body or method override.
  if (request.body !== undefined || request.path || (method && method !== 'POST' && !READONLY_HTTP_METHODS.has(method))) return true;
  if (READONLY_MCP_METHODS.has(action)) return false;
  if (action === 'tools/call') {
    const name = (request.params as { name?: unknown } | undefined)?.name;
    return typeof name !== 'string' || !/^(get|list|read|search)_/.test(name) || isWriteOperation(name);
  }
  if (action.includes('/')) return true;
  return isWriteOperation(action, method);
}

export async function readResponseWithLimit(response: Response, maxBytes: number, truncate = false): Promise<{ text: string; truncated?: true } | { tooLarge: true }> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader && !truncate) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { tooLarge: true };
    }
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      if (truncate) return { text: new TextDecoder().decode(Buffer.from(text).subarray(0, maxBytes), { stream: true }), truncated: true };
      return { tooLarge: true };
    }
    return { text };
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        if (truncate) return { text: new TextDecoder().decode(Buffer.concat([...chunks, value], maxBytes), { stream: true }), truncated: true };
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  return { text: Buffer.concat(chunks).toString('utf8') };
}

export async function readMcpJson(response: Response, limit = 64 * 1024): Promise<Record<string, unknown>> {
  const body = await readResponseWithLimit(response, limit);
  if ('tooLarge' in body) throw new Error('响应过大。');
  const value = JSON.parse(body.text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('响应格式不正确。');
  return value;
}

// Streamable HTTP can send progress events before the JSON-RPC result and leave the stream open.
export async function rpcResponse(response: Response, id: number) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return readMcpJson(response, 1024 * 1024);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '', size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      size += value?.byteLength ?? 0;
      if (size > 1024 * 1024) break;
      buffer += decoder.decode(value, { stream: !done });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = done ? '' : events.pop()!;
      for (const event of events) {
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
        if (!data.trim()) continue;
        const payload = JSON.parse(data);
        if (payload?.id === id) return payload as Record<string, unknown>;
      }
      if (done) break;
    }
  } finally { await reader.cancel().catch(() => {}); }
  throw new Error('未收到有效响应。');
}

export async function requestMcpTool(url: string, secret: string | undefined, method: string, params: unknown,
  transport: typeof fetch, signal: AbortSignal) {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (secret) headers.authorization = `Bearer ${secret}`;
  async function rpc(method: string, params: unknown, id?: number) {
    const response = await transport(url, { method: 'POST', headers: { ...headers }, redirect: 'error', signal,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
    if (!response.ok) throw response.status;
    if (!id) { await response.body?.cancel(); return; }
    const sessionId = response.headers.get('mcp-session-id');
    if (sessionId) headers['mcp-session-id'] = sessionId;
    const payload = await rpcResponse(response, id);
    if (payload.id !== id || payload.error || !payload.result || typeof payload.result !== 'object') throw new Error('调用失败。');
    return payload;
  }
  try {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'AFK Web Console', version: '0.1.0' } }, 1);
    const version = (init?.result as { protocolVersion?: string }).protocolVersion;
    if (!version || !/^\d{4}-\d{2}-\d{2}$/.test(version)) throw new Error('协议版本错误。');
    headers['mcp-protocol-version'] = version;
    await rpc('notifications/initialized', {});
    const payload = await rpc(method, params, 2);
    const result = payload?.result as { isError?: boolean; tools?: unknown };
    if (result.isError || (method === 'tools/list' && !Array.isArray(result.tools))) throw new Error('调用失败。');
    return payload;
  } finally {
    if (headers['mcp-session-id']) {
      await transport(url, { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(2000) }).catch(() => {});
    }
  }
}

function buildSafeHeaders(rawHeaders: Record<string, string> | undefined, secret?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json, text/event-stream, text/plain',
  };
  if (rawHeaders && typeof rawHeaders === 'object') {
    for (const [key, value] of Object.entries(rawHeaders)) {
      const lower = key.trim().toLowerCase();
      if (!lower || BLOCKED_REQUEST_HEADERS.has(lower)) continue;
      if (typeof value !== 'string' || /[\r\n\0]/.test(value)) continue;
      headers[key.trim()] = value;
    }
  }
  if (secret) {
    headers.Authorization = `Bearer ${secret}`;
  }
  return headers;
}

export function createConnectorGateway(options: ConnectorGatewayOptions = {}): ConnectorGateway {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sessions = new Map<string, StoredSession>();

  function pruneExpired(): void {
    const now = Date.now();
    for (const [id, session] of sessions.entries()) {
      if (session.revoked || session.expiresAt <= now) {
        sessions.delete(id);
      }
    }
  }

  function findSession(token: string): StoredSession | undefined {
    pruneExpired();
    if (!token || typeof token !== 'string') return undefined;
    const candidate = Buffer.from(token, 'utf8');
    let matched: StoredSession | undefined;
    for (const session of sessions.values()) {
      if (safeTokenEquals(candidate, session.tokenBuffer)) {
        matched = session;
      }
    }
    if (!matched || matched.revoked || matched.expiresAt <= Date.now()) {
      return undefined;
    }
    return matched;
  }

  return {
    createSession(input: CreateGatewaySessionInput): GatewaySession {
      pruneExpired();
      const idSet = new Set(input.connectorIds);
      const allowedList: Connector[] = [];
      const allowedMap = new Map<string, Connector>();
      for (const connector of input.connectors) {
        if (!idSet.has(connector.id)) continue;
        if (connector.enabled === false) continue;
        if (connector.authStatus === 'failed') continue;
        const copy: Connector = { ...connector };
        allowedList.push(copy);
        allowedMap.set(connector.id, copy);
      }
      let token = randomBytes(TOKEN_BYTES).toString('base64url');
      const ttlMs = typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? input.ttlMs
        : DEFAULT_TTL_MS;
      const expiresAt = Date.now() + ttlMs;
      const stored: StoredSession = {
        tokenBuffer: Buffer.from(token, 'utf8'),
        allowed: allowedMap,
        expiresAt,
        revoked: false,
      };
      sessions.set(token, stored);

      return {
        get token() { return token; },
        allowedConnectors: allowedList.map(item => ({ ...item })),
        expiresAt,
        revoke() {
          stored.revoked = true;
          stored.tokenBuffer.fill(0);
          sessions.delete(token);
          token = '';
        },
      };
    },

    async invoke(token: string, connectorId: string, request: GatewayInvokeRequest, signal?: AbortSignal): Promise<GatewayInvokeResult> {
      const session = findSession(token);
      if (!session) {
        return {
          ok: false,
          status: 401,
          durationMs: 0,
          error: '网关会话令牌无效或已过期。',
        };
      }

      const connector = session.allowed.get(connectorId);
      if (!connector) {
        return {
          ok: false,
          status: 403,
          durationMs: 0,
          error: '当前会话无权访问该连接器。',
        };
      }

      if (['action', 'method', 'path'].some(key => {
        const value = request[key as keyof GatewayInvokeRequest];
        return value !== undefined && typeof value !== 'string';
      })) return { ok: false, status: 400, durationMs: 0, error: '连接器请求格式无效。' };
      const accessLevel = connector.accessLevel ?? 'readonly';
      if (accessLevel === 'readonly' && isWriteRequest(request ?? {})) {
        return {
          ok: false,
          status: 403,
          durationMs: 0,
          error: '当前连接器已配置为只读权限，已拦截写操作。',
        };
      }

      if (connector.transport === 'stdio' || !connector.url) {
        return {
          ok: false,
          status: 400,
          durationMs: 0,
          error: '仅支持配置了合法 URL 的 HTTP 连接器进行代理调用。',
        };
      }

      const validBaseUrl = validateMcpHttpUrl(connector.url);
      if (!validBaseUrl) {
        return {
          ok: false,
          status: 400,
          durationMs: 0,
          error: '连接器 URL 不合法（仅允许 HTTPS 或本机 127.0.0.1/localhost 的 HTTP）。',
        };
      }

      const targetUrl = resolveTargetUrl(validBaseUrl, request.path);
      if (!targetUrl) {
        return {
          ok: false,
          status: 400,
          durationMs: 0,
          error: '请求路径不合法。',
        };
      }

      let secret: string | undefined;
      const credentialRef = connector.credentialRef?.trim();
      if (connector.authMode === 'sso') {
        secret = ssoCredential(connector.id, targetUrl);
        if (!secret) return { ok: false, status: 401, durationMs: 0, error: '连接器授权不可用。' };
      } else if (credentialRef) {
        if (!ENV_VAR_PATTERN.test(credentialRef)) {
          return {
            ok: false,
            status: 400,
            durationMs: 0,
            error: '连接器凭据引用格式无效。',
          };
        }
        const envValue = env[credentialRef]?.trim();
        if (!envValue) {
          return {
            ok: false,
            status: 401,
            durationMs: 0,
            error: '连接器凭据未在服务端环境变量中配置。',
          };
        }
        secret = envValue;
      }

      const action = typeof request.action === 'string' ? request.action.trim() : '';
      const isMcpJsonRpc = Boolean(action && (READONLY_MCP_METHODS.has(action.toLowerCase()) || action.includes('/')));
      const method = (request.method?.trim().toUpperCase()) || (isMcpJsonRpc || request.body !== undefined ? 'POST' : 'GET');
      const headers = buildSafeHeaders(accessLevel === 'readonly' ? undefined : request.headers, secret);

      let body: string | undefined;
      if (method !== 'GET' && method !== 'HEAD') {
        if (isMcpJsonRpc && request.body === undefined) {
          headers['Content-Type'] = 'application/json';
          body = JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: action,
            params: request.params ?? {},
          });
        } else if (request.body !== undefined) {
          headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
          body = typeof request.body === 'string' ? request.body : JSON.stringify(request.body);
        }
      }

      const startedAt = Date.now();
      try {
        const timeout = AbortSignal.timeout(timeoutMs);
        const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        if (options.streamableMcp && (action === 'tools/list' || action === 'tools/call')) {
          const payload = await requestMcpTool(targetUrl, secret, action, request.params ?? {}, fetchImpl, requestSignal);
          return { ok: true, status: 200, durationMs: Date.now() - startedAt, data: sanitizeValue(payload, secret) };
        }
        const response = await fetchImpl(targetUrl, {
          method,
          headers,
          body,
          redirect: 'manual',
          signal: requestSignal,
        });
        const durationMs = Date.now() - startedAt;

        if (response.status >= 300 && response.status < 400) {
          return {
            ok: false,
            status: 502,
            durationMs,
            error: '上游连接器返回重定向，已拦截。',
          };
        }

        const limited = await readResponseWithLimit(response, MAX_RESPONSE_BYTES);
        if ('tooLarge' in limited) {
          return {
            ok: false,
            status: 502,
            durationMs,
            error: '上游连接器响应超出 256KB 大小限制。',
          };
        }

        let data: unknown = undefined;
        const rawText = limited.text;
        if (rawText.trim()) {
          try {
            data = sanitizeValue(JSON.parse(rawText), secret);
          } catch {
            data = sanitizeText(rawText, secret);
          }
        }

        if (response.status >= 200 && response.status < 300) {
          return {
            ok: true,
            status: response.status,
            durationMs,
            data,
          };
        }

        return {
          ok: false,
          status: response.status,
          durationMs,
          data,
          error: sanitizeText(`上游连接器返回错误（HTTP ${response.status}）。`, secret),
        };
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        if (typeof error === 'number') return { ok: false, status: error, durationMs };
        const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
        if (isTimeout) {
          return {
            ok: false,
            status: 504,
            durationMs,
            error: '连接器代理调用超时。',
          };
        }
        const message = error instanceof Error ? error.message : '连接器代理调用失败。';
        return {
          ok: false,
          status: 502,
          durationMs,
          error: sanitizeText(message, secret),
        };
      }
    },

    activeSessions(): number {
      pruneExpired();
      return sessions.size;
    },
  };
}

export const defaultConnectorGateway = createConnectorGateway();
