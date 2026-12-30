import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { GMAIL_READONLY_SCOPE, GMAIL_SEND_SCOPE, type OAuthSecretStore } from '@afk/runtime/infrastructure/providers';
import { getGmailConnectorStatus, invokeGmailAction, withGoogleClientFile } from './gmailConnector.js';

function memoryStore(initial?: string): OAuthSecretStore {
  let value = initial;
  return {
    read: vi.fn(async () => value),
    write: vi.fn(async (next: string) => { value = next; }),
    remove: vi.fn(async () => { value = undefined; }),
  };
}

function makeSession(scopes: string[]) {
  return JSON.stringify({
    subject: 'google-user-1',
    email: 'dev@example.com',
    clientId: '123456.apps.googleusercontent.com',
    clientSecret: 'test-client-secret',
    accessToken: 'ya29.test-access-token',
    refreshToken: '1//test-refresh-token',
    expiresAt: Date.now() + 3_600_000,
    scopes,
  });
}

describe('gmailConnector', () => {
  it('returns disconnected status when keychain store is empty', async () => {
    const status = await getGmailConnectorStatus({ store: memoryStore() });
    expect(status).toEqual({ connected: false, scopes: [], hasReadonly: false, hasSend: false });
  });

  it('reports granted readonly and send scopes without exposing secrets', async () => {
    const store = memoryStore(makeSession(['openid', 'https://www.googleapis.com/auth/userinfo.email', GMAIL_READONLY_SCOPE, GMAIL_SEND_SCOPE]));
    const status = await getGmailConnectorStatus({ store });
    expect(status.connected).toBe(true);
    expect(status.email).toBe('dev@example.com');
    expect(status.hasReadonly).toBe(true);
    expect(status.hasSend).toBe(true);
    expect(JSON.stringify(status)).not.toContain('ya29.test-access-token');
    expect(JSON.stringify(status)).not.toContain('test-refresh-token');
  });

  it('blocks send_message when accessLevel is readonly', async () => {
    const store = memoryStore(makeSession(['openid', 'email', GMAIL_READONLY_SCOPE, GMAIL_SEND_SCOPE]));
    const fetchMock = vi.fn();
    const res = await invokeGmailAction(
      'send_message',
      { to: 'alice@example.com', subject: 'hi', body: 'hello' },
      'readonly',
      { store, fetch: fetchMock },
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe(403);
    expect(res.error).toContain('只读');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lists messages via Gmail REST API and redacts token-like content', async () => {
    const store = memoryStore(makeSession(['openid', 'email', GMAIL_READONLY_SCOPE]));
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/messages?')) {
        return new Response(JSON.stringify({ messages: [{ id: 'msg1', threadId: 't1' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({
        id: 'msg1',
        threadId: 't1',
        snippet: 'Your token is sk-1234567890abcdef1234567890',
        payload: {
          headers: [
            { name: 'Subject', value: 'Weekly Digest' },
            { name: 'From', value: 'news@example.com' },
            { name: 'Date', value: 'Wed, 23 Dec 2026 10:00:00 +0000' },
          ],
        },
      }), { status: 200 });
    });

    const res = await invokeGmailAction('list_messages', { query: 'is:unread', maxResults: 5 }, 'readonly', { store, fetch: fetchMock });
    expect(res.ok).toBe(true);
    expect(res.data?.messages).toHaveLength(1);
    expect(res.data?.messages?.[0].subject).toBe('Weekly Digest');
    expect(res.data?.messages?.[0].snippet).not.toContain('sk-1234567890abcdef1234567890');
  });

  it('allows send_message when accessLevel is readwrite', async () => {
    const store = memoryStore(makeSession(['openid', 'email', GMAIL_READONLY_SCOPE, GMAIL_SEND_SCOPE]));
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'sent-1' }), { status: 200 }));
    const res = await invokeGmailAction(
      'send_message',
      { to: 'alice@example.com', subject: 'Hello', body: 'World' },
      'readwrite',
      { store, fetch: fetchMock },
    );
    expect(res.ok).toBe(true);
    expect(res.data?.sentId).toBe('sent-1');
  });

  it('materializes AFK_GOOGLE_CLIENT_JSON to a temporary file and removes it afterwards when path is missing', async () => {
    const inlineJson = JSON.stringify({
      installed: {
        client_id: '123456.apps.googleusercontent.com',
        client_secret: 'test-client-secret',
        auth_uri: 'https://accounts.google.com/o/oauth2/auth',
        token_uri: 'https://oauth2.googleapis.com/token',
      },
    });
    let capturedPath = '';
    const value = await withGoogleClientFile(
      undefined,
      {
        AFK_GOOGLE_CLIENT_FILE: '/nonexistent/google-client.json',
        AFK_GOOGLE_CLIENT_JSON: inlineJson,
      },
      async path => {
        capturedPath = path;
        expect(existsSync(path)).toBe(true);
        expect(readFileSync(path, 'utf8')).toBe(inlineJson);
        return 'ok';
      },
    );
    expect(value).toBe('ok');
    expect(capturedPath).toBeTruthy();
    expect(existsSync(capturedPath)).toBe(false);
  });

  it('prefers explicit clientFile over inline JSON', async () => {
    const seen = await withGoogleClientFile(
      '/explicit/client.json',
      { AFK_GOOGLE_CLIENT_JSON: '{"installed":{}}' },
      async path => path,
    );
    expect(seen).toBe('/explicit/client.json');
  });
});
