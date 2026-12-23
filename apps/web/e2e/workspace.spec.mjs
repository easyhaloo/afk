import { readFile, rm } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { startConsole } from '../dist/server/http.js';
import { redact } from '../dist/server/redact.js';

test.use({ colorScheme: 'light', reducedMotion: 'reduce', launchOptions: { executablePath: process.env.CHROMIUM_PATH } });

const project = { id: 'github:acme/web', name: 'acme/web', platform: 'github' };
const taskId = `${project.id}#204`;
const runId = 'qa-204-1796224537527-runtime';
const output = '构建完成\nchecks passed';
const report = 'token=synthetic-value\nchecks passed';
const retained = {
  available: false, reason: '所选运行已结束。', agent: 'codex', branch: 'feat/web-console',
  output, outputMeta: { bytes: Buffer.byteLength(output), lines: 2 }, eventCount: 4,
  steps: [
    { id: 'implement', label: '代码实现', status: 'succeeded', durationMs: 125000 },
    { id: 'verify', label: '质量验证', status: 'succeeded', durationMs: 9000 },
  ],
  artifacts: [
    { name: 'output.log', kind: 'log', sizeBytes: Buffer.byteLength(output), downloadable: true },
    { name: 'report.txt', kind: 'file', sizeBytes: Buffer.byteLength(report), downloadable: true },
  ],
};

function fixtures(status) {
  const startedAt = '2026-12-03T13:00:00Z';
  const completedAt = status === 'running' ? undefined : '2026-12-03T13:02:14Z';
  // The console numbers attempts chronologically per task, not by run ID.
  const earlier = Array.from({ length: 27 }, (_, i) => ({
    id: `earlier-${i}`, taskId, status: 'completed', startedAt: new Date(Date.UTC(2026, 10, i + 1)).toISOString(),
  }));
  return {
    conversation: { current: () => ({ revision: 0, history: [], items: [], projects: [], references: [], agent: 'codex' }) },
    snapshot: async () => ({
      projects: [project], updatedAt: completedAt ?? startedAt,
      tasks: [{ id: taskId, title: 'Workspace E2E', projectId: project.id, issueNumber: 204, state: status, dependsOn: [] }],
      runs: [...earlier, { id: runId, taskId, status, startedAt, completedAt, agent: 'codex', branch: 'feat/web-console' }],
    }),
    taskDetails: async () => ({ description: '', eligible: true, executionMode: status === 'running' ? 'afk' : 'hitl' }),
    content: async () => ({ lines: [], cursor: 0, more: false }),
    workspace: async (task, run) => {
      if (task !== taskId || run !== runId) return;
      if (status === 'completed') return retained;
      return { available: status === 'running', output: status, steps: retained.steps };
    },
    workspaceArtifact: async (task, run, name) => {
      if (task !== taskId || run !== runId || status !== 'completed') return;
      const text = name === 'report.txt' ? report : name === 'output.log' ? output : undefined;
      if (text) return { name, content: redact(text), sizeBytes: Buffer.byteLength(text) };
    },
  };
}

async function checkLayout(page) {
  const panels = page.locator('html, .afk-task-detail-main, .afk-workspace-shell, .afk-workspace-rail, ' +
    '.afk-workspace-window, .afk-workspace-chrome, .afk-workspace-card, .afk-output-heading');
  const overflow = await panels.evaluateAll(elements => elements
    .filter(el => el.scrollWidth > el.clientWidth || el.getBoundingClientRect().right > innerWidth)
    .map(el => el.className || el.tagName));
  expect(overflow).toEqual([]);
}

async function checkSnapshot(page, narrow) {
  const [workspace] = await Promise.all([
    page.waitForResponse('**/api/workspace?*'),
    page.getByRole('button', { name: '查看保留输出' }).click(),
  ]);
  expect(workspace.request().method()).toBe('GET');
  expect(workspace.status()).toBe(200);
  const sidebar = page.getByRole('complementary', { name: '执行轨迹与产物' });
  await expect(sidebar.getByText('执行轨迹')).toBeVisible();
  await expect(sidebar.getByText('关联产物')).toBeVisible();
  for (const [label, detail] of [['代码实现', '2m 5s'], ['质量验证', '9s'], ['output.log', '26 B'], ['report.txt', '35 B']]) {
    await expect(sidebar.getByRole('listitem').filter({ hasText: label }).getByText(detail, { exact: true })).toBeVisible();
  }
  await expect(page.getByText('4 条事件', { exact: true })).toBeVisible();
  const rail = await sidebar.boundingBox();
  const terminal = await page.locator('.afk-workspace-window').boundingBox();
  if (narrow) expect(rail.y + rail.height).toBeLessThanOrEqual(terminal.y);
  else expect(rail.x + rail.width).toBeLessThanOrEqual(terminal.x);
  await expect(page.locator('.afk-output-heading').getByText('26 B · 2 行')).toBeVisible();
  await expect(page.locator('.afk-terminal')).toHaveText(output);
  await checkLayout(page);
  await page.locator('.afk-workspace-shell').screenshot({ path: test.info().outputPath('snapshot.png') });
  await page.getByRole('button', { name: '收起执行轨迹' }).click();
  await expect(sidebar).toBeHidden();
  await page.getByRole('button', { name: '展开执行轨迹' }).click();
  await expect(sidebar).toBeVisible();

  await sidebar.getByRole('button', { name: /代码实现/ }).click();
  await expect(page.getByLabel('回放步骤进度')).toHaveValue('0');
  await expect(page.locator('.afk-output-tools')).toContainText('步骤 1 · 代码实现');
  await page.getByRole('button', { name: '下一步' }).click();
  await expect(sidebar.getByRole('button', { name: /质量验证/ })).toHaveAttribute('aria-current', 'step');

  const [response, download] = await Promise.all([
    page.waitForResponse('**/api/workspace/artifact?*'),
    page.waitForEvent('download'),
    sidebar.getByRole('button', { name: '下载 report.txt' }).click(),
  ]);
  expect(response.request().method()).toBe('GET');
  expect(response.status()).toBe(200);
  expect(response.headers()['content-disposition']).toBe('attachment; filename="report.txt"');
  expect(download.suggestedFilename()).toBe('report.txt');
  const expected = 'token=[redacted]\nchecks passed';
  // Chromium may expose an empty response body to DevTools for blob downloads.
  expect(await readFile(await download.path(), 'utf8')).toBe(expected);
}

for (const [status, title, badge, heading, description, action] of [
  ['completed', '只读快照', '已完成 · 只读', '输出默认已隐藏', '本次运行已结束', '查看保留输出'],
  ['running', '实时现场', '运行中 · 实时', '接入实时终端', '断开连接不会停止 Agent', '只读接入'],
  ['failed', '失败现场', '异常退出 · 只读', '查看失败现场', '本次运行已异常结束', '查看失败输出'],
]) {
  for (const width of status === 'completed' ? [1520, 600] : [1520]) {
    test(`${status} workspace · ${width}px`, async ({ page }, info) => {
      const sessionFile = info.outputPath('session.json');
      const { server, url } = await startConsole(fixtures(status), 0, { sessionFile });
      const errors = [];
      const requests = [];
      page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', req => { if (new URL(req.url()).pathname.startsWith('/api/workspace')) requests.push(req.url()); });
      try {
        await page.setViewportSize({ width, height: 1050 });
        await page.goto(url);
        await page.getByRole('button', { name: '任务列表', exact: true }).click();
        await page.getByRole('button', { name: '打开任务 Workspace E2E' }).click();
        const header = page.locator('.afk-task-detail-heading');
        await expect(header.locator('.afk-status')).toBeVisible();
        await expect(header.getByText(status === 'running' ? '自动执行' : '人工参与')).toBeVisible();
        await expect(page.locator('.afk-task-detail-content')).not.toContainText('运行记录');
        const controls = page.locator('.afk-task-detail-controls');
        const split = controls.getByRole('button', { name: '工作区分屏' });
        if (width >= 1024) await expect(split).toHaveAttribute('aria-pressed', 'true');
        else await expect(controls.locator('.afk-split-toggle')).toBeHidden();
        await page.getByRole('navigation', { name: '任务详情' }).getByRole('button', { name: '工作区' }).click();

        const chrome = page.locator('.afk-workspace-chrome');
        await expect(chrome.getByText(`终端 · ${title}`)).toBeVisible();
        await expect(chrome.getByRole('status')).toHaveText(badge);
        await expect(chrome.locator('.afk-workspace-run-meta')).toHaveCount(0);
        await expect(controls.getByRole('button', { name: '复制运行 ID' })).toBeVisible();
        const backdrop = page.locator('.afk-workspace-backdrop');
        await expect(backdrop).toBeVisible();
        await expect(backdrop).toHaveAttribute('aria-hidden', 'true');
        await expect(backdrop).toHaveCSS('filter', /blur\([1-9]/);
        const card = page.locator('.afk-workspace-card');
        await expect(card).toHaveCSS('backdrop-filter', /blur\([1-9]/);
        await expect(card.getByRole('heading', { name: heading })).toBeVisible();
        await expect(card).toContainText(description);
        if (status !== 'running') await expect(card).not.toContainText('断开连接不会停止 Agent');
        await expect(card.getByRole('button', { name: action })).toBeVisible();
        await expect(card.getByText('feat/web-console')).toBeVisible();
        await expect(card.getByText('codex')).toBeVisible();
        if (status !== 'running') await expect(card.getByText('耗时 2m 14s')).toBeVisible();
        await expect(page.locator('.afk-workspace-window')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
        await checkLayout(page);
        if (width <= 720) {
          await page.getByRole('button', { name: '切换深浅外观' }).click();
          await expect(page.locator('.afk-console')).toHaveAttribute('data-theme', 'dark');
          await expect(page.locator('.afk-workspace-window')).toHaveCSS('background-color', 'rgb(39, 39, 38)');
          await checkLayout(page);
        }
        await page.screenshot({ path: info.outputPath('gate.png'), animations: 'disabled' });
        await expect(page.locator('.afk-terminal')).toHaveCount(0);
        expect(requests).toEqual([]);
        if (status === 'running') {
          await card.getByRole('button', { name: action }).click();
          await page.getByRole('button', { name: '上一步' }).click();
          await expect(chrome.getByRole('status')).toHaveText('历史回放');
          await expect(page.getByText('自动刷新中')).toHaveCount(0);
          await page.getByRole('button', { name: '跳回实时' }).click();
          await expect(page.getByText('自动刷新中')).toBeVisible();
        }
        if (status === 'completed') await checkSnapshot(page, width <= 720);
        if (status === 'completed' && width >= 1024) {
          await page.getByRole('navigation', { name: '任务详情' }).getByRole('button', { name: '概览' }).click();
          const dock = page.getByLabel('工作区侧栏');
          await expect(dock.locator('.afk-terminal')).toHaveText(output);
          await checkLayout(page);
          await dock.getByRole('button', { name: '全屏查看' }).click();
          await expect(dock.getByLabel('工作区面板')).toHaveCSS('position', 'fixed');
          await checkLayout(page);
          await page.keyboard.press('Escape');
          await expect(dock.getByRole('button', { name: '全屏查看' })).toBeVisible();
          await dock.getByRole('button', { name: '断开查看' }).click();
          await expect(card).toBeVisible();
          await split.click();
          await expect(dock).toHaveCount(0);
          await split.click();
          await expect(card).toBeVisible();
          await expect(dock.getByRole('button', { name: '全屏查看' })).toBeVisible();
        }
      } finally {
        await new Promise(resolve => server.close(resolve));
        await rm(sessionFile, { force: true });
      }
      expect(errors).toEqual([]);
    });
  }
}

test('dependency graph fills the task pane, zooms and toggles fullscreen', async ({ page }, info) => {
  const queries = fixtures('running');
  const snapshot = await queries.snapshot();
  const [task] = snapshot.tasks;
  for (let i = 1; i <= 8; i++) {
    const id = `${project.id}#${i}`;
    snapshot.tasks.push({ ...task, id, issueNumber: i, title: `前置任务 ${i}`, dependsOn: [] });
    task.dependsOn.push(id);
  }
  const sessionFile = info.outputPath('session.json');
  const { server, url } = await startConsole({ ...queries, snapshot: async () => snapshot }, 0, { sessionFile });
  try {
    await page.setViewportSize({ width: 1520, height: 1000 });
    await page.goto(url);
    await page.getByRole('button', { name: '任务列表', exact: true }).click();
    await page.getByRole('button', { name: '打开任务 Workspace E2E' }).click();
    await page.getByRole('button', { name: /^依赖图/ }).click();
    const graph = page.getByRole('region', { name: '任务依赖图' });
    const canvas = graph.getByRole('region', { name: '依赖关系画布' });
    const current = graph.locator('[data-current]');
    const button = name => graph.getByRole('button', { name, exact: true });
    const bottomGap = () => canvas.evaluate(el => innerHeight - el.getBoundingClientRect().bottom);
    expect(await bottomGap()).toBeCloseTo(16, 0);
    await page.getByRole('button', { name: '工作区分屏' }).click();
    expect(await bottomGap()).toBeCloseTo(16, 0);
    const original = await current.boundingBox();
    await button('放大').click();
    expect((await current.boundingBox()).width).toBeGreaterThan(original.width);
    await button('全屏').click();
    await expect(graph).toHaveCSS('height', '1000px');
    await button('退出全屏').click();
    await expect(button('全屏')).toBeVisible();
    await button('缩小').click();
    expect((await current.boundingBox()).width).toBeCloseTo(original.width);
    await button('缩小').click();
    await graph.getByRole('button', { name: /重置缩放/ }).click();
    expect((await current.boundingBox()).width).toBeCloseTo(original.width);
    await page.setViewportSize({ width: 390, height: 844 });
    await button('定位当前').click();
    await expect(current).toBeInViewport();
    await checkLayout(page);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(sessionFile, { force: true });
  }
});
