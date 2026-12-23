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

import type { Conversation, StreamEvent } from '../planning.js';

export function post<T>(path: string, body: unknown, signal?: AbortSignal) {
  return query<T>(path, signal, JSON.stringify(body));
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
    const message = error?.message || '无效请求';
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

export async function query<T>(path: string, signal?: AbortSignal, body?: string): Promise<T> {
  const token = sessionStorage.getItem(key);
  if (!token) throw new RequestError(expired);
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  if (body) {
    headers.set('Content-Type', 'application/json');
    headers.set('X-AFK-CSRF', sessionStorage.getItem('afk-csrf') ?? '');
  }
  const request = () => fetch(`/api/${path}`, { method: body ? 'POST' : 'GET', body, signal, headers });
  let response = await request();
  if (body && path === 'conversation' && response.status === 403) {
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
    const message = error?.message || '无效请求';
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
