import { readJsonBody, checkCsrf } from '../httpBody.js';
import { getGoogleCalendarStatus, invokeGoogleCalendarAction, loginGoogleCalendarConnector, logoutGoogleCalendarConnector } from '../googleCalendarConnector.js';
import { getGoogleDriveStatus, invokeGoogleDriveAction, loginGoogleDriveConnector, logoutGoogleDriveConnector } from '../googleDriveConnector.js';
import { oauthProviders } from '../../builtinOAuthSpecs.js';
import * as oauth from '../builtinOAuthMcp.js';
import type { ConnectorWritePayload } from '../../model.js';
import { createConnectorConfig, deleteConnectorConfig, mergeConnectors, readConfiguredConnectors, recordConnectorVerification, updateConnectorConfig } from '../connectors.js';
import { testConnectorConnection } from '../connectorTest.js';
import { getGmailConnectorStatus, invokeGmailAction, loginGmailConnector, logoutGmailConnector, type GmailAction } from '../gmailConnector.js';
import {
  disconnectGithubMcp,
  getGithubMcpStatus,
  getGithubOAuthLoginStatus,
  pollGithubDeviceFlow,
  startGithubDeviceFlow,
  startGithubOAuthLogin,
} from '../githubMcpConnector.js';
import {
  disconnectGitlabMcp,
  getGitlabMcpStatus,
  getGitlabOAuthLoginStatus,
  normalizeGitlabMcpUrl,
  startGitlabOAuthLogin,
} from '../gitlabMcpConnector.js';
import { getNotionConnectorStatus, getNotionLoginStatus, invokeNotionAction, logoutNotionConnector, startNotionSso } from '../notionConnector.js';
import type { RouteContext } from './types.js';

function builtinAccess(body: Record<string, unknown>, plugin: string) {
  if (body.accessLevel !== 'readwrite' || typeof body.connectorId !== 'string') return 'readonly';
  const allowed = readConfiguredConnectors().some(c => c.id === body.connectorId && c.providerPluginId === plugin
    && c.enabled && c.authStatus === 'verified' && c.accessLevel === 'readwrite');
  return allowed ? 'readwrite' : 'readonly';
}

export async function handleConnectorRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, url, origin, csrf, skipAuth, queries, sso, reply } = ctx;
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
  const operation = oauthRoute?.[2];
  const oauthPost = !!provider && req.method === 'POST' && ['login/start', 'logout', 'invoke'].includes(operation!);
  const isConnectorItemPath = !isSso && !googleRoute && !isNotion && !githubMcpRoute && !gitlabMcpRoute && !provider && url.pathname.startsWith('/api/connectors/') && url.pathname !== '/api/connectors/test';

  if (url.pathname === '/api/connectors/sso/status') {
    reply(200, sso.status(url.searchParams.get('flowId') ?? ''));
    return true;
  }
  if (isSso && !isSsoStart) {
    reply(405);
    return true;
  }

  if (googleRoute) {
    const id = googleRoute[1];
    const google = id === 'google-calendar'
      ? { status: getGoogleCalendarStatus, login: loginGoogleCalendarConnector, logout: logoutGoogleCalendarConnector, invoke: invokeGoogleCalendarAction }
      : id === 'google-drive'
      ? { status: getGoogleDriveStatus, login: loginGoogleDriveConnector, logout: logoutGoogleDriveConnector, invoke: invokeGoogleDriveAction }
      : undefined;
    if (googleOperation === 'status') {
      try {
        reply(200, await (google ? google.status() : getGmailConnectorStatus()));
      } catch {
        const msg = '读取 Google 登录状态失败。';
        reply(500, { ok: false, connected: false, message: msg, error: msg });
      }
      return true;
    }
    if (!googlePost) { reply(405); return true; }
    if (!checkCsrf(req, ctx.res, csrf, skipAuth, reply)) return true;
    const parsed = await readJsonBody<Record<string, unknown>>(req, 16 * 1024, { allowEmpty: true, emptyValue: {} });
    if (!parsed.ok) { reply(parsed.status); return true; }
    const body = parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data) ? parsed.data : {};
    if (googleOperation === 'login') {
      try {
        const status = await (google ? google.login : loginGmailConnector)({
          clientFile: typeof body.clientFile === 'string' ? body.clientFile : undefined,
          accessLevel: body.accessLevel === 'readwrite' ? 'readwrite' : 'readonly',
          connectorId: typeof body.connectorId === 'string' ? body.connectorId : undefined,
          returnUrl: `${origin}/`,
        });
        reply(200, status);
      } catch (error) {
        const msg = google
          ? 'Google 登录失败，请检查 AFK_GOOGLE_CLIENT_FILE、系统钥匙串和所需授权。'
          : (error instanceof Error && error.message.trim() ? error.message : 'Google SSO 登录失败。');
        reply(400, { ok: false, connected: false, message: msg, error: msg });
      }
      return true;
    }
    if (googleOperation === 'logout') {
      try {
        if (google) {
          await google.logout(typeof body.connectorId === 'string' ? body.connectorId : undefined);
          reply(200, { connected: false });
          return true;
        }
        await logoutGmailConnector();
        if (typeof body.connectorId === 'string' && body.connectorId.trim()) {
          try { recordConnectorVerification(body.connectorId.trim(), false); } catch { /* ignore */ }
        }
        reply(200, { connected: false });
      } catch (error) {
        reply(500, { error: !google && error instanceof Error ? error.message : '退出 Google 登录失败。' });
      }
      return true;
    }
    if (googleOperation === 'invoke') {
      const action = typeof body.action === 'string' ? body.action : 'list_messages';
      if (google && typeof body.action !== 'string') { reply(400); return true; }
      const params = body.params && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params as Record<string, unknown> : {};
      const accessLevel = builtinAccess(body, `connector.${id}`);
      const result = google ? await google.invoke(action, params, accessLevel)
        : await invokeGmailAction(action as GmailAction, params, accessLevel);
      reply(result.status, result);
      return true;
    }
    reply(404);
    return true;
  }

  if (githubMcpRoute || gitlabMcpRoute) {
    if (githubMcpOp === 'status' && req.method === 'GET') {
      try { reply(200, await getGithubMcpStatus()); }
      catch (error) {
        const msg = error instanceof Error && error.message.trim() ? error.message : '读取 GitHub MCP 状态失败。';
        reply(500, { ok: false, connected: false, message: msg, error: msg });
      }
      return true;
    }
    if (githubMcpOp === 'login/status' && req.method === 'GET') {
      reply(200, getGithubOAuthLoginStatus(url.searchParams.get('flowId') ?? ''));
      return true;
    }
    if (githubMcpOp === 'device/status' && req.method === 'GET') {
      reply(200, await pollGithubDeviceFlow(url.searchParams.get('flowId') ?? ''));
      return true;
    }
    if (gitlabMcpOp === 'status' && req.method === 'GET') {
      const connectorId = url.searchParams.get('connectorId') ?? 'gitlab-mcp';
      try { reply(200, await getGitlabMcpStatus(connectorId)); }
      catch (error) {
        const msg = error instanceof Error && error.message.trim() ? error.message : '读取 GitLab MCP 状态失败。';
        reply(500, { ok: false, connected: false, message: msg, error: msg });
      }
      return true;
    }
    if (gitlabMcpOp === 'login/status' && req.method === 'GET') {
      const connectorId = url.searchParams.get('connectorId') ?? 'gitlab-mcp';
      reply(200, getGitlabOAuthLoginStatus(connectorId, url.searchParams.get('flowId') ?? ''));
      return true;
    }
    if (!githubMcpPost && !gitlabMcpPost) { reply(405); return true; }
    if (!checkCsrf(req, ctx.res, csrf, skipAuth, reply)) return true;
    const parsed = await readJsonBody<Record<string, unknown>>(req, 16 * 1024, { allowEmpty: true, emptyValue: {} });
    if (!parsed.ok) { reply(parsed.status); return true; }
    const body = parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data) ? parsed.data : {};
    if (githubMcpOp === 'login/start') {
      try {
        reply(200, await startGithubOAuthLogin({
          redirectUri: `${origin}/api/connectors/github/callback`,
          clientId: typeof body.clientId === 'string' && body.clientId.trim() ? body.clientId.trim() : undefined,
          connectorId: typeof body.connectorId === 'string' ? body.connectorId : undefined,
        }));
      } catch (error) {
        const msg = error instanceof Error && error.message.trim() ? error.message : '启动 GitHub 授权失败。';
        reply(400, { ok: false, message: msg, error: msg });
      }
      return true;
    }
    if (githubMcpOp === 'device/start') {
      try {
        reply(200, await startGithubDeviceFlow({
          clientId: typeof body.clientId === 'string' && body.clientId.trim() ? body.clientId.trim() : undefined,
          connectorId: typeof body.connectorId === 'string' ? body.connectorId : undefined,
        }));
      } catch (error) {
        reply(400, { message: error instanceof Error ? error.message : '启动 GitHub Device Flow 失败。' });
      }
      return true;
    }
    if (githubMcpOp === 'logout') {
      try {
        await disconnectGithubMcp();
        reply(200, { connected: false });
      } catch {
        reply(500, { message: '断开 GitHub MCP 失败，请检查钥匙串。' });
      }
      return true;
    }
    const connectorId = typeof body.connectorId === 'string' && body.connectorId.trim() ? body.connectorId.trim() : 'gitlab-mcp';
    if (gitlabMcpOp === 'login/start') {
      try {
        const rawTarget = typeof body.mcpUrl === 'string' && body.mcpUrl.trim()
          ? body.mcpUrl.trim()
          : typeof body.host === 'string' && body.host.trim()
            ? body.host.trim()
            : undefined;
        reply(200, await startGitlabOAuthLogin({
          connectorId,
          mcpUrl: rawTarget ? normalizeGitlabMcpUrl(rawTarget) : undefined,
          redirectUri: `${origin}/api/connectors/gitlab/callback?connectorId=${encodeURIComponent(connectorId)}`,
          clientId: typeof body.clientId === 'string' && body.clientId.trim() ? body.clientId.trim() : undefined,
        }));
      } catch (error) {
        const msg = error instanceof Error && error.message.trim() ? error.message : '启动 GitLab 授权失败。';
        reply(400, { ok: false, message: msg, error: msg });
      }
      return true;
    }
    if (gitlabMcpOp === 'logout') {
      try {
        await disconnectGitlabMcp(connectorId);
        reply(200, { connected: false });
      } catch {
        reply(500, { message: '断开 GitLab MCP 失败，请检查钥匙串。' });
      }
      return true;
    }
    reply(404);
    return true;
  }

  if (isNotion || provider) {
    if (provider && operation === 'status') {
      try { reply(200, await oauth.status(provider.id)); }
      catch {
        const msg = '无法读取系统钥匙串。';
        reply(500, { ok: false, connected: false, message: msg, error: msg });
      }
      return true;
    }
    if (provider && operation === 'login/status') {
      reply(200, oauth.getLoginStatus(provider.id, url.searchParams.get('flowId') ?? ''));
      return true;
    }
    if (url.pathname === '/api/connectors/notion/status' && req.method === 'GET') {
      try { reply(200, await getNotionConnectorStatus()); }
      catch (error) {
        const msg = error instanceof Error && error.message.trim() ? error.message : '读取 Notion 登录状态失败。';
        reply(500, { ok: false, connected: false, message: msg, error: msg });
      }
      return true;
    }
    if (url.pathname === '/api/connectors/notion/login/status' && req.method === 'GET') {
      reply(200, getNotionLoginStatus(url.searchParams.get('flowId') ?? ''));
      return true;
    }
    if (!isNotionPost && !oauthPost) { reply(405); return true; }
    if (!checkCsrf(req, ctx.res, csrf, skipAuth, reply)) return true;
    const parsed = await readJsonBody<Record<string, unknown>>(req, 16 * 1024, {
      allowEmpty: true,
      emptyValue: {},
      requireObject: Boolean(provider),
    });
    if (!parsed.ok) { reply(parsed.status); return true; }
    const body = parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data) ? parsed.data : {};
    if (provider) {
      const configured = readConfiguredConnectors().find(c => c.providerPluginId === provider.pluginId);
      if (body.connectorId !== undefined && body.connectorId !== configured?.id) {
        reply(400, { message: '连接器配置不匹配。' });
        return true;
      }
      if (operation === 'login/start') {
        const connector = configured ?? createConnectorConfig({ pluginId: provider.pluginId, name: provider.name, accessLevel: 'readonly' });
        try {
          reply(200, await oauth.startLogin(provider.id, {
            connectorId: connector.id, redirectUri: `${origin}/api/connectors/oauth/${provider.id}/callback`,
          }));
        } catch (error) {
          const msg = error instanceof Error && error.message.trim() ? error.message : '启动授权失败。';
          reply(400, { ok: false, message: msg, error: msg });
        }
        return true;
      }
      if (operation === 'logout') {
        try { await oauth.logout(provider.id, configured?.id); }
        catch { reply(500, { message: '断开连接失败，请检查钥匙串。' }); return true; }
        reply(200, { connected: false });
        return true;
      }
      if (configured?.enabled === false) { reply(403, { message: '连接器已停用。' }); return true; }
      if (body.method !== undefined && typeof body.method !== 'string') { reply(400); return true; }
      if (body.params !== undefined && (!body.params || typeof body.params !== 'object' || Array.isArray(body.params))) { reply(400); return true; }
      const method = typeof body.method === 'string' ? body.method : 'tools/list';
      const result = await oauth.invoke(provider.id, method, body.params as Record<string, unknown> | undefined, builtinAccess(body, provider.pluginId));
      reply(result.status, result);
      return true;
    }
    if (url.pathname === '/api/connectors/notion/login/start') {
      try {
        const result = await startNotionSso({
          redirectUri: `${origin}/api/connectors/notion/callback`,
          returnUrl: `${origin}/`,
          connectorId: typeof body.connectorId === 'string' ? body.connectorId : undefined,
        });
        reply(200, result);
      } catch (error) {
        const msg = error instanceof Error && error.message.trim() ? error.message : '启动 Notion SSO 失败。';
        reply(400, { ok: false, message: msg, error: msg });
      }
      return true;
    }
    if (url.pathname === '/api/connectors/notion/logout') {
      try {
        await logoutNotionConnector(typeof body.connectorId === 'string' ? body.connectorId : undefined);
        reply(200, { connected: false });
      } catch (error) {
        reply(500, { error: error instanceof Error ? error.message : '退出 Notion 登录失败。' });
      }
      return true;
    }
    if (url.pathname === '/api/connectors/notion/invoke') {
      const method = typeof body.method === 'string' ? body.method : 'tools/list';
      const params = body.params && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params as Record<string, unknown> : {};
      const accessLevel = builtinAccess(body, 'connector.notion');
      const result = await invokeNotionAction(method, params, accessLevel);
      reply(result.status, result);
      return true;
    }
    reply(404);
    return true;
  }

  if (isSsoStart || url.pathname === '/api/connectors') {
    if (req.method === 'GET') {
      const snap = await queries.snapshot();
      reply(200, { connectors: snap.connectors ?? mergeConnectors([], readConfiguredConnectors()) });
      return true;
    }
    if (!checkCsrf(req, ctx.res, csrf, skipAuth, reply)) return true;
    const parsed = await readJsonBody<ConnectorWritePayload & { connectorId?: string }>(req, 16 * 1024, { allowCharset: false });
    if (!parsed.ok) { reply(parsed.status); return true; }
    const body = parsed.data;
    if (isSsoStart) {
      if (typeof body?.connectorId !== 'string' || Object.keys(body).length !== 1) { reply(400); return true; }
      reply(200, await sso.start(body.connectorId, `${origin}/api/connectors/sso/callback`));
      return true;
    }
    const connector = createConnectorConfig(body);
    reply(201, { connector });
    return true;
  }

  if (isConnectorItemPath) {
    if (!checkCsrf(req, ctx.res, csrf, skipAuth, reply)) return true;
    const rawId = url.pathname.slice('/api/connectors/'.length);
    let connectorId = '';
    try { connectorId = decodeURIComponent(rawId); } catch { reply(400); return true; }
    if (!connectorId || connectorId.length > 128 || connectorId.includes('/')) { reply(400); return true; }
    if (req.method === 'DELETE') {
      const deleted = deleteConnectorConfig(connectorId);
      if (deleted) reply(200, { deleted: true });
      else reply(404, { message: '未找到可删除的连接器配置。' });
      return true;
    }
    const parsed = await readJsonBody<Partial<ConnectorWritePayload>>(req, 16 * 1024, { allowCharset: false });
    if (!parsed.ok) { reply(parsed.status); return true; }
    const connector = updateConnectorConfig(connectorId, parsed.data);
    reply(200, { connector });
    return true;
  }

  if (url.pathname === '/api/connectors/test') {
    if (!checkCsrf(req, ctx.res, csrf, skipAuth, reply)) return true;
    const parsed = await readJsonBody<{
      provider?: unknown;
      host?: unknown;
      credentialRef?: unknown;
      token?: unknown;
      transport?: unknown;
      url?: unknown;
      command?: unknown;
      args?: unknown;
    }>(req, 16 * 1024, { allowCharset: false });
    if (!parsed.ok) { reply(parsed.status); return true; }
    const body = parsed.data;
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
    reply(200, result);
    return true;
  }

  return false;
}
