import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Run, Task } from '../model.js';
import {
  clearWorkspaceConsent,
  grantWorkspaceConsent,
  hasWorkspaceConsent,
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
});
