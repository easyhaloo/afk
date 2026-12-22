import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Run, Task } from '../model.js';
import {
  clearWorkspaceConsent,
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
    expect(html).toContain('只读查看工作区');
    expect(html).toContain('本会话内无需重复确认');
    expect(html).toContain('只读接入');
  });

  it('skips the confirmation gate once granted and restores it after clearing', () => {
    grantWorkspaceConsent();
    expect(hasWorkspaceConsent()).toBe(true);
    const connectedHtml = renderToStaticMarkup(<RunPanel task={task} run={run} initialTab="workspace" />);
    expect(connectedHtml).not.toContain('只读查看工作区');
    expect(connectedHtml).toContain('正在读取工作区…');

    clearWorkspaceConsent();
    expect(hasWorkspaceConsent()).toBe(false);
    const resetHtml = renderToStaticMarkup(<RunPanel task={task} run={run} initialTab="workspace" />);
    expect(resetHtml).toContain('只读查看工作区');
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
    expect(html).toContain('afk-workspace-window is-docked');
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
