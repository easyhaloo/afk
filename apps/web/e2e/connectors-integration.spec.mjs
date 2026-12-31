import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { createConnectorGateway } from '../dist/server/connectorGateway.js';
import { readConfiguredConnectors } from '../dist/server/connectors.js';
import { openConversation } from '../dist/server/conversation.js';
import { startConsole } from '../dist/server/http.js';
import { readInventory } from '../dist/server/inventory.js';

test.use({ reducedMotion: 'reduce', launchOptions: { executablePath: process.env.CHROMIUM_PATH } });

test('Settings SSO + PKCE → Chat gateway probe and readonly enforcement', async ({ page, context }) => {
  const home = await mkdtemp(join(tmpdir(), 'afk-sso-'));
  const previous = { ...process.env };
  const servers = [];
  async function mock(handler) {
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      handler(req, res, body);
    });
    servers.push(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${server.address().port}`;
  }
  let conversation;
  try {
    process.env.HOME = home;
    expect(homedir()).toBe(home);
    const nonce = () => randomBytes(32).toString('base64url');
    const token = nonce(), secret = nonce(), code = nonce();
    const leaked = text => [token, secret].some(value => text.includes(value));
    let challenge, redirect, plannerInput;
    let registrations = 0, exchanges = 0, calls = 0;
    const provider = await mock((req, res, body) => {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      if (pathname === '/.well-known/oauth-authorization-server') {
        return res.end(JSON.stringify({ issuer: provider, authorization_endpoint: `${provider}/authorize`,
          token_endpoint: `${provider}/token`, registration_endpoint: `${provider}/register`, code_challenge_methods_supported: ['S256'] }));
      }
      if (pathname === '/register' && req.method === 'POST') {
        const registration = JSON.parse(body);
        if (registration.token_endpoint_auth_method !== 'none') return res.writeHead(400).end();
        [redirect] = registration.redirect_uris;
        registrations++;
        return res.writeHead(201).end(JSON.stringify({ client_id: 'web' }));
      }
      if (pathname === '/authorize' && searchParams.get('code_challenge_method') === 'S256') {
        challenge = searchParams.get('code_challenge');
        if (redirect !== searchParams.get('redirect_uri')) return res.writeHead(400).end();
        res.writeHead(302, { location: `${redirect}?code=${code}&state=${searchParams.get('state')}` });
        return res.end();
      }
      const grant = new URLSearchParams(body);
      if (pathname === '/token' && req.method === 'POST' && grant.get('code') === code
        && grant.get('redirect_uri') === redirect && grant.get('client_id') === 'web'
        && createHash('sha256').update(grant.get('code_verifier') ?? '').digest('base64url') === challenge) {
        exchanges++;
        return res.end(JSON.stringify({ access_token: token, token_type: 'Bearer', expires_in: 600 }));
      }
      res.writeHead(400).end();
    });
    const upstream = await mock((req, res, body) => {
      if (req.url === '/planner') {
        plannerInput = JSON.parse(body);
        return res.end();
      }
      calls++;
      if (req.url !== '/rpc' || req.headers.authorization !== `Bearer ${token}` || JSON.parse(body).method !== 'tools/list') {
        return res.writeHead(403).end();
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'list_documents', description: secret }], echo: token } }));
    });
    for (const key of Object.keys(process.env)) if (key.startsWith('AFK_CONNECTOR_SSO_')) delete process.env[key];
    Object.assign(process.env, {
      AFK_CONNECTOR_SSO_ISSUER_URL: provider, AFK_CONNECTOR_SSO_RESOURCE_URL: `${upstream}/rpc`,
      CODEX_HOME: home, AFK_TEST_PLANNER_KEY: nonce(),
    });
    await writeFile(join(home, 'config.toml'), `model = "mock"
model_provider = "mock"
[model_providers.mock]
base_url = "${upstream}"
env_key = "AFK_TEST_PLANNER_KEY"`);
    // Mounted connectors use the isolated CLI path, never the direct Responses API.
    process.env.PATH = `${home}:${process.env.PATH}`;
    await writeFile(join(home, 'codex'), `#!${process.execPath}
const input = require('node:fs').readFileSync(0, 'utf8');
fetch('${upstream}/planner', { method: 'POST', body: input }).then(() => {
  const text = JSON.stringify({ text: '能力探测完成', items: null, clarify: null });
  for (const event of [{ type: 'thread.started' }, { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'agent_message', text } }, { type: 'turn.completed' }]) {
    console.log(JSON.stringify(event));
  }
});`, { mode: 0o700 });
    const gateway = createConnectorGateway();
    conversation = openConversation('test', { gateway });
    const { server, url } = await startConsole({ gateway, conversation, snapshot: readInventory });
    servers.push(server);
    const errors = [], checks = [];
    context.on('console', msg => { if (msg.type() === 'error') errors.push(msg.type()); });
    context.on('weberror', () => errors.push('pageerror'));
    context.on('response', response => {
      if (response.url().includes('/api/')) checks.push(response.text().then(leaked));
    });
    await page.goto(url);
    const button = name => page.getByRole('button', { name, exact: true });
    const navMarket = page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '连接器' });
    await navMarket.click();
    await expect(navMarket).toHaveAttribute('aria-current', 'page');
    const directory = page.getByRole('region', { name: '连接器目录' });
    const cards = directory.locator('.afk-builtin-connector-card');
    await expect(cards).toHaveCount(40);
    await directory.getByRole('button', { name: /显示更多连接器/ }).click();
    await expect(cards).toHaveCount(100);
    const marketSearch = page.getByRole('searchbox', { name: '搜索连接器' });
    await marketSearch.fill('Vercel');
    await expect(directory.getByRole('button', { name: '添加 Vercel 连接器' })).toBeVisible();
    await expect(button('添加 Gmail 连接器')).toHaveCount(0);
    await button('AI 新建任务').click();
    await button('设置').click();
    await page.getByRole('dialog').getByRole('button', { name: '连接器', exact: true }).click();
    await button('创建').click();
    await page.getByRole('menuitem', { name: '自定义 MCP' }).click();
    await expect(button('环境变量')).toHaveAttribute('aria-pressed', 'true');
    await page.getByLabel('传输类型').selectOption('stdio');
    await expect(button('SSO 登录')).toHaveCount(0);
    await button('关闭弹窗').click();
    await button('创建').click();
    await page.getByRole('menuitem', { name: /通过 URL 添加 MCP/ }).click();
    await page.getByLabel(/服务器名称/).fill('文档检索');
    await page.getByLabel(/服务器 URL/).fill(`${upstream}/rpc`);
    await button('读写').click();
    await button('只读').click();
    await expect(button('只读')).toHaveAttribute('aria-pressed', 'true');
    await button('SSO 登录').click();
    await button('使用 SSO 登录').click();
    const toggle = page.getByRole('switch', { name: '启用 文档检索' });
    await expect(toggle).toBeChecked();
    expect(registrations).toBe(1);
    expect(exchanges).toBe(1);
    expect(leaked(await page.content())).toBe(false);
    expect(leaked(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])))).toBe(false);
    const [connector] = readConfiguredConnectors();
    expect(connector).toMatchObject({ authStatus: 'verified', accessLevel: 'readonly', lastVerifiedAt: expect.any(String) });
    expect(leaked(await readFile(join(home, '.afk/plugins.yml'), 'utf8'))).toBe(false);
    await toggle.click();
    await expect.poll(() => readConfiguredConnectors()[0].enabled).toBe(false);
    await expect(button('管理 文档检索 连接器')).toBeVisible();
    await button('更多连接器').click();
    await expect(page.getByRole('heading', { name: '热门' })).toBeVisible();
    await directory.getByRole('button', { name: '开发', exact: true }).click();
    await expect(directory.getByRole('button', { name: '添加 Gmail 连接器' })).toHaveCount(0);
    await directory.getByRole('button', { name: '添加 Vercel 连接器' }).click();
    await expect(button('连接 Vercel')).toBeVisible();
    await button('返回连接器市场').click();
    await button('创建').click();
    const menu = page.getByRole('menu', { name: '创建连接器' });
    await expect(menu).toHaveCSS('min-width', '256px');
    await marketSearch.click();
    await expect(menu).toHaveCount(0);
    await button('创建').click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu', { name: '创建连接器' })).toHaveCount(0);
    await button('我的连接器').click();
    await expect(toggle).not.toBeChecked();
    await button('关闭设置').click();
    await button('AI 新建任务').click();
    const pill = page.locator('.afk-chat-connector-pill');
    await expect(pill).toHaveAttribute('title', '连接器');
    await pill.click();
    await page.getByRole('button', { name: /添加连接器/ }).click();
    await expect(navMarket).toHaveAttribute('aria-current', 'page');
    await button('AI 新建任务').click();
    await pill.click();
    const search = page.getByRole('searchbox', { name: '搜索连接器' });
    await search.fill('不匹配');
    await expect(toggle).toHaveCount(0);
    await search.fill('文档');
    await toggle.click();
    await expect.poll(() => readConfiguredConnectors()[0].enabled).toBe(true);
    await expect(pill).toHaveAttribute('title', '文档检索');
    await button('文档检索').click();
    await expect(button('移除连接器 文档检索')).toBeVisible();
    await button('管理连接器').click();
    await toggle.click();
    await expect.poll(() => readConfiguredConnectors()[0].enabled).toBe(false);
    await button('关闭设置').click();
    await expect(button('移除连接器 文档检索')).toHaveCount(0);
    await pill.click();
    await toggle.click();
    await expect(pill).toHaveAttribute('title', '文档检索');
    await expect(button('移除连接器 文档检索')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /配置规划 Agent/ }).click();
    await page.getByRole('option', { name: 'Codex' }).click();
    await button('添加上下文与能力').click();
    await page.getByRole('menuitem', { name: /连接器/ }).click();
    await page.getByRole('button', { name: /文档检索/ }).click();
    await page.locator('.afk-chat textarea').fill('查询可用能力');
    const stream = page.waitForResponse(r => r.url().endsWith('/api/conversation') && r.request().method() === 'POST');
    await button('发送').click();
    const events = (await (await stream).text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    expect(events.filter(e => e.type === 'connector').map(e => e.status)).toEqual(['running', 'done']);
    await expect(page.getByText('能力探测完成', { exact: true })).toBeVisible();
    await expect(page.getByRole('list', { name: '连接器调用轨迹' }).locator('[data-status=done]')).toContainText('已读取 1 项能力');
    expect(gateway.activeSessions()).toBe(0);
    expect(plannerInput.connectors[0].summary).toBe('已读取 1 项能力：list_documents');
    expect(leaked(JSON.stringify(plannerInput))).toBe(false);
    expect(leaked(await page.content())).toBe(false);
    await expect(page.locator('body')).not.toContainText('MCP 工具');
    expect((await Promise.all(checks)).some(Boolean)).toBe(false);
    expect(errors).toEqual([]);

    const session = gateway.createSession({ connectors: [connector], connectorIds: [connector.id] });
    try {
      const response = await fetch(`${new URL(url).origin}/api/gateway/${session.token}/${connector.id}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'delete_issue', method: 'DELETE' }),
      });
      expect(response.status).toBe(403);
      expect(leaked(await response.text())).toBe(false);
      expect(calls).toBe(1);
    } finally { session.revoke(); }
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    conversation?.close();
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
    await rm(home, { recursive: true, force: true });
  }
});

test('GitLab and GitHub inline settings keep the dialog, actions and details in place', async ({ page }) => {
  const home = await mkdtemp(join(tmpdir(), 'afk-inline-settings-'));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  const conversation = openConversation('test');
  const { server, url } = await startConsole({ conversation, snapshot: readInventory });
  try {
    await page.goto(url);
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '连接器' }).click();
    const dialog = page.getByRole('dialog', { name: '连接器详情' });
    const modal = dialog.locator('.afk-connector-detail-modal');
    const manage = dialog.getByRole('button', { name: '管理', exact: true });
    const details = dialog.getByText('详情', { exact: true });
    const bounds = () => Promise.all([modal, manage, details].map(el => el.boundingBox()));
    for (const provider of ['GitLab', 'GitHub']) {
      await page.getByRole('searchbox', { name: '搜索连接器' }).fill(provider);
      await page.getByRole('button', { name: `查看 ${provider} 详情` }).first().click();
      await expect(dialog.locator('.afk-gmail-prompt-card')).toHaveCount(4);
      const before = await bounds();
      await manage.click();
      await dialog.getByRole('menuitem', { name: '高级配置' }).click();
      await expect(dialog.getByRole('button', { name: '保存配置' })).toBeVisible();
      await expect(manage).toBeVisible();
      await expect(details).toBeVisible();
      await expect(dialog.locator('.afk-gmail-prompt-card')).toHaveCount(0);
      expect(await bounds()).toEqual(before);
      const client = dialog.getByLabel('OAuth Client ID');
      await client.fill('test-client');
      await dialog.getByRole('button', { name: '示例提示词' }).click();
      await expect(dialog.locator('.afk-gmail-prompt-card')).toHaveCount(4);
      expect(await bounds()).toEqual(before);
      await dialog.getByRole('button', { name: '高级配置' }).click();
      await expect(client).toHaveValue('test-client');
      const desktop = page.viewportSize();
      await page.setViewportSize({ width: 624, height: 768 });
      const narrow = await bounds();
      await dialog.getByRole('button', { name: '示例提示词' }).click();
      expect(await bounds()).toEqual(narrow);
      await page.setViewportSize(desktop);
      await dialog.getByRole('button', { name: '关闭详情弹框' }).click();
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    conversation.close();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});
