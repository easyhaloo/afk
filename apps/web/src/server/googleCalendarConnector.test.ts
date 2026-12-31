import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ConnectorKeychainStore } from './connectorKeychain.js';
import { createConnectorConfig, readConfiguredConnectors } from './connectors.js';
import { getGoogleCalendarStatus, invokeGoogleCalendarAction, loginGoogleCalendarConnector, logoutGoogleCalendarConnector } from './googleCalendarConnector.js';
import { getGoogleDriveStatus, loginGoogleDriveConnector, logoutGoogleDriveConnector } from './googleDriveConnector.js';

afterEach(() => { vi.restoreAllMocks(); });
const root = 'https://www.googleapis.com/auth/';
const services = [
  { id: 'google-calendar', read: 'calendar.readonly', write: 'calendar.events', status: getGoogleCalendarStatus, login: loginGoogleCalendarConnector, logout: logoutGoogleCalendarConnector },
  { id: 'google-drive', read: 'drive.readonly', write: 'drive.file', status: getGoogleDriveStatus, login: loginGoogleDriveConnector, logout: logoutGoogleDriveConnector },
] as const;

it.each(services)('isolates $id through browser login, verification, scope changes and disconnect', async service => {
  let value: string | undefined;
  const touched = new Set<string>();
  function key(store: ConnectorKeychainStore) { touched.add(Reflect.get(store, 'service')); }
  vi.spyOn(ConnectorKeychainStore.prototype, 'read').mockImplementation(async function (this: ConnectorKeychainStore) { key(this); return value; });
  vi.spyOn(ConnectorKeychainStore.prototype, 'write').mockImplementation(async function (this: ConnectorKeychainStore, next) { key(this); value = next; });
  vi.spyOn(ConnectorKeychainStore.prototype, 'remove').mockImplementation(async function (this: ConnectorKeychainStore) { key(this); value = undefined; });
  const pluginId = `connector.${service.id}`;
  const connector = createConnectorConfig({ pluginId, name: service.id, authMode: 'sso' });
  expect(connector).toMatchObject({ authStatus: 'unverified', authMode: 'sso', connectorKind: 'mcp' });
  const verified = () => readConfiguredConnectors().find(c => c.id === connector.id)?.authStatus;
  expect((await service.status()).connected).toBe(false);
  const file = join(homedir(), 'desktop.json');
  writeFileSync(file, JSON.stringify({ installed: { client_id: 'web.apps.googleusercontent.com', client_secret: randomUUID(),
    auth_uri: 'https://accounts.google.com/o/oauth2/auth', token_uri: 'https://oauth2.googleapis.com/token' } }));
  const returnUrl = 'http://127.0.0.1:4321/';
  for (const accessLevel of ['readonly', 'readwrite'] as const) {
    const scopes = ['openid', 'email', root + service.read, ...(accessLevel === 'readwrite' ? [root + service.write] : [])];
    let requested: string | null = null;
    let callback!: Promise<Response>;
    const result = await service.login({ connectorId: connector.id, accessLevel, returnUrl }, {
      env: { AFK_GOOGLE_CLIENT_FILE: file },
      openBrowser: async url => {
        const params = new URL(url).searchParams;
        requested = params.get('scope');
        const target = new URL(params.get('redirect_uri')!);
        target.searchParams.set('state', params.get('state')!);
        target.searchParams.set('code', randomUUID());
        callback = fetch(target, { redirect: 'manual' });
      },
      fetch: async url => Response.json(String(url).endsWith('/token')
        ? { access_token: randomUUID(), refresh_token: randomUUID(), token_type: 'Bearer', expires_in: 3600, scope: scopes.join(' ') }
        : { sub: 'user', email: 'a@example.org', email_verified: true }),
    });
    expect((await callback).headers.get('location')).toBe(returnUrl);
    expect(requested).toBe(scopes.join(' '));
    expect(result).toMatchObject({ connected: true, email: 'a@example.org', scopes, hasReadonly: true, hasWrite: accessLevel === 'readwrite' });
    expect(JSON.stringify(result)).not.toMatch(/token|secret/i);
    expect(verified()).toBe('verified');
  }
  await service.logout(connector.id);
  expect(verified()).toBe('failed');
  expect((await service.status()).connected).toBe(false);
  expect([...touched]).toEqual([`afk.${pluginId}`]);
});

const store = { read: async () => JSON.stringify({ subject: '1', email: 'a@example.org', clientId: 'web.apps.googleusercontent.com',
  clientSecret: randomUUID(), accessToken: randomUUID(), refreshToken: randomUUID(), expiresAt: Date.now() + 3600000,
  scopes: ['openid', 'email', root + 'calendar.readonly', root + 'calendar.events'] }), write: vi.fn(), remove: vi.fn() };

it('encodes Calendar paths and filters, redacts and bounds event text', async () => {
  const urls: URL[] = [];
  const sensitive = randomUUID();
  const deps = { store, fetch: async (input: URL | Request | string) => {
    urls.push(new URL(String(input)));
    return Response.json({ items: [{ description: `password=${sensitive} ${'a'.repeat(12000)}` }] });
  } };
  const filters = { timeMin: '2026-01-01T00:00:00Z', timeMax: '2026-01-03T00:00:00Z', q: 'x & y', maxResults: 7 };
  for (const [action, params] of [['list_calendars', {}], ['list_events', filters], ['get_event', { calendarId: 'a/b', eventId: 'x?y' }]] as const) {
    const result = await invokeGoogleCalendarAction(action, params, 'readonly', deps);
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result).includes(sensitive)).toBe(false);
    expect(JSON.stringify(result).length).toBeLessThan(9000);
  }
  expect(urls.map(u => u.pathname)).toEqual(['/calendar/v3/users/me/calendarList', '/calendar/v3/calendars/primary/events', '/calendar/v3/calendars/a%2Fb/events/x%3Fy']);
  expect(Object.fromEntries(urls[1].searchParams)).toMatchObject({ ...filters, maxResults: '7' });
});

it('only creates events in readwrite mode', async () => {
  const event = { summary: 'Review', start: { date: '2026-01-01' }, end: { date: '2026-01-02' } };
  const deps = { store, fetch: vi.fn(async (_url: unknown, init?: RequestInit) => Response.json({ id: 'created' })) };
  expect((await invokeGoogleCalendarAction('create_event', event, 'readonly', deps)).status).toBe(403);
  expect(deps.fetch).not.toHaveBeenCalled();
  expect((await invokeGoogleCalendarAction('create_event', event, 'readwrite', deps)).ok).toBe(true);
  expect(deps.fetch.mock.calls[0][1]?.method).toBe('POST');
  expect(JSON.parse(String(deps.fetch.mock.calls[0][1]?.body))).toEqual(event);
});
