import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

export type ConnectorTestProvider = 'tracker.github' | 'tracker.gitlab' | 'tracker.linear' | 'tracker.jira' | 'mcp.custom';

export interface ConnectorTestInput {
  provider: string;
  host?: string;
  credentialRef?: string;
  token?: string;
  transport?: 'http' | 'stdio';
  url?: string;
  command?: string;
  args?: string[];
}

export type ConnectorTestStatus =
  | 'ok'
  | 'invalid_input'
  | 'missing_env'
  | 'auth_failed'
  | 'http_error'
  | 'network_error'
  | 'unsupported';

export interface ConnectorTestResult {
  ok: boolean;
  status: ConnectorTestStatus;
  latencyMs?: number;
  toolCount?: number;
  message: string;
}

export const ENV_VAR_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

const SUPPORTED_PROVIDERS = new Set<ConnectorTestProvider>([
  'tracker.github',
  'tracker.gitlab',
  'tracker.linear',
  'tracker.jira',
  'mcp.custom',
]);

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const SHELL_META_PATTERN = /[;&|`$(){}<>\r\n\0]/;

export function validateMcpHttpUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /[\s\\\0\r\n]/.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.username || parsed.password) return undefined;
  const hostname = parsed.hostname.toLowerCase();
  if (parsed.protocol === 'https:') {
    return parsed.href;
  }
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(hostname)) {
    return parsed.href;
  }
  return undefined;
}

export function validateStdioCommand(command: string, args?: unknown): { command: string; args: string[] } | { error: string } {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 128) {
    return { error: '请输入有效的 MCP 启动命令。' };
  }
  if (SHELL_META_PATTERN.test(trimmed) || /\s/.test(trimmed)) {
    return { error: '启动命令不能包含空格或 Shell 特殊字符。' };
  }
  let parsedArgs: string[] = [];
  if (args !== undefined) {
    if (!Array.isArray(args) || args.length > 32) {
      return { error: 'MCP 启动参数格式无效（最多 32 项）。' };
    }
    parsedArgs = [];
    for (const item of args) {
      if (typeof item !== 'string' || item.length > 256 || /[\0\r\n]/.test(item)) {
        return { error: 'MCP 启动参数包含非法字符或超出长度限制。' };
      }
      parsedArgs.push(item);
    }
  }
  return { command: trimmed, args: parsedArgs };
}

function commandExists(command: string, env: NodeJS.ProcessEnv): boolean {
  const isExecutable = (candidate: string): boolean => {
    try {
      const stat = statSync(candidate);
      if (!stat.isFile()) return false;
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (command.includes('/') || isAbsolute(command)) {
    return isExecutable(command);
  }
  const pathValue = env.PATH ?? '';
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    if (isExecutable(join(dir, command))) return true;
  }
  return false;
}

function parseJsonRpcResponse(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Fallback for text/event-stream MCP responses.
  }
  for (const line of trimmed.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    try {
      const parsed = JSON.parse(payload) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Keep scanning.
    }
  }
  return undefined;
}

async function testMcpConnection(
  input: ConnectorTestInput,
  options: { env: NodeJS.ProcessEnv; fetchImpl: typeof fetch; timeoutMs: number },
): Promise<ConnectorTestResult> {
  const transport = input.transport ?? (input.command ? 'stdio' : 'http');
  if (transport === 'stdio') {
    const checked = validateStdioCommand(typeof input.command === 'string' ? input.command : '', input.args);
    if ('error' in checked) {
      return { ok: false, status: 'invalid_input', message: checked.error };
    }
    if (!commandExists(checked.command, options.env)) {
      return {
        ok: false,
        status: 'invalid_input',
        message: `未在系统 PATH 中找到命令「${checked.command}」，请确认已安装且可执行。`,
      };
    }
    return {
      ok: true,
      status: 'ok',
      message: `命令格式合法且本机存在「${checked.command}」（出于安全考虑，未直接执行未知脚本）。`,
    };
  }
  if (transport !== 'http') {
    return { ok: false, status: 'invalid_input', message: 'MCP 传输方式仅支持 http 或 stdio。' };
  }
  const url = validateMcpHttpUrl(typeof input.url === 'string' ? input.url : '');
  if (!url) {
    return {
      ok: false,
      status: 'invalid_input',
      message: '请输入有效的 MCP HTTP 地址（仅允许 HTTPS 或本机 127.0.0.1/localhost 的 HTTP）。',
    };
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  const inlineToken = typeof input.token === 'string' ? input.token.trim() : '';
  let authTargetLabel = '';
  if (inlineToken) {
    if (inlineToken.length > 512 || /[\r\n\0]/.test(inlineToken)) {
      return { ok: false, status: 'invalid_input', message: '访问令牌格式无效。' };
    }
    headers.Authorization = `Bearer ${inlineToken}`;
    authTargetLabel = '访问令牌';
  } else if (typeof input.credentialRef === 'string' && input.credentialRef.trim()) {
    const credentialRef = input.credentialRef.trim();
    if (!ENV_VAR_PATTERN.test(credentialRef)) {
      return { ok: false, status: 'invalid_input', message: '凭据引用须为合法的环境变量名（如 MCP_API_TOKEN）。' };
    }
    const envToken = options.env[credentialRef]?.trim();
    if (!envToken) {
      return { ok: false, status: 'missing_env', message: `本机环境变量 ${credentialRef} 未设置或为空。` };
    }
    headers.Authorization = `Bearer ${envToken}`;
    authTargetLabel = credentialRef;
  }

  const startedAt = Date.now();
  try {
    const initRes = await options.fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'afk-web-console', version: '0.1.0' },
        },
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (initRes.status === 401 || initRes.status === 403) {
      return {
        ok: false,
        status: 'auth_failed',
        latencyMs: Date.now() - startedAt,
        message: `认证失败（HTTP ${initRes.status}），请检查 ${authTargetLabel || '鉴权配置'}。`,
      };
    }
    if (initRes.status >= 300 && initRes.status < 400) {
      return {
        ok: false,
        status: 'http_error',
        latencyMs: Date.now() - startedAt,
        message: `MCP 服务返回重定向（HTTP ${initRes.status}），请核对服务地址。`,
      };
    }
    if (initRes.status < 200 || initRes.status >= 300) {
      return {
        ok: false,
        status: 'http_error',
        latencyMs: Date.now() - startedAt,
        message: `MCP 初始化失败（HTTP ${initRes.status}）。`,
      };
    }
    const sessionId = initRes.headers.get('mcp-session-id');
    const listHeaders: Record<string, string> = { ...headers };
    if (sessionId) listHeaders['mcp-session-id'] = sessionId;

    const listRes = await options.fetchImpl(url, {
      method: 'POST',
      headers: listHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    const latencyMs = Date.now() - startedAt;
    if (listRes.status === 401 || listRes.status === 403) {
      return {
        ok: false,
        status: 'auth_failed',
        latencyMs,
        message: `认证失败（HTTP ${listRes.status}），请检查 ${authTargetLabel || '鉴权配置'}。`,
      };
    }
    if (listRes.status < 200 || listRes.status >= 300) {
      return {
        ok: false,
        status: 'http_error',
        latencyMs,
        message: `MCP tools/list 请求失败（HTTP ${listRes.status}）。`,
      };
    }
    const bodyText = await listRes.text();
    const rpc = parseJsonRpcResponse(bodyText);
    const result = rpc?.result && typeof rpc.result === 'object' && !Array.isArray(rpc.result)
      ? rpc.result as Record<string, unknown>
      : undefined;
    const tools = Array.isArray(result?.tools) ? result.tools : undefined;
    const toolCount = tools?.length ?? 0;
    return {
      ok: true,
      status: 'ok',
      latencyMs,
      toolCount,
      message: tools
        ? `连接成功，发现 ${toolCount} 个工具`
        : `连接成功（HTTP ${listRes.status}）`,
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return {
      ok: false,
      status: 'network_error',
      latencyMs,
      message: isTimeout ? 'MCP 连接超时，请检查网络或服务地址。' : '无法连接到 MCP 服务地址，请检查网络或域名。',
    };
  }
}

function normalizeHost(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200) return undefined;
  if (/[\s\\?#@]/.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return undefined;
  if (parsed.username || parsed.password) return undefined;
  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '0.0.0.0' ||
    hostname === '169.254.169.254' ||
    hostname.startsWith('169.254.') ||
    hostname.endsWith('.local')
  ) {
    return undefined;
  }
  return parsed.origin;
}

function buildProbe(provider: Exclude<ConnectorTestProvider, 'mcp.custom'>, origin: string, token: string): { url: string; init: RequestInit } {
  switch (provider) {
    case 'tracker.github':
      return {
        url: 'https://api.github.com/user',
        init: {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'afk-web-console',
          },
        },
      };
    case 'tracker.gitlab':
      return {
        url: `${origin}/api/v4/user`,
        init: {
          method: 'GET',
          headers: { 'PRIVATE-TOKEN': token, Accept: 'application/json' },
        },
      };
    case 'tracker.linear':
      return {
        url: 'https://api.linear.app/graphql',
        init: {
          method: 'POST',
          headers: {
            Authorization: token,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ query: '{ viewer { id } }' }),
        },
      };
    case 'tracker.jira':
      return {
        url: `${origin}/rest/api/3/myself`,
        init: {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
          },
        },
      };
  }
}

export async function testConnectorConnection(
  input: ConnectorTestInput,
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<ConnectorTestResult> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;

  if (!SUPPORTED_PROVIDERS.has(input.provider as ConnectorTestProvider)) {
    return { ok: false, status: 'unsupported', message: '当前 Provider 暂不支持在线联通性测试。' };
  }
  const provider = input.provider as ConnectorTestProvider;
  if (provider === 'mcp.custom') {
    return testMcpConnection(input, { env, fetchImpl, timeoutMs: options.timeoutMs ?? 5000 });
  }
  const timeoutMs = options.timeoutMs ?? 8000;

  const origin = provider === 'tracker.github'
    ? 'https://api.github.com'
    : provider === 'tracker.linear'
      ? 'https://api.linear.app'
      : normalizeHost(input.host ?? '');
  if (!origin) {
    return { ok: false, status: 'invalid_input', message: '请输入有效的服务地址（不允许包含路径参数或本地环回地址）。' };
  }

  const inlineToken = typeof input.token === 'string' ? input.token.trim() : '';
  let token = '';
  let authTargetLabel = '';
  if (inlineToken) {
    if (inlineToken.length > 512 || /[\r\n\0]/.test(inlineToken)) {
      return { ok: false, status: 'invalid_input', message: '访问令牌格式无效。' };
    }
    token = inlineToken;
    authTargetLabel = '访问令牌';
  } else {
    const credentialRef = (input.credentialRef ?? '').trim();
    if (!ENV_VAR_PATTERN.test(credentialRef)) {
      return { ok: false, status: 'invalid_input', message: '凭据引用须为合法的环境变量名（如 GITLAB_TOKEN）。' };
    }
    const envToken = env[credentialRef]?.trim();
    if (!envToken) {
      return {
        ok: false,
        status: 'missing_env',
        message: `本机环境变量 ${credentialRef} 未设置或为空。`,
      };
    }
    token = envToken;
    authTargetLabel = credentialRef;
  }

  const { url, init } = buildProbe(provider, origin, token);
  const startedAt = Date.now();
  try {
    const response = await fetchImpl(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - startedAt;
    if (response.status >= 200 && response.status < 300) {
      return { ok: true, status: 'ok', latencyMs, message: `连接成功（HTTP ${response.status}）` };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        status: 'auth_failed',
        latencyMs,
        message: `认证失败（HTTP ${response.status}），请检查 ${authTargetLabel} 权限。`,
      };
    }
    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        status: 'http_error',
        latencyMs,
        message: `服务返回重定向（HTTP ${response.status}），请核对服务地址。`,
      };
    }
    return {
      ok: false,
      status: 'http_error',
      latencyMs,
      message: `请求失败（HTTP ${response.status}）。`,
    };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return {
      ok: false,
      status: 'network_error',
      latencyMs,
      message: isTimeout ? '连接超时，请检查网络或服务地址。' : '无法连接到服务地址，请检查网络或域名。',
    };
  }
}
