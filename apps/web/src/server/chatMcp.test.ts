import { getGoogleCalendarStatus, invokeGoogleCalendarAction } from './googleCalendarConnector.js';
import { getGoogleDriveStatus, invokeGoogleDriveAction } from './googleDriveConnector.js';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { oauthProviders } from '../builtinOAuthSpecs.js';
import type { Connector } from '../model.js';
import type { StreamEvent } from '../planning.js';
import { invoke } from './builtinOAuthMcp.js';
import { openChatMcp } from './chatMcp.js';
import { createConnectorGateway } from './connectorGateway.js';
import { getGmailConnectorStatus, invokeGmailAction } from './gmailConnector.js';
import { invokeNotionAction } from './notionConnector.js';
import type { McpGatewayServerConfig } from './planner.js';

vi.mock('./builtinOAuthMcp.js', () => ({ invoke: vi.fn() }));
vi.mock('./gmailConnector.js', () => ({ getGmailConnectorStatus: vi.fn(), invokeGmailAction: vi.fn() }));
vi.mock('./notionConnector.js', async original => ({ ...await original<typeof import('./notionConnector.js')>(), invokeNotionAction: vi.fn() }));

const connector = (id: string, provider: string, options: Partial<Connector> = {}): Connector => ({
  id, provider, label: id, namespace: id, connectorKind: 'mcp', authStatus: 'verified', accessLevel: 'readonly',
  status: 'ready', sources: [], lastSyncAt: '', projectCount: 0, taskCount: 0, ...options,
});
const response = (result: object) => ({ ok: true, status: 200, data: { result } });
const post = (server: McpGatewayServerConfig, method: string, params = {}, headers: Record<string, string> = server.headers) =>
  fetch(server.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: method.startsWith('notifications/') ? undefined : 7, method, params }) });
const rpc = async (server: McpGatewayServerConfig, method: string, params = {}) => (await post(server, method, params)).json();
const call = (server: McpGatewayServerConfig, name: string, args = {}) =>
  rpc(server, 'tools/call', { name, arguments: args, accessLevel: 'readwrite' });
let controller = new AbortController();
afterEach(() => { controller.abort(); controller = new AbortController(); vi.resetAllMocks(); });

it('authenticates each loopback request, filters paged Notion tools and streams separate redacted calls', async () => {
  const events: StreamEvent[] = [];
  const gateway = createConnectorGateway();
  const sensitive = randomUUID();
  vi.mocked(invokeNotionAction)
    .mockResolvedValueOnce(response({ tools: [{ name: 'notion-create-pages' }], nextCursor: 'next' }))
    .mockResolvedValueOnce(response({ tools: [{ name: 'notion-search', inputSchema: { type: 'object' } }] }))
    .mockResolvedValueOnce(response({ content: [{ type: 'text', text: `password=${sensitive} ${'周报'.repeat(10000)}` }] }))
    .mockRejectedValueOnce(new Error(sensitive));
  const mcp = await openChatMcp([connector('notes', 'connector.notion'), connector('off', 'connector.notion', { enabled: false }),
    connector('pending', 'connector.notion', { authStatus: 'unverified' })], controller.signal, e => events.push(e), gateway);
  expect(Object.keys(mcp.config!.mcpServers)).toEqual(['notes']);
  const server = mcp.config!.mcpServers.notes;
  expect(new URL(server.url).hostname).toBe('127.0.0.1');
  expect((await post(server, 'initialize', {}, {})).status).toBe(401);
  expect((await post(server, 'tools/list', {}, { Authorization: `Bearer ${randomUUID()}` })).status).toBe(401);
  expect((await post(server, 'tools/call', {}, { ...server.headers, origin: 'https://example.org' })).status).toBe(403);
  expect((await post({ ...server, url: server.url + 'other' }, 'tools/list')).status).toBe(404);
  expect(await rpc(server, 'initialize')).toMatchObject({ jsonrpc: '2.0', id: 7, result: { capabilities: { tools: {} } } });
  expect((await post(server, 'notifications/initialized')).status).toBe(202);
  expect((await rpc(server, 'ping')).result).toEqual({});
  expect((await rpc(server, 'tools/list')).result.tools).toEqual([{ name: 'notion-search', inputSchema: { type: 'object' } }]);
  expect((await call(server, 'notion-create-pages')).error.code).toBe(-32003);
  expect(invokeNotionAction).toHaveBeenCalledTimes(2);
  const reply = await call(server, 'notion-search', { query: '周报' });
  expect(invokeNotionAction).toHaveBeenLastCalledWith('tools/call', { name: 'notion-search', arguments: { query: '周报' } }, 'readonly', expect.any(Object));
  expect(reply.result.content[0].text.endsWith('[truncated]')).toBe(true);
  expect(reply.result.content[0].text.length).toBeLessThan(16100);
  const failure = await call(server, 'notion-search');
  expect(failure.result.isError).toBe(true);
  const traces = events.filter(e => e.type === 'connector' && e.action === 'notion-search');
  expect(traces.map(e => e.type === 'connector' && e.status)).toEqual(['running', 'done', 'running', 'error']);
  expect(JSON.stringify({ reply, failure, events }).includes(sensitive)).toBe(false);
  const doneTrace = traces.find(e => e.type === 'connector' && e.status === 'done');
  expect(doneTrace?.type === 'connector' && doneTrace.input).toContain('周报');
  expect(doneTrace?.type === 'connector' && doneTrace.output).toContain('[redacted]');
  expect(doneTrace?.type === 'connector' && doneTrace.output?.endsWith('[truncated]')).toBe(true);
  const errorTrace = traces.find(e => e.type === 'connector' && e.status === 'error');
  expect(errorTrace?.type === 'connector' && errorTrace.output).toBe('工具调用失败');
  expect(gateway.activeSessions()).toBe(1);
  controller.abort();
  mcp.close();
  expect(gateway.activeSessions()).toBe(0);
  expect(server.headers.Authorization.length).toBe(0);
  await expect(fetch(server.url)).rejects.toThrow();
});

it('gates Gmail send on both the grant and server-side access level', async () => {
  vi.mocked(getGmailConnectorStatus).mockResolvedValue({ connected: true, scopes: [], hasReadonly: true, hasSend: true });
  vi.mocked(invokeGmailAction).mockResolvedValue({ ok: true, status: 200, data: { messages: [] } });
  const { config } = await openChatMcp([connector('ro', 'connector.gmail'),
    connector('rw', 'connector.gmail', { accessLevel: 'readwrite' })], controller.signal);
  const { ro, rw } = config!.mcpServers;
  expect((await rpc(ro, 'tools/list')).result.tools.map((t: { name: string }) => t.name))
    .toEqual(['gmail_list_messages', 'gmail_get_message', 'gmail_list_labels']);
  expect((await call(ro, 'gmail_send_message')).error.code).toBe(-32003);
  expect(invokeGmailAction).not.toHaveBeenCalled();
  await call(ro, 'gmail_list_messages', { query: 'report' });
  await call(rw, 'gmail_send_message', { to: 'test@example.org', body: 'hello' });
  expect(vi.mocked(invokeGmailAction).mock.calls.map(args => args.slice(0, 3))).toEqual([
    ['list_messages', { query: 'report' }, 'readonly'], ['send_message', { to: 'test@example.org', body: 'hello' }, 'readwrite'],
  ]);
});

it('enforces each built-in OAuth spec for both discovery and invocation', async () => {
  vi.mocked(invoke).mockImplementation(async (id, method) => response(method === 'tools/list'
    ? { tools: [{ name: oauthProviders.find(p => p.id === id)!.readonlyTools[0] }, { name: 'delete_item' }] }
    : { content: [{ type: 'text', text: id }] }));
  const { config } = await openChatMcp(oauthProviders.map(p => connector(p.id, p.pluginId)), controller.signal);
  for (const spec of oauthProviders) {
    const server = config!.mcpServers[spec.id.replace(/[^a-z0-9_-]+/g, '-')];
    const name = spec.readonlyTools[0];
    expect((await rpc(server, 'tools/list')).result.tools).toEqual([{ name, inputSchema: { type: 'object' } }]);
    expect((await call(server, 'delete_item')).error.code).toBe(-32003);
    expect((await call(server, name)).result.content[0].text).toBe(spec.id);
  }
  expect(invoke).toHaveBeenCalledTimes(oauthProviders.length * 2);
});

it('keeps custom credentials upstream, negotiates Streamable HTTP and revokes on close', async () => {
  const secret = randomUUID();
  const methods: string[] = [];
  const gateway = createConnectorGateway({ streamableMcp: true, env: { TEST_MCP: secret }, fetchImpl: async (_, init) => {
    const headers = new Headers(init?.headers);
    if (headers.get('authorization') !== `Bearer ${secret}`) return new Response(null, { status: 401 });
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    const { method, id } = JSON.parse(String(init?.body));
    methods.push(method);
    if (method === 'initialize') return Response.json({ id, result: { protocolVersion: '2025-06-18' } }, { headers: { 'mcp-session-id': 'test' } });
    if (headers.get('mcp-session-id') !== 'test') throw new Error();
    if (!id) return new Response(null, { status: 202 });
    const result = method === 'tools/list' ? { tools: [{ name: 'get_task' }, { name: 'delete_task' },
      { name: 'get_and_lock', annotations: { readOnlyHint: false } }] } : { content: [{ text: secret }] };
    return new Response(`data: ${JSON.stringify({ id, result })}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  } });
  const mcp = await openChatMcp([connector('docs', 'mcp.custom', { url: 'https://example.org/mcp', credentialRef: 'TEST_MCP' })],
    controller.signal, undefined, gateway);
  const server = mcp.config!.mcpServers.docs;
  expect((await call(server, 'delete_task')).error.code).toBe(-32003);
  expect((await call(server, 'get_and_lock')).error.code).toBe(-32003);
  const reply = await call(server, 'get_task');
  expect(JSON.stringify([reply, mcp.config]).includes(secret)).toBe(false);
  expect(reply.result.content[0].text).toBe('[redacted]');
  expect(methods).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'initialize', 'notifications/initialized', 'tools/call']);
  mcp.close();
  expect(gateway.activeSessions()).toBe(0);
});

vi.mock('./googleCalendarConnector.js', () => ({ getGoogleCalendarStatus: vi.fn(), invokeGoogleCalendarAction: vi.fn() }));
vi.mock('./googleDriveConnector.js', () => ({ getGoogleDriveStatus: vi.fn(), invokeGoogleDriveAction: vi.fn() }));

it.each([
  { id: 'calendar', status: getGoogleCalendarStatus, invoke: invokeGoogleCalendarAction, reads: ['list_calendars', 'list_events', 'get_event'], write: 'create_event' },
  { id: 'drive', status: getGoogleDriveStatus, invoke: invokeGoogleDriveAction, reads: ['list_files', 'search_files', 'get_file_metadata', 'read_file_content'], write: 'create_folder' },
])('mounts $id tools only with matching scopes and streams multiple calls', async ({ id, status, invoke, reads, write }) => {
  const events: StreamEvent[] = [];
  const granted = { connected: true, scopes: [], hasReadonly: true, hasWrite: true };
  vi.mocked(status).mockResolvedValueOnce(granted).mockResolvedValueOnce(granted).mockResolvedValueOnce({ ...granted, hasWrite: false });
  vi.mocked(invoke).mockResolvedValue({ ok: true, status: 200, data: { name: 'safe' } });
  const plugin = `connector.google-${id}`;
  const mcp = await openChatMcp([connector('ro', plugin), connector('rw', plugin, { accessLevel: 'readwrite' }),
    connector('limited', plugin, { accessLevel: 'readwrite' })], controller.signal, event => events.push(event));
  const { ro, rw, limited } = mcp.config!.mcpServers;
  const names = (actions: string[]) => actions.map(action => `${id}_${action}`);
  for (const server of [ro, limited, rw]) {
    const tools = (await rpc(server, 'tools/list')).result.tools;
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual(names(server === rw ? [...reads, write] : reads));
  }
  expect((await call(ro, `${id}_${write}`)).error.code).toBe(-32003);
  expect(invoke).not.toHaveBeenCalled();
  for (const action of [reads[0], write]) {
    expect((await call(rw, `${id}_${action}`)).result.content[0].text).toContain('safe');
    expect(invoke).toHaveBeenLastCalledWith(action, {}, 'readwrite', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  }
  expect(events.filter(e => e.type === 'connector' && e.connectorId === 'rw' && e.status === 'done')).toHaveLength(2);
  mcp.close();
});
