import { getGoogleCalendarStatus, invokeGoogleCalendarAction, loginGoogleCalendarConnector, logoutGoogleCalendarConnector } from './googleCalendarConnector.js';
import { getGoogleDriveStatus, invokeGoogleDriveAction, loginGoogleDriveConnector, logoutGoogleDriveConnector } from './googleDriveConnector.js';
import { InputError } from './inputError.js';
import { oauthProviders } from '../builtinOAuthSpecs.js';
import * as oauth from './builtinOAuthMcp.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { parseWorkItemId } from '@afk/runtime/domain/work-item/identity';
import { executeWorkItem } from '@afk/runtime/execution';
import * as pluginSdk from '@afk/runtime/plugin-sdk';
import { localStoragePaths } from '@afk/runtime/storage';
import { redact } from './redact.js';
import type { ChatSessionRecord, ChatSessionSummary, Command, Conversation, StreamEvent } from '../chatTypes.js';
import type { ConnectorWritePayload, ContentTab, RepositoryDetails, RunContent, Snapshot, TaskDetails, Workspace } from '../model.js';
import { createConnectorConfig, deleteConnectorConfig, mergeConnectors, readConfiguredConnectors, recordConnectorVerification, updateConnectorConfig } from './connectors.js';
import { createConnectorSso } from './connectorSso.js';
import { testConnectorConnection } from './connectorTest.js';
import { getGmailConnectorStatus, invokeGmailAction, loginGmailConnector, logoutGmailConnector, type GmailAction } from './gmailConnector.js';
import {
  disconnectGithubMcp,
  finishGithubOAuthCallback,
  getGithubMcpStatus,
  getGithubOAuthLoginStatus,
  pollGithubDeviceFlow,
  startGithubDeviceFlow,
  startGithubOAuthLogin,
} from './githubMcpConnector.js';
import {
  disconnectGitlabMcp,
  finishGitlabOAuthCallback,
  getGitlabMcpStatus,
  getGitlabOAuthLoginStatus,
  normalizeGitlabMcpUrl,
  startGitlabOAuthLogin,
} from './gitlabMcpConnector.js';
import { getNotionConnectorStatus, getNotionLoginStatus, handleNotionCallback, invokeNotionAction, logoutNotionConnector, startNotionSso } from './notionConnector.js';
import { defaultConnectorGateway, type ConnectorGateway, type GatewayInvokeRequest } from './connectorGateway.js';
import { deleteWorkflow, getWorkflow, listWorkflows, saveWorkflow, type WorkflowPlugins } from './workflows.js';
import { listArtifacts, readArtifact } from './artifacts.js';
import { getAfkStore, type AfkStore } from './afkStore.js';

const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>AFK · 任务控制台</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/favicon.ico" sizes="any">
<link rel="stylesheet" href="/app.css"><script defer src="/app.js"></script></head>
<body><div id="app"></div></body></html>`;

export { InputError };
export class RetryablePlanningError extends InputError {}

function builtinAccess(body: Record<string, unknown>, plugin: string) {
  if (body.accessLevel !== 'readwrite' || typeof body.connectorId !== 'string') return 'readonly';
  const allowed = readConfiguredConnectors().some(c => c.id === body.connectorId && c.providerPluginId === plugin
    && c.enabled && c.authStatus === 'verified' && c.accessLevel === 'readwrite');
  return allowed ? 'readwrite' : 'readonly';
}

interface Queries {
  workflowPlugins?: WorkflowPlugins;
  namespace?: string;
  gateway?: ConnectorGateway;
  conversation?: {
    current(): Conversation;
    change(command: Command, signal: AbortSignal, onEvent?: (event: StreamEvent) => void): Promise<Conversation>;
    listSessions?(options?: { taskId?: string; agentSessionId?: string; includeArchived?: boolean; q?: string }): ChatSessionSummary[];
    getSession?(id: string): ChatSessionRecord | undefined;
    activateSession?(id: string): Conversation;
    patchSession?(id: string, patch: { title?: string; archived?: boolean; linkedTaskIds?: string[] }): ChatSessionSummary | undefined;
    deleteSession?(id: string): boolean;
  };
  snapshot(): Promise<Snapshot>;
  taskDetails(task: string): Promise<TaskDetails | undefined>;
  repositoryDetails?(projectId: string): Promise<RepositoryDetails | undefined>;
  repositoryAsset?(projectId: string, path: string): Promise<{ contentType: string; content: Buffer } | undefined>;
  workspace(task: string, run: string): Promise<Workspace | undefined>;
  workspaceArtifact?(task: string, run: string, name: string): Promise<{ name: string; content: string; sizeBytes: number } | undefined>;
  content(task: string, run: string, tab: ContentTab, after: number): Promise<RunContent | undefined>;
  executeWorkItem?(input: { workItemId: string; executionId: string; template?: string }): Promise<unknown>;
}

const token = () => randomBytes(32).toString('base64url');
const sessionLifetime = 60 * 60_000;

function serializePluginEntry(entry: Record<string, unknown>) {
  const diagnostics = Array.isArray(entry.diagnostics)
    ? entry.diagnostics
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map(item => ({
          pluginId: redact(typeof item.pluginId === 'string' ? item.pluginId : String(entry.id ?? '')),
          severity: typeof item.severity === 'string' ? item.severity : 'error',
          code: redact(typeof item.code === 'string' ? item.code : 'unknown'),
          message: redact(typeof item.message === 'string' ? item.message : ''),
        }))
    : [];
  const capabilities = Array.isArray(entry.capabilities)
    ? entry.capabilities.filter((cap): cap is string => typeof cap === 'string').map(redact)
    : [];
  const slots = Array.isArray(entry.slots)
    ? entry.slots.filter((slot): slot is string => typeof slot === 'string')
    : undefined;
  const formSchema = entry.formSchema && typeof entry.formSchema === 'object' && !Array.isArray(entry.formSchema)
    ? entry.formSchema
    : undefined;

  return {
    id: redact(typeof entry.id === 'string' ? entry.id : String(entry.id ?? '')),
    ...(typeof entry.title === 'string' && entry.title ? { title: redact(entry.title) } : {}),
    ...(typeof entry.description === 'string' && entry.description ? { description: redact(entry.description) } : {}),
    builtin: entry.builtin === true,
    enabled: entry.enabled !== false,
    configuration: typeof entry.configuration === 'string' ? entry.configuration : 'default',
    capabilities,
    ...(slots ? { slots } : {}),
    ...(formSchema ? { formSchema } : {}),
    diagnostics,
  };
}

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

function sanitizeSettingValue(key: string, value: unknown): unknown {
  if (key !== 'browser_settings' || !value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  if (!record.agentConfigs || typeof record.agentConfigs !== 'object') return value;
  const sanitizedConfigs: Record<string, unknown> = {};
  for (const [id, cfg] of Object.entries(record.agentConfigs as Record<string, unknown>)) {
    sanitizedConfigs[id] = cfg && typeof cfg === 'object' ? { ...(cfg as Record<string, unknown>), apiKey: '' } : cfg;
  }
  return { ...record, agentConfigs: sanitizedConfigs };
}

export async function startConsole(queries: Queries, port = 0, options: ConsoleOptions = {}) {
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
      const googleOperation = googleRoute?.[2];
      const googlePost = !!googleRoute && googleOperation !== 'status' && req.method === 'POST';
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
      const executeRoute = /^\/api\/work-items\/([^/]+)\/execute$/.exec(url.pathname);
      const isWorkItemExecute = !!executeRoute && req.method === 'POST';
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
        const contentType = req.headers['content-type'] ?? '';
        if (!/^application\/json(?:\s*;|$)/i.test(contentType)) return reply(415);
        let length = 0;
        const chunks = [];
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 64 * 1024) return reply(413);
          chunks.push(chunk);
        }
        let body: GatewayInvokeRequest;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return reply(400);
          body = parsed as GatewayInvokeRequest;
        } catch {
          return reply(400);
        }
        const result = await gateway.invoke(gatewayToken, connectorId, body);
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
      if (url.pathname === '/api/plugins') {
        if (req.method !== 'GET') return reply(405);
        const listPlugins = (pluginSdk as unknown as {
          listPluginCatalog?: () => Promise<readonly object[]>;
        }).listPluginCatalog ?? (() => pluginSdk.listPluginInventory());
        const entries = await listPlugins();
        return reply(200, {
          plugins: entries.map(entry => serializePluginEntry(entry as Record<string, unknown>)),
        });
      }
      if (url.pathname.startsWith('/api/plugins/')) {
        if (req.method !== 'PUT' && req.method !== 'PATCH') return reply(405);
        const pluginId = decodeURIComponent(url.pathname.slice('/api/plugins/'.length));
        if (!/^[a-z][a-z0-9._-]{0,127}$/i.test(pluginId)) return reply(400, { error: 'invalid plugin id' });
        const contentType = req.headers['content-type'] ?? '';
        if (!/^application\/json(?:\s*;|$)/i.test(contentType)) return reply(415);
        let length = 0;
        const chunks = [];
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 256 * 1024) return reply(413);
          chunks.push(chunk);
        }
        let body: unknown;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reply(400, { error: 'invalid json' }); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, { error: 'invalid payload' });
        const payload = body as { enabled?: unknown; config?: unknown };
        if (payload.enabled !== undefined && typeof payload.enabled !== 'boolean') {
          return reply(400, { error: 'enabled must be a boolean' });
        }
        if (payload.config !== undefined && (!payload.config || typeof payload.config !== 'object' || Array.isArray(payload.config))) {
          return reply(400, { error: 'config must be an object' });
        }
        try {
          const current = pluginSdk.readPluginConfiguration();
          const idx = current.plugins.findIndex(entry => entry.id === pluginId);
          const existing = idx >= 0 ? current.plugins[idx] : undefined;
          const nextEntry = {
            ...(existing ?? { id: pluginId, builtin: true }),
            id: pluginId,
            ...(payload.enabled !== undefined ? { enabled: payload.enabled } : {}),
            ...(payload.config !== undefined
              ? { config: payload.config as Record<string, pluginSdk.PluginConfigValue> }
              : {}),
          };
          const nextPlugins = idx >= 0
            ? current.plugins.map((entry, i) => (i === idx ? nextEntry : entry))
            : [...current.plugins, nextEntry];
          pluginSdk.writePluginConfiguration({ ...current, plugins: nextPlugins });
          const listPlugins = (pluginSdk as unknown as {
            listPluginCatalog?: () => Promise<readonly object[]>;
          }).listPluginCatalog ?? (() => pluginSdk.listPluginInventory());
          const entries = await listPlugins();
          const matched = entries.find(entry => (entry as { id?: string }).id === pluginId);
          return reply(200, {
            ok: true,
            id: pluginId,
            ...(matched ? { plugin: serializePluginEntry(matched as Record<string, unknown>) } : {}),
          });
        } catch (err) {
          return reply(400, { error: redact(err instanceof Error ? err.message : 'Failed to save plugin configuration') });
        }
      }
      if (url.pathname === '/api/hitl-inbox') {
        if (req.method !== 'GET') return reply(405);
        const snap = await queries.snapshot();
        const items = snap.tasks
          .filter(task => task.kind !== 'prd' && (task.state === 'merge_ready' || task.state === 'blocked'))
          .map(task => ({
            id: redact(task.id),
            title: redact(task.title),
            projectId: redact(task.projectId),
            issueNumber: task.issueNumber,
            state: task.state,
            ...(task.webUrl && /^https?:\/\//i.test(task.webUrl) ? { webUrl: redact(task.webUrl) } : {}),
            ...(task.connectorId ? { connectorId: redact(task.connectorId) } : {}),
            ...(task.parentId ? { parentId: redact(task.parentId) } : {}),
            dependsOn: task.dependsOn.map(dep => redact(dep)),
          }));
        return reply(200, { items, updatedAt: snap.updatedAt });
      }
      if (executeRoute) {
        if (req.method !== 'POST') return reply(405);
        if (req.headers['x-afk-csrf'] !== csrf) return reply(403, skipAuth ? { code: 'stale_local_session' } : undefined);
        const contentType = req.headers['content-type'] ?? '';
        if (contentType && !/^application\/json(?:\s*;|$)/i.test(contentType)) return reply(415);
        let length = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          length += buf.length;
          if (length > 16 * 1024) return reply(413);
          chunks.push(buf);
        }
        let selectedTemplate: string | undefined;
        const rawBody = Buffer.concat(chunks).toString('utf8').trim();
        if (rawBody) {
          let parsedBody: unknown;
          try { parsedBody = JSON.parse(rawBody); } catch { return reply(400, { message: '请求体须为合法 JSON。' }); }
          if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
            return reply(400, { message: '请求体须为 JSON 对象。' });
          }
          const rawTemplate = (parsedBody as Record<string, unknown>).template;
          if (rawTemplate !== undefined && rawTemplate !== null && rawTemplate !== '') {
            if (typeof rawTemplate !== 'string' || !/^[a-z0-9-]+$/.test(rawTemplate) || rawTemplate.length > 80) {
              return reply(400, { message: '工作流标识须为 kebab-case，最长 80 个字符。' });
            }
            const found = await getWorkflow(rawTemplate);
            if (!found) return reply(400, { message: `未找到工作流「${rawTemplate}」。` });
            selectedTemplate = found.name;
          }
        }
        let workItemId = '';
        try { workItemId = decodeURIComponent(executeRoute[1]); } catch { return reply(400, { message: '无效的工作项 ID。' }); }
        let canonicalId = '';
        try {
          const parsedId = parseWorkItemId(workItemId);
          if (parsedId.id !== workItemId) return reply(400, { message: '工作项 ID 须为规范格式。' });
          canonicalId = parsedId.id;
        } catch {
          return reply(400, { message: '无效的 canonical 工作项 ID。' });
        }
        const snap = await queries.snapshot();
        const task = snap.tasks.find(item => item.id === canonicalId);
        const details = await queries.taskDetails(canonicalId);
        if (!task && !details) return reply(404, { message: '未找到该工作项。' });
        if (task?.kind === 'prd') return reply(400, { message: 'PRD 锚点任务不支持直接执行。' });
        if (task && ['done', 'completed', 'closed'].includes(task.state)) {
          return reply(409, { message: '该工作项已完成，无需重复执行。' });
        }
        if (details && !details.eligible) {
          return reply(400, { message: '当前工作项不满足可执行条件。' });
        }
        const executionId = `web-${randomUUID()}`;
        const runner = queries.executeWorkItem ?? executeWorkItem;
        void Promise.resolve().then(() => runner({
          workItemId: canonicalId,
          executionId,
          ...(selectedTemplate ? { template: selectedTemplate } : {}),
        })).catch(() => {
          // Background execution failures are recorded by the runtime run store.
        });
        return reply(202, {
          executionId,
          workItemId: canonicalId,
          status: 'started',
          ...(selectedTemplate ? { template: selectedTemplate } : {}),
        });
      }
      if (url.pathname === '/api/connectors/sso/status') return reply(200, sso.status(url.searchParams.get('flowId') ?? ''));
      const artifactRoute = /^\/api\/artifacts(?:\/([^/]+))?$/.exec(url.pathname);
      if (artifactRoute) {
        if (req.method !== 'GET') return reply(405);
        const rawName = artifactRoute[1];
        if (!rawName) return reply(200, { artifacts: listArtifacts() });
        let filename = '';
        try { filename = decodeURIComponent(rawName); } catch { return reply(400); }
        let file;
        try { file = readArtifact(filename); } catch { return reply(400, { message: '不支持的产物文件名或类型。' }); }
        if (!file) return reply(404, { message: '未找到产物文件。' });
        const download = url.searchParams.get('download') === '1';
        res.statusCode = 200;
        res.setHeader('Content-Type', file.mime);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${encodeURIComponent(file.name)}"`);
        if (file.sandbox) {
          res.setHeader('Content-Security-Policy', "sandbox allow-scripts; default-src 'none'; img-src 'self' https: data:; style-src 'unsafe-inline'");
        }
        res.end(file.bytes);
        return;
      }
      if (sessionRoute) {
        if (!queries.conversation?.listSessions) return reply(404);
        const rawId = sessionRoute[1];
        const op = sessionRoute[2];
        if (!rawId) {
          if (req.method !== 'GET') return reply(405);
          const taskId = url.searchParams.get('taskId') ?? undefined;
          const agentSessionId = url.searchParams.get('agentSessionId') ?? undefined;
          const q = url.searchParams.get('q') ?? undefined;
          const includeArchived = url.searchParams.get('includeArchived') === '1';
          return reply(200, { sessions: queries.conversation.listSessions({ taskId, agentSessionId, q, includeArchived }) });
        }
        let sessionId = '';
        try { sessionId = decodeURIComponent(rawId); } catch { return reply(400); }
        if (!op && req.method === 'GET') {
          const record = queries.conversation.getSession?.(sessionId);
          return record ? reply(200, { session: record }) : reply(404, { message: '未找到历史对话。' });
        }
        if (req.headers['x-afk-csrf'] !== csrf) return reply(403, skipAuth ? { code: 'stale_local_session' } : undefined);
        if (op === 'activate' && req.method === 'POST') {
          const conversation = queries.conversation.activateSession?.(sessionId);
          return conversation ? reply(200, { conversation }) : reply(404, { message: '未找到历史对话。' });
        }
        if (!op && req.method === 'DELETE') {
          const deleted = queries.conversation.deleteSession?.(sessionId);
          return deleted ? reply(200, { deleted: true }) : reply(404, { message: '未找到历史对话。' });
        }
        if (!op && req.method === 'PATCH') {
          if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return reply(415);
          let length = 0;
          const chunks = [];
          for await (const chunk of req) {
            length += chunk.length;
            if (length > 16 * 1024) return reply(413);
            chunks.push(chunk);
          }
          let body: Record<string, unknown>;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
          catch { return reply(400); }
          const updated = queries.conversation.patchSession?.(sessionId, {
            ...(typeof body.title === 'string' ? { title: body.title } : {}),
            ...(typeof body.archived === 'boolean' ? { archived: body.archived } : {}),
            ...(Array.isArray(body.linkedTaskIds) ? { linkedTaskIds: body.linkedTaskIds.filter((item): item is string => typeof item === 'string') } : {}),
          });
          return updated ? reply(200, { session: updated }) : reply(404, { message: '未找到历史对话。' });
        }
        return reply(405);
      }
      if (workflowRoute) {
        const rawName = workflowRoute[1];
        if (!rawName) {
          if (req.method !== 'GET') return reply(405);
          return reply(200, await listWorkflows(undefined, queries.workflowPlugins));
        }
        let name = '';
        try { name = decodeURIComponent(rawName); } catch { return reply(400); }
        if (req.method === 'GET') {
          const workflow = await getWorkflow(name);
          return workflow ? reply(200, { workflow }) : reply(404, { message: '未找到工作流。' });
        }
        if (req.headers['x-afk-csrf'] !== csrf) return reply(403, skipAuth ? { code: 'stale_local_session' } : undefined);
        if (req.method === 'DELETE') {
          const deleted = await deleteWorkflow(name);
          return deleted ? reply(200, { deleted: true }) : reply(404, { message: '内置工作流不可删除，或未找到自定义工作流。' });
        }
        if (req.method === 'PUT') {
          if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return reply(415);
          let length = 0;
          const chunks = [];
          for await (const chunk of req) {
            length += chunk.length;
            if (length > 64 * 1024) return reply(413);
            chunks.push(chunk);
          }
          let body: unknown;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
          catch { return reply(400); }
          const workflow = await saveWorkflow(name, body, undefined, queries.workflowPlugins);
          return reply(200, { workflow });
        }
        return reply(405);
      }
      if (isSso && !isSsoStart) return reply(405);
      if (googleRoute) {
        const id = googleRoute[1];
        const google = id === 'google-calendar'
          ? { status: getGoogleCalendarStatus, login: loginGoogleCalendarConnector, logout: logoutGoogleCalendarConnector, invoke: invokeGoogleCalendarAction }
          : id === 'google-drive'
          ? { status: getGoogleDriveStatus, login: loginGoogleDriveConnector, logout: logoutGoogleDriveConnector, invoke: invokeGoogleDriveAction }
          : undefined;
        if (googleOperation === 'status') {
          try {
            return reply(200, await (google ? google.status() : getGmailConnectorStatus()));
          } catch {
            const msg = '读取 Google 登录状态失败。';
            return reply(500, { ok: false, connected: false, message: msg, error: msg });
          }
        }
        if (!googlePost) return reply(405);
        if (req.headers['x-afk-csrf'] !== csrf) return reply(403, skipAuth ? { code: 'stale_local_session' } : undefined);
        const contentType = req.headers['content-type'] ?? '';
        if (!/^application\/json(?:\s*;|$)/i.test(contentType)) return reply(415);
        let length = 0;
        const chunks = [];
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 16 * 1024) return reply(413);
          chunks.push(chunk);
        }
        let body: Record<string, unknown> = {};
        if (length > 0) {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
          } catch { return reply(400); }
        }
        if (googleOperation === 'login') {
          try {
            const status = await (google ? google.login : loginGmailConnector)({
              clientFile: typeof body.clientFile === 'string' ? body.clientFile : undefined,
              accessLevel: body.accessLevel === 'readwrite' ? 'readwrite' : 'readonly',
              connectorId: typeof body.connectorId === 'string' ? body.connectorId : undefined,
              returnUrl: `${origin}/`,
            });
            return reply(200, status);
          } catch (error) {
            const msg = google
              ? 'Google 登录失败，请检查 AFK_GOOGLE_CLIENT_FILE、系统钥匙串和所需授权。'
              : (error instanceof Error && error.message.trim() ? error.message : 'Google SSO 登录失败。');
            return reply(400, { ok: false, connected: false, message: msg, error: msg });
          }
        }
        if (googleOperation === 'logout') {
          try {
            if (google) {
              await google.logout(typeof body.connectorId === 'string' ? body.connectorId : undefined);
              return reply(200, { connected: false });
            }
            await logoutGmailConnector();
            if (typeof body.connectorId === 'string' && body.connectorId.trim()) {
              try { recordConnectorVerification(body.connectorId.trim(), false); } catch { /* ignore */ }
            }
            return reply(200, { connected: false });
          } catch (error) {
            return reply(500, { error: !google && error instanceof Error ? error.message : '退出 Google 登录失败。' });
          }
        }
        if (googleOperation === 'invoke') {
          const action = typeof body.action === 'string' ? body.action : 'list_messages';
          if (google && typeof body.action !== 'string') return reply(400);
          const params = body.params && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params as Record<string, unknown> : {};
          const accessLevel = builtinAccess(body, `connector.${id}`);
          const result = google ? await google.invoke(action, params, accessLevel)
            : await invokeGmailAction(action as GmailAction, params, accessLevel);
          return reply(result.status, result);
        }
        return reply(404);
      }
      if (githubMcpRoute || gitlabMcpRoute) {
        if (githubMcpOp === 'status' && req.method === 'GET') {
          try { return reply(200, await getGithubMcpStatus()); }
          catch (error) {
            const msg = error instanceof Error && error.message.trim() ? error.message : '读取 GitHub MCP 状态失败。';
            return reply(500, { ok: false, connected: false, message: msg, error: msg });
          }
        }
        if (githubMcpOp === 'login/status' && req.method === 'GET') {
          return reply(200, getGithubOAuthLoginStatus(url.searchParams.get('flowId') ?? ''));
        }
        if (githubMcpOp === 'device/status' && req.method === 'GET') {
          return reply(200, await pollGithubDeviceFlow(url.searchParams.get('flowId') ?? ''));
        }
        if (gitlabMcpOp === 'status' && req.method === 'GET') {
          const connectorId = url.searchParams.get('connectorId') ?? 'gitlab-mcp';
          try { return reply(200, await getGitlabMcpStatus(connectorId)); }
          catch (error) {
            const msg = error instanceof Error && error.message.trim() ? error.message : '读取 GitLab MCP 状态失败。';
            return reply(500, { ok: false, connected: false, message: msg, error: msg });
          }
        }
        if (gitlabMcpOp === 'login/status' && req.method === 'GET') {
          const connectorId = url.searchParams.get('connectorId') ?? 'gitlab-mcp';
          return reply(200, getGitlabOAuthLoginStatus(connectorId, url.searchParams.get('flowId') ?? ''));
        }
        if (!githubMcpPost && !gitlabMcpPost) return reply(405);
        if (req.headers['x-afk-csrf'] !== csrf) return reply(403, skipAuth ? { code: 'stale_local_session' } : undefined);
        const contentType = req.headers['content-type'] ?? '';
        if (!/^application\/json(?:\s*;|$)/i.test(contentType)) return reply(415);
        let length = 0;
        const chunks = [];
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 16 * 1024) return reply(413);
          chunks.push(chunk);
        }
        let body: Record<string, unknown> = {};
        if (length > 0) {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
          } catch { return reply(400); }
        }
        if (githubMcpOp === 'login/start') {
          try {
            return reply(200, await startGithubOAuthLogin({
              redirectUri: `${origin}/api/connectors/github/callback`,
              clientId: typeof body.clientId === 'string' && body.clientId.trim() ? body.clientId.trim() : undefined,
              connectorId: typeof body.connectorId === 'string' ? body.connectorId : undefined,
            }));
          } catch (error) {
            const msg = error instanceof Error && error.message.trim() ? error.message : '启动 GitHub 授权失败。';
            return reply(400, { ok: false, message: msg, error: msg });
          }
        }
        if (githubMcpOp === 'device/start') {
          try {
            return reply(200, await startGithubDeviceFlow({
              clientId: typeof body.clientId === 'string' && body.clientId.trim() ? body.clientId.trim() : undefined,
              connectorId: typeof body.connectorId === 'string' ? body.connectorId : undefined,
            }));
          } catch (error) {
            return reply(400, { message: error instanceof Error ? error.message : '启动 GitHub Device Flow 失败。' });
          }
        }
        if (githubMcpOp === 'logout') {
          try {
            await disconnectGithubMcp();
            return reply(200, { connected: false });
          } catch {
            return reply(500, { message: '断开 GitHub MCP 失败，请检查钥匙串。' });
          }
        }
        const connectorId = typeof body.connectorId === 'string' && body.connectorId.trim() ? body.connectorId.trim() : 'gitlab-mcp';
        if (gitlabMcpOp === 'login/start') {
          try {
            const rawTarget = typeof body.mcpUrl === 'string' && body.mcpUrl.trim()
              ? body.mcpUrl.trim()
              : typeof body.host === 'string' && body.host.trim()
                ? body.host.trim()
                : undefined;
            return reply(200, await startGitlabOAuthLogin({
              connectorId,
              mcpUrl: rawTarget ? normalizeGitlabMcpUrl(rawTarget) : undefined,
              redirectUri: `${origin}/api/connectors/gitlab/callback?connectorId=${encodeURIComponent(connectorId)}`,
              clientId: typeof body.clientId === 'string' && body.clientId.trim() ? body.clientId.trim() : undefined,
            }));
          } catch (error) {
            const msg = error instanceof Error && error.message.trim() ? error.message : '启动 GitLab 授权失败。';
            return reply(400, { ok: false, message: msg, error: msg });
          }
        }
        if (gitlabMcpOp === 'logout') {
          try {
            await disconnectGitlabMcp(connectorId);
            return reply(200, { connected: false });
          } catch {
            return reply(500, { message: '断开 GitLab MCP 失败，请检查钥匙串。' });
          }
        }
        return reply(404);
      }
      if (isNotion || provider) {
        if (provider && operation === 'status') {
          try { return reply(200, await oauth.status(provider.id)); }
          catch {
            const msg = '无法读取系统钥匙串。';
            return reply(500, { ok: false, connected: false, message: msg, error: msg });
          }
        }
        if (provider && operation === 'login/status') return reply(200, oauth.getLoginStatus(provider.id, url.searchParams.get('flowId') ?? ''));
        if (url.pathname === '/api/connectors/notion/status' && req.method === 'GET') {
          try {
            return reply(200, await getNotionConnectorStatus());
          } catch (error) {
            const msg = error instanceof Error && error.message.trim() ? error.message : '读取 Notion 登录状态失败。';
            return reply(500, { ok: false, connected: false, message: msg, error: msg });
          }
        }
        if (url.pathname === '/api/connectors/notion/login/status' && req.method === 'GET') {
          return reply(200, getNotionLoginStatus(url.searchParams.get('flowId') ?? ''));
        }
        if (!isNotionPost && !oauthPost) return reply(405);
        if (req.headers['x-afk-csrf'] !== csrf) return reply(403, skipAuth ? { code: 'stale_local_session' } : undefined);
        const contentType = req.headers['content-type'] ?? '';
        if (!/^application\/json(?:\s*;|$)/i.test(contentType)) return reply(415);
        let length = 0;
        const chunks = [];
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 16 * 1024) return reply(413);
          chunks.push(chunk);
        }
        let body: Record<string, unknown> = {};
        if (length > 0) {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
            else if (provider) return reply(400);
          } catch { return reply(400); }
        }
        if (provider) {
          const configured = readConfiguredConnectors().find(c => c.providerPluginId === provider.pluginId);
          if (body.connectorId !== undefined && body.connectorId !== configured?.id) return reply(400, { message: '连接器配置不匹配。' });
          if (operation === 'login/start') {
            const connector = configured ?? createConnectorConfig({ pluginId: provider.pluginId, name: provider.name, accessLevel: 'readonly' });
            try {
              return reply(200, await oauth.startLogin(provider.id, {
                connectorId: connector.id, redirectUri: `${origin}/api/connectors/oauth/${provider.id}/callback`,
              }));
            } catch (error) {
              const msg = error instanceof Error && error.message.trim() ? error.message : '启动授权失败。';
              return reply(400, { ok: false, message: msg, error: msg });
            }
          }
          if (operation === 'logout') {
            try { await oauth.logout(provider.id, configured?.id); }
            catch { return reply(500, { message: '断开连接失败，请检查钥匙串。' }); }
            return reply(200, { connected: false });
          }
          if (configured?.enabled === false) return reply(403, { message: '连接器已停用。' });
          if (body.method !== undefined && typeof body.method !== 'string') return reply(400);
          if (body.params !== undefined && (!body.params || typeof body.params !== 'object' || Array.isArray(body.params))) return reply(400);
          const method = typeof body.method === 'string' ? body.method : 'tools/list';
          const result = await oauth.invoke(provider.id, method, body.params as Record<string, unknown> | undefined, builtinAccess(body, provider.pluginId));
          return reply(result.status, result);
        }
        if (url.pathname === '/api/connectors/notion/login/start') {
          try {
            const result = await startNotionSso({
              redirectUri: `${origin}/api/connectors/notion/callback`,
              returnUrl: `${origin}/`,
              connectorId: typeof body.connectorId === 'string' ? body.connectorId : undefined,
            });
            return reply(200, result);
          } catch (error) {
            const msg = error instanceof Error && error.message.trim() ? error.message : '启动 Notion SSO 失败。';
            return reply(400, { ok: false, message: msg, error: msg });
          }
        }
        if (url.pathname === '/api/connectors/notion/logout') {
          try {
            await logoutNotionConnector(typeof body.connectorId === 'string' ? body.connectorId : undefined);
            return reply(200, { connected: false });
          } catch (error) {
            return reply(500, { error: error instanceof Error ? error.message : '退出 Notion 登录失败。' });
          }
        }
        if (url.pathname === '/api/connectors/notion/invoke') {
          const method = typeof body.method === 'string' ? body.method : 'tools/list';
          const params = body.params && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params as Record<string, unknown> : {};
          const accessLevel = builtinAccess(body, 'connector.notion');
          const result = await invokeNotionAction(method, params, accessLevel);
          return reply(result.status, result);
        }
        return reply(404);
      }
      if (isSsoStart || url.pathname === '/api/connectors') {
        if (req.method === 'GET') {
          const snap = await queries.snapshot();
          return reply(200, { connectors: snap.connectors ?? mergeConnectors([], readConfiguredConnectors()) });
        }
        if (req.headers['x-afk-csrf'] !== csrf) return reply(403, skipAuth ? { code: 'stale_local_session' } : undefined);
        if (req.headers['content-type'] !== 'application/json') return reply(415);
        let length = 0;
        const chunks = [];
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 16 * 1024) return reply(413);
          chunks.push(chunk);
        }
        let body: ConnectorWritePayload & { connectorId?: string };
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { return reply(400); }
        if (isSsoStart) {
          if (typeof body?.connectorId !== 'string' || Object.keys(body).length !== 1) return reply(400);
          return reply(200, await sso.start(body.connectorId, `${origin}/api/connectors/sso/callback`));
        }
        const connector = createConnectorConfig(body);
        return reply(201, { connector });
      }
      if (isConnectorItemPath) {
        if (req.headers['x-afk-csrf'] !== csrf) return reply(403, skipAuth ? { code: 'stale_local_session' } : undefined);
        const rawId = url.pathname.slice('/api/connectors/'.length);
        let connectorId = '';
        try { connectorId = decodeURIComponent(rawId); } catch { return reply(400); }
        if (!connectorId || connectorId.length > 128 || connectorId.includes('/')) return reply(400);
        if (req.method === 'DELETE') {
          const deleted = deleteConnectorConfig(connectorId);
          return deleted ? reply(200, { deleted: true }) : reply(404, { message: '未找到可删除的连接器配置。' });
        }
        if (req.headers['content-type'] !== 'application/json') return reply(415);
        let length = 0;
        const chunks = [];
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 16 * 1024) return reply(413);
          chunks.push(chunk);
        }
        let body: Partial<ConnectorWritePayload>;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { return reply(400); }
        const connector = updateConnectorConfig(connectorId, body);
        return reply(200, { connector });
      }
      if (url.pathname === '/api/connectors/test') {
        if (req.headers['x-afk-csrf'] !== csrf) return reply(403, skipAuth ? { code: 'stale_local_session' } : undefined);
        if (req.headers['content-type'] !== 'application/json') return reply(415);
        let length = 0;
        const chunks = [];
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 16 * 1024) return reply(413);
          chunks.push(chunk);
        }
        let body: {
          provider?: unknown;
          host?: unknown;
          credentialRef?: unknown;
          token?: unknown;
          transport?: unknown;
          url?: unknown;
          command?: unknown;
          args?: unknown;
        };
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { return reply(400); }
        const result = await testConnectorConnection({
          provider: typeof body.provider === 'string' ? body.provider : '',
          host: typeof body.host === 'string' ? body.host : '',
          credentialRef: typeof body.credentialRef === 'string' ? body.credentialRef : undefined,
          token: typeof body.token === 'string' ? body.token : undefined,
          transport: body.transport === 'http' || body.transport === 'stdio' ? body.transport : undefined,
          url: typeof body.url === 'string' ? body.url : undefined,
          command: typeof body.command === 'string' ? body.command : undefined,
          args: Array.isArray(body.args) ? body.args.filter((item): item is string => typeof item === 'string') : undefined,
        });
        return reply(200, result);
      }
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
      if (url.pathname === '/api/settings') {
        if (req.method === 'GET') {
          return reply(200, {
            settings: store.getAllSettings(storeNs),
            secretKeys: store.listSecretKeys(storeNs),
          });
        }
        if (req.method === 'PUT') {
          const contentType = req.headers['content-type'] ?? '';
          if (!/^application\/json(?:\s*;|$)/i.test(contentType)) return reply(415);
          let length = 0;
          const chunks = [];
          for await (const chunk of req) {
            length += chunk.length;
            if (length > 256 * 1024) return reply(413);
            chunks.push(chunk);
          }
          let body: unknown;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reply(400); }
          if (!body || typeof body !== 'object') return reply(400);
          const payload = body as { key?: unknown; value?: unknown; settings?: unknown };
          if (typeof payload.key === 'string' && payload.key.trim() && payload.key.length <= 200) {
            store.setSetting(storeNs, payload.key.trim(), sanitizeSettingValue(payload.key.trim(), payload.value));
          } else if (payload.settings && typeof payload.settings === 'object' && !Array.isArray(payload.settings)) {
            for (const [k, v] of Object.entries(payload.settings as Record<string, unknown>)) {
              if (!k.trim() || k.length > 200) return reply(400);
              store.setSetting(storeNs, k.trim(), sanitizeSettingValue(k.trim(), v));
            }
          } else {
            return reply(400);
          }
          return reply(200, {
            settings: store.getAllSettings(storeNs),
            secretKeys: store.listSecretKeys(storeNs),
          });
        }
      }
      if (url.pathname === '/api/settings/secret') {
        if (req.method === 'PUT') {
          const contentType = req.headers['content-type'] ?? '';
          if (!/^application\/json(?:\s*;|$)/i.test(contentType)) return reply(415);
          let length = 0;
          const chunks = [];
          for await (const chunk of req) {
            length += chunk.length;
            if (length > 16 * 1024) return reply(413);
            chunks.push(chunk);
          }
          let body: unknown;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reply(400); }
          if (!body || typeof body !== 'object') return reply(400);
          const { key, value } = body as { key?: unknown; value?: unknown };
          if (typeof key !== 'string' || !key.trim() || key.length > 200 || typeof value !== 'string' || value.length > 8192) {
            return reply(400);
          }
          store.setSecret(storeNs, key.trim(), value);
          return reply(200, { ok: true, secretKeys: store.listSecretKeys(storeNs) });
        }
        if (req.method === 'DELETE') {
          let key = url.searchParams.get('key')?.trim() ?? '';
          if (!key) {
            let length = 0;
            const chunks = [];
            for await (const chunk of req) {
              length += chunk.length;
              if (length > 4 * 1024) return reply(413);
              chunks.push(chunk);
            }
            if (chunks.length > 0) {
              try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { key?: unknown };
                if (typeof parsed.key === 'string') key = parsed.key.trim();
              } catch { return reply(400); }
            }
          }
          if (!key || key.length > 200) return reply(400);
          store.deleteSecret(storeNs, key);
          return reply(200, { ok: true, secretKeys: store.listSecretKeys(storeNs) });
        }
      }
      if (url.pathname === '/api/repository') {
        const id = url.searchParams.get('id');
        if (!id || id.length > 1024 || url.searchParams.size !== 1) return reply(400);
        const data = await queries.repositoryDetails?.(id);
        return data ? reply(200, data) : reply(404);
      }
      if (url.pathname === '/api/repository/asset') {
        const id = url.searchParams.get('id');
        const assetPath = url.searchParams.get('path');
        if (!id || id.length > 1024 || !assetPath || assetPath.length > 512 || url.searchParams.size !== 2) return reply(400);
        const asset = await queries.repositoryAsset?.(id, assetPath);
        if (!asset) return reply(404);
        res.writeHead(200, { 'Content-Type': asset.contentType, 'Cache-Control': 'private, max-age=300' });
        return res.end(asset.content);
      }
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
