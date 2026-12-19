import { renderToStaticMarkup } from 'react-dom/server';
import { vi, describe, expect, it } from 'vitest';
import type { Snapshot } from '../model.js';
import { Workflow } from './Workflow.js';
import { builtin, emptyLibrary, inspectGraph, latest, readLibrary, removeStep, saveVersion, storageKey, validateDraft, type Draft } from './workflowModel.js';

const draft = (): Draft => structuredClone(latest(builtin));
const updateDeps = (data: Draft, id: string, dependsOn: string[]) => {
  data.steps.find(step => step.id === id)!.dependsOn = dependsOn;
  return data;
};
const snapshot: Snapshot = { projects: [{ id: 'repo', name: '示例仓库', platform: 'github' }], tasks: [], runs: [], updatedAt: '' };

function labeledButton(html: string, name: string) {
  return html.match(/<button[^>]*>/g)?.find(tag => tag.includes(`aria-label="${name}"`));
}

it('renders the builtin canvas in read-only mode with local storage disclosure', () => {
  const html = renderToStaticMarkup(<Workflow snapshot={snapshot} />);
  expect(html).toContain('浏览器本地编排');
  expect(html).toContain('示例仓库');
  expect(html).toContain('内置模板 · 只读');
  expect(html).toContain('不会改变执行器或启动运行');
  expect(html.match(/复制到项目/g)).toHaveLength(1);
  expect(html).not.toContain('保存模板');
  expect(html).not.toContain('保存新版本');
  expect(html).toContain('在对话中使用');
  expect(html).toContain('aria-haspopup="dialog"');
  expect(labeledButton(html, '展开步骤属性')).toContain('aria-expanded="false"');
  expect(labeledButton(html, '全屏')).toBeDefined();
  expect(html).toContain('5 个步骤 · 4 个阶段');
  expect(html).toContain('前置：运行回归测试、审查代码');
  expect(html).not.toContain('添加步骤');
  expect(html).not.toContain('步骤插件');
  expect(html).not.toContain('<select');
  expect(labeledButton(html, '模板库：开发与并行验证')).toContain('aria-haspopup="listbox"');
  expect(labeledButton(html, '项目：示例仓库 · github')).toContain(' disabled=""');
  expect(labeledButton(html, '版本：v1 · 开发与并行验证')).toContain(' disabled=""');
  expect(html).toContain('<dt>角色</dt><dd>实现</dd>');
  expect(html).toContain('<dt>执行 Agent</dt>');
  expect(html).toContain('无前置步骤');
  expect(html).toContain(latest(builtin).steps[0].prompt);
  expect(html).not.toContain('<textarea');
  for (const layout of ['afk-wf-layout', 'afk-wf-graph-list']) {
    const graph = html.split(`class="${layout}"`)[1].split(/<\/(?:div|ol)>/)[0];
    expect(graph).not.toContain('aria-pressed="true"');
    expect(graph).toContain('实现代码');
  }
});

it('disables project selection when the snapshot has no projects', () => {
  const html = renderToStaticMarkup(<Workflow snapshot={{ ...snapshot, projects: [] }} />);
  expect(labeledButton(html, '项目：暂无项目')).toContain(' disabled=""');
  const buttons = html.match(/<button\b.*?<\/button>/gs) ?? [];
  for (const action of ['复制到项目', '在对话中使用']) {
    expect(buttons.find(button => button.includes(action))).toContain(' disabled=""');
  }
  expect(html).toContain('选择项目后可复制模板并保存编排');
});

describe('workflow dependency and review rules', () => {
  it('places independent verification steps in the same layer', () => {
    const data = draft();
    expect(inspectGraph(data.steps).columns.map(column => column.map(step => step.id))).toEqual([
      ['implement'], ['test', 'review'], ['publish'], ['human'],
    ]);
    expect(validateDraft(data)).toBeUndefined();
  });

  it.each([
    ['implement', ['implement'], '不能依赖自身'],
    ['implement', ['publish'], '形成循环'],
    ['publish', ['test', 'missing'], '不存在的前置步骤'],
  ])('rejects an invalid predecessor edit for %s', (id, dependencies, message) => {
    expect(inspectGraph(updateDeps(draft(), id, dependencies).steps).error).toContain(message);
  });

  it('refuses a publish that bypasses either verifier even when the reviewer still reaches the human gate', () => {
    const data = updateDeps(updateDeps(draft(), 'publish', ['test']), 'human', ['publish', 'review']);
    expect(validateDraft(data)).toMatch(/发布步骤必须等待所有独立验证/);
    expect(validateDraft(updateDeps(draft(), 'test', []))).toMatch(/每个验证也须置于/);
  });

  it('rejects branches that bypass the final human gate, missing gates and automatic merges', () => {
    expect(validateDraft(updateDeps(draft(), 'human', ['test']))).toContain('最终的人工评审');
    const data = draft();
    expect(validateDraft({ ...data, steps: removeStep(data.steps, 'human') })).toContain('一个最终人工评审步骤');
    data.steps.find(step => step.id === 'publish')!.prompt = '完成后自动合并。';
    expect(validateDraft(data)).toContain('合并必须由人工完成');
  });

  it('rejects unsupported prompt variables and releases with no independent verification', () => {
    const data = draft();
    data.steps[0].prompt = '处理 {{unknown}}';
    expect(validateDraft(data)).toContain('未支持的模板变量');
    const steps = removeStep(removeStep(draft().steps, 'test'), 'review');
    expect(steps.find(step => step.id === 'publish')?.dependsOn).toEqual([]);
    expect(validateDraft({ name: '无独立验证', steps })).toContain('须包含实现、独立验证');
  });
});

describe('project templates', () => {
  const timestamp = '2026-12-15T01:00:00.000Z';
  it('offers version selection and a single save action for an editable project template', () => {
    const first = saveVersion(emptyLibrary(), 'copy', draft(), timestamp);
    const library = saveVersion(first, 'copy', { ...draft(), name: '项目流程' }, timestamp);
    library.settings.defaultTemplateId = 'copy';
    vi.stubGlobal('window', { localStorage: { getItem: (key: string) => key === storageKey('repo') ? JSON.stringify(library) : null } });
    try {
      const html = renderToStaticMarkup(<Workflow snapshot={snapshot} />);
      expect(labeledButton(html, '模板库：项目流程')).toBeDefined();
      expect(labeledButton(html, '版本：v2 · 项目流程')).not.toContain(' disabled=""');
      expect(html.match(/保存新版本/g)).toHaveLength(1);
      expect(html).not.toContain('复制到项目');
      expect(html).toContain('在对话中使用');
      expect(html).toContain('添加步骤');
      expect(html).toContain('模板名称');
      expect(labeledButton(html, '角色：实现')).not.toContain(' disabled=""');
      expect(labeledButton(html, '执行 Agent：继承默认值')).not.toContain(' disabled=""');
    } finally { vi.unstubAllGlobals(); }
  });

  it('copies a built-in template and saves edits as separate versions', () => {
    const copy = draft();
    const first = saveVersion(emptyLibrary(), 'copy', copy, timestamp);
    copy.name = '新模板名称';
    copy.steps[0].name = '新步骤名称';
    const second = saveVersion(first, 'copy', copy, timestamp);
    expect(readLibrary(JSON.stringify(second))).toEqual(second);
    expect(first.templates[0].versions).toHaveLength(1);
    const [v1, v2] = second.templates[0].versions;
    expect([v1.number, v2.number]).toEqual([1, 2]);
    expect(v1.steps[0].name).toBe('实现代码');
    expect(v2.steps[0].name).toBe('新步骤名称');
    expect(latest(builtin).steps[0].name).toBe('实现代码');
    expect(storageKey('repo1')).not.toBe(storageKey('repo2'));
    const previous = storageKey('repo1');
    vi.stubGlobal('sessionStorage', { getItem: () => 'another-mirror' });
    try { expect(storageKey('repo1')).not.toBe(previous); } finally { vi.unstubAllGlobals(); }
  });

  it('rejects damaged libraries and attempts to overwrite the builtin', () => {
    expect(() => readLibrary('{"templates":[null]}')).toThrow('数据格式不可用');
    expect(() => saveVersion(emptyLibrary(), builtin.id, draft(), timestamp)).toThrow('请先复制内置模板');
  });
});
