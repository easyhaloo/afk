import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { oauthProviders } from '../builtinOAuthSpecs.js';
import * as oauth from './builtinOAuthMcp.js';
import { InputError, RetryablePlanningError } from './inputError.js';
import { readJsonBody } from './httpBody.js';
import { getAfkStore, type AfkStore } from './afkStore.js';
import { createConnectorSso } from './connectorSso.js';
import { defaultConnectorGateway, type ConnectorGateway, type GatewayInvokeRequest } from './connectorGateway.js';
import { finishGithubOAuthCallback } from './githubMcpConnector.js';
import { finishGitlabOAuthCallback } from './gitlabMcpConnector.js';
import { handleNotionCallback } from './notionConnector.js';
import { handleChatRoutes } from './routes/chat.js';
import { handleConnectorRoutes } from './routes/connectors.js';
import { handleSettingsRoutes } from './routes/settings.js';
import { handleWorkflowRoutes } from './routes/workflows.js';
import { handleWorkspaceRoutes } from './routes/workspace.js';
import type { ConsoleQueries, RouteContext } from './routes/types.js';

const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>AFK · 任务控制台</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/favicon.ico" sizes="any">
<link rel="stylesheet" href="/app.css"><script defer src="/app.js"></script></head>
<body><div id="app"></div></body></html>`;

export { InputError, RetryablePlanningError };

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
  gateway?: ConnectorGateway;
  store?: AfkStore;
}

export async function startConsole(queries: ConsoleQueries, port = 0, options: ConsoleOptions = {}) {
  const skipAuth = options.skipAuth ?? false;
  const gateway = options.gateway ?? queries.gateway ?? defaultConnectorGateway;
  const store = options.store ?? getAfkStore();
  const storeNs = queries.namespace ?? 'default';
  const sso = createConnectorSso();
  let invitation = token();
  const invitationExpiresAt = Date.now() + 5 * 60_000;
  const useSessionFile = Boolean(options.sessionFile);
  const sessionFile = options.sessionFile ?? '';
  const persistedRaw = useSessionFile ? readSession(sessionFile) : store.getSession<PersistedSession>('default');
  const persisted = persistedRaw
    && typeof persistedRaw.session === 'string'
    && typeof persistedRaw.csrf === 'string'
    && typeof persistedRaw.expiresAt === 'number'
    && Number.isSafeInteger(persistedRaw.expiresAt)
    && persistedRaw.expiresAt > Date.now()
    ? persistedRaw
    : undefined;
  const session = persisted?.session ?? token();
  const csrf = persisted?.csrf ?? token();
  let sessionExpiresAt = persisted?.expiresAt ?? 0;
  let sessionActive = skipAuth || Boolean(persisted);

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'");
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
        if (useSessionFile) writeSession(sessionFile, { session, csrf, expiresAt: sessionExpiresAt });
        else store.setSession('default', { session, csrf, expiresAt: sessionExpiresAt });
        return reply(200, { session, csrf, namespace: queries.namespace });
      }

      const isSso = url.pathname.startsWith('/api/connectors/sso/');
      const isSsoStart = url.pathname === '/api/connectors/sso/start' && req.method === 'POST';
      const googleRoute = /^\/api\/connectors\/(gmail|google-calendar|google-drive)\/(status|login|logout|invoke)$/.exec(url.pathname);
      const googlePost = !!googleRoute && googleRoute[2] !== 'status' && req.method === 'POST';
      const isNotion = url.pathname.startsWith('/api/connectors/notion/');
      const isNotionPost = (url.pathname === '/api/connectors/notion/login/start' || url.pathname === '/api/connectors/notion/logout' || url.pathname === '/api/connectors/notion/invoke') && req.method === 'POST';
      const githubMcpRoute = /^\/api\/connectors\/github\/(status|login\/start|callback|login\/status|device\/start|device\/status|logout)$/.exec(url.pathname);
      const githubMcpOp = githubMcpRoute?.[1];
      const githubMcpPost = !!githubMcpRoute && req.method === 'POST' && ['login/start', 'device/start', 'logout'].includes(githubMcpOp!);
      const gitlabMcpRoute = /^\/api\/connectors\/gitlab\/(status|login\/start|callback|login\/status|logout)$/.exec(url.pathname);
      const gitlabMcpOp = gitlabMcpRoute?.[1];
      const gitlabMcpPost = !!gitlabMcpRoute && req.method === 'POST' && ['login/start', 'logout'].includes(gitlabMcpOp!);
      const oauthRoute = /^\/api\/connectors\/oauth\/([^/]+)\/(status|login\/start|callback|login\/status|logout|invoke)$/.exec(url.pathname);
      const provider = oauthRoute && oauthProviders.find(p => p.id === oauthRoute[1]);
      if (url.pathname.startsWith('/api/connectors/oauth/') && !provider) return reply(404);
      const operation = oauthRoute?.[2];
      const oauthPost = !!provider && req.method === 'POST' && ['login/start', 'logout', 'invoke'].includes(operation!);
      const isGatewayInvoke = url.pathname.startsWith('/api/gateway/');
      const isConnectorItemPath = !isSso && !googleRoute && !isNotion && !githubMcpRoute && !gitlabMcpRoute && !provider && url.pathname.startsWith('/api/connectors/') && url.pathname !== '/api/connectors/test';
      const isConnectorCollectionWrite = url.pathname === '/api/connectors' && req.method === 'POST';
      const isConnectorItemWrite = isConnectorItemPath && (req.method === 'PATCH' || req.method === 'DELETE');
      const workflowRoute = /^\/api\/workflows(?:\/([^/]+))?$/.exec(url.pathname);
      const isWorkflowWrite = !!workflowRoute && !!workflowRoute[1] && (req.method === 'PUT' || req.method === 'DELETE');
      const sessionRoute = /^\/api\/sessions(?:\/([^/]+))?(?:\/(activate))?$/.exec(url.pathname);
      const isSessionWrite = !!sessionRoute && !!sessionRoute[1] && (
        (sessionRoute[2] === 'activate' && req.method === 'POST')
        || (!sessionRoute[2] && (req.method === 'PATCH' || req.method === 'DELETE'))
      );
      const isWorkItemExecute = /^\/api\/work-items\/([^/]+)\/execute$/.test(url.pathname) && req.method === 'POST';
      const isPluginWrite = url.pathname.startsWith('/api/plugins/') && (req.method === 'PUT' || req.method === 'PATCH');
      const isSettingsWrite = (url.pathname === '/api/settings' && req.method === 'PUT')
        || (url.pathname === '/api/settings/secret' && (req.method === 'PUT' || req.method === 'DELETE'));
      const changes = ((url.pathname === '/api/conversation' || url.pathname === '/api/connectors/test') && req.method === 'POST')
        || isSsoStart
        || googlePost
        || isNotionPost
        || githubMcpPost
        || gitlabMcpPost
        || oauthPost
        || isConnectorCollectionWrite
        || isConnectorItemWrite
        || isWorkflowWrite
        || isSessionWrite
        || isWorkItemExecute
        || isPluginWrite
        || isSettingsWrite
        || (isGatewayInvoke && req.method === 'POST');
      if (!changes && req.method !== 'GET') return reply(405);

      if (url.pathname === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end(page);
      }
      if (url.pathname === '/favicon.ico' || url.pathname === '/favicon.svg') {
        const asset = await readFile(new URL(`../public${url.pathname}`, import.meta.url));
        res.setHeader('Content-Type', url.pathname.endsWith('.svg') ? 'image/svg+xml' : 'image/x-icon');
        return res.end(asset);
      }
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

      if (isGatewayInvoke) {
        if (req.method !== 'POST') return reply(405);
        const rest = url.pathname.slice('/api/gateway/'.length);
        const slashIdx = rest.indexOf('/');
        if (slashIdx <= 0 || slashIdx === rest.length - 1 || rest.indexOf('/', slashIdx + 1) !== -1) {
          return reply(404);
        }
        let gatewayToken = '';
        let connectorId = '';
        try {
          gatewayToken = decodeURIComponent(rest.slice(0, slashIdx));
          connectorId = decodeURIComponent(rest.slice(slashIdx + 1));
        } catch {
          return reply(400);
        }
        if (!gatewayToken || !connectorId || gatewayToken.includes('/') || connectorId.includes('/')) {
          return reply(400);
        }
        const parsed = await readJsonBody<GatewayInvokeRequest>(req, 64 * 1024, { requireObject: true });
        if (!parsed.ok) return reply(parsed.status);
        const result = await gateway.invoke(gatewayToken, connectorId, parsed.data);
        return reply(result.status, result);
      }

      const active = sessionActive && Date.now() < sessionExpiresAt;
      // Provider redirects cannot carry the console's Authorization header.
      if (url.pathname === '/api/connectors/sso/callback') {
        const ok = active && await sso.callback(url.searchParams);
        res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(ok ? '已认证，可以关闭此窗口。' : '授权失败，请返回连接器设置重试。');
      }
      if (provider && operation === 'callback') {
        if (!skipAuth && !active) return reply(401);
        const result = await oauth.handleCallback(provider.id, url.searchParams);
        res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(result.message);
      }
      if (url.pathname === '/api/connectors/notion/callback') {
        const result = await handleNotionCallback(url.searchParams);
        if (result.ok && result.returnUrl) {
          res.writeHead(302, { Location: result.returnUrl });
          return res.end();
        }
        res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(result.ok ? 'Notion 授权成功，可以关闭此窗口。' : (result.error ?? 'Notion 授权失败，请返回设置重试。'));
      }
      if (githubMcpOp === 'callback') {
        if (!skipAuth && !active) return reply(401);
        const result = await finishGithubOAuthCallback({
          state: url.searchParams.get('state') ?? undefined,
          code: url.searchParams.get('code') ?? undefined,
          error: url.searchParams.get('error') ?? undefined,
        });
        res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(result.message);
      }
      if (gitlabMcpOp === 'callback') {
        if (!skipAuth && !active) return reply(401);
        const connectorId = url.searchParams.get('connectorId') ?? 'gitlab-mcp';
        const result = await finishGitlabOAuthCallback({
          connectorId,
          state: url.searchParams.get('state') ?? undefined,
          code: url.searchParams.get('code') ?? undefined,
          error: url.searchParams.get('error') ?? undefined,
        });
        res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(result.message);
      }

      if ((!skipAuth || isSso) && (!active || req.headers.authorization !== `Bearer ${session}`)) return reply(401);

      const ctx: RouteContext = {
        req, res, url, origin, csrf, skipAuth, changes, queries, store, storeNs, sso, reply,
      };
      if (await handleWorkflowRoutes(ctx)) return;
      if (await handleChatRoutes(ctx)) return;
      if (await handleConnectorRoutes(ctx)) return;
      if (await handleSettingsRoutes(ctx)) return;
      if (await handleWorkspaceRoutes(ctx)) return;
      return reply(404);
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
