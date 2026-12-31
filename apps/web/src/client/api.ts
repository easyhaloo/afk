import { googleCalendar, googleDrive, type googleApps, type OAuthConnectorId } from '../builtinOAuthSpecs.js';
const key = 'afk-session';

const expired = '请重启 pnpm web 并打开新的授权链接。链接只能使用一次。';

export async function authorize() {
  const invitation = location.hash.slice(1);
  if (!invitation && sessionStorage.getItem(key)) return;
  if (invitation) history.replaceState(null, '', '/');
  await exchangeSession(invitation);
}

async function exchangeSession(invitation: string, signal?: AbortSignal) {
  const headers = invitation ? { Authorization: `Bearer ${invitation}` } : undefined;
  const response = await fetch('/api/session', { method: 'POST', signal, headers });
  if (!response.ok) throw new Error(expired);
  const { session, csrf, namespace } = await response.json();
  sessionStorage.setItem('afk-namespace', namespace ?? '');
  sessionStorage.setItem(key, session);
  sessionStorage.setItem('afk-csrf', csrf);
}

// Local preferences belong to the inventory selected when this tab was authorized.
export function preferenceKey(key: string) {
  const namespace = typeof sessionStorage === 'undefined' ? null : sessionStorage.getItem('afk-namespace');
  return namespace ? `${namespace}:${key}` : key;
}

export class RequestError extends Error {}
export class RetryablePlanningError extends RequestError {}

import type { Connector, ConnectorWritePayload } from '../model.js';
import type { ChatSessionSummary, Conversation, StreamEvent } from '../chatTypes.js';
import type { SchemaFormDescriptor } from './cards/SchemaForm.js';

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export interface ConnectorTestPayload {
  provider: string;
  host?: string;
  token?: string;
  credentialRef?: string;
  transport?: 'http' | 'stdio';
  url?: string;
  command?: string;
  args?: string[];
}

export interface ConnectorTestResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
  toolCount?: number;
}

export function post<T>(path: string, body: unknown, signal?: AbortSignal) {
  return query<T>(path, signal, JSON.stringify(body), 'POST');
}

export function patch<T>(path: string, body: unknown, signal?: AbortSignal) {
  return query<T>(path, signal, JSON.stringify(body), 'PATCH');
}

export function del<T>(path: string, signal?: AbortSignal) {
  return query<T>(path, signal, undefined, 'DELETE');
}

export async function fetchConnectors(signal?: AbortSignal): Promise<Connector[]> {
  const data = await query<Connector[] | { connectors: Connector[] }>('connectors', signal);
  return Array.isArray(data) ? data : (data.connectors ?? []);
}

export async function createConnector(payload: ConnectorWritePayload, signal?: AbortSignal): Promise<Connector> {
  return (await post<{ connector: Connector }>('connectors', payload, signal)).connector;
}

export async function loginConnectorSso(connectorId: string, popup: Window) {
  const flow = await post<{ authorizationUrl: string; flowId: string }>('connectors/sso/start', { connectorId });
  if (!popup.closed) popup.location.replace(flow.authorizationUrl);
  while (!popup.closed) {
    await new Promise(resolve => setTimeout(resolve, 750));
    const result = await query<{ status: string }>(`connectors/sso/status?flowId=${encodeURIComponent(flow.flowId)}`);
    if (result.status === 'verified') return;
    if (result.status === 'failed') break;
  }
  throw new Error('SSO 授权未完成，请重试。');
}

export async function updateConnector(id: string, payload: Partial<ConnectorWritePayload>, signal?: AbortSignal): Promise<Connector> {
  return (await patch<{ connector: Connector }>(`connectors/${encodeURIComponent(id)}`, payload, signal)).connector;
}

export async function deleteConnector(id: string, signal?: AbortSignal): Promise<void> {
  await del<unknown>(`connectors/${encodeURIComponent(id)}`, signal);
}

export async function testConnector(payload: ConnectorTestPayload, signal?: AbortSignal): Promise<ConnectorTestResult> {
  return post<ConnectorTestResult>('connectors/test', payload, signal);
}

export interface GmailStatus {
  connected: boolean;
  email?: string;
  expiresAt?: string;
  scopes: string[];
  hasReadonly: boolean;
  hasSend: boolean;
  error?: string;
}

export async function fetchGmailStatus(signal?: AbortSignal): Promise<GmailStatus> {
  return query<GmailStatus>('connectors/gmail/status', signal);
}

export async function loginGmail(
  payload: { accessLevel?: 'readonly' | 'readwrite'; connectorId?: string; clientFile?: string } = {},
  signal?: AbortSignal,
): Promise<GmailStatus> {
  return post<GmailStatus>('connectors/gmail/login', payload, signal);
}

export async function logoutGmail(connectorId?: string, signal?: AbortSignal): Promise<void> {
  await post<unknown>('connectors/gmail/logout', connectorId ? { connectorId } : {}, signal);
}

export type GoogleCalendarStatus = Omit<GmailStatus, 'hasSend'> & { hasWrite: boolean };
export type GoogleDriveStatus = GoogleCalendarStatus;
export type GoogleAccountStatus = GmailStatus | GoogleCalendarStatus | GoogleDriveStatus;

type GoogleLogin = NonNullable<Parameters<typeof loginGmail>[0]>;
function googleApi(app: typeof googleApps[number]) {
  const path = `connectors/${app.id}`;
  return {
    ...app,
    status: (signal?: AbortSignal) => query<GoogleCalendarStatus | GoogleDriveStatus>(`${path}/status`, signal),
    login: (payload: GoogleLogin = {}, signal?: AbortSignal) => post<GoogleCalendarStatus | GoogleDriveStatus>(`${path}/login`, payload, signal),
    logout: (connectorId?: string, signal?: AbortSignal) => post<void>(`${path}/logout`, { connectorId }, signal),
    invoke: (payload: Omit<GoogleLogin, 'clientFile'> & { action: string; params?: Record<string, unknown> }, signal?: AbortSignal) =>
      post<{ ok: boolean; status: number; data: Record<string, unknown> }>(`${path}/invoke`, payload, signal),
  };
}

const calendar = googleApi(googleCalendar);
const drive = googleApi(googleDrive);
export const { status: fetchGoogleCalendarStatus, login: loginGoogleCalendar, logout: logoutGoogleCalendar, invoke: invokeGoogleCalendar } = calendar;
export const { status: fetchGoogleDriveStatus, login: loginGoogleDrive, logout: logoutGoogleDrive, invoke: invokeGoogleDrive } = drive;
const googleAccounts = [calendar, drive, {
  id: 'gmail', pluginId: 'connector.gmail', name: 'Gmail', read: '读取邮件', write: '发送邮件',
  status: fetchGmailStatus, login: loginGmail, logout: logoutGmail,
}] as const;
export const googleAccount = (pluginId: string) => googleAccounts.find(app => app.pluginId === pluginId);

export interface OAuthConnectorStatus {
  connected: boolean;
  expiresAt?: string;
  error?: string;
}

export function fetchOAuthStatus(id: OAuthConnectorId, signal?: AbortSignal) {
  return query<OAuthConnectorStatus>(`connectors/oauth/${id}/status`, signal);
}

export function startOAuthLogin(id: OAuthConnectorId, connectorId?: string, signal?: AbortSignal) {
  return post<{ flowId: string; authorizationUrl: string }>(`connectors/oauth/${id}/login/start`, { connectorId }, signal);
}

export function fetchOAuthLoginStatus(id: OAuthConnectorId, flowId: string, signal?: AbortSignal) {
  return query<{ status: 'pending' | 'verified' | 'failed'; message: string }>(`connectors/oauth/${id}/login/status?flowId=${encodeURIComponent(flowId)}`, signal);
}

export function logoutOAuth(id: OAuthConnectorId, connectorId?: string, signal?: AbortSignal) {
  return post<OAuthConnectorStatus>(`connectors/oauth/${id}/logout`, { connectorId }, signal);
}

export function invokeOAuth(id: OAuthConnectorId, body: { connectorId: string; accessLevel: 'readonly' | 'readwrite'; method: 'tools/list' | 'tools/call'; params?: Record<string, unknown> }, signal?: AbortSignal) {
  return post<{ ok: boolean; data?: unknown; status: number }>(`connectors/oauth/${id}/invoke`, body, signal);
}

export interface NotionStatus {
  connected: boolean;
  workspaceName?: string;
  expiresAt?: string;
  error?: string;
}

export async function fetchNotionStatus(signal?: AbortSignal): Promise<NotionStatus> {
  return query<NotionStatus>('connectors/notion/status', signal);
}

export async function startNotionLogin(
  connectorId?: string,
  signal?: AbortSignal,
): Promise<{ flowId: string; authorizationUrl: string }> {
  return post<{ flowId: string; authorizationUrl: string }>('connectors/notion/login/start', connectorId ? { connectorId } : {}, signal);
}

export async function fetchNotionLoginStatus(
  flowId: string,
  signal?: AbortSignal,
): Promise<{ status: 'pending' | 'verified' | 'failed'; message: string }> {
  return query<{ status: 'pending' | 'verified' | 'failed'; message: string }>(`connectors/notion/login/status?flowId=${encodeURIComponent(flowId)}`, signal);
}

export async function logoutNotion(connectorId?: string, signal?: AbortSignal): Promise<void> {
  await post<unknown>('connectors/notion/logout', connectorId ? { connectorId } : {}, signal);
}

export interface RemoteMcpAuthStatus {
  connected: boolean;
  authMode?: 'oauth' | 'pat';
  mcpUrl?: string;
  expiresAt?: string;
  error?: string;
}

export function fetchGithubMcpStatus(signal?: AbortSignal) {
  return query<RemoteMcpAuthStatus>('connectors/github/status', signal);
}

export function startGithubMcpLogin(body: { connectorId?: string; clientId?: string }, signal?: AbortSignal) {
  return post<{ flowId: string; authorizationUrl: string }>('connectors/github/login/start', body, signal);
}

export function fetchGithubMcpLoginStatus(flowId: string, signal?: AbortSignal) {
  return query<{ status: 'pending' | 'verified' | 'failed'; message: string }>(`connectors/github/login/status?flowId=${encodeURIComponent(flowId)}`, signal);
}

export function startGithubMcpDeviceFlow(body: { connectorId?: string; clientId?: string }, signal?: AbortSignal) {
  return post<{ flowId: string; userCode: string; verificationUri: string; interval: number; expiresIn: number }>('connectors/github/device/start', body, signal);
}

export function fetchGithubMcpDeviceStatus(flowId: string, signal?: AbortSignal) {
  return query<{ status: 'pending' | 'verified' | 'failed'; message: string; interval?: number }>(`connectors/github/device/status?flowId=${encodeURIComponent(flowId)}`, signal);
}

export function logoutGithubMcp(signal?: AbortSignal) {
  return post<{ connected: boolean }>('connectors/github/logout', {}, signal);
}

export function fetchGitlabMcpStatus(connectorId: string, signal?: AbortSignal) {
  return query<RemoteMcpAuthStatus>(`connectors/gitlab/status?connectorId=${encodeURIComponent(connectorId)}`, signal);
}

export function startGitlabMcpLogin(body: { connectorId: string; host?: string; mcpUrl?: string; clientId?: string }, signal?: AbortSignal) {
  return post<{ flowId: string; authorizationUrl: string }>('connectors/gitlab/login/start', body, signal);
}

export function fetchGitlabMcpLoginStatus(connectorId: string, flowId: string, signal?: AbortSignal) {
  return query<{ status: 'pending' | 'verified' | 'failed'; message: string }>(`connectors/gitlab/login/status?connectorId=${encodeURIComponent(connectorId)}&flowId=${encodeURIComponent(flowId)}`, signal);
}

export function logoutGitlabMcp(connectorId: string, signal?: AbortSignal) {
  return post<{ connected: boolean }>('connectors/gitlab/logout', { connectorId }, signal);
}

export async function streamConversation(
  body: unknown,
  signal: AbortSignal,
  onEvent: (event: StreamEvent) => void,
): Promise<Conversation> {
  const token = sessionStorage.getItem(key);
  if (!token) throw new RequestError(expired);
  const payload = JSON.stringify(body);
  const headers = new Headers({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'X-AFK-CSRF': sessionStorage.getItem('afk-csrf') ?? '',
    Accept: 'text/event-stream, application/json',
  });
  const request = () => fetch('/api/conversation', { method: 'POST', body: payload, signal, headers });
  let response = await request();
  if (response.status === 403) {
    const error = await response.json().catch(() => null);
    if (error?.code === 'stale_local_session') {
      try {
        await exchangeSession('', signal);
      } catch {
        throw new RetryablePlanningError('本机连接未恢复，请检查服务后重新发送。');
      }
      headers.set('Authorization', `Bearer ${sessionStorage.getItem(key)}`);
      headers.set('X-AFK-CSRF', sessionStorage.getItem('afk-csrf') ?? '');
      response = await request();
    }
    if (response.status === 403) throw new RequestError('本机会话校验失败，请保留草稿并刷新页面。');
  }
  if (response.status === 401) {
    sessionStorage.removeItem(key);
    sessionStorage.removeItem('afk-csrf');
    window.dispatchEvent(new Event('afk-expired'));
    throw new RequestError(expired);
  }
  if (response.status === 400) {
    const error = await response.json().catch(() => null);
    const message = error?.message || error?.error || '无效请求';
    if (error?.retryable === true) throw new RetryablePlanningError(message);
    throw new RequestError(message);
  }
  if (response.status === 413) throw new RequestError('输入过长，请缩短后重试。');
  if (!response.ok) throw new Error('读取失败，请检查本机 AFK 服务和账户配置。');
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('text/event-stream') || !response.body) {
    return response.json() as Promise<Conversation>;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result: Conversation | undefined;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() ?? '';
    for (const frame of frames) {
      const dataLine = frame.split('\n').find(line => line.startsWith('data: '));
      if (!dataLine) continue;
      let event: StreamEvent;
      try { event = JSON.parse(dataLine.slice(6)) as StreamEvent; } catch { continue; }
      onEvent(event);
      if (event.type === 'done') result = event.conversation;
      else if (event.type === 'error') {
        throw event.retryable ? new RetryablePlanningError(event.message) : new RequestError(event.message);
      }
    }
  }
  if (!result) throw new Error('流式响应中断，请同步对话确认结果。');
  return result;
}

export async function query<T>(path: string, signal?: AbortSignal, body?: string, method?: HttpMethod): Promise<T> {
  const token = sessionStorage.getItem(key);
  if (!token) throw new RequestError(expired);
  const resolvedMethod: HttpMethod = method ?? (body !== undefined ? 'POST' : 'GET');
  const isMutation = resolvedMethod !== 'GET';
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  if (body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }
  if (isMutation) {
    headers.set('X-AFK-CSRF', sessionStorage.getItem('afk-csrf') ?? '');
  }
  const request = async () => {
    const response = await fetch(`/api/${path}`, { method: resolvedMethod, body, signal, headers });
    // Provider authorization failures must not expire the local console session.
    if (path.startsWith('connectors/') && path.endsWith('/invoke') && !response.ok) {
      const result = await response.clone().json().catch(() => null);
      if (result?.error || result?.message) throw new RequestError(result.error ?? result.message);
    }
    return response;
  };
  let response = await request();
  if (isMutation && response.status === 403) {
    const error = await response.json().catch(() => null);
    // Retry once only on an explicit pre-dispatch rejection, never on a lost response.
    if (error?.code === 'stale_local_session') {
      try {
        await exchangeSession('', signal);
      } catch {
        throw new RetryablePlanningError('本机连接未恢复，请检查服务后重新发送。');
      }
      headers.set('Authorization', `Bearer ${sessionStorage.getItem(key)}`);
      headers.set('X-AFK-CSRF', sessionStorage.getItem('afk-csrf') ?? '');
      response = await request();
    }
    if (response.status === 403) throw new RequestError('本机会话校验失败，请保留草稿并刷新页面。');
  }
  if (response.status === 401) {
    sessionStorage.removeItem(key);
    sessionStorage.removeItem('afk-csrf');
    window.dispatchEvent(new Event('afk-expired'));
    throw new RequestError(expired);
  }
  if (response.status === 400) {
    const error = await response.json().catch(() => null);
    const message = error?.message || error?.error || '无效请求';
    if (error?.retryable === true) throw new RetryablePlanningError(message);
    throw new RequestError(message);
  }
  if (response.status === 413) throw new RequestError('输入过长，请缩短后重试。');
  if (response.status === 404) {
    const error = await response.json().catch(() => null);
    const message = typeof error?.message === 'string' && error.message.trim()
      ? error.message
      : '无法核实所选运行，请重新选择运行或稍后重试。';
    throw new Error(message);
  }
  if (!response.ok) throw new Error('读取失败，请检查本机 AFK 服务和账户配置。');
  if (response.status === 204 || response.headers.get('content-length') === '0') {
    return undefined as T;
  }
  return response.json();
}

export async function downloadWorkspaceArtifact(taskId: string, runId: string, name: string): Promise<void> {
  const token = sessionStorage.getItem(key);
  if (!token) throw new RequestError(expired);
  const params = new URLSearchParams({ taskId, runId, name }).toString();
  const response = await fetch(`/api/workspace/artifact?${params}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 401) {
    sessionStorage.removeItem(key);
    sessionStorage.removeItem('afk-csrf');
    window.dispatchEvent(new Event('afk-expired'));
    throw new RequestError(expired);
  }
  if (!response.ok) throw new Error('产物下载失败，请确认文件仍在大小限制内且运行可访问。');
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name.replace(/[^A-Za-z0-9._-]/g, '_');
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export async function fetchSessions(
  params?: { taskId?: string; q?: string; includeArchived?: boolean },
  signal?: AbortSignal,
): Promise<ChatSessionSummary[]> {
  const search = new URLSearchParams();
  if (params?.taskId) search.set('taskId', params.taskId);
  if (params?.q?.trim()) search.set('q', params.q.trim());
  if (params?.includeArchived) search.set('includeArchived', '1');
  const qs = search.toString();
  const data = await query<{ sessions: ChatSessionSummary[] }>(`sessions${qs ? `?${qs}` : ''}`, signal);
  return data.sessions ?? [];
}

export async function activateSession(id: string, signal?: AbortSignal): Promise<Conversation> {
  const data = await post<{ conversation: Conversation }>(`sessions/${encodeURIComponent(id)}/activate`, {}, signal);
  return data.conversation;
}

export async function patchSession(
  id: string,
  body: { title?: string; archived?: boolean; linkedTaskIds?: string[] },
  signal?: AbortSignal,
): Promise<ChatSessionSummary> {
  const data = await query<{ session: ChatSessionSummary }>(`sessions/${encodeURIComponent(id)}`, signal, JSON.stringify(body), 'PATCH');
  return data.session;
}

export async function deleteSession(id: string, signal?: AbortSignal): Promise<void> {
  await query<{ deleted: boolean }>(`sessions/${encodeURIComponent(id)}`, signal, undefined, 'DELETE');
}

export interface ExecuteWorkItemResponse {
  executionId: string;
  workItemId: string;
  status: 'started';
  template?: string;
}

export async function executeWorkItemApi(workItemId: string, template?: string, signal?: AbortSignal): Promise<ExecuteWorkItemResponse> {
  return post<ExecuteWorkItemResponse>(
    `work-items/${encodeURIComponent(workItemId)}/execute`,
    template ? { template } : {},
    signal,
  );
}

export interface AppSettingsPayload {
  settings: Record<string, unknown>;
  secretKeys: string[];
}

export async function fetchAppSettings(signal?: AbortSignal): Promise<AppSettingsPayload> {
  return query<AppSettingsPayload>('settings', signal);
}

export async function saveAppSetting(key: string, value: unknown, signal?: AbortSignal): Promise<AppSettingsPayload> {
  return query<AppSettingsPayload>('settings', signal, JSON.stringify({ key, value }), 'PUT');
}

export async function saveAppSecret(key: string, value: string, signal?: AbortSignal): Promise<{ ok: true; secretKeys: string[] }> {
  return query<{ ok: true; secretKeys: string[] }>('settings/secret', signal, JSON.stringify({ key, value }), 'PUT');
}

export async function deleteAppSecret(key: string, signal?: AbortSignal): Promise<{ ok: true; secretKeys: string[] }> {
  return query<{ ok: true; secretKeys: string[] }>('settings/secret', signal, JSON.stringify({ key }), 'DELETE');
}

export interface BackendPluginDiagnostic {
  pluginId: string;
  severity: 'error' | 'warning' | 'info' | (string & {});
  code: string;
  message: string;
}

export interface BackendPluginCatalogEntry {
  id: string;
  title?: string;
  description?: string;
  builtin: boolean;
  enabled: boolean;
  configuration: 'default' | 'valid' | 'invalid' | 'unavailable';
  capabilities: readonly string[];
  slots?: readonly string[];
  formSchema?: SchemaFormDescriptor;
  diagnostics: readonly BackendPluginDiagnostic[];
}

export async function fetchPlugins(signal?: AbortSignal): Promise<BackendPluginCatalogEntry[]> {
  const data = await query<{ plugins?: BackendPluginCatalogEntry[] }>('plugins', signal);
  return Array.isArray(data?.plugins) ? data.plugins : [];
}

export async function savePluginConfig(
  id: string,
  payload: { enabled?: boolean; config?: Record<string, unknown> },
): Promise<{ ok: boolean; id: string; plugin?: BackendPluginCatalogEntry }> {
  return query<{ ok: boolean; id: string; plugin?: BackendPluginCatalogEntry }>(
    `plugins/${encodeURIComponent(id)}`,
    undefined,
    JSON.stringify(payload),
    'PUT',
  );
}
