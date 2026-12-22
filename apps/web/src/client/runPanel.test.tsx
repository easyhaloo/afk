import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Run, Task } from '../model.js';
import { formatBytes, formatStepDuration, RunPanel, workspaceCopy } from './RunPanel.js';

const task: Task = {
  id: 'github:acme/agentforge#204',
  projectId: 'github:acme/agentforge',
  issueNumber: 204,
  title: 'docs(contributing): add checks for documentation-only changes',
  state: 'completed',
  dependsOn: [],
};

const baseRun: Run = {
  id: 'qa-204-1796224537527-runtime',
  taskId: task.id,
  status: 'completed',
  startedAt: '2026-12-03T13:00:00Z',
  completedAt: '2026-12-03T13:02:14Z',
  agent: 'codex',
  branch: 'afk/backlog-204',
};

describe('workspaceCopy', () => {
  it('uses live terminal copy for running and starting attempts', () => {
    const running = workspaceCopy('running', false);
    expect(running.kind).toBe('live');
    expect(running.heading).toBe('接入实时终端');
    expect(running.description).toContain('断开连接不会停止 Agent。');
    expect(running.action).toBe('只读接入');
    expect(workspaceCopy('starting', true).action).toBe('重新接入');
  });

  it('uses read-only snapshot copy for completed attempts without misleading stop text', () => {
    const completed = workspaceCopy('completed', false);
    expect(completed.kind).toBe('snapshot');
    expect(completed.heading).toBe('输出默认已隐藏');
    expect(completed.description).not.toContain('断开连接不会停止 Agent');
    expect(completed.action).toBe('查看保留输出');
    expect(workspaceCopy('completed', true).action).toBe('重新读取');
  });

  it('uses failure copy for failed, blocked, stale and cancelled attempts', () => {
    const failed = workspaceCopy('failed', false);
    expect(failed.kind).toBe('failed');
    expect(failed.heading).toBe('查看失败现场');
    expect(failed.badge).toBe('异常退出 · 只读');
    expect(failed.action).toBe('查看失败输出');
    expect(workspaceCopy('blocked', false).badge).toBe('已阻塞 · 只读');
    expect(workspaceCopy('stale', false).badge).toBe('心跳异常 · 只读');
    expect(workspaceCopy('cancelled', false).badge).toBe('已取消 · 只读');
  });
});

describe('RunPanel workspace window', () => {
  it('renders Manus-style terminal chrome, copy button, real metadata chips and masked backdrop', () => {
    const html = renderToStaticMarkup(<RunPanel task={task} run={baseRun} runNumber={28} initialTab="workspace" />);
    expect(html).toContain('afk-workspace-window');
    expect(html).toContain('终端 · 只读快照');
    expect(html).toContain('Run #28');
    expect(html).toContain('aria-label="复制运行 ID"');
    expect(html).toContain('qa-204-17…runtime');
    expect(html).toContain('title="qa-204-1796224537527-runtime"');
    expect(html).toContain('afk-workspace-backdrop');
    expect(html).toContain('输出默认已隐藏');
    expect(html).toContain('查看保留输出');
    expect(html).toContain('耗时 2m 14s');
    expect(html).toContain('codex');
    expect(html).toContain('afk/backlog-204');
    expect(html).not.toContain('工作区现场Run');
    expect(html).not.toContain('断开不会停止 Agent');
  });

  it('renders live attach copy when the run is active', () => {
    const html = renderToStaticMarkup(
      <RunPanel task={task} run={{ ...baseRun, status: 'running', completedAt: undefined }} runNumber={29} initialTab="workspace" />,
    );
    expect(html).toContain('终端 · 实时现场');
    expect(html).toContain('运行中 · 实时');
    expect(html).toContain('接入实时终端');
    expect(html).toContain('只读接入');
    expect(html).toContain('断开连接不会停止 Agent。');
    expect(html).not.toContain('耗时 ');
  });

  it('separates kicker and run ID cleanly on non-workspace tabs', () => {
    const html = renderToStaticMarkup(<RunPanel task={task} run={baseRun} runNumber={28} initialTab="logs" />);
    expect(html).toContain('afk-run-kicker');
    expect(html).toContain('运行日志');
    expect(html).toContain('afk-run-id-chip');
    expect(html).toContain('Run #28 · qa-204-17…runtime');
    expect(html).not.toContain('afk-workspace-window');
  });

  it('formats byte sizes and step durations cleanly', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(1024 * 1024 * 1.5)).toBe('1.5 MB');
    expect(formatStepDuration(8000)).toBe('8s');
    expect(formatStepDuration(134_000)).toBe('2m 14s');
    expect(formatStepDuration(120_000)).toBe('2m');
    expect(formatStepDuration(undefined)).toBeUndefined();
  });
});
