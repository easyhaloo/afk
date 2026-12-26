import { z } from 'zod';
import type { NotificationMessage, NotificationProvider, NotificationReceipt, ProviderDiagnostic, ProviderHealth, ProviderOperationOptions } from '../../plugin-sdk/capabilities.js';
import { checkAbort, requestHttp, type FetchTransport } from './dependencies.js';
import { GoogleOAuthCredentialProvider, GoogleOAuthError, GMAIL_READONLY_SCOPE, GMAIL_SEND_SCOPE } from './google-oauth.js';
import { systemProxyFetch } from './system-proxy-fetch.js';

export interface GmailMessageSummary {
  readonly id: string;
  readonly threadId?: string;
  readonly subject?: string;
  readonly from?: string;
  readonly date?: string;
  readonly snippet?: string;
}

export interface GmailMessageDetail extends GmailMessageSummary {
  readonly body: string;
  readonly labelIds?: readonly string[];
}

export interface GmailLabel {
  readonly id: string;
  readonly name: string;
  readonly type?: string;
}

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const MAX_BODY_CHARS = 8_000;

interface GmailHeader { name?: string; value?: string }
interface GmailPart { mimeType?: string; body?: { data?: string }; parts?: GmailPart[] }

function headerValue(headers: readonly GmailHeader[] | undefined, name: string): string | undefined {
  const found = headers?.find(h => h.name?.toLowerCase() === name.toLowerCase());
  return found?.value?.trim() || undefined;
}

function decodeBase64Url(data: string | undefined): string {
  if (!data) return '';
  try { return Buffer.from(data, 'base64url').toString('utf8'); } catch { return ''; }
}

function extractPlainBody(payload: { mimeType?: string; body?: { data?: string }; parts?: GmailPart[] } | undefined): string {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    return decodeBase64Url(payload.body.data).slice(0, MAX_BODY_CHARS);
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.mimeType === 'text/plain' && part.body?.data) {
        return decodeBase64Url(part.body.data).slice(0, MAX_BODY_CHARS);
      }
    }
    for (const part of payload.parts) {
      const nested = extractPlainBody(part);
      if (nested) return nested;
    }
  }
  return decodeBase64Url(payload.body?.data).slice(0, MAX_BODY_CHARS);
}

export interface GmailReadOptions {
  readonly fetch?: FetchTransport;
  readonly options?: ProviderOperationOptions;
}

export async function listGmailLabels(
  credentials: Pick<GoogleOAuthCredentialProvider, 'resolveAccount'>,
  readOptions: GmailReadOptions = {},
): Promise<readonly GmailLabel[]> {
  checkAbort(readOptions.options);
  const account = await credentials.resolveAccount(readOptions.options, GMAIL_READONLY_SCOPE);
  const response = await requestHttp(readOptions.fetch ?? systemProxyFetch, `${GMAIL_API_BASE}/labels`, {
    method: 'GET',
    headers: { authorization: `Bearer ${account.secret}`, accept: 'application/json' },
  }, readOptions.options);
  const parsed = z.object({
    labels: z.array(z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      type: z.string().optional(),
    })).default([]),
  }).parse(await response.json());
  return parsed.labels;
}

export async function getGmailMessage(
  credentials: Pick<GoogleOAuthCredentialProvider, 'resolveAccount'>,
  messageId: string,
  readOptions: GmailReadOptions = {},
): Promise<GmailMessageDetail> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(messageId)) throw new Error('Invalid Gmail message ID');
  checkAbort(readOptions.options);
  const account = await credentials.resolveAccount(readOptions.options, GMAIL_READONLY_SCOPE);
  const response = await requestHttp(readOptions.fetch ?? systemProxyFetch, `${GMAIL_API_BASE}/messages/${encodeURIComponent(messageId)}?format=full`, {
    method: 'GET',
    headers: { authorization: `Bearer ${account.secret}`, accept: 'application/json' },
  }, readOptions.options);
  const data = z.object({
    id: z.string().min(1),
    threadId: z.string().optional(),
    snippet: z.string().optional(),
    labelIds: z.array(z.string()).optional(),
    payload: z.object({
      mimeType: z.string().optional(),
      headers: z.array(z.object({ name: z.string().optional(), value: z.string().optional() })).optional(),
      body: z.object({ data: z.string().optional() }).optional(),
      parts: z.array(z.any()).optional(),
    }).optional(),
  }).parse(await response.json());
  const headers = data.payload?.headers;
  return {
    id: data.id,
    ...(data.threadId ? { threadId: data.threadId } : {}),
    ...(headerValue(headers, 'Subject') ? { subject: headerValue(headers, 'Subject') } : {}),
    ...(headerValue(headers, 'From') ? { from: headerValue(headers, 'From') } : {}),
    ...(headerValue(headers, 'Date') ? { date: headerValue(headers, 'Date') } : {}),
    ...(data.snippet ? { snippet: data.snippet } : {}),
    ...(data.labelIds ? { labelIds: data.labelIds } : {}),
    body: extractPlainBody(data.payload),
  };
}

export async function listGmailMessages(
  credentials: Pick<GoogleOAuthCredentialProvider, 'resolveAccount'>,
  query: { query?: string; maxResults?: number } = {},
  readOptions: GmailReadOptions = {},
): Promise<readonly GmailMessageSummary[]> {
  checkAbort(readOptions.options);
  const account = await credentials.resolveAccount(readOptions.options, GMAIL_READONLY_SCOPE);
  const maxResults = Math.min(Math.max(Math.trunc(query.maxResults ?? 10), 1), 20);
  const params = new URLSearchParams({ maxResults: String(maxResults) });
  if (query.query?.trim()) params.set('q', query.query.trim());
  const listResponse = await requestHttp(readOptions.fetch ?? systemProxyFetch, `${GMAIL_API_BASE}/messages?${params.toString()}`, {
    method: 'GET',
    headers: { authorization: `Bearer ${account.secret}`, accept: 'application/json' },
  }, readOptions.options);
  const listData = z.object({
    messages: z.array(z.object({ id: z.string().min(1), threadId: z.string().optional() })).default([]),
  }).parse(await listResponse.json());
  const summaries: GmailMessageSummary[] = [];
  for (const item of listData.messages) {
    checkAbort(readOptions.options);
    const metaResponse = await requestHttp(
      readOptions.fetch ?? systemProxyFetch,
      `${GMAIL_API_BASE}/messages/${encodeURIComponent(item.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
      { method: 'GET', headers: { authorization: `Bearer ${account.secret}`, accept: 'application/json' } },
      readOptions.options,
    );
    const meta = z.object({
      id: z.string().min(1),
      threadId: z.string().optional(),
      snippet: z.string().optional(),
      payload: z.object({
        headers: z.array(z.object({ name: z.string().optional(), value: z.string().optional() })).optional(),
      }).optional(),
    }).parse(await metaResponse.json());
    const headers = meta.payload?.headers;
    summaries.push({
      id: meta.id,
      ...(meta.threadId ?? item.threadId ? { threadId: meta.threadId ?? item.threadId } : {}),
      ...(headerValue(headers, 'Subject') ? { subject: headerValue(headers, 'Subject') } : {}),
      ...(headerValue(headers, 'From') ? { from: headerValue(headers, 'From') } : {}),
      ...(headerValue(headers, 'Date') ? { date: headerValue(headers, 'Date') } : {}),
      ...(meta.snippet ? { snippet: meta.snippet } : {}),
    });
  }
  return summaries;
}

export async function sendGmailMessage(
  credentials: Pick<GoogleOAuthCredentialProvider, 'resolveAccount'>,
  params: { to: string; subject: string; body: string },
  sendOptions: GmailReadOptions = {},
): Promise<{ id: string }> {
  checkAbort(sendOptions.options);
  const to = email(params.to);
  const subject = subjectHeader(params.subject);
  const account = await credentials.resolveAccount(sendOptions.options, GMAIL_SEND_SCOPE);
  const from = email(account.email);
  const encodedBody = Buffer.from(params.body).toString('base64').match(/.{1,76}/g)?.join('\r\n') ?? '';
  const mime = [
    `From: ${from}`, `To: ${to}`, `Subject: ${subject}`,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', encodedBody, '',
  ].join('\r\n');
  const response = await requestHttp(sendOptions.fetch ?? systemProxyFetch, `${GMAIL_API_BASE}/messages/send`, {
    method: 'POST', headers: { authorization: `Bearer ${account.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ raw: Buffer.from(mime).toString('base64url') }),
  }, sendOptions.options);
  return z.object({ id: z.string().min(1) }).parse(await response.json());
}

export interface GmailNotificationOptions {
  readonly credentials?: Pick<GoogleOAuthCredentialProvider, 'resolveAccount'> & Partial<Pick<GoogleOAuthCredentialProvider, 'health'>>;
  readonly to?: string;
  readonly channel?: string;
  readonly fetch?: FetchTransport;
}

function email(value: string): string {
  if (!z.string().email().safeParse(value).success || !/^[\x21-\x7e]+$/.test(value)) throw new Error('Invalid Gmail address');
  return value;
}

function subjectHeader(title: string): string {
  if (/[\r\n\0]/.test(title)) throw new Error('Invalid Gmail subject');
  const words: string[] = [];
  let chunk = '';
  for (const character of title || '(no subject)') {
    if (Buffer.byteLength(chunk + character) > 42) {
      words.push(`=?UTF-8?B?${Buffer.from(chunk).toString('base64')}?=`);
      chunk = '';
    }
    chunk += character;
  }
  if (chunk) words.push(`=?UTF-8?B?${Buffer.from(chunk).toString('base64')}?=`);
  return words.join('\r\n ');
}

export class GmailNotificationProvider implements NotificationProvider {
  readonly id = 'notification.gmail';
  readonly capabilities = { 'direct-message': true, 'channel-post': false, mention: false } as const;
  private readonly credentials: NonNullable<GmailNotificationOptions['credentials']>;

  constructor(private readonly options: GmailNotificationOptions = {}) {
    if (options.to !== undefined) email(options.to);
    this.credentials = options.credentials ?? new GoogleOAuthCredentialProvider();
  }

  async health(options?: ProviderOperationOptions): Promise<ProviderHealth> {
    checkAbort(options);
    const boundary = 'Live Gmail API access and sending permission have not been validated; no message was sent';
    try {
      if (!this.credentials.health) return { status: 'degraded', message: `Credential metadata probe is unavailable; Google account readiness is unknown. ${boundary}` };
      const health = await this.credentials.health(options);
      checkAbort(options);
      const readiness = health.status === 'ok' ? 'Local Google credentials are ready'
        : health.status === 'unavailable' ? 'Google credentials are unavailable; run plugin doctor --plugin credential.google-oauth for passive details. If no account is saved, run plugin auth login google --client <desktop-client.json>'
          : 'Google credential metadata needs attention; an expired access token may be refreshable. Run plugin doctor --plugin credential.google-oauth for passive details';
      return { status: health.status, message: `${readiness}. ${boundary}` };
    } catch {
      checkAbort(options);
      return { status: 'degraded', message: `Could not read Google credential metadata; run plugin doctor --plugin credential.google-oauth for passive details. ${boundary}` };
    }
  }

  async doctor(options?: ProviderOperationOptions): Promise<readonly ProviderDiagnostic[]> {
    const health = await this.health(options);
    return [
      { check: 'google-credentials', ok: health.status === 'ok', detail: health.message },
      { check: 'passive-boundary', ok: true, detail: 'Live Gmail API access and sending permission have not been validated; passive diagnostics do not send messages' },
    ];
  }

  async notify(message: NotificationMessage, options?: ProviderOperationOptions): Promise<NotificationReceipt> {
    const channel = message.channel ?? this.options.channel ?? 'gmail';
    try {
      checkAbort(options);
      const subject = subjectHeader(message.title);
      const account = await this.credentials.resolveAccount(options);
      const from = email(account.email);
      const to = email(this.options.to ?? from);
      const encodedBody = Buffer.from(message.body).toString('base64').match(/.{1,76}/g)?.join('\r\n') ?? '';
      const mime = [
        `From: ${from}`, `To: ${to}`, `Subject: ${subject}`,
        'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', encodedBody, '',
      ].join('\r\n');
      const response = await requestHttp(this.options.fetch ?? systemProxyFetch, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST', headers: { authorization: `Bearer ${account.secret}`, 'content-type': 'application/json' },
        body: JSON.stringify({ raw: Buffer.from(mime).toString('base64url') }),
      }, options);
      const result = z.object({ id: z.string().min(1) }).safeParse(await response.json());
      if (!result.success) throw new Error('Gmail did not confirm message acceptance');
      return { delivered: true, channel };
    } catch (error) {
      const failures: Readonly<Record<string, string>> = {
        'Provider HTTP transport failed': 'Cannot reach Gmail; check the network and HTTP or HTTPS proxy settings',
        'Provider HTTP request timed out': 'Cannot reach Gmail; check the network and HTTP or HTTPS proxy settings',
        'Provider HTTP request failed (401)': 'Google sign-in expired or was revoked; sign in again',
        'Provider HTTP request failed (403)': 'Gmail API access was denied; check Gmail API enablement and the granted sending permission',
        'Provider HTTP request failed (429)': 'Gmail rate limit reached; retry later',
      };
      const diagnostic = error instanceof GoogleOAuthError ? `Google authentication failed (${error.code}): ${error.message}`
        : error instanceof Error && Object.hasOwn(failures, error.message) ? failures[error.message]
          : 'Gmail could not accept the notification; check Google sign-in, API access and recipient settings';
      return { delivered: false, channel, error: diagnostic };
    }
  }
}
