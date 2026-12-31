import { getGoogleCalendarStatus, invokeGoogleCalendarAction } from './googleCalendarConnector.js';
import { getGoogleDriveStatus, invokeGoogleDriveAction } from './googleDriveConnector.js';
import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { oauthByPlugin } from '../builtinOAuthSpecs.js';
import type { Connector } from '../model.js';
import type { PlannerConnectorContext, StreamEvent } from '../chatTypes.js';
import { invoke as invokeOAuth } from './builtinOAuthMcp.js';
import { createConnectorGateway, isWriteRequest, sanitizeValue, type ConnectorGateway } from './connectorGateway.js';
import { ENV_VAR_PATTERN } from './connectorTest.js';
import { invokeGithubMcpAction, isGithubReadonlyTool } from './githubMcpConnector.js';
import { invokeGitlabMcpAction, normalizeGitlabMcpUrl } from './gitlabMcpConnector.js';
import { getGmailConnectorStatus, invokeGmailAction, type GmailAction } from './gmailConnector.js';
import { invokeNotionAction, NOTION_READONLY_TOOLS } from './notionConnector.js';
import { redact } from './redact.js';
import { truncateToolJson } from '../toolView.js';

export interface McpGatewayServerConfig {
  type: 'http';
  url: string;
  headers: { Authorization: string };
}

export interface McpGatewayConfig {
  mcpServers: Record<string, McpGatewayServerConfig>;
}

function safeMcpServerKey(raw: string, used: Set<string>): string {
  const base = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'connector';
  let key = base;
  let suffix = 2;
  while (used.has(key)) {
    key = `${base}-${suffix}`;
    suffix++;
  }
  used.add(key);
  return key;
}

/** Builds an ephemeral MCP HTTP gateway configuration containing only session tokens. */
export function buildMcpGatewayConfig(
  connectors: readonly (PlannerConnectorContext & { enabled?: boolean })[],
  gatewayBaseUrl: string,
  sessionToken: string,
): McpGatewayConfig {
  const baseUrl = gatewayBaseUrl.trim().replace(/\/+$/, '');
  const mcpServers: Record<string, McpGatewayServerConfig> = Object.create(null);
  const usedKeys = new Set<string>();
  for (const connector of connectors) {
    if (connector.kind !== 'mcp' || connector.enabled === false || connector.authStatus === 'failed') continue;
    const key = safeMcpServerKey(connector.id, usedKeys);
    mcpServers[key] = {
      type: 'http',
      url: `${baseUrl}/mcp/${encodeURIComponent(connector.id)}`,
      headers: { Authorization: `Bearer ${sessionToken}` },
    };
  }
  return { mcpServers };
}

const gmailTools = [
  { name: 'gmail_list_messages', description: 'Search Gmail using Gmail query syntax.', inputSchema: {
    type: 'object', properties: { query: { type: 'string' }, maxResults: { type: 'integer', minimum: 1, maximum: 20 } },
  } },
  { name: 'gmail_get_message', description: 'Read a Gmail message by ID.', inputSchema: {
    type: 'object', properties: { id: { type: 'string' } }, required: ['id'],
  } },
  { name: 'gmail_list_labels', description: 'List Gmail labels.', inputSchema: { type: 'object', properties: {} } },
  { name: 'gmail_send_message', description: 'Send an email via Gmail.', inputSchema: {
    type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' } }, required: ['to', 'body'],
  } },
];

const text = { type: 'string' };
const count = { type: 'integer', minimum: 1, maximum: 100 };
const calendarTime = { type: 'string', description: 'RFC3339 with UTC offset, or YYYY-MM-DD for all-day events' };
const fileList = { pageSize: count, orderBy: text, fields: { type: 'string', description: 'Comma-separated metadata fields, e.g. id,name,mimeType' } };
function tool(name: string, description: string, properties: object, required: string[] = []) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}
const calendarTools = [
  tool('calendar_list_calendars', 'List Google calendars.', {}),
  tool('calendar_list_events', 'List events in the primary or specified calendar. Use RFC3339 time bounds.',
    { calendarId: text, timeMin: text, timeMax: text, maxResults: count, q: text }),
  tool('calendar_get_event', 'Read a Google Calendar event.', { calendarId: text, eventId: text }, ['eventId']),
  tool('calendar_create_event', 'Create an event. End is exclusive.', { calendarId: text, summary: text, description: text,
    location: text, start: calendarTime, end: calendarTime }, ['summary', 'start', 'end']),
];
const driveTools = [
  tool('drive_list_files', 'List Google Drive files.', fileList),
  tool('drive_search_files', 'Find Drive files by literal name substring.', { ...fileList, q: text }, ['q']),
  tool('drive_get_file_metadata', 'Read Drive file metadata.', { fileId: text }, ['fileId']),
  tool('drive_read_file_content', 'Read text or export a Google document, spreadsheet or presentation.', { fileId: text }, ['fileId']),
  tool('drive_create_folder', 'Create a Drive folder.', { name: text, parentId: text }, ['name']),
];

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function toolText(value: unknown, token: string) {
  const safe = sanitizeValue(value, token);
  const text = object(safe) && !safe.structuredContent && Array.isArray(safe.content) && safe.content.length && safe.content.every(part => typeof part?.text === 'string')
    ? safe.content.map(part => part.text).join('\n') : JSON.stringify(safe);
  return text.length > 16_000 ? `${text.slice(0, 16_000)}…[truncated]` : text;
}

const TRACE_IO_MAX_CHARS = 8_000;

function formatTracePayload(value: unknown, token: string): string {
  const safe = sanitizeValue(value, token);
  let text: string;
  if (typeof safe === 'string') {
    text = redact(safe);
  } else {
    try {
      text = redact(JSON.stringify(safe, null, 2) ?? '');
    } catch {
      text = '';
    }
  }
  return truncateToolJson(text, TRACE_IO_MAX_CHARS);
}

interface Mount {
  tools: { name: string; description?: string; inputSchema: unknown }[];
  call(name: string, args: Record<string, unknown>): Promise<unknown>;
}

// A private session, separate from the console's general-purpose HTTP proxy. Only successful
// probes become routes. The filtered catalog is also the immutable call allowlist for this turn.
const TOOLS_CACHE_TTL_MS = 5 * 60_000;
const toolsCache = new Map<string, { tools: Mount['tools']; expiresAt: number }>();

export function clearChatMcpToolsCache(): void {
  toolsCache.clear();
}

function toolsCacheKey(c: Connector, plugin: string | undefined, access: 'readonly' | 'readwrite'): string {
  return JSON.stringify([c.id, plugin ?? '', access, c.url ?? '', c.authStatus ?? '', c.toolCount ?? '']);
}

export async function openChatMcp(connectors: Connector[], signal: AbortSignal, onEvent?: (event: StreamEvent) => void,
  gateway: ConnectorGateway = createConnectorGateway({ streamableMcp: true, timeoutMs: 20_000 })) {
  signal.throwIfAborted();
  const contexts: PlannerConnectorContext[] = connectors.map(c => ({
    id: c.id, displayName: redact(c.displayName ?? c.label).slice(0, 128), kind: c.connectorKind ?? 'tracker',
    accessLevel: c.accessLevel, authStatus: c.authStatus, toolCount: c.toolCount,
  }));
  const selected = connectors.filter(c => c.authStatus === 'verified' && c.connectorKind === 'mcp' && c.transport !== 'stdio');
  const session = gateway.createSession({ connectors: selected, connectorIds: selected.map(c => c.id), ttlMs: 120_000 });
  const mounts = new Map<string, Mount>();
  const controller = new AbortController();
  const deps = { fetch: ((url, init) => fetch(url, { ...init, signal: init?.signal
    ? AbortSignal.any([controller.signal, init.signal]) : controller.signal })) as typeof fetch };
  let sequence = 0;
  function trace(context: PlannerConnectorContext, action: string, message: string, input?: string) {
    const callId = String(++sequence);
    const start = Date.now();
    const emit = (status: 'running' | 'done' | 'error', summary?: string, output?: string, fallbackMessage?: string) => {
      const msg = fallbackMessage ?? summary;
      onEvent?.({
        type: 'connector', connectorId: context.id, displayName: context.displayName, action, callId,
        status, durationMs: Date.now() - start,
        ...(summary !== undefined ? { summary } : {}),
        ...(msg !== undefined ? { message: msg } : {}),
        ...(input !== undefined ? { input } : {}),
        ...(output !== undefined ? { output } : {}),
      });
    };
    emit('running', message);
    return emit;
  }

  async function probe(c: Connector) {
    const context = contexts.find(item => item.id === c.id)!;
    const plugin = c.providerPluginId ?? c.provider;
    const gmail = plugin === 'connector.gmail';
    const google = plugin === 'connector.google-calendar'
      ? { tools: calendarTools, status: getGoogleCalendarStatus, invoke: invokeGoogleCalendarAction, write: 'calendar_create_event' }
      : plugin === 'connector.google-drive'
      ? { tools: driveTools, status: getGoogleDriveStatus, invoke: invokeGoogleDriveAction, write: 'drive_create_folder' }
      : undefined;
    const notion = plugin === 'connector.notion';
    const githubMcp = plugin === 'connector.github';
    const gitlabCustomMcp = plugin === 'connector.gitlab' && Boolean(c.host?.trim() || c.url?.trim() || c.credentialRef?.trim());
    const oauth = oauthByPlugin(plugin);
    const access = c.accessLevel === 'readwrite' ? 'readwrite' : 'readonly';
    const envToken = c.credentialRef && ENV_VAR_PATTERN.test(c.credentialRef) ? process.env[c.credentialRef]?.trim() || undefined : undefined;
    const cacheKey = toolsCacheKey(c, plugin, access);
    const invoke = async (method: 'tools/list' | 'tools/call', params: Record<string, unknown>) => {
      const result = githubMcp ? await invokeGithubMcpAction(method, params, access, { mcpUrl: c.url, token: envToken, deps })
        : gitlabCustomMcp ? await invokeGitlabMcpAction(c.id, method, params, access, { mcpUrl: normalizeGitlabMcpUrl(c.url || c.host), token: envToken, deps })
        : oauth ? await invokeOAuth(oauth.id, method, params, access, deps)
        : notion ? await invokeNotionAction(method, params, access, deps)
        : await gateway.invoke(session.token, c.id, { action: method, params }, controller.signal);
      if (!result.ok) throw result.status;
      const data = result.data;
      if (!object(data) || data.error || !object(data.result) || data.result.isError) throw new Error();
      return data.result;
    };
    try {
      const cached = toolsCache.get(cacheKey);
      const tools: Mount['tools'] = cached && cached.expiresAt > Date.now() ? [...cached.tools] : [];
      if (!cached || cached.expiresAt <= Date.now()) {
        if (google) {
          const status = await google.status();
          if (!status.connected || !status.hasReadonly) throw 401;
          tools.push(...google.tools.filter(tool => tool.name !== google.write || (access === 'readwrite' && status.hasWrite)));
        } else if (gmail) {
          const status = await getGmailConnectorStatus();
          if (!status.connected || !status.hasReadonly) throw 401;
          tools.push(...gmailTools.filter(tool => tool.name !== 'gmail_send_message' || (access === 'readwrite' && status.hasSend)));
        } else {
          let cursor: string | undefined;
          const seen = new Set<string>();
          do {
            const page = await invoke('tools/list', cursor ? { cursor } : {});
            if (!Array.isArray(page.tools)) throw new Error();
            for (const tool of page.tools) {
              const name = tool?.name;
              if (typeof name !== 'string' || !/^[\w.-]{1,128}$/.test(name) || redact(name) !== name) continue;
              if (access === 'readonly' && !(notion ? NOTION_READONLY_TOOLS.has(name)
                : githubMcp ? isGithubReadonlyTool(name)
                : oauth ? oauth.readonlyTools.includes(name)
                : tool.annotations?.destructiveHint !== true && tool.annotations?.readOnlyHint !== false
                  && !isWriteRequest({ action: 'tools/call', params: { name } }))) continue;
              tools.push({ name, description: typeof tool.description === 'string' ? redact(tool.description).slice(0, 2048) : undefined,
                inputSchema: object(tool.inputSchema) ? tool.inputSchema : { type: 'object' } });
            }
            cursor = typeof page.nextCursor === 'string' ? page.nextCursor : undefined;
            if (cursor && (seen.has(cursor) || seen.size >= 10)) throw new Error();
            if (cursor) seen.add(cursor);
          } while (cursor);
        }
        if (tools.length > 0) {
          toolsCache.set(cacheKey, { tools: [...tools], expiresAt: Date.now() + TOOLS_CACHE_TTL_MS });
        }
      }
      controller.signal.throwIfAborted();
      context.toolCount = tools.length;
      context.summary = `已读取 ${tools.length} 项能力`;
      if (!tools.length) return;
      context.summary += `：${tools.map(t => t.name).join('、').slice(0, 1024)}`;
      mounts.set(`/mcp/${encodeURIComponent(c.id)}`, {
        tools,
        async call(name, args) {
          const allowed = tools.some(tool => tool.name === name);
          const input = formatTracePayload(args, session.token);
          const finishCall = trace(context, allowed ? name : String(sanitizeValue(name, session.token)), '正在调用…', input);
          if (!allowed) {
            finishCall('error', '未授权的工具', '未授权的工具');
            throw 403;
          }
          try {
            let data: unknown;
            if (google || gmail) {
              const action = name.slice(name.indexOf('_') + 1);
              const result = google ? await google.invoke(action, args, access, { signal: controller.signal })
                : await invokeGmailAction(action as GmailAction, args, access, { signal: controller.signal });
              if (!result.ok || !result.data) throw new Error();
              data = result.data;
            } else data = await invoke('tools/call', { name, arguments: args });
            const text = toolText(data, session.token);
            const output = formatTracePayload(text, session.token);
            finishCall('done', undefined, output, `已返回 ${text.length} 个字符`);
            return { content: [{ type: 'text', text }] };
          } catch {
            finishCall('error', '工具调用失败', '工具调用失败');
            return { isError: true, content: [{ type: 'text', text: '工具调用失败' }] };
          }
        },
      });
    } catch (error) {
      context.toolCount = undefined;
      context.summary = error === 401 ? `读取失败，请在设置中重新授权 ${context.displayName}。`
        : typeof error === 'number' ? `读取失败（HTTP ${error}）` : '读取失败';
    }
  }

  let host = '';
  let config: McpGatewayConfig | undefined;
  const server = createServer({ requestTimeout: 10_000 }, async (req, res) => {
    const reply = (status: number, body?: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`)) return reply(403);
    const auth = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${session.token}`);
    if (controller.signal.aborted || Date.now() >= session.expiresAt || auth.length !== expected.length || !timingSafeEqual(auth, expected)) return reply(401);
    const mount = mounts.get(req.url ?? '');
    if (!mount) return reply(404);
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return reply(405); }
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return reply(415);
    let id: string | number | null = null;
    const error = (code: number, message: string) => reply(200, { jsonrpc: '2.0', id, error: { code, message } });
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 128 * 1024) return reply(413);
      }
      if (controller.signal.aborted || Date.now() >= session.expiresAt) return reply(401);
      const rpc = JSON.parse(body);
      if (!object(rpc) || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') return error(-32600, 'Invalid Request');
      if (rpc.id === undefined && rpc.method.startsWith('notifications/')) return reply(202);
      if (typeof rpc.id !== 'number' && typeof rpc.id !== 'string') return error(-32600, 'Invalid Request');
      id = rpc.id;
      const params = rpc.params ?? {};
      if (!object(params)) return error(-32602, 'Invalid params');
      const ok = (result: unknown) => reply(200, { jsonrpc: '2.0', id, result });
      switch (rpc.method) {
        case 'initialize': return ok({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'afk', version: '1' } });
        case 'ping': return ok({});
        case 'tools/list': return ok({ tools: mount.tools });
        case 'tools/call': {
          const args = params.arguments ?? {};
          if (typeof params.name !== 'string' || !/^[\w.-]{1,128}$/.test(params.name) || !object(args)) return error(-32602, 'Invalid params');
          return ok(await mount.call(params.name, args));
        }
        default: return error(-32601, 'Method not found');
      }
    } catch (cause) {
      if (cause === 403) return error(-32003, 'Forbidden');
      return error(-32700, 'Parse error');
    }
  });
  const timer = setTimeout(close, session.expiresAt - Date.now()).unref();
  function close() {
    if (controller.signal.aborted) return;
    controller.abort();
    clearTimeout(timer);
    signal.removeEventListener('abort', close);
    session.revoke();
    mounts.clear();
    if (config) for (const server of Object.values(config.mcpServers)) server.headers.Authorization = '';
    server.close();
    server.closeAllConnections();
  }
  signal.addEventListener('abort', close, { once: true });
  try {
    await Promise.all(session.allowedConnectors.map(probe));
    signal.throwIfAborted();
    if (mounts.size) {
      server.listen({ port: 0, host: '127.0.0.1', signal: controller.signal });
      await once(server, 'listening', { signal: controller.signal });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('无法启动本机 MCP 网关。');
      host = `127.0.0.1:${address.port}`;
      config = buildMcpGatewayConfig(contexts.filter(c => mounts.has(`/mcp/${encodeURIComponent(c.id)}`)), `http://${host}`, session.token);
    } else close();
    return { contexts, config, close };
  } catch (error) {
    close();
    throw error;
  }
}
