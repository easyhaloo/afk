import type { Command, StreamEvent } from '../../chatTypes.js';
import { checkCsrf, readJsonBody } from '../httpBody.js';
import { InputError, RetryablePlanningError } from '../inputError.js';
import type { RouteContext } from './types.js';

export { RetryablePlanningError };

export async function handleChatRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, url, origin, csrf, skipAuth, changes, queries, reply } = ctx;
  const sessionRoute = /^\/api\/sessions(?:\/([^/]+))?(?:\/(activate))?$/.exec(url.pathname);
  if (sessionRoute) {
    if (!queries.conversation?.listSessions) { reply(404); return true; }
    const rawId = sessionRoute[1];
    const op = sessionRoute[2];
    if (!rawId) {
      if (req.method !== 'GET') { reply(405); return true; }
      const taskId = url.searchParams.get('taskId') ?? undefined;
      const agentSessionId = url.searchParams.get('agentSessionId') ?? undefined;
      const q = url.searchParams.get('q') ?? undefined;
      const includeArchived = url.searchParams.get('includeArchived') === '1';
      reply(200, { sessions: queries.conversation.listSessions({ taskId, agentSessionId, q, includeArchived }) });
      return true;
    }
    let sessionId = '';
    try { sessionId = decodeURIComponent(rawId); } catch { reply(400); return true; }
    if (!op && req.method === 'GET') {
      const record = queries.conversation.getSession?.(sessionId);
      if (record) reply(200, { session: record });
      else reply(404, { message: '未找到历史对话。' });
      return true;
    }
    if (!checkCsrf(req, res, csrf, skipAuth, reply)) return true;
    if (op === 'activate' && req.method === 'POST') {
      const conversation = queries.conversation.activateSession?.(sessionId);
      if (conversation) reply(200, { conversation });
      else reply(404, { message: '未找到历史对话。' });
      return true;
    }
    if (!op && req.method === 'DELETE') {
      const deleted = queries.conversation.deleteSession?.(sessionId);
      if (deleted) reply(200, { deleted: true });
      else reply(404, { message: '未找到历史对话。' });
      return true;
    }
    if (!op && req.method === 'PATCH') {
      const parsed = await readJsonBody<Record<string, unknown>>(req, 16 * 1024);
      if (!parsed.ok) { reply(parsed.status); return true; }
      const body = parsed.data;
      const updated = queries.conversation.patchSession?.(sessionId, {
        ...(typeof body.title === 'string' ? { title: body.title } : {}),
        ...(typeof body.archived === 'boolean' ? { archived: body.archived } : {}),
        ...(Array.isArray(body.linkedTaskIds) ? { linkedTaskIds: body.linkedTaskIds.filter((item): item is string => typeof item === 'string') } : {}),
      });
      if (updated) reply(200, { session: updated });
      else reply(404, { message: '未找到历史对话。' });
      return true;
    }
    reply(405);
    return true;
  }

  if (url.pathname === '/api/conversation') {
    if (!queries.conversation) throw new InputError('请配置 AFK_INVENTORY_NAMESPACE 并重新启动控制台。');
    if (!changes) { reply(200, queries.conversation.current()); return true; }
    if (req.headers.origin !== origin) { reply(403); return true; }
    // Only local, invitation-free sessions can be renewed. The command has not been dispatched.
    if (!checkCsrf(req, res, csrf, skipAuth, reply)) return true;
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const parsed = await readJsonBody<Command>(req, 256 * 1024, { allowCharset: false });
    if (!parsed.ok) { reply(parsed.status); return true; }
    const command = parsed.data;
    const wantsStream = command.action === 'send' && typeof req.headers.accept === 'string' && req.headers.accept.includes('text/event-stream');
    if (wantsStream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const sendEvent = (event: StreamEvent) => {
        if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
      };
      try {
        const conversation = await queries.conversation.change(command, controller.signal, sendEvent);
        sendEvent({ type: 'done', conversation });
      } catch (error) {
        if (error instanceof RetryablePlanningError) sendEvent({ type: 'error', message: error.message, retryable: true });
        else if (error instanceof InputError) sendEvent({ type: 'error', message: error.message });
        else sendEvent({ type: 'error', message: '服务暂不可用，请稍后重试。' });
      } finally {
        if (!res.writableEnded) res.end();
      }
      return true;
    }
    reply(200, await queries.conversation.change(command, controller.signal));
    return true;
  }

  return false;
}
