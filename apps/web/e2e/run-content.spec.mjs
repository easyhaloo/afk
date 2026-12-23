import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { JsonlEventStore } from '@afk/runtime/infrastructure/observability/jsonl-event-store';
import { SqliteInventoryStore } from '@afk/runtime/storage';
import { expect, test as base } from '@playwright/test';
import { readContent } from '../dist/server/content.js';
import { startConsole } from '../dist/server/http.js';
import { readInventory, taskDetails } from '../dist/server/inventory.js';

const namespace = 'a'.repeat(64);
const id = 'github:acme/web#204';
const taskId = `${namespace}:${id}`;
const runId = 'qa-204-1796224537527-runtime';
const startedAt = '2026-12-03T13:00:00.000Z';
const logLine = `${startedAt}  qa.passed`;

async function seedInventory(home) {
  const project = { platform: 'github', projectKey: 'acme/web', name: 'acme/web' };
  const runs = Array.from({ length: 27 }, (_, i) => ({
    id: `earlier-${i}`, status: 'completed', startedAt: new Date(Date.UTC(2026, 10, i + 1)).toISOString(),
  }));
  runs.push({ id: runId, status: 'running', startedAt });
  const store = new SqliteInventoryStore({ root: join(home, '.afk', 'storage'), namespaceKey: namespace });
  try {
    const attempt = await store.begin({ platform: 'github', host: 'github.com', kind: 'catalog' });
    await store.publish(attempt, {
      projects: [project], diagnostics: [], complete: true,
      items: [{ id, project, issueNumber: 204, title: 'Run E2E', providerRef: id, managed: true,
        executionEligible: true, branchName: 'feat/run', state: 'running', executionMode: 'afk', dependsOn: [], tags: [], runs }],
    });
  } finally {
    store.close();
  }
}

const test = base.extend({
  run: async ({ page }, use, info) => {
    const home = info.outputPath('home');
    const root = join(home, 'events');
    const env = { HOME: home, AFK_EVENT_STORE_DIR: root, AFK_INVENTORY_NAMESPACE: namespace };
    const previous = Object.keys(env).map(key => [key, process.env[key]]);
    const errors = [];
    let expected404;
    page.on('console', msg => {
      if (msg.type() === 'error') errors.push({ url: msg.location().url, text: msg.text() });
    });
    page.on('pageerror', error => errors.push(error.message));
    const queries = {
      conversation: { current: () => ({ revision: 0, history: [], items: [], projects: [], references: [], agent: 'codex' }) },
      snapshot: readInventory, taskDetails, content: readContent, workspace: async () => undefined,
    };
    const { server, url } = await startConsole(queries, 0, { sessionFile: join(home, 'session.json') });
    try {
      Object.assign(process.env, env);
      await seedInventory(home);
      await page.goto(url);
      await page.getByRole('button', { name: '任务列表', exact: true }).click();
      await page.getByRole('button', { name: '打开任务 Run E2E' }).click();
      const nav = page.getByRole('navigation', { name: '任务详情' });
      await use({
        view: page.locator('.afk-run-view[data-tab]'),
        open: (name = '运行日志') => nav.getByRole('button', { name }).click(),
        async missingLogs(action) {
          queries.content = async () => undefined;
          const [response] = await Promise.all([page.waitForResponse('**/api/logs?*'), action?.()]);
          queries.content = readContent;
          expect(response.status()).toBe(404);
          // Chromium reports a real 404 as a console error. Allow only this response's diagnostic.
          expected404 = { url: response.url(), text: 'Failed to load resource: the server responded with a status of 404 (Not Found)' };
          return response;
        },
        async seedLog(workItemId = taskId) {
          await new JsonlEventStore({ root }).append([{
            id: 'evt-1', schemaVersion: 1, type: 'qa.passed', occurredAt: startedAt, correlationId: runId,
            context: { runId, workItemId, traceId: runId, attempt: 28, profileId: 'default', actor: { kind: 'system', id: 'test' } },
            data: { kind: 'qa.passed' },
          }]);
          return join(root, `${Buffer.from(runId).toString('base64url')}.jsonl`);
        },
      });
      expect(errors).toEqual(expected404 && errors.length ? [expected404] : []);
    } finally {
      await new Promise(resolve => server.close(resolve));
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(home, { recursive: true, force: true });
    }
  },
});

test.use({ reducedMotion: 'reduce', launchOptions: { executablePath: process.env.CHROMIUM_PATH } });

test('run tabs show semantic icons in the tab bar and copy ID sits beside the global run selector', async ({ page, run }) => {
  await run.seedLog();
  for (const [label, icon, body] of [
    ['运行日志', 'scroll-text', logLine],
    ['代码差异', 'file-diff', '这次运行还没有记录可查看的提交。'],
    ['人工评审', 'git-pull-request', '验证通过'],
  ]) {
    await run.open(label);
    await expect(run.view).toContainText(body);
    const tabButton = page.getByRole('navigation', { name: '任务详情' }).getByRole('button', { name: label });
    await expect(tabButton.locator(`.lucide-${icon}`)).toBeVisible();
    await expect(run.view.locator('.afk-run-header')).toHaveCount(0);
    const copyButton = page.locator('.afk-task-detail-tools').getByRole('button', { name: '复制运行 ID' });
    await expect(copyButton).toBeVisible();
    await expect(copyButton).toHaveAttribute('title', `复制 ${runId}`);
  }
});

for (const [code, reason] of [
  ['invalid_event_history', '事件日志校验未通过，无法核验本次运行的完整记录。'],
  ['event_identity_mismatch', '事件日志归属与当前任务不一致，已拒绝展示。'],
]) {
  test(`${code} returns a reason card, not an alert`, async ({ page, run }) => {
    if (code === 'invalid_event_history') {
      const file = await run.seedLog();
      const event = JSON.parse(await readFile(file, 'utf8'));
      event.id = 'edited';
      await writeFile(file, `${JSON.stringify(event)}\n`);
    } else {
      await run.seedLog(`${namespace}:github:acme/web#205`);
    }
    const [response] = await Promise.all([page.waitForResponse('**/api/logs?*'), run.open()]);
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({ lines: [], cursor: 0, code, reason });
    const card = run.view.locator('.afk-run-reason[role=status]');
    await expect(card).toBeVisible();
    await expect(card).toHaveText(reason);
    await expect(run.view.locator('[role=alert], .afk-run-error, .afk-output')).toHaveCount(0);
  });
}

test('404 JSON message is shown and retry loads logs', async ({ run }) => {
  await run.seedLog();
  const response = await run.missingLogs(run.open);
  const body = await response.json();
  expect(body).toEqual({ message: expect.stringMatching(/\S/) });
  const error = run.view.locator('.afk-run-error[role=alert]');
  await expect(error).toBeVisible();
  await expect(error.locator('span')).toHaveText(body.message);
  await expect(error).not.toContainText('请刷新任务后重试');
  await expect(run.view.locator('.afk-run-warning')).toHaveCount(0);
  await error.getByRole('button', { name: '重试' }).click();
  await expect(run.view.locator('.afk-output')).toHaveText(logLine);
  await expect(run.view.getByRole('alert')).toHaveCount(0);
});

test('failed poll preserves logs under a compact warning and retry resets the cursor', async ({ page, run }) => {
  await run.seedLog();
  await run.open();
  const output = run.view.locator('.afk-output');
  await expect(output).toHaveText(logLine);
  const poll = await run.missingLogs();
  expect(new URL(poll.url()).searchParams.get('after')).toBe('1');
  const warning = run.view.locator('.afk-run-warning[role=alert]');
  await expect(warning).toBeVisible();
  await expect(warning).toContainText((await poll.json()).message);
  await expect(run.view.locator('.afk-run-error')).toHaveCount(0);
  await expect(output).toBeVisible();
  await expect(output).toHaveText(logLine);
  const retry = warning.getByRole('button', { name: '重试' });
  await expect(retry).toHaveClass(/afk-button-compact/);
  const [response] = await Promise.all([page.waitForResponse('**/api/logs?*'), retry.click()]);
  expect(new URL(response.url()).searchParams.get('after')).toBe('0');
  expect(response.status()).toBe(200);
  await expect(output).toHaveText(logLine);
  await expect(run.view.getByRole('alert')).toHaveCount(0);
});
