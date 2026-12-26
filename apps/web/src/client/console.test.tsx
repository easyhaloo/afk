import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Run, Snapshot, Task } from '../model.js';
import {
  clampWorkspaceRatio, compactRunId, Console, ExecutionModeIcon, formatRelativeTime, formatRunDuration,
  readSplitOpen, readSplitRatio, refreshErrorMessage, resolveRun,
  SPLIT_OPEN_KEY, SPLIT_RATIO_DEFAULT, SPLIT_RATIO_KEY, SPLIT_RATIO_MAX, SPLIT_RATIO_MIN,
  TaskDescription, writeSplitOpen, writeSplitRatio,
} from './Console.js';
import { dependencyGraph, Graph } from './Graph.js';
import { HitlInbox } from './HitlInbox.js';
import { nextEnabledOption, pickerPlacement, SearchSelect } from './SearchSelect.js';

const task = (issueNumber: number, title: string, rest: Partial<Task> = {}): Task => ({
  id: `github:acme/console#${issueNumber}`,
  projectId: 'github:acme/console', issueNumber, title, state: 'ready', dependsOn: [], ...rest,
});
const snapshot: Snapshot = { projects: [], tasks: [], runs: [], updatedAt: '' };

function render(data: Snapshot, initialPage: 'tasks' | 'review' | 'runs' | 'projects' | 'connectors' = 'tasks') {
  return renderToStaticMarkup(<Console snapshot={data} initialPage={initialPage} />);
}

describe('Console shell and runs', () => {
  it('keeps the partial-data warning in the accessible task summary without a header or footer', () => {
    const html = render({ ...snapshot, warning: '部分仓库不可读' });
    expect(html).toContain('部分仓库不可读');
    expect(html).toContain('暂无任务');
    expect(html).not.toContain('afk-foot');
    expect(html).toContain('aria-label="任务筛选"');
  });

  it('groups cross-repository children and counts canonical tasks once', () => {
    const parent = task(1, '发布控制台', { kind: 'prd' });
    const child = task(2, '写接入说明', {
      id: 'gitlab:acme/docs#2', projectId: 'gitlab:acme/docs', parentId: parent.id, state: 'done',
    });
    const html = render({ ...snapshot, tasks: [child, parent, child], projects: [{ id: child.projectId, name: 'acme/docs', platform: 'gitlab' }] });
    expect(html).toContain('任务筛选：全部 (2)');
    expect(html.indexOf('发布控制台</span>')).toBeLessThan(html.indexOf('写接入说明</span>'));
    expect(html).toContain('title="acme/docs #2"');
    expect(html).not.toContain('gitlab:acme/docs#2');
    expect(html).toContain('1/1<span class="afk-visually-hidden"> 已完成');
    expect(html).toContain('class="afk-task-repos" title="acme/docs"');
    expect(html).toContain('data-state="done"');
  });

  it('renders linked issues and merge requests as compact external references', () => {
    const merge = task(395, '合并变更', {
      id: 'github:acme/afk#395', projectId: 'github:acme/afk',
      webUrl: 'https://github.com/acme/afk/pull/395',
    });
    const issue = task(21, '跟进问题', {
      id: 'github:acme/afk#21', projectId: 'github:acme/afk',
      webUrl: 'https://github.com/acme/afk/issues/21',
    });
    const html = render({ ...snapshot, tasks: [merge, issue], projects: [{ id: 'github:acme/afk', name: 'afk', platform: 'github' }] });

    expect(html).toContain('data-kind="merge"');
    expect(html).toContain('href="https://github.com/acme/afk/pull/395"');
    expect(html).toContain('afk#395');
    expect(html).toContain('data-kind="issue"');
    expect(html).toContain('href="https://github.com/acme/afk/issues/21"');
    expect(html).not.toContain(' · github');
  });

  it('normalizes hosted GitLab project IDs when deriving issue links', () => {
    const item = task(28, '企业 Issue', {
      id: 'namespace:gitlab:w.src.corp.qihoo.net/fang/services/llm-wiki#28',
      projectId: 'namespace:gitlab:w.src.corp.qihoo.net/fang/services/llm-wiki',
    });
    const html = render({ ...snapshot, tasks: [item], projects: [{ id: item.projectId, name: 'llm-wiki', platform: 'gitlab', providerHost: 'w.src.corp.qihoo.net' }] });

    expect(html).toContain('href="https://w.src.corp.qihoo.net/fang/services/llm-wiki/-/issues/28"');
    expect(html).not.toContain('https://w.src.corp.qihoo.net/w.src.corp.qihoo.net/');
  });

  it('uses the searchable trigger and localizes starting and completed states', () => {
    const html = render({ ...snapshot, tasks: [task(1, '启动', { state: 'starting' }), task(2, '完成', { state: 'completed' })] });
    expect(html).toContain('aria-label="任务筛选：全部 (2)"');
    expect(html).toContain('aria-label="任务筛选：独立项 (2)"');
    expect(html).toContain('class="afk-filter afk-filter-chips"');
    expect(html).toContain('启动中');
    expect(html).toContain('已完成</span>');
  });

  it('keeps a historical attempt selected and leaves a missing attempt unresolved', () => {
    const older: Run = { id: 'old', taskId: task(1, '').id, status: 'failed', startedAt: '2026-12-01' };
    const newer: Run = { ...older, id: 'new', status: 'running' };
    expect(resolveRun([newer, older])).toBe(newer);
    expect(resolveRun([newer, older], older.id)).toBe(older);
    expect(resolveRun([newer], older.id)).toBeUndefined();
    expect(resolveRun([], older.id)).toBeUndefined();
  });
});

describe('task list density and feedback', () => {
  it('separates task groups from standalone tasks and exposes hierarchy metadata', () => {
    const parent = task(1, '发布控制台', { kind: 'prd' });
    const child = task(2, '子任务', { parentId: parent.id, state: 'running' });
    const independent = task(3, '独立任务', { state: 'completed' });
    const html = render({ ...snapshot, tasks: [parent, child, independent] });

    expect(html.match(/afk-task-columns/g)).toHaveLength(1);
    expect(html).toContain('<span>任务</span><span>仓库</span>');
    expect(html).not.toContain('任务 / Backlog');
    expect(html).not.toContain('仓库 / Issue');
    expect(html).not.toContain('收起子项');
    expect(html).toContain('aria-label="折叠 发布控制台"');
    expect(html).not.toContain('任务组');
    expect(html).toContain('data-state="active"');
    expect(html).toContain('独立 Backlog <small>1</small>');
    expect(html).toMatch(/data-role="parent" data-depth="0" data-context="group"/);
    expect(html).toMatch(/data-role="child" data-depth="1" data-context="group"/);
    expect(html).toMatch(/data-role="standalone" data-depth="0" data-context="standalone"/);
    expect(html).toContain('共 ');
    expect(html).toContain('3');
    expect(html).toContain('关联 1 组');
    expect(html).toContain('独立 1 项');
  });

  it('counts executable rows only and distinguishes dependencies from agent assignments', () => {
    const parent = task(1, '父任务', { kind: 'prd', state: 'in_progress' });
    const child = task(2, '执行项', { parentId: parent.id, state: 'running' });
    const blocked = task(3, '阻塞项', { state: 'blocked', dependsOn: [child.id] });
    const html = render({ ...snapshot, tasks: [parent, child, blocked], runs: [
      { id: 'r', taskId: child.id, agent: 'codex', status: 'running', startedAt: '2026-12-01' },
    ] });
    expect(html).toContain('任务筛选：执行中 (1)');
    expect(html).toContain('Codex');
    expect(html).toContain('等 github:acme/console #2');
    expect(html).not.toContain('可执行');
  });

  it('keeps progress bounded and counts all children beyond the visible page', () => {
    const parent = task(1, '发布', { kind: 'prd', state: '' });
    const children = Array.from({ length: 120 }, (_, i) => task(i + 2, `子项 ${i}`, {
      parentId: parent.id, state: i === 0 ? 'running' : 'done',
    }));
    const html = render({ ...snapshot, tasks: [parent, ...children] });
    expect(html).toContain('119/120');
    expect(html.match(/data-state="done"/g)).toHaveLength(1);
    expect(html).toContain('flex-grow:119');
  });

  it('caps the initial task DOM and offers progressive rendering for large lists', () => {
    const tasks = Array.from({ length: 105 }, (_, index) => task(index + 1, `任务 ${index + 1}`));
    const html = render({ ...snapshot, tasks });

    expect((html.match(/data-role="standalone"/g) ?? []).length).toBe(100);
    expect(html).toContain('显示更多（剩余 5 项）');
  });

  it('exposes running state for animated feedback', () => {
    const html = render({ ...snapshot, tasks: [task(1, '执行中', { state: 'running' })] });
    expect(html).toContain('data-tone="run"');
  });

  it('starts every list with its toolbar instead of a title and refresh bar', () => {
    for (const page of ['tasks', 'review', 'runs', 'projects'] as const) {
      const html = render(snapshot, page);
      expect(html).toContain('afk-toolbar');
      expect(html).toContain('<h1 class="afk-visually-hidden"');
      expect(html).not.toContain('afk-header');
      expect(html).not.toContain('aria-label="刷新数据"');
    }
  });

  it('keeps task motion opt-out rules alongside the console styles', () => {
    const css = readFileSync(new URL('./console.css', import.meta.url), 'utf8');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain(".afk-status[data-tone='run'] i");
  });

  it('keeps task detail motion, selected state, and graph cards readable', () => {
    const css = readFileSync(new URL('./console.css', import.meta.url), 'utf8');
    expect(css).toContain(".afk-task-row[data-collapsed='true']");
    expect(css).toContain(".afk-task-row + .afk-task-row:not([data-collapsed='true']) { border-top:");
    expect(css).toContain('.afk-tree-chevron { grid-area: 1 / 1;');
    expect(css).toContain('.afk-task-row:not(:hover) .afk-tree-control:not(:focus-visible) .afk-tree-chevron { opacity: 0; }');
    expect(css).toContain(".afk-task-context-row[aria-current='page']");
    expect(css).toContain('.afk-execution-mode');
    expect(css).toContain('width: 236px; height: 88px;');
    expect(css).toContain('-webkit-line-clamp: 2');
    expect(css).not.toContain('.afk-facts');
  });

  it('labels execution mode icons for assistive technology', () => {
    expect(renderToStaticMarkup(<ExecutionModeIcon mode="afk" eligible={true} active={true} />)).toContain('aria-label="自动执行"');
    expect(renderToStaticMarkup(<ExecutionModeIcon mode="hitl" eligible={false} active={true} />)).toContain('aria-label="人工参与，当前不满足执行条件"');
    const done = renderToStaticMarkup(<ExecutionModeIcon mode="hitl" eligible={false} active={false} />);
    expect(done).toContain('data-eligible="true"');
    expect(done).toContain('aria-label="人工参与"');
  });

  it('maps refresh failures to friendly messages and keeps known error text', () => {
    expect(refreshErrorMessage(new TypeError('Failed to fetch'))).toBe('网络连接失败，请检查服务是否可用后重试。');
    expect(refreshErrorMessage(new Error('刷新超时'))).toBe('刷新超时');
    expect(refreshErrorMessage('boom')).toBe('请稍后重试。');
    expect(refreshErrorMessage(new Error('   '))).toBe('请稍后重试。');
    expect(refreshErrorMessage(new Error())).toBe('请稍后重试。');
  });
});

describe('dependency graph', () => {
  it('includes all prerequisites, preserving unknown and cross-repo identities', () => {
    const parent = task(1, '控制台', { kind: 'prd' });
    const api = task(2, '接口', { id: 'gitlab:acme/api#2', state: 'done' });
    const docs = task(3, '文档', { parentId: parent.id, state: 'in_progress' });
    const missing = 'github:acme/private#5';
    const web = task(4, '联调', { parentId: parent.id, dependsOn: [api.id, docs.id, missing, api.id] });
    const unrelated = task(5, '无关');
    const tasks = new Map([parent, api, docs, web, unrelated].map(task => [task.id, task]));
    const children = new Map([[parent.id, [docs, web]]]);
    const graph = dependencyGraph(parent, tasks, children);
    expect(new Set(graph.layers[0])).toEqual(new Set([api.id, docs.id, missing]));
    expect(graph.layers[1]).toEqual([web.id]);
    expect(graph.edges).toEqual([api.id, docs.id, missing].map(from => ({ from, to: web.id })));
    const html = renderToStaticMarkup(<Graph task={parent} tasks={tasks} childrenByParent={children}
      label={item => item.id} status={state => state} openTask={() => {}} openWorkspace={() => {}}
      activeRun={id => id === docs.id ? { id: 'docs-run', taskId: docs.id, status: 'running', startedAt: '2026-12-01' } : undefined} />);
    expect(html).not.toContain('查看前置依赖列表');
    expect(html).toContain(`<span class="afk-visually-hidden">前置依赖：${api.id}、${docs.id}、${missing}</span>`);
    expect(html).toContain('打开 文档 的工作区');
    expect(html).not.toContain('打开 控制台 的工作区');
  });

  it('provides graph controls without extra toolbar clutter', () => {
    const current = task(8, '当前任务');
    const prerequisite = task(9, '前置任务', { state: 'done', dependsOn: [current.id] });
    const html = renderToStaticMarkup(<Graph task={current} tasks={new Map([current, prerequisite].map(item => [item.id, item]))}
      childrenByParent={new Map()} label={item => item.id} status={state => state} openTask={() => {}}
      openWorkspace={() => {}} activeRun={() => undefined} />);
    expect(html).toContain('afk-graph-canvas');
    for (const label of ['缩小', '重置缩放，当前 100%', '放大', '定位当前', '全屏']) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    expect(html).not.toContain('显示全部');
    expect(html).not.toContain('type="checkbox"');
    expect(html).not.toContain('已完成的前置');
    expect(html).not.toContain('未满足或无法核实');
    expect(html).not.toContain('当前任务范围内没有声明前置依赖。');
    expect(html).toContain('data-current="true"');
  });

  it('connects a parent task to independent children when no prerequisite edges exist', () => {
    const parent = task(1, '父任务', { kind: 'prd', state: 'done' });
    const c1 = task(2, '子任务1', { parentId: parent.id, state: 'done' });
    const c2 = task(3, '子任务2', { parentId: parent.id, state: 'done' });
    const tasks = new Map([parent, c1, c2].map(item => [item.id, item]));
    const children = new Map([[parent.id, [c1, c2]]]);
    const html = renderToStaticMarkup(<Graph task={parent} tasks={tasks} childrenByParent={children}
      label={item => item.id} status={state => state} openTask={() => {}} openWorkspace={() => {}} activeRun={() => undefined} />);
    expect(html).toContain('class="afk-focused"');
    expect(html).not.toContain('查看前置依赖列表');
    expect(html).not.toContain('当前任务范围内没有声明前置依赖。');
    expect(html.match(/<path class="afk-focused"/g)).toHaveLength(4);
  });

  it('preserves the readable part of a graph and reports a closed cycle', () => {
    const known = task(1, '已完成', { state: 'done' });
    const a = task(2, 'A');
    const b = task(3, 'B', { dependsOn: [a.id, known.id] });
    a.dependsOn = [b.id];
    const target = task(4, '等待', { dependsOn: [a.id] });
    const tasks = new Map([known, a, b, target].map(task => [task.id, task]));
    const graph = dependencyGraph(target, tasks, new Map());
    expect(graph.layers[0]).toEqual([known.id]);
    expect(new Set(graph.layers[1])).toEqual(new Set([a.id, b.id, target.id]));
    expect(graph.cycle).toHaveLength(3);
    expect(new Set(graph.cycle)).toEqual(new Set([a.id, b.id]));
    expect(graph.cycle[0]).toBe(graph.cycle[2]);
  });
});


describe('TaskDescription markdown rendering', () => {
  it('renders GFM markdown safely inside task details', () => {
    const markdown = [
      '### 验收条件',
      '',
      '- [x] 支持标题与列表',
      '- [ ] 支持表格',
      '',
      '| 项目 | 状态 |',
      '| --- | --- |',
      '| Web | done |',
      '',
      '查看 [文档](https://example.com) 或执行 `pnpm test`。',
      '',
      '```ts',
      'const ok = true;',
      '```',
      '',
      '<script>alert(1)</script>',
      '[危险链接](javascript:alert(1))',
    ].join('\n');
    const html = renderToStaticMarkup(
      <TaskDescription details={{ description: markdown, executionMode: 'afk', eligible: true }} failed={false} />,
    );
    expect(html).toContain('class="afk-markdown afk-description"');
    expect(html).toContain('<h3>验收条件</h3>');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('disabled=""');
    expect(html).toContain('checked=""');
    expect(html).toContain('<div class="afk-markdown-table-wrap"><table>');
    expect(html).toContain('<td>Web</td>');
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">文档</a>');
    expect(html).toContain('<code>pnpm test</code>');
    expect(html).toContain('<pre><code class="language-ts">const ok = true;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('href="javascript:');
  });

  it('shows the failure message and hides empty descriptions', () => {
    expect(renderToStaticMarkup(<TaskDescription failed />)).toContain('无法读取，刷新后重试。');
    expect(renderToStaticMarkup(<TaskDescription details={{ description: '', executionMode: 'afk', eligible: true }} failed={false} />)).toBe('');
  });
});

describe('SearchSelect', () => {
  const blocked = { value: 'blocked', label: '不可选', disabled: true };
  const first = { value: 'first', label: '第一项' };
  const last = { value: 'last', label: '最后一项' };

  it('keeps a disabled control labelled and out of the keyboard sequence', () => {
    const html = renderToStaticMarkup(<SearchSelect label="工作流" value={blocked.value}
      options={[blocked, first, last]} onChange={() => {}} disabled />);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="工作流：不可选"[^>]*aria-expanded="false"/);
    expect(html).not.toContain('role="combobox"');
  });

  it('skips disabled options when opening or navigating in either direction', () => {
    const options = [blocked, first, { ...blocked, value: 'other-blocked' }, last];
    expect(nextEnabledOption(options, -1, 1)).toBe(1);
    expect(nextEnabledOption(options, -1, -1)).toBe(3);
    expect(nextEnabledOption(options, 1, 1)).toBe(3);
    expect(nextEnabledOption(options, 3, 1)).toBe(1);
    expect(nextEnabledOption(options, 1, -1)).toBe(3);
    expect(nextEnabledOption([blocked], -1, 1)).toBe(-1);
    expect(nextEnabledOption([], -1, -1)).toBe(-1);
  });

  it('flips above a bottom-row trigger and stays inside a narrow visual viewport', () => {
    const viewport = { left: 24, right: 284, top: 30, bottom: 470 };
    const layout = pickerPlacement({ left: 188, right: 270, top: 422, bottom: 456 }, viewport, false);
    expect(layout).toEqual({ left: 32, width: 244, top: 416, maxHeight: 300, opensAbove: true });
    expect(layout.left + layout.width).toBe(viewport.right - 8);
  });

  it('uses right alignment and caps list space when the viewport is short', () => {
    const viewport = { left: 0, right: 700, top: 0, bottom: 230 };
    const layout = pickerPlacement({ left: 455, right: 555, top: 55, bottom: 89 }, viewport, true);
    expect(layout).toEqual({ left: 255, width: 300, top: 95, maxHeight: 127, opensAbove: false });
  });
});

describe('run history grouping and compact metadata', () => {
  it('compacts UUID and long runtime IDs and formats durations', () => {
    expect(compactRunId('8f5357fd-987d-48a3-a1f2-8d9ead57b524')).toBe('8f5357fd');
    expect(compactRunId('qa-214-1796305441345-runtime')).toBe('qa-214-17…runtime');
    expect(compactRunId('short-id')).toBe('short-id');

    expect(formatRunDuration('2026-12-03T13:00:00Z', '2026-12-03T13:00:45Z')).toBe('45s');
    expect(formatRunDuration('2026-12-03T13:00:00Z', '2026-12-03T13:03:20Z')).toBe('3m 20s');
    expect(formatRunDuration('2026-12-03T13:00:00Z', '2026-12-03T15:00:00Z')).toBe('2h');
    expect(formatRunDuration('2026-12-03T13:00:00Z')).toBeUndefined();
  });

  it('groups runs by day, collapses repeated task titles, and shows status filter chips with search', () => {
    const item = task(214, 'Link documentation checks');
    const runs: Run[] = [
      { id: '8f5357fd-987d-48a3-a1f2-8d9ead57b524', taskId: item.id, status: 'completed', branch: 'afk/backlog-214', startedAt: '2026-12-03T13:42:00Z', completedAt: '2026-12-03T13:43:30Z' },
      { id: 'qa-214-1796305441345-runtime', taskId: item.id, status: 'blocked', branch: 'afk/backlog-214-qa', startedAt: '2026-12-03T13:44:00Z' },
      { id: '3426edb8-ad4d-4d8f-ae1c-3964645f85f5', taskId: item.id, status: 'completed', branch: 'afk/backlog-214', startedAt: '2026-12-02T09:10:00Z' },
    ];
    const html = render({ ...snapshot, tasks: [item], runs }, 'runs');

    expect(html).toContain('aria-label="按运行结果筛选"');
    expect(html).toContain('aria-label="搜索运行记录"');
    expect(html).toContain('2 次运行');
    expect(html).toContain('1 次运行');
    expect(html).toContain('class="afk-run-toggle"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('<span>+1</span>');
    expect(html).toContain('class="afk-collapse" aria-hidden="true" inert=""');
    expect(html).toContain('afk-collapse-chevron');
    expect(html).toContain('qa-214-17…runtime');
    expect(html.split('class="afk-collapse" aria-hidden="true" inert=""')[0]).not.toContain('8f5357fd');
    expect(html).toContain('title="qa-214-1796305441345-runtime"');
  });
});

describe('split workspace preferences', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('clamps split ratio within safe bounds and falls back on non-finite input', () => {
    expect(clampWorkspaceRatio(10)).toBe(SPLIT_RATIO_MIN);
    expect(clampWorkspaceRatio(90)).toBe(SPLIT_RATIO_MAX);
    expect(clampWorkspaceRatio(47.6)).toBe(48);
    expect(clampWorkspaceRatio(Number.NaN)).toBe(SPLIT_RATIO_DEFAULT);
  });

  it('persists open/closed state and ratio in sessionStorage', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value); },
      },
    });

    expect(readSplitOpen()).toBe(true);
    writeSplitOpen(false);
    expect(store.get(SPLIT_OPEN_KEY)).toBe('0');
    expect(readSplitOpen()).toBe(false);

    expect(readSplitRatio()).toBe(SPLIT_RATIO_DEFAULT);
    writeSplitRatio(60);
    expect(store.get(SPLIT_RATIO_KEY)).toBe('60');
    expect(readSplitRatio()).toBe(60);
  });
});

describe('repository list projection', () => {
  it('filters out non-repository spaces and renders GitHub-style metadata sorted by task count', () => {
    const data: Snapshot = {
      projects: [
        { id: 'geelib:6909', name: 'SAAS项目管理', platform: 'geelib', kind: 'space', path: '6909', taskCount: 682 },
        { id: 'gitlab:w.src.corp.qihoo.net/fang/ops/empty-repo', name: 'empty-repo', platform: 'gitlab', kind: 'repository', host: 'w.src.corp.qihoo.net', path: 'fang/ops/empty-repo', namespace: 'fang/ops', taskCount: 0, issueCount: 0, pullCount: 0 },
        { id: 'gitlab:w.src.corp.qihoo.net/fang/services/active-repo', name: 'active-repo', platform: 'gitlab', kind: 'repository', host: 'w.src.corp.qihoo.net', path: 'fang/services/active-repo', namespace: 'fang/services', language: 'TypeScript', visibility: 'private', license: 'MIT', stars: 4, forks: 1, activeBranchCount: 2, taskCount: 17, issueCount: 15, pullCount: 2, updatedAt: '2026-12-23T06:00:00Z' },
      ],
      tasks: [],
      runs: [],
      updatedAt: '',
    };
    const html = render(data, 'projects');
    expect(html).not.toContain('SAAS项目管理');
    expect(html).not.toContain('6909');
    expect(html.indexOf('active-repo')).toBeLessThan(html.indexOf('empty-repo'));
    expect(html).toContain('fang/services/');
    expect(html).toContain('TypeScript');
    expect(html).toContain('Private');
    expect(html).toContain('MIT');
    expect(html).toContain('2 活跃分支');
    expect(html).toContain('data-empty="true"');
  });

  it('formats relative update times concisely', () => {
    const now = Date.parse('2026-12-23T08:00:00Z');
    expect(formatRelativeTime('2026-12-23T07:59:30Z', now)).toBe('刚刚更新');
    expect(formatRelativeTime('2026-12-23T07:45:00Z', now)).toBe('15 分钟前');
    expect(formatRelativeTime('2026-12-23T04:00:00Z', now)).toBe('4 小时前');
    expect(formatRelativeTime('2026-12-20T08:00:00Z', now)).toBe('3 天前');
    expect(formatRelativeTime('2026-12-09T08:00:00Z', now)).toBe('2 周前');
    expect(formatRelativeTime('2026-09-29T08:00:00Z', now)).toBe('2026-09-29');
    expect(formatRelativeTime(undefined, now)).toBeUndefined();
  });
});


it('opens the independent market with popular cards, categories and configured markers', () => {
  const html = render({ ...snapshot, connectors: [{ id: 'mail', provider: 'connector.gmail', authStatus: 'verified', enabled: false,
    label: 'Gmail', namespace: 'mail', status: 'disconnected', lastSyncAt: '', projectCount: 0, taskCount: 0, sources: [] }] }, 'connectors');
  expect(html).toContain('aria-label="连接器" aria-current="page"');
  const nav = html.split('aria-label="连接器" aria-current="page"')[1].split('</button>')[0];
  expect(nav).toContain('viewBox="0 0 24 24"');
  expect(nav).toContain('fill="none" stroke="currentColor"');
  expect(nav).toContain('M5 3v3m4-3v3');
  expect(html).toContain('我的连接器');
  for (const name of ['Hugging Face', 'Airtable', 'GitLab', 'Railway', 'ClickUp', 'Sanity', 'Amplitude', 'Grafana']) {
    const cards = html.split(`aria-label="添加 ${name} 连接器"`);
    expect(cards).toHaveLength(2);
    expect(cards[1].split('</svg>')[0]).toContain('<path');
  }
  const popular = html.split('aria-label="热门连接器"')[1].split('</section>')[0];
  expect(popular).toMatch(/管理 Gmail 连接器[^]*?lucide-check/);
  expect(popular).toMatch(/添加 Notion 连接器[^]*?lucide-plus/);
  expect(popular.match(/class="afk-builtin-connector-card"/g)).toHaveLength(10);
  for (const category of ['全部', '效率', '商业', '开发', '创作', '财经', '出行', '健康']) expect(html).toContain(`>${category}</button>`);
  expect(html).toContain('显示更多连接器');
  expect(html).not.toContain('MCP 工具');
});

describe('HITL inbox and controlled execution', () => {
  it('mounts the HITL inbox nav entry with pending count badge', () => {
    const html = render({
      ...snapshot,
      tasks: [
        task(1, '待评审任务', { state: 'merge_ready' }),
        task(2, '阻塞任务', { state: 'blocked' }),
        task(3, '已完成任务', { state: 'done' }),
      ],
    }, 'tasks');
    expect(html).toContain('aria-label="HITL 收件箱"');
    expect(html).toContain('HITL 收件箱</span><small class="afk-rail-label afk-nav-count">2</small>');
  });

  it('renders merge_ready and blocked items with controlled execute action in HitlInbox', () => {
    const html = renderToStaticMarkup(
      <HitlInbox
        initialItems={[
          { id: 'github:acme/console#1', title: '待合并 PR', projectId: 'github:acme/console', issueNumber: 1, state: 'merge_ready', dependsOn: [] },
          { id: 'github:acme/console#2', title: '阻塞待处理', projectId: 'github:acme/console', issueNumber: 2, state: 'blocked', dependsOn: [] },
        ]}
        onOpenTask={() => {}}
      />,
    );
    expect(html).toContain('aria-label="HITL 待办收件箱"');
    expect(html).toContain('待合并 PR');
    expect(html).toContain('待评审');
    expect(html).toContain('阻塞待处理');
    expect(html).toContain('阻塞');
    expect(html).toContain('执行</span>');
  });
});
