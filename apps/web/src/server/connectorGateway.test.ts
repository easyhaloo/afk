import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Connector } from '../model.js';
import { createConnectorGateway, isWriteOperation } from './connectorGateway.js';
import { startConsole } from './http.js';

function makeConnector(overrides: Partial<Connector> = {}): Connector {
  return {
    id: 'conn-1',
    provider: 'mcp.custom',
    label: 'Test MCP',
    namespace: 'default',
    transport: 'http',
    url: 'https://mcp.example.com/rpc',
    credentialRef: 'MCP_TEST_SECRET',
    accessLevel: 'readonly',
    authStatus: 'verified',
    enabled: true,
    status: 'ready',
    lastSyncAt: '',
    projectCount: 0,
    taskCount: 0,
    sources: [],
    ...overrides,
  };
}

describe('isWriteOperation', () => {
  it('allows explicitly readonly MCP JSON-RPC methods even with POST', () => {
    for (const method of ['tools/list', 'resources/list', 'resources/read', 'initialize', 'ping']) {
      expect(isWriteOperation(method, 'POST')).toBe(false);
    }
  });

  it('treats non-GET/HEAD/OPTIONS HTTP methods as write operations', () => {
    expect(isWriteOperation('issues', 'GET')).toBe(false);
    expect(isWriteOperation('issues', 'HEAD')).toBe(false);
    expect(isWriteOperation('issues', 'OPTIONS')).toBe(false);
    expect(isWriteOperation('issues', 'POST')).toBe(true);
    expect(isWriteOperation('issues', 'PUT')).toBe(true);
    expect(isWriteOperation('issues', 'PATCH')).toBe(true);
    expect(isWriteOperation('issues', 'DELETE')).toBe(true);
  });

  it('detects write verbs in action and tool names', () => {
    const writeActions = [
      'create_issue',
      'updateIssue',
      'delete-comment',
      'github:remove_label',
      'write_file',
      'postMessage',
      'put_object',
      'patch_config',
      'push_branch',
      'merge_pr',
      'close_issue',
      'reopen_issue',
      'send_email',
      'execute_sql',
      'run_command',
      'trigger_workflow',
      'deploy_service',
    ];
    for (const action of writeActions) {
      expect(isWriteOperation(action), `expected ${action} to be write`).toBe(true);
    }

    expect(isWriteOperation('get_issue', 'GET')).toBe(false);
    expect(isWriteOperation('list_projects')).toBe(false);
    expect(isWriteOperation('search_code')).toBe(false);
  });
});

describe('createConnectorGateway', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('filters allowed connectors to enabled and non-failed ones in requested ids', () => {
    const gateway = createConnectorGateway();
    const connectors = [
      makeConnector({ id: 'ok-1', enabled: true, authStatus: 'verified' }),
      makeConnector({ id: 'unverified-1', enabled: true, authStatus: 'unverified' }),
      makeConnector({ id: 'disabled-1', enabled: false, authStatus: 'verified' }),
      makeConnector({ id: 'failed-1', enabled: true, authStatus: 'failed' }),
      makeConnector({ id: 'unselected-1', enabled: true, authStatus: 'verified' }),
    ];

    const session = gateway.createSession({
      connectorIds: ['ok-1', 'unverified-1', 'disabled-1', 'failed-1'],
      connectors,
    });

    expect(session.token.length).toBeGreaterThanOrEqual(40);
    expect(session.allowedConnectors.map(c => c.id)).toEqual(['ok-1', 'unverified-1']);
    expect(gateway.activeSessions()).toBe(1);

    session.revoke();
    expect(gateway.activeSessions()).toBe(0);
  });

  it('rejects invalid, expired, revoked tokens and non-whitelisted connector ids', async () => {
    const fetchImpl = vi.fn();
    const gateway = createConnectorGateway({ fetchImpl });
    const session = gateway.createSession({
      connectorIds: ['conn-1'],
      connectors: [makeConnector({ id: 'conn-1' })],
      ttlMs: 1_000,
    });

    expect((await gateway.invoke('wrong-token', 'conn-1', { action: 'tools/list' })).status).toBe(401);
    expect((await gateway.invoke(session.token, 'other-conn', { action: 'tools/list' })).status).toBe(403);

    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 2_000);
    expect((await gateway.invoke(session.token, 'conn-1', { action: 'tools/list' })).status).toBe(401);
    expect(gateway.activeSessions()).toBe(0);

    vi.restoreAllMocks();
    const session2 = gateway.createSession({
      connectorIds: ['conn-1'],
      connectors: [makeConnector({ id: 'conn-1' })],
    });
    session2.revoke();
    expect((await gateway.invoke(session2.token, 'conn-1', { action: 'tools/list' })).status).toBe(401);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('blocks write operations for readonly connectors and allows them for readwrite connectors', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const gateway = createConnectorGateway({
      env: { MCP_TEST_SECRET: 'super-secret-value-123' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const readonlySession = gateway.createSession({
      connectorIds: ['ro', 'rw'],
      connectors: [
        makeConnector({ id: 'ro', accessLevel: 'readonly' }),
        makeConnector({ id: 'rw', accessLevel: 'readwrite' }),
      ],
    });

    const blocked = await gateway.invoke(readonlySession.token, 'ro', {
      action: 'create_issue',
      method: 'POST',
      body: { title: 'x' },
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.status).toBe(403);
    expect(blocked.error).toBe('当前连接器已配置为只读权限，已拦截写操作。');
    expect(fetchImpl).not.toHaveBeenCalled();

    const blockedToolCall = await gateway.invoke(readonlySession.token, 'ro', {
      action: 'tools/call',
      method: 'POST',
      params: { name: 'delete_comment', arguments: { id: 1 } },
    });
    expect(blockedToolCall.status).toBe(403);
    for (const request of [
      { action: 'tools/list', method: 'DELETE' },
      { action: 'tools/list', method: 'POST', body: { method: 'tools/call' } },
    ]) {
      expect((await gateway.invoke(readonlySession.token, 'ro', request)).status).toBe(403);
    }
    expect(fetchImpl).not.toHaveBeenCalled();

    const allowedReadToolCall = await gateway.invoke(readonlySession.token, 'ro', {
      action: 'tools/call',
      method: 'POST',
      params: { name: 'get_issue', arguments: { id: 1 } },
    });
    expect(allowedReadToolCall.ok).toBe(true);
    expect(allowedReadToolCall.status).toBe(200);

    const allowedWrite = await gateway.invoke(readonlySession.token, 'rw', {
      action: 'create_issue',
      method: 'POST',
      body: { title: 'hello' },
    });
    expect(allowedWrite.ok).toBe(true);
    expect(allowedWrite.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('injects Authorization server-side, prevents header override, and redacts secrets from responses and errors', async () => {
    const secret = 'my_top_secret_token_xyz';
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ echo: `leaked ${secret} and Bearer another-tok` }), { status: 200 }),
      )
      .mockRejectedValueOnce(new Error(`upstream failed with ${secret}`));

    const gateway = createConnectorGateway({
      env: { MCP_TEST_SECRET: secret },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const session = gateway.createSession({
      connectorIds: ['conn-1'],
      connectors: [makeConnector({ id: 'conn-1' })],
    });

    const okResult = await gateway.invoke(session.token, 'conn-1', {
      action: 'tools/list',
      headers: { Authorization: 'Bearer spoofed' },
    });
    expect(okResult.ok).toBe(true);
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${secret}`);
    expect(init.redirect).toBe('manual');
    expect(JSON.stringify(okResult)).not.toContain(secret);
    expect(JSON.stringify(okResult)).not.toContain('another-tok');

    const errResult = await gateway.invoke(session.token, 'conn-1', { action: 'tools/list' });
    expect(errResult.ok).toBe(false);
    expect(errResult.status).toBe(502);
    expect(errResult.error).not.toContain(secret);
  });

  it('rejects invalid URLs, stdio transport, redirects, oversized bodies, and timeouts', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 302, headers: { location: 'https://evil.example/' } }))
      .mockResolvedValueOnce(new Response('x'.repeat(256 * 1024 + 10), { status: 200 }))
      .mockRejectedValueOnce(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));

    const gateway = createConnectorGateway({
      env: { MCP_TEST_SECRET: 'tok' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const session = gateway.createSession({
      connectorIds: ['http-insecure', 'stdio', 'good'],
      connectors: [
        makeConnector({ id: 'http-insecure', url: 'http://remote.example.com/rpc' }),
        makeConnector({ id: 'stdio', transport: 'stdio', url: undefined, command: 'node' }),
        makeConnector({ id: 'good', url: 'https://mcp.example.com/rpc' }),
      ],
    });

    expect((await gateway.invoke(session.token, 'http-insecure', { action: 'tools/list' })).status).toBe(400);
    expect((await gateway.invoke(session.token, 'stdio', { action: 'tools/list' })).status).toBe(400);
    expect((await gateway.invoke(session.token, 'good', { action: 'tools/list' })).status).toBe(502);
    expect((await gateway.invoke(session.token, 'good', { action: 'tools/list' })).status).toBe(502);
    expect((await gateway.invoke(session.token, 'good', { action: 'tools/list' })).status).toBe(504);
  });
});

describe('http.ts gateway endpoint', () => {
  let sessionDirectory = '';
  let serverToClose: { close: () => void } | undefined;

  afterEach(() => {
    serverToClose?.close();
    serverToClose = undefined;
    if (sessionDirectory) {
      rmSync(sessionDirectory, { recursive: true, force: true });
      sessionDirectory = '';
    }
  });

  it('serves POST /api/gateway/:token/:connectorId with strict validation and status codes', async () => {
    sessionDirectory = mkdtempSync(join(tmpdir(), 'afk-web-gw-'));
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ tools: [] }), { status: 200 }));
    const gateway = createConnectorGateway({
      env: { MCP_TEST_SECRET: 'gw-secret' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const session = gateway.createSession({
      connectorIds: ['conn-1'],
      connectors: [makeConnector({ id: 'conn-1', accessLevel: 'readonly' })],
    });

    const app = await startConsole(
      {
        snapshot: async () => ({ projects: [], tasks: [], runs: [], updatedAt: '' }),
        taskDetails: async () => undefined,
        workspace: async () => undefined,
        content: async () => undefined,
      },
      0,
      { sessionFile: join(sessionDirectory, 'session.json'), gateway },
    );
    serverToClose = app.server;
    const origin = new URL(app.url).origin;

    const okRes = await fetch(`${origin}/api/gateway/${encodeURIComponent(session.token)}/conn-1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'tools/list' }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({ ok: true, status: 200, data: { tools: [] } });

    const roRes = await fetch(`${origin}/api/gateway/${encodeURIComponent(session.token)}/conn-1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ action: 'delete_issue', method: 'DELETE' }),
    });
    expect(roRes.status).toBe(403);
    expect(await roRes.json()).toMatchObject({
      ok: false,
      status: 403,
      error: '当前连接器已配置为只读权限，已拦截写操作。',
    });

    const badTokenRes = await fetch(`${origin}/api/gateway/invalid/conn-1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'tools/list' }),
    });
    expect(badTokenRes.status).toBe(401);

    const badTypeRes = await fetch(`${origin}/api/gateway/${encodeURIComponent(session.token)}/conn-1`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    });
    expect(badTypeRes.status).toBe(415);

    const tooLargeRes = await fetch(`${origin}/api/gateway/${encodeURIComponent(session.token)}/conn-1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'a'.repeat(64 * 1024 + 1) }),
    });
    expect(tooLargeRes.status).toBe(413);

    const badJsonRes = await fetch(`${origin}/api/gateway/${encodeURIComponent(session.token)}/conn-1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(badJsonRes.status).toBe(400);

    const getRes = await fetch(`${origin}/api/gateway/${encodeURIComponent(session.token)}/conn-1`);
    expect(getRes.status).toBe(405);
  });
});
