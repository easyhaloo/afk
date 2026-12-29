import { ConnectorKeychainStore } from './connectorKeychain.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Conversation } from '../chatTypes.js';
import { InputError, RetryablePlanningError, startConsole } from './http.js';

const current = (): Conversation => ({ revision: 0, agent: 'codex', projects: [], references: [], history: [], items: [] });
const change = vi.fn(async () => current());
const snapshot = vi.fn(async () => ({ projects: [], tasks: [], runs: [], updatedAt: '' }));
const workspace = vi.fn(async () => undefined);
const content = vi.fn(async () => ({ lines: ['ok'], cursor: 2 }));
let app: Awaited<ReturnType<typeof startConsole>>;
let origin: string;
let invite: string;
let sessionDirectory: string;
beforeEach(async () => {
  sessionDirectory = mkdtempSync(join(tmpdir(), 'afk-web-session-'));
  app = await startConsole({ taskDetails: async () => undefined, snapshot, workspace, content, conversation: { current, change } }, 0, { sessionFile: join(sessionDirectory, 'session.json') });
  const url = new URL(app.url);
  origin = url.origin;
  invite = `Bearer ${url.hash.slice(1)}`;
});
afterEach(() => {
  app.server.close();
  rmSync(sessionDirectory, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
function exchange() {
  return fetch(`${origin}/api/session`, { method: 'POST', headers: { origin, authorization: invite } });
}

it('cannot upgrade built-in connector permissions with a request field', async () => {
  const { session, csrf } = await (await exchange()).json();
  for (const [provider, request] of Object.entries({
    'oauth/context7': { method: 'tools/call', params: { name: 'unknown' } },
    'oauth/linear': { method: 'tools/call', params: { name: 'create_issue' } },
    'google-calendar': { action: 'create_event' }, 'google-drive': { action: 'create_folder' },
    gmail: { action: 'send_message' }, notion: { method: 'tools/call', params: { name: 'notion-create-pages' } },
  })) {
    const response = await fetch(`${origin}/api/connectors/${provider}/invoke`, {
      method: 'POST', headers: { origin, authorization: `Bearer ${session}`, 'x-afk-csrf': csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, accessLevel: 'readwrite' }),
    });
    expect(response.status).toBe(403);
    expect((await response.json()).error).toContain('只读');
  }
});

it('can skip the one-time invitation for local development', async () => {
  const skipped = await startConsole({ taskDetails: async () => undefined, snapshot, workspace, content }, 0, {
    sessionFile: join(sessionDirectory, 'skip-session.json'), skipAuth: true,
  });
  try {
    const base = new URL(skipped.url);
    expect(base.hash).toBe('');
    const login = await fetch(`${base.origin}/api/session`, { method: 'POST', headers: { origin: base.origin } });
    expect(login.status).toBe(200);
    const { session } = await login.json() as { session: string };
    expect((await fetch(`${base.origin}/api/snapshot`, {
      headers: { authorization: `Bearer ${session}` },
    })).status).toBe(200);
  } finally {
    skipped.server.close();
  }
});

it('marks stale local CSRF separately so the client can renew before dispatch', async () => {
  const skipped = await startConsole({ taskDetails: async () => undefined, snapshot, workspace, content, conversation: { current, change } }, 0, {
    sessionFile: join(sessionDirectory, 'stale-session.json'), skipAuth: true,
  });
  try {
    const base = new URL(skipped.url);
    const login = await (await fetch(`${base.origin}/api/session`, { method: 'POST', headers: { origin: base.origin } })).json() as { session: string };
    const response = await fetch(`${base.origin}/api/conversation`, {
      method: 'POST', headers: { origin: base.origin, authorization: `Bearer ${login.session}`, 'x-afk-csrf': 'old', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'send', revision: 0, message: 'test' }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: 'stale_local_session' });
    expect(change).not.toHaveBeenCalled();
  } finally {
    skipped.server.close();
  }
});

it('requires a matching host, origin, unused invitation and an unexpired session', async () => {
  const endpoint = `${origin}/api/snapshot`;
  expect(await new Promise(resolve => {
    request(endpoint, { headers: { host: 'other.local' } }, res => { res.resume(); resolve(res.statusCode); }).end();
  })).toBe(403);
  expect((await fetch(endpoint, { headers: { authorization: invite } })).status).toBe(401);
  expect((await fetch(`${origin}/api/session`, { method: 'POST', headers: { authorization: invite } })).status).toBe(401);
  const { session } = await (await exchange()).json();
  expect((await exchange()).status).toBe(401);
  const authorization = `Bearer ${session}`;
  expect((await fetch(endpoint, { headers: { authorization, origin: 'https://example.org' } })).status).toBe(403);
  expect(snapshot).not.toHaveBeenCalled();
  const response = await fetch(endpoint, { headers: { authorization, 'sec-fetch-site': 'cross-site' } });
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600_001);
  expect((await fetch(endpoint, { headers: { authorization } })).status).toBe(401);
});

it('keeps an exchanged session valid when the console process restarts', async () => {
  const first = await (await exchange()).json();
  const restarted = await startConsole({ taskDetails: async () => undefined, snapshot, workspace, content }, 0, {
    sessionFile: join(sessionDirectory, 'session.json'),
  });
  try {
    const response = await fetch(`${new URL(restarted.url).origin}/api/snapshot`, {
      headers: { authorization: `Bearer ${first.session}` },
    });
    expect(response.status).toBe(200);
  } finally {
    restarted.server.close();
  }
});

it('rejects expired invitations', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_001);
  expect((await exchange()).status).toBe(401);
});

it('accepts an exact pair of identities, rejects arbitrary targets and hides internal errors', async () => {
  const { session } = await (await exchange()).json();
  const get = (path: string, method = 'GET') => fetch(`${origin}/api/${path}`, { method, headers: { authorization: `Bearer ${session}` } });
  const pair = 'taskId=github%3Aacme%2Fui%231&runId=attempt';
  for (const params of ['runId=only', `${pair}&after=-1`, `${pair}&runId=other`, `${pair}&target=custom`]) {
    expect((await get(`workspace?${params}`)).status).toBe(400);
  }
  expect((await get(`workspace?${pair}`, 'POST')).status).toBe(405);
  expect((await get(`task?${pair}`)).status).toBe(400);
  expect((await get('task?taskId=missing')).status).toBe(404);
  expect(workspace).not.toHaveBeenCalled();
  expect((await get(`workspace?${pair}`)).status).toBe(404);
  expect((await get(`logs?${pair}&after=1`)).status).toBe(200);
  expect(content).toHaveBeenCalledWith('github:acme/ui#1', 'attempt', 'logs', 1);
  snapshot.mockRejectedValueOnce(new Error('private'));
  const failure = await get('snapshot');
  expect(failure.status).toBe(503);
  expect(await failure.text()).not.toContain('private');
});

it('requires a same-origin JSON write with session and CSRF proof, and limits the body before dispatch', async () => {
  const { session, csrf } = await (await exchange()).json();
  const headers = { origin, authorization: `Bearer ${session}`, 'x-afk-csrf': csrf, 'content-type': 'application/json' };
  const command = { action: 'reset', revision: 0 };
  const send = (overrides = {}, body = JSON.stringify(command)) => fetch(`${origin}/api/conversation`, {
    method: 'POST', headers: { ...headers, ...overrides }, body,
  });
  expect((await send({ authorization: invite })).status).toBe(401);
  expect((await send({ origin: '' })).status).toBe(403);
  expect((await send({ 'x-afk-csrf': 'invalid' })).status).toBe(403);
  expect((await send({ 'content-type': 'text/plain' })).status).toBe(415);
  expect((await send({}, '{')).status).toBe(400);
  expect((await send({}, 'x'.repeat(256 * 1024 + 1))).status).toBe(413);
  expect(change).not.toHaveBeenCalled();
  expect(await (await send()).json()).toEqual(current());
  expect(change).toHaveBeenCalledWith(command, expect.any(AbortSignal));
  change.mockRejectedValueOnce(new RetryablePlanningError('planner unavailable'));
  const rejected = await send({}, JSON.stringify({ action: 'send', revision: 0 }));
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toEqual({ message: 'planner unavailable', retryable: true });
  change.mockRejectedValueOnce(new InputError('stale'));
  expect(await (await send()).json()).toEqual({ message: 'stale' });
});

it.each(['linear', 'hugging-face'])('routes %s OAuth with session and CSRF checks, provider-bound callbacks and persisted write access', async id => {
  const { session, csrf } = await (await exchange()).json();
  const api = `${origin}/api/connectors/oauth/${id}`;
  const headers = { origin, authorization: `Bearer ${session}`, 'x-afk-csrf': csrf, 'content-type': 'application/json' };
  const post = (path: string, body = {}) => fetch(`${api}/${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  let saved: string | undefined;
  vi.spyOn(ConnectorKeychainStore.prototype, 'read').mockImplementation(async () => saved);
  vi.spyOn(ConnectorKeychainStore.prototype, 'write').mockImplementation(async value => { saved = value; });
  vi.spyOn(ConnectorKeychainStore.prototype, 'remove').mockImplementation(async () => { saved = undefined; });
  const local = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (String(input).startsWith(origin)) return local(input, init);
    if (String(input).includes('.well-known')) return Response.json({ issuer: id === 'linear' ? 'https://mcp.linear.app' : 'https://huggingface.co' });
    if (String(input).endsWith('/register')) return Response.json({ client_id: 'public' }, { status: 201 });
    if (String(input).endsWith('/token')) return Response.json({ access_token: randomUUID(), expires_in: 3600 });
    const request = JSON.parse(String(init?.body));
    if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return Response.json({ id: request.id, result: { protocolVersion: '2025-06-18', content: [] } });
  });
  expect((await fetch(`${api}/status`)).status).toBe(401);
  expect((await fetch(`${origin}/api/connectors/oauth/unknown/status`, { headers })).status).toBe(404);
  expect((await fetch(`${api}/login/start`, { method: 'POST', headers: { ...headers, 'x-afk-csrf': '' } })).status).toBe(403);
  expect((await post('login/start', { connectorId: 'wrong' })).status).toBe(400);
  expect((await post('login/start', [])).status).toBe(400);
  const start = await post('login/start');
  expect(start.status).toBe(200);
  const { authorizationUrl, flowId } = await start.json();
  const state = new URL(authorizationUrl).searchParams.get('state');
  const redirect = `${api}/callback?code=code&state=${state}`;
  expect((await fetch(redirect.replace(`/${id}/`, '/stripe/'))).status).toBe(400);
  expect((await fetch(redirect)).status).toBe(200);
  expect((await fetch(redirect)).status).toBe(400);
  const get = async (path: string) => (await fetch(`${api}/${path}`, { headers })).json();
  expect((await get(`login/status?flowId=${flowId}`)).status).toBe('verified');
  expect((await get('status')).connected).toBe(true);
  const { connectors } = await (await fetch(`${origin}/api/connectors`, { headers })).json();
  const connectorId = connectors.find((c: { providerPluginId: string }) => c.providerPluginId === `connector.${id}`).id;
  const write = { connectorId, method: 'tools/call', params: { name: 'create_issue' }, accessLevel: 'readwrite' };
  expect((await post('invoke', write)).status).toBe(403);
  const patch = (body: object) => fetch(`${origin}/api/connectors/${connectorId}`, { method: 'PATCH', headers, body: JSON.stringify(body) });
  expect((await patch({ accessLevel: 'readwrite' })).status).toBe(200);
  expect((await post('invoke', write)).status).toBe(200);
  await patch({ enabled: false });
  expect((await post('invoke', {})).status).toBe(403);
  expect((await post('logout', { connectorId })).status).toBe(200);
  expect((await get('status')).connected).toBe(false);
});

it.each(['google-calendar', 'google-drive'])('routes %s status, login and logout behind the console session', async id => {
  const { session, csrf } = await (await exchange()).json();
  const headers = { origin, authorization: `Bearer ${session}`, 'x-afk-csrf': csrf, 'content-type': 'application/json' };
  const url = `${origin}/api/connectors/${id}/`;
  vi.spyOn(ConnectorKeychainStore.prototype, 'read').mockResolvedValue(undefined);
  const remove = vi.spyOn(ConnectorKeychainStore.prototype, 'remove').mockResolvedValue();
  expect((await fetch(url + 'status')).status).toBe(401);
  expect(await (await fetch(url + 'status', { headers })).json()).toMatchObject({ connected: false });
  const post = (path: string, body: object) => fetch(url + path, { method: 'POST', headers, body: JSON.stringify(body) });
  expect((await post('login', { clientFile: '' })).status).toBe(400);
  expect((await post('logout', { connectorId: 'unrelated' })).status).not.toBe(200);
  expect(remove).not.toHaveBeenCalled();
  expect((await post('logout', {})).status).toBe(200);
  expect(remove).toHaveBeenCalledTimes(1);
});

it('returns redacted merge_ready and blocked tasks from GET /api/hitl-inbox behind session auth', async () => {
  expect((await fetch(`${origin}/api/hitl-inbox`)).status).toBe(401);
  const { session } = await (await exchange()).json();
  snapshot.mockResolvedValueOnce({
    projects: [],
    runs: [],
    updatedAt: '2026-12-26T00:00:00.000Z',
    tasks: [
      { id: 'github:acme/api#1', title: 'PRD', projectId: 'github:acme/api', issueNumber: 1, state: 'blocked', dependsOn: [], kind: 'prd' },
      { id: 'github:acme/api#2', title: '待合并 token=ghp_secret123', projectId: 'github:acme/api', issueNumber: 2, state: 'merge_ready', dependsOn: [] },
      { id: 'github:acme/api#3', title: '阻塞 Bearer abc.def', projectId: 'github:acme/api', issueNumber: 3, state: 'blocked', dependsOn: ['github:acme/api#2'] },
      { id: 'github:acme/api#4', title: '进行中', projectId: 'github:acme/api', issueNumber: 4, state: 'in_progress', dependsOn: [] },
    ] as never,
  });
  const res = await fetch(`${origin}/api/hitl-inbox`, { headers: { authorization: `Bearer ${session}` } });
  expect(res.status).toBe(200);
  const body = await res.json() as { items: Array<{ id: string; title: string; state: string }>; updatedAt: string };
  expect(body.updatedAt).toBe('2026-12-26T00:00:00.000Z');
  expect(body.items).toHaveLength(2);
  expect(body.items[0]).toMatchObject({ id: 'github:acme/api#2', state: 'merge_ready' });
  expect(body.items[0].title).not.toContain('ghp_secret123');
  expect(body.items[1]).toMatchObject({ id: 'github:acme/api#3', state: 'blocked' });
  expect(body.items[1].title).not.toContain('abc.def');
});

it('validates canonical workItemId, eligibility, auth/CSRF and starts execution asynchronously on POST /api/work-items/:id/execute', async () => {
  const executeWorkItem = vi.fn(async () => ({ executionId: 'exec-1', workItemId: 'github:acme/api#2', status: 'merge_ready' }));
  const execApp = await startConsole({
    snapshot: async () => ({
      projects: [],
      runs: [],
      updatedAt: '',
      tasks: [
        { id: 'github:acme/api#1', title: 'PRD', projectId: 'github:acme/api', issueNumber: 1, state: 'ready', dependsOn: [], kind: 'prd' },
        { id: 'github:acme/api#2', title: '可执行任务', projectId: 'github:acme/api', issueNumber: 2, state: 'blocked', dependsOn: [] },
        { id: 'github:acme/api#3', title: '已完成任务', projectId: 'github:acme/api', issueNumber: 3, state: 'done', dependsOn: [] },
      ],
    }),
    taskDetails: async id => id === 'github:acme/api#2'
      ? { description: 'ok', executionMode: 'hitl', eligible: true }
      : id === 'github:acme/api#1'
      ? { description: 'prd', executionMode: 'hitl', eligible: false }
      : undefined,
    workspace,
    content,
    executeWorkItem,
  }, 0, { sessionFile: join(sessionDirectory, 'exec-session.json') });
  try {
    const execOrigin = new URL(execApp.url).origin;
    const execInvite = `Bearer ${new URL(execApp.url).hash.slice(1)}`;
    const { session, csrf } = await (await fetch(`${execOrigin}/api/session`, {
      method: 'POST', headers: { origin: execOrigin, authorization: execInvite },
    })).json();
    const headers = { origin: execOrigin, authorization: `Bearer ${session}`, 'x-afk-csrf': csrf, 'content-type': 'application/json' };
    const execPost = (id: string, customHeaders: Record<string, string> = headers, body: unknown = {}) =>
      fetch(`${execOrigin}/api/work-items/${encodeURIComponent(id)}/execute`, { method: 'POST', headers: customHeaders, body: JSON.stringify(body) });

    expect((await execPost('github:acme/api#2', { origin: execOrigin })).status).toBe(401);
    expect((await execPost('github:acme/api#2', { ...headers, 'x-afk-csrf': 'bad' })).status).toBe(403);
    expect((await execPost('not-canonical')).status).toBe(400);
    expect((await execPost('github:acme/api#999')).status).toBe(404);
    expect((await execPost('github:acme/api#1')).status).toBe(400);
    expect((await execPost('github:acme/api#3')).status).toBe(409);
    expect((await execPost('github:acme/api#2', headers, { template: 'BAD NAME' })).status).toBe(400);
    expect((await execPost('github:acme/api#2', headers, { template: 'does-not-exist-wf' })).status).toBe(400);
    expect((await execPost('github:acme/api#2', headers, { template: 'pre-merge-qa-verification' })).status).toBe(400);

    const accepted = await execPost('github:acme/api#2', headers, { template: 'issue-implementation' });
    expect(accepted.status).toBe(202);
    const payload = await accepted.json() as { executionId: string; workItemId: string; status: string; template?: string };
    expect(payload).toMatchObject({ workItemId: 'github:acme/api#2', status: 'started', template: 'issue-implementation' });
    expect(payload.executionId).toMatch(/^web-/);

    await new Promise(resolve => setTimeout(resolve, 10));
    expect(executeWorkItem).toHaveBeenCalledWith({
      workItemId: 'github:acme/api#2',
      executionId: payload.executionId,
      template: 'issue-implementation',
    });
  } finally {
    execApp.server.close();
  }
});

it('returns plugin catalog behind session auth on GET /api/plugins', async () => {
  expect((await fetch(`${origin}/api/plugins`)).status).toBe(401);
  const { session } = await (await exchange()).json();
  expect((await fetch(`${origin}/api/plugins`, {
    method: 'POST',
    headers: { authorization: `Bearer ${session}` },
  })).status).toBe(405);

  const response = await fetch(`${origin}/api/plugins`, {
    headers: { authorization: `Bearer ${session}` },
  });
  expect(response.status).toBe(200);
  const body = await response.json() as {
    plugins: Array<{
      id: string;
      builtin: boolean;
      enabled: boolean;
      configuration: string;
      capabilities: string[];
      diagnostics: unknown[];
    }>;
  };
  expect(Array.isArray(body.plugins)).toBe(true);
  expect(body.plugins.length).toBeGreaterThan(0);
  for (const plugin of body.plugins) {
    expect(typeof plugin.id).toBe('string');
    expect(typeof plugin.builtin).toBe('boolean');
    expect(typeof plugin.enabled).toBe('boolean');
    expect(typeof plugin.configuration).toBe('string');
    expect(Array.isArray(plugin.capabilities)).toBe(true);
    expect(Array.isArray(plugin.diagnostics)).toBe(true);
  }
});
