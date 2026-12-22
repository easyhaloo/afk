// With pnpm web running: node tests/e2e/web-chat.mjs http://127.0.0.1:<port>
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer';

const browser = await puppeteer.launch({ headless: 'new', pipe: true });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 1000 });
  page.setDefaultTimeout(5000);
  const conversation = { revision: 1, agent: 'codex', projects: [], references: [], items: [], history: [] };
  const snapshot = { projects: [{ id: 'github:test/web', name: 'web', platform: 'github' }], tasks: [], runs: [], updatedAt: '' };
  const json = (data, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(data) });
  await page.setRequestInterception(true);
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (!path.startsWith('/api/')) return request.continue();
    if (path === '/api/session') return request.respond(json({ session: 'test', csrf: 'test' }));
    if (path === '/api/snapshot') return request.respond(json(snapshot));
    if (path !== '/api/conversation') return request.abort();
    if (request.method() === 'GET') return request.respond(json(conversation));
    // Hold sends until the assertions below have observed the pending UI.
  });
  await page.goto(process.argv[2]);
  const input = '.afk-chat-composer textarea';
  const draft = () => page.$eval(input, field => field.value);
  const plus = 'button[aria-label="添加上下文与能力"]';
  const menu = '.afk-chat-popover-wrap';
  await page.waitForSelector(input);
  await page.click(plus);
  await page.click('.afk-chat-menu-item');
  await page.click('[aria-label="搜索仓库范围"]');
  assert.ok(await page.$(menu));
  await page.click(input);
  assert.equal(await page.$(menu), null);
  await page.click('button[aria-label="连接器与 MCP"]');
  await page.waitForSelector('.afk-chat-submenu-panel');
  await page.keyboard.press('Escape');
  assert.equal(await page.$(menu), null);
  await page.click(plus);
  await page.mouse.click(1200, 50);
  assert.equal(await page.$(menu), null);

  await page.type(input, '  test draft  ');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('afk:workflow-use-template', {
    detail: { name: 'Test', version: 1, projectId: 'github:test/web', steps: [] },
  })));
  await page.waitForFunction(() => document.querySelector('.afk-chat-composer textarea').value.includes('Test'));
  const original = await draft();
  const send = async action => {
    const sent = page.waitForRequest(r => r.url().endsWith('/api/conversation') && r.method() === 'POST');
    await action();
    await page.waitForSelector('.afk-chat-send[data-state="running"]');
    assert.equal(await draft(), '');
    assert.ok(await page.$('.afk-chat-entry[data-role="user"]'));
    return sent;
  };
  await send(() => page.keyboard.press('Enter'));
  await page.click('.afk-chat-send');
  assert.equal(await draft(), original);
  const failed = await send(() => page.click('.afk-chat-send'));
  await failed.respond(json({ message: 'retry', retryable: true }, 400));
  await page.waitForSelector('.afk-chat-feedback button');
  assert.equal(await draft(), original);
  const retry = await send(() => page.click('.afk-chat-feedback button'));
  await retry.respond(json({ ...conversation, revision: 2, history: [{ role: 'user', text: original.trim() }] }));
  await page.waitForSelector('.afk-chat-send[data-state="disabled"]');
  assert.equal(await draft(), '');
} finally {
  await browser.close();
}
