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

export function post<T>(path: string, body: unknown, signal?: AbortSignal) {
  return query<T>(path, signal, JSON.stringify(body));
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
  if (response.status === 404) throw new Error('无法核实所选运行，请刷新任务后重试。');
  if (!response.ok) throw new Error('读取失败，请检查本机 AFK 服务和账户配置。');
  return response.json();
}
