import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Conversation } from '../planning.js';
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
