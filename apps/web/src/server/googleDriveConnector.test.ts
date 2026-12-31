import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { getGoogleDriveStatus, invokeGoogleDriveAction } from './googleDriveConnector.js';

function dependencies(...responses: Response[]) {
  const store = { read: async () => JSON.stringify({ subject: '1', email: 'a@example.org', clientId: 'web.apps.googleusercontent.com',
    clientSecret: randomUUID(), accessToken: randomUUID(), refreshToken: randomUUID(), expiresAt: Date.now() + 3600000,
    scopes: ['openid', 'email', 'https://www.googleapis.com/auth/drive.readonly', 'https://www.googleapis.com/auth/drive.file'] }), write: vi.fn(), remove: vi.fn() };
  const requests: { url: URL; method?: string; body?: BodyInit | null }[] = [];
  return { requests, store, fetch: async (input: URL | Request | string, init?: RequestInit) => {
    requests.push({ url: new URL(String(input)), method: init?.method, body: init?.body });
    return responses.shift()!;
  } };
}

it('limits list fields, escapes search literals and redacts Drive metadata', async () => {
  const sensitive = randomUUID();
  const deps = dependencies(Response.json({ files: [] }), Response.json({ files: [] }), Response.json({ name: `password=${sensitive}` }));
  expect(await getGoogleDriveStatus(deps)).toMatchObject({ connected: true, hasWrite: true });
  await invokeGoogleDriveAction('list_files', { fields: '*', pageSize: 7, orderBy: 'name desc' }, 'readonly', deps);
  await invokeGoogleDriveAction('search_files', { q: "a\\' or trashed = true" }, 'readonly', deps);
  const result = await invokeGoogleDriveAction('get_file_metadata', { fileId: 'a/b' }, 'readonly', deps);
  expect(result.ok).toBe(true);
  expect(JSON.stringify(result).includes(sensitive)).toBe(false);
  const [list, search, metadata] = deps.requests.map(r => r.url);
  expect(Object.fromEntries(list.searchParams)).toMatchObject({ pageSize: '7', orderBy: 'name desc', fields: expect.stringContaining('files(id,name,mimeType') });
  expect(search.searchParams.get('q')).toBe("trashed = false and name contains 'a\\\\\\' or trashed = true'");
  expect(metadata.pathname).toBe('/drive/v3/files/a%2Fb');
});

it.each([['application/vnd.google-apps.document', 'text/plain'], ['application/vnd.google-apps.spreadsheet', 'text/csv'],
  ['application/vnd.google-apps.presentation', 'text/plain'], ['text/markdown', ''], ['application/json', ''], ['text/plain', '']])('bounds and sanitizes %s', async (mimeType, exported) => {
  const sensitive = randomUUID();
  const deps = dependencies(Response.json({ mimeType }), new Response(`password=${sensitive} ${'文'.repeat(70000)}`));
  const result = await invokeGoogleDriveAction('read_file_content', { fileId: 'doc' }, 'readonly', deps);
  expect(result.ok).toBe(true);
  expect(result.data?.truncated).toBe(true);
  expect(Buffer.byteLength(String(result.data?.content))).toBeLessThanOrEqual(65536);
  expect(String(result.data?.content).includes('[redacted]')).toBe(true);
  expect(JSON.stringify(result).includes(sensitive)).toBe(false);
  const target = deps.requests[1].url;
  expect(target.pathname).toBe(`/drive/v3/files/doc${exported ? '/export' : ''}`);
  expect(target.searchParams.get(exported ? 'mimeType' : 'alt')).toBe(exported || 'media');
});

it('refuses binary files before download regardless of caller-supplied type', async () => {
  const deps = dependencies(Response.json({ mimeType: 'application/octet-stream', size: '10000000' }));
  expect((await invokeGoogleDriveAction('read_file_content', { fileId: 'doc', mimeType: 'text/plain' }, 'readonly', deps)).status).toBe(415);
  expect(deps.requests).toHaveLength(1);
});

it('checks access before creating folders', async () => {
  const deps = dependencies(Response.json({ id: 'folder' }));
  const params = { name: 'Work', parentId: 'p' };
  expect((await invokeGoogleDriveAction('create_folder', params, 'readonly', deps)).status).toBe(403);
  expect(deps.requests).toHaveLength(0);
  expect((await invokeGoogleDriveAction('create_folder', params, 'readwrite', deps)).ok).toBe(true);
  expect(deps.requests[0].method).toBe('POST');
  expect(JSON.parse(String(deps.requests[0].body))).toEqual({ name: 'Work', parents: ['p'], mimeType: 'application/vnd.google-apps.folder' });
});

it('restricts requested fields to a safe subset and stops at a full UTF-8 character', async () => {
  const deps = dependencies(Response.json({ files: [] }), Response.json({ mimeType: 'text/plain' }), new Response('文'.repeat(30000)));
  await invokeGoogleDriveAction('list_files', { fields: 'id,name,permissions,*' }, 'readonly', deps);
  expect(deps.requests[0].url.searchParams.get('fields')).toBe('files(id,name)');
  const result = await invokeGoogleDriveAction('read_file_content', { fileId: 'doc' }, 'readonly', deps);
  expect(result.data?.truncated).toBe(true);
  expect(result.data?.content === '文'.repeat(Math.floor(65536 / 3))).toBe(true);
});

it('rejects writes without the OAuth scope even for readwrite connectors', async () => {
  const deps = dependencies();
  const read = deps.store.read;
  deps.store.read = async () => JSON.stringify({ ...JSON.parse(await read()), scopes: ['openid', 'email', 'https://www.googleapis.com/auth/drive.readonly'] });
  expect((await invokeGoogleDriveAction('create_folder', { name: 'work' }, 'readwrite', deps)).status).toBe(403);
  expect(deps.requests).toHaveLength(0);
});
