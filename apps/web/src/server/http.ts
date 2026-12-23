import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { localStoragePaths } from '@afk/runtime/storage';
import type { Command, Conversation, StreamEvent } from '../planning.js';
import type { ContentTab, RunContent, Snapshot, TaskDetails, Workspace } from '../model.js';

const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>AFK · 任务控制台</title>
<link rel="stylesheet" href="/app.css"><script defer src="/app.js"></script></head>
<body><div id="app"></div></body></html>`;

export class InputError extends Error {}
export class RetryablePlanningError extends InputError {}

interface Queries {
  namespace?: string;
  conversation?: {
    current(): Conversation;
    change(command: Command, signal: AbortSignal, onEvent?: (event: StreamEvent) => void): Promise<Conversation>;
  };
  snapshot(): Promise<Snapshot>;
  taskDetails(task: string): Promise<TaskDetails | undefined>;
  workspace(task: string, run: string): Promise<Workspace | undefined>;
  workspaceArtifact?(task: string, run: string, name: string): Promise<{ name: string; content: string; sizeBytes: number } | undefined>;
  content(task: string, run: string, tab: ContentTab, after: number): Promise<RunContent | undefined>;
}

const token = () => randomBytes(32).toString('base64url');
const sessionLifetime = 60 * 60_000;

type PersistedSession = { session: string; csrf: string; expiresAt: number };

function readSession(path: string): PersistedSession | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<PersistedSession>;
    const expiresAt = value.expiresAt;
    return typeof value.session === 'string' && typeof value.csrf === 'string'
      && typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) && expiresAt > Date.now()
      ? { session: value.session, csrf: value.csrf, expiresAt }
      : undefined;
  } catch {
    return undefined;
  }
}

function writeSession(path: string, value: PersistedSession) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, path);
}

export interface ConsoleOptions {
  sessionFile?: string;
  skipAuth?: boolean;
}

export async function startConsole(queries: Queries, port = 0, options: ConsoleOptions = {}) {
  const skipAuth = options.skipAuth ?? false;
  let invitation = token();
  const invitationExpiresAt = Date.now() + 5 * 60_000;
  const sessionFile = options.sessionFile ?? join(localStoragePaths().root, 'web', 'console-session.json');
  const persisted = readSession(sessionFile);
  const session = persisted?.session ?? token();
  const csrf = persisted?.csrf ?? token();
  let sessionExpiresAt = persisted?.expiresAt ?? 0;
  let sessionActive = skipAuth || Boolean(persisted);
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'");
    function reply(status: number, data?: unknown) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    }
    try {
      const host = `127.0.0.1:${req.socket.localPort}`;
      const origin = `http://${host}`;
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) return reply(403);
      const url = new URL(req.url!, origin);
      if (url.origin !== origin) return reply(403);
      if (url.pathname === '/api/session' && req.method === 'POST') {
        const validInvitation = invitation && Date.now() < invitationExpiresAt
          && req.headers.authorization === `Bearer ${invitation}`;
        if ((!skipAuth && !validInvitation) || req.headers.origin !== origin) return reply(401);
        if (validInvitation) invitation = '';
        sessionExpiresAt = Date.now() + sessionLifetime;
        sessionActive = true;
        writeSession(sessionFile, { session, csrf, expiresAt: sessionExpiresAt });
        return reply(200, { session, csrf, namespace: queries.namespace });
      }
      const changes = url.pathname === '/api/conversation' && req.method === 'POST';
      if (!changes && req.method !== 'GET') return reply(405);
      if (url.pathname === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end(page);
      }
      if (url.pathname === '/favicon.ico') return reply(204);
      if (url.pathname === '/app.js' || url.pathname === '/app.css') {
        const asset = await readFile(new URL(`../public${url.pathname}`, import.meta.url));
        res.setHeader('Content-Type', url.pathname === '/app.js' ? 'text/javascript' : 'text/css');
        return res.end(asset);
      }
      if (url.pathname === '/icons/claude-official.ico' || url.pathname === '/icons/codex-openai-official.png') {
        const asset = await readFile(new URL(`../public${url.pathname}`, import.meta.url));
        res.setHeader('Content-Type', url.pathname.endsWith('.ico') ? 'image/x-icon' : 'image/png');
        return res.end(asset);
      }
      if (!url.pathname.startsWith('/api/')) return reply(404);
      if (!skipAuth && (!sessionActive || Date.now() >= sessionExpiresAt || req.headers.authorization !== `Bearer ${session}`)) return reply(401);
      if (url.pathname === '/api/conversation') {
        if (!queries.conversation) throw new InputError('请配置 AFK_INVENTORY_NAMESPACE 并重新启动控制台。');
        if (!changes) return reply(200, queries.conversation.current());
        if (req.headers.origin !== origin) return reply(403);
        // Only local, invitation-free sessions can be renewed. The command has not been dispatched.
        if (req.headers['x-afk-csrf'] !== csrf) return reply(403, skipAuth ? { code: 'stale_local_session' } : undefined);
        if (req.headers['content-type'] !== 'application/json') return reply(415);
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        let length = 0;
        const chunks = [];
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 256 * 1024) return reply(413);
          chunks.push(chunk);
        }
        let command: Command;
        try { command = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { return reply(400); }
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
          return;
        }
        return reply(200, await queries.conversation.change(command, controller.signal));
      }
      if (url.pathname === '/api/snapshot') return reply(200, await queries.snapshot());
      if (url.pathname === '/api/task') {
        const task = url.searchParams.get('taskId');
        if (!task || task.length > 1024 || url.searchParams.size !== 1) return reply(400);
        const data = await queries.taskDetails(task);
        return data ? reply(200, data) : reply(404);
      }
      if (url.pathname === '/api/workspace/artifact') {
        const task = url.searchParams.get('taskId');
        const run = url.searchParams.get('runId');
        const name = url.searchParams.get('name');
        if (!task || task.length > 1024 || !run || run.length > 256 || !name || name.length > 128
          || [...url.searchParams.keys()].some(key => !['taskId', 'runId', 'name'].includes(key) || url.searchParams.getAll(key).length !== 1)) {
          return reply(400);
        }
        const artifact = await queries.workspaceArtifact?.(task, run, name);
        if (!artifact) return reply(404);
        const safeName = artifact.name.replace(/[^A-Za-z0-9._-]/g, '_');
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': `attachment; filename="${safeName}"`,
        });
        return res.end(artifact.content);
      }
      const tab = url.pathname.slice(5);
      if (tab !== 'workspace' && tab !== 'logs' && tab !== 'diff' && tab !== 'review') return reply(404);
      const task = url.searchParams.get('taskId');
      const run = url.searchParams.get('runId');
      const after = Number(url.searchParams.get('after') ?? 0);
      if (!task || task.length > 1024 || !run || run.length > 256 || !Number.isSafeInteger(after) || after < 0
        || [...url.searchParams.keys()].some(key => !['taskId', 'runId', 'after'].includes(key) || url.searchParams.getAll(key).length !== 1)) return reply(400);
      const data = tab === 'workspace' ? await queries.workspace(task, run) : await queries.content(task, run, tab, after);
      return data ? reply(200, data) : reply(404, { message: '无法核实所选运行，请确认该运行记录仍存在或重新选择运行。' });
    } catch (error) {
      if (error instanceof RetryablePlanningError) return reply(400, { message: error.message, retryable: true });
      if (error instanceof InputError) return reply(400, { message: error.message });
      reply(503);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port');
  const baseUrl = `http://127.0.0.1:${address.port}/`;
  return { server, url: skipAuth ? baseUrl : `${baseUrl}#${invitation}` };
}
