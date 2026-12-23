import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Run, Task } from '../model.js';
import {
  clearWorkspaceConsent,
  formatBytes,
  formatStepDuration,
  workspaceCopy,
  grantWorkspaceConsent,
  hasWorkspaceConsent,
  resolveReplayState,
  RunPanel,
  WORKSPACE_CONSENT_KEY,
} from './RunPanel.js';

const task: Task = {
  id: 'github:acme/console#1',
  projectId: 'github:acme/console',
  issueNumber: 1,
  title: '查看运行工作区',
  state: 'running',
  dependsOn: [],
};
const run: Run = {
  id: 'run-1',
  taskId: task.id,
  status: 'running',
  startedAt: '2026-12-22T12:00:00Z',
};

describe('RunPanel session workspace consent', () => {
  afterEach(() => {
    clearWorkspaceConsent();
    vi.unstubAllGlobals();
  });

  it('asks for confirmation before consent is granted in the session', () => {
    const html = renderToStaticMarkup(<RunPanel task={task} run={run} initialTab="workspace" />);
    expect(hasWorkspaceConsent()).toBe(false);
    expect(html).toContain('接入实时终端');
    expect(html).toContain('本会话内无需重复确认');
    expect(html).toContain('只读接入');
  });

  it('skips the confirmation gate once granted and restores it after clearing', () => {
    grantWorkspaceConsent();
    expect(hasWorkspaceConsent()).toBe(true);
    const connectedHtml = renderToStaticMarkup(<RunPanel task={task} run={run} initialTab="workspace" />);
    expect(connectedHtml).not.toContain('接入实时终端');
    expect(connectedHtml).toContain('正在读取工作区…');

    clearWorkspaceConsent();
    expect(hasWorkspaceConsent()).toBe(false);
    const resetHtml = renderToStaticMarkup(<RunPanel task={task} run={run} initialTab="workspace" />);
    expect(resetHtml).toContain('接入实时终端');
  });

  it('persists and clears consent in sessionStorage when available', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value); },
        removeItem: (key: string) => { store.delete(key); },
      },
    });

    grantWorkspaceConsent();
    expect(store.get(WORKSPACE_CONSENT_KEY)).toBe('1');
    expect(hasWorkspaceConsent()).toBe(true);

    clearWorkspaceConsent();
    expect(store.has(WORKSPACE_CONSENT_KEY)).toBe(false);
    expect(hasWorkspaceConsent()).toBe(false);
  });

  it('renders Manus-style window chrome controls when docked', () => {
    const html = renderToStaticMarkup(
      <RunPanel
        task={task}
        run={run}
        initialTab="workspace"
        docked
        onToggleFullscreen={() => {}}
        onClose={() => {}}
      />,
    );
    expect(html).toContain('afk-workspace-stage is-docked');
    expect(html).toContain('aria-label="全屏查看"');
    expect(html).toContain('aria-label="收起工作区"');
  });
});

describe('resolveReplayState', () => {
  const steps = [
    { id: 's1', label: '准备环境', status: 'succeeded' as const },
    { id: 's2', label: '执行命令', status: 'running' as const },
    { id: 's3', label: '运行测试', status: 'pending' as const },
  ];

  it('tracks live edge when cursor is null on an active run', () => {
    const state = resolveReplayState(steps, null, true);
    expect(state.index).toBe(2);
    expect(state.total).toBe(3);
    expect(state.isLive).toBe(true);
    expect(state.selectedStep?.id).toBe('s3');
  });

  it('switches to replay mode when user scrubs to a historical step', () => {
    const state = resolveReplayState(steps, 0, true);
    expect(state.index).toBe(0);
    expect(state.isLive).toBe(false);
    expect(state.selectedStep?.id).toBe('s1');
  });

  it('clamps out-of-range cursor indices and handles empty steps', () => {
    expect(resolveReplayState(steps, 99, false).index).toBe(2);
    expect(resolveReplayState(steps, -3, false).index).toBe(0);
    expect(resolveReplayState([], null, true)).toEqual({ index: 0, total: 0, isLive: true, selectedStep: undefined });
  });
});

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

  it('separates kicker and compact run ID cleanly on non-workspace tabs', () => {
    const html = renderToStaticMarkup(<RunPanel task={task} run={baseRun} runNumber={28} initialTab="logs" />);
    expect(html).toContain('afk-run-kicker');
    expect(html).toContain('运行日志');
    expect(html).toContain('afk-run-id-chip');
    expect(html).toContain('qa-204-17…runtime');
    expect(html).toContain('title="qa-204-1796224537527-runtime"');
    expect(html).not.toContain('Run #28 ·');
    expect(html).not.toContain('afk-workspace-window');
  });

  it('uses distinct semantic icons for logs, diff and review kickers', () => {
    const logsHtml = renderToStaticMarkup(<RunPanel task={task} run={baseRun} runNumber={28} initialTab="logs" />);
    const diffHtml = renderToStaticMarkup(<RunPanel task={task} run={baseRun} runNumber={28} initialTab="diff" />);
    const reviewHtml = renderToStaticMarkup(<RunPanel task={task} run={baseRun} runNumber={28} initialTab="review" />);

    expect(logsHtml).toContain('lucide-scroll-text');
    expect(logsHtml).toContain('运行日志');
    expect(logsHtml).not.toContain('lucide-terminal');

    expect(diffHtml).toContain('lucide-file-diff');
    expect(diffHtml).toContain('代码差异');
    expect(diffHtml).not.toContain('lucide-terminal');

    expect(reviewHtml).toContain('lucide-git-pull-request');
    expect(reviewHtml).toContain('人工评审');
    expect(reviewHtml).not.toContain('lucide-terminal');
  });

  it('keeps public helper and consent exports re-exported from RunPanel', () => {
    expect(typeof RunPanel).toBe('function');
    expect(typeof workspaceCopy).toBe('function');
    expect(typeof formatBytes).toBe('function');
    expect(typeof formatStepDuration).toBe('function');
    expect(typeof WORKSPACE_CONSENT_KEY).toBe('string');
    expect(typeof hasWorkspaceConsent).toBe('function');
    expect(typeof grantWorkspaceConsent).toBe('function');
    expect(typeof clearWorkspaceConsent).toBe('function');
    expect(typeof resolveReplayState).toBe('function');
  });

  it('formats byte sizes and step durations cleanly', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(1024 * 1024 * 1.5)).toBe('1.5 MB');
    expect(formatStepDuration(500)).toBe('500ms');
    expect(formatStepDuration(8000)).toBe('8s');
    expect(formatStepDuration(134_000)).toBe('2m 14s');
    expect(formatStepDuration(120_000)).toBe('2m');
    expect(formatStepDuration(undefined)).toBeUndefined();
  });
});
