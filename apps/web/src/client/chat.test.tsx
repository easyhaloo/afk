import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Snapshot, Task } from '../model.js';
import type { Conversation, PlanItem } from '../planning.js';
import type { WorkflowTemplateSelection } from './Workflow.js';
import { post, RetryablePlanningError } from './api.js';
import { Chat, ComposerAction, composeChatMessage, displayRepoId, isConfirmationMessage, runtimeAgentConfig, shouldSubmitOnEnter, Receipt, canRetryPlanning, retryAfterFailure, retryPlanningCommand, confirmationDigest, conversationError, defaultLandingProjects, dependencyConflict, MAX_CHAT_MESSAGE_LENGTH, planProblem, referenceId, resolvePlannerAgent, templateDraft } from './Chat.js';

const repo = 'github:acme/web';
const issue = `${repo}#42`;
const docs = 'gitlab:org/group/docs';
const docIssue = `${docs}#7`;
const task = (id: string, projectId: string): Task => ({ id, projectId, title: '已有任务', issueNumber: 42, state: '', dependsOn: [] });
const parent: PlanItem = { ref: 'P', title: '计划', project: repo, description: '验收条件', dependsOn: [] };
const child = (ref: string, dependsOn: string[] = [], project = repo): PlanItem => ({ ...parent, ref, parentId: 'P', dependsOn, project });

const template: WorkflowTemplateSelection = {
  templateId: 'test-template', name: '开发和并行验证', version: 3, projectId: repo,
  steps: [
    { id: 'build', name: '实现', role: 'implementation', agent: '', dependsOn: [], prompt: '具体实现细节' },
    { id: 'test', name: '回归', role: 'test', agent: '', dependsOn: ['build'], prompt: '' },
    { id: 'review', name: '审查', role: 'review', agent: '', dependsOn: ['build'], prompt: '' },
  ],
};

const proposal: Conversation = {
  revision: 4, history: [], items: [parent], projects: [repo], references: [], agent: 'codex',
};

describe('ComposerAction', () => {
  it('prevents the stop click from submitting the restored draft', () => {
    const preventDefault = vi.fn();
    const onStop = vi.fn();
    const button = ComposerAction({ canSend: false, onStop });
    button.props.onClick({ preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(onStop).toHaveBeenCalledOnce();
  });

  it('keeps the arrow when disabled and replaces it with an enabled stop control during generation', () => {
    const disabled = renderToStaticMarkup(<ComposerAction canSend={false} />);
    expect(disabled).toContain('lucide-arrow-up');
    expect(disabled).toContain('data-state="disabled"');
    const ready = renderToStaticMarkup(<ComposerAction canSend />);
    expect(ready).toContain('type="submit"');
    expect(ready).toContain('lucide-arrow-up');
    expect(ready).not.toContain('disabled');
    const running = renderToStaticMarkup(<ComposerAction canSend={false} onStop={() => {}} />);
    expect(running).toContain('data-state="running"');
    expect(running).toContain('type="button"');
    expect(running).toContain('aria-label="停止生成"');
    expect(running).toContain('lucide-square');
    expect(running).not.toContain('disabled');
  });
});

describe('composer keyboard handling', () => {
  const event = (overrides: Partial<{ key: string; shiftKey: boolean; altKey: boolean; repeat: boolean; composing: boolean; keyCode: number }> = {}) => ({
    key: 'Enter', shiftKey: false, altKey: false, repeat: false,
    ...overrides,
    nativeEvent: { isComposing: overrides.composing ?? false, keyCode: overrides.keyCode ?? 13 },
  });

  it('sends on Enter, keeps Shift+Enter for newlines, and protects IME composition', () => {
    expect(shouldSubmitOnEnter(event())).toBe(true);
    expect(shouldSubmitOnEnter(event({ shiftKey: true }))).toBe(false);
    expect(shouldSubmitOnEnter(event({ composing: true }))).toBe(false);
    expect(shouldSubmitOnEnter(event({ keyCode: 229 }))).toBe(false);
    expect(shouldSubmitOnEnter(event({ repeat: true }))).toBe(false);
  });
});

describe('chat message composition', () => {
  it('assembles trimmed text with skill and attachment prefixes', () => {
    expect(composeChatMessage('  任务描述  ', ['afk-diagnose'], [{ name: 'notes.md' }]))
      .toBe('参考技能：afk-diagnose\n附件：notes.md\n\n任务描述');
  });

  it('keeps the 16000 boundary and exposes 16001 as over limit', () => {
    const boundary = composeChatMessage('x'.repeat(MAX_CHAT_MESSAGE_LENGTH), [], []);
    const overLimit = composeChatMessage('x'.repeat(MAX_CHAT_MESSAGE_LENGTH + 1), [], []);
    expect(boundary).toHaveLength(MAX_CHAT_MESSAGE_LENGTH);
    expect(overLimit).toHaveLength(MAX_CHAT_MESSAGE_LENGTH + 1);
    expect(overLimit.length).toBeGreaterThan(MAX_CHAT_MESSAGE_LENGTH);
  });

  it('counts skill and attachment prefixes toward the final message limit', () => {
    const message = composeChatMessage('x'.repeat(MAX_CHAT_MESSAGE_LENGTH), ['afk-diagnose'], [{ name: 'notes.md' }]);
    expect(message).toContain('参考技能：afk-diagnose\n附件：notes.md\n\n');
    expect(message.length).toBeGreaterThan(MAX_CHAT_MESSAGE_LENGTH);
  });
});

describe('Chat', () => {
  it('prefers prototype repositories and falls back to the first connected project per platform', () => {
    const projects = [
      { id: 'gh:other', name: 'other', platform: 'github' },
      { id: 'gh:web', name: 'web', platform: 'github' },
      { id: 'gl:api', name: 'api', platform: 'gitlab' },
      { id: 'gl:other', name: 'other', platform: 'gitlab' },
    ];
    expect(defaultLandingProjects(projects)).toEqual(['gh:web', 'gl:api']);
    expect(defaultLandingProjects(projects.slice(0, 1))).toEqual(['gh:other']);
  });

  it('uses the configured planner for new and reset conversations', () => {
    const empty: Conversation = { revision: 0, history: [], items: [], projects: [], references: [], agent: 'codex' };
    expect(resolvePlannerAgent('claude', empty)).toBe('claude');
    expect(resolvePlannerAgent('codex', { ...empty, revision: 5, agent: 'claude' })).toBe('codex');
    expect(resolvePlannerAgent('claude', empty, 'codex')).toBe('codex');
  });

  it('renews a stale local session and replays the send once', async () => {
    const storage = new Map([['afk-session', 'old'], ['afk-csrf', 'old']]);
    vi.stubGlobal('sessionStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init: init ? { ...init, headers: new Headers(init.headers) } : init });
      if (url === '/api/session') return new Response(JSON.stringify({ session: 'new', csrf: 'fresh', namespace: 'test' }), { status: 200 });
      if (url === '/api/conversation' && calls.filter(call => call.url === url).length === 1) return new Response(JSON.stringify({ code: 'stale_local_session' }), { status: 403 });
      return new Response(JSON.stringify({ revision: 1, agent: 'codex', projects: [], references: [], history: [], items: [] }), { status: 200 });
    }));
    try {
      await expect(post('conversation', { action: 'send', revision: 0, message: 'test' })).resolves.toMatchObject({ revision: 1 });
      expect(calls).toHaveLength(3);
      expect((calls[0].init?.headers as Headers).get('x-afk-csrf')).toBe('old');
      expect((calls[2].init?.headers as Headers).get('x-afk-csrf')).toBe('fresh');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { status: 400, retryable: true, allowed: true },
    { status: 400, retryable: undefined, allowed: false },
    { status: 400, retryable: 'true', allowed: false },
    { status: 503, retryable: true, allowed: false },
  ])('maps HTTP $status with retryable=$retryable to retry permission $allowed', async ({ status, retryable, allowed }) => {
    const message = 'planner unavailable';
    vi.stubGlobal('sessionStorage', { getItem: () => 'test' });
    vi.stubGlobal('fetch', async () => Response.json({ message, retryable }, { status }));
    try {
      const error = await post('conversation', { action: 'send', revision: 4 }).catch(error => error);
      expect(error).toBeInstanceOf(Error);
      expect(conversationError('send', error)).toBe(status === 400 ? message : '暂时无法确认消息是否送达，草稿已保留。');
      expect(canRetryPlanning('send', error)).toBe(allowed);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('distinguishes loading, submission and receipt failures without exposing transport errors', () => {
    expect(conversationError('read', new TypeError('Failed to fetch'))).toBe('暂时无法加载对话。');
    expect(conversationError('confirm', new SyntaxError())).toContain('请勿重复提交');
    expect(conversationError('receipt', new Error())).toContain('暂时无法获取创建结果');
  });

  it('keeps other actions and unknown send outcomes locked', () => {
    for (const action of ['edit', 'preview', 'confirm', 'reset'] as const) {
      expect(canRetryPlanning(action, new RetryablePlanningError())).toBe(false);
    }
    expect(canRetryPlanning('send', new TypeError('Failed to fetch'))).toBe(false);
  });

  it('returns the original send command only for retryable send failures', () => {
    const send = { action: 'send' as const, revision: 4, agent: 'codex' as const, message: '需求', projects: [repo], references: [] };
    expect(retryAfterFailure(send, new RetryablePlanningError())).toBe(send);
    expect(retryAfterFailure(send, new TypeError('Failed to fetch'))).toBeUndefined();
    expect(retryAfterFailure({ action: 'reset', revision: 4 }, new RetryablePlanningError())).toBeUndefined();
  });

  it('rebuilds a retry with the current composer state', () => {
    const failed = { action: 'send' as const, revision: 4, agent: 'codex' as const, message: '旧需求', projects: [repo], references: [issue], agentConfig: { model: 'old' } };
    expect(retryPlanningCommand(failed, {
      revision: 5, agent: 'claude', message: '新需求', projects: [docs], references: [docIssue], agentConfig: undefined,
    })).toEqual({ action: 'send', revision: 5, agent: 'claude', message: '新需求', projects: [docs], references: [docIssue] });
  });

  it('keeps the saved planner for an existing conversation unless manually overridden', () => {
    const answer: Conversation = { ...proposal, items: [], history: [{ role: 'assistant', text: '答复' }] };
    expect(resolvePlannerAgent('claude', answer)).toBe('codex');
    expect(resolvePlannerAgent('claude', proposal)).toBe('codex');
    expect(resolvePlannerAgent('codex', answer, 'claude')).toBe('claude');
  });

  it('renders the conversation landing page without an initial creation control', () => {
    const snapshot: Snapshot = { projects: [], tasks: [], runs: [], updatedAt: '' };
    const html = renderToStaticMarkup(<Chat snapshot={snapshot} template={template} />);
    expect(html).toContain('今天想完成什么任务？');
    expect(html).not.toContain('确认创建');
  });

  it('formats the exact template version with dependencies as editable planning text', () => {
    expect(templateDraft(template)).toBe([
      '规划参考：开发和并行验证 · v3', '1. 实现', '2. 回归（前置：实现）', '3. 审查（前置：实现）',
    ].join('\n'));
  });
});

describe('existing Issue references', () => {
  const scoped = [task(issue, repo), task(docIssue, docs)];

  it('resolves canonical IDs and supported links to the same ID', () => {
    expect(referenceId(` ${issue} `, scoped)).toBe(issue);
    expect(referenceId('https://github.com/ACME/Web/issues/42#discussion', scoped)).toBe(issue);
    expect(referenceId('https://gitlab.com/org/group/docs/-/issues/7?tab=notes', scoped)).toBe(docIssue);
  });

  it('rejects unknown, out-of-scope, and malformed references', () => {
    expect(referenceId(docIssue, scoped.slice(0, 1))).toBeUndefined();
    expect(referenceId('https://github.com/acme/web/pull/42', scoped)).toBeUndefined();
    expect(referenceId('https://lookalike.invalid/acme/web/issues/42', scoped)).toBeUndefined();
    expect(referenceId('https://github.com@lookalike.invalid/acme/web/issues/42', scoped)).toBeUndefined();
    expect(referenceId('https://%', scoped)).toBeUndefined();
  });
});

describe('precise plan editing', () => {
  it('supports standalone P and multiple independent prerequisites across selected repositories', () => {
    expect(planProblem([{ ...parent, dependsOn: [issue] }], [repo], [issue])).toBeUndefined();
    expect(planProblem([parent, child('T1'), child('T2', [], docs), child('T3', ['T1', 'T2', docIssue], docs)], [repo, docs], [docIssue])).toBeUndefined();
  });

  it('finds transitive cycles and labels the conflicting path', () => {
    const items = [parent, child('T1'), child('T2', ['T1']), child('T3', ['T2'])];
    expect(dependencyConflict(items, 'T1', 'T3')).toBe('循环依赖 T1 → T3 → T2 → T1');
    expect(dependencyConflict(items, 'T1', 'T1')).toBe('不能依赖自身');
    expect(dependencyConflict(items, 'T1', 'T2')).toBe('循环依赖 T1 → T2 → T1');
    expect(planProblem(items.map(item => item.ref === 'T1' ? child('T1', ['T3']) : item), [repo], [])).toContain('循环依赖');
  });

  it('rejects orphaned, reparented, unknown, and off-scope items', () => {
    expect(planProblem([parent, child('T3', ['T2'])], [repo], [])).toContain('T2');
    expect(planProblem([parent, { ...child('T1'), parentId: issue }], [repo], [issue])).toContain('父子关系无效');
    expect(planProblem([parent, child('T1', ['P'])], [repo], [])).toContain('父任务');
    expect(planProblem([{ ...parent, dependsOn: [issue] }, child('T1')], [repo], [issue])).toContain('只组织子任务');
    expect(planProblem([parent, child('T1', [docIssue])], [repo], [])).toContain(docIssue);
    expect(planProblem([parent, child('T1', [], docs)], [repo], [])).toContain('目标仓库');
    expect(planProblem([{ ...parent, ref: issue }], [repo], [issue])).toContain('编号为 P');
    expect(planProblem([parent], [], [])).toContain('选择');
  });
});

describe('creation approval', () => {
  it('requires a preview receipt, its digest, and the current valid scope', () => {
    const preview: Conversation = { ...proposal, digest: 'approved-digest', receipt: { status: 'preview', text: '', entries: [] } };
    expect(confirmationDigest(proposal, true)).toBeUndefined();
    expect(confirmationDigest(preview, true)).toBe('approved-digest');
    expect(confirmationDigest(preview, false)).toBeUndefined();
    expect(confirmationDigest(preview, true, '方案不完整')).toBeUndefined();
    expect(confirmationDigest({ ...preview, digest: undefined }, true)).toBeUndefined();
    expect(confirmationDigest({ ...preview, receipt: { status: 'uncertain', text: '', entries: [] } }, true)).toBeUndefined();
  });
});


it('displays the complete idempotency key only on an uncertain receipt', () => {
  const digest = '0123456789abcdef'.repeat(4);
  const uncertain = renderToStaticMarkup(<Receipt receipt={{ status: 'uncertain', text: '核对中', entries: [] }} digest={digest} />);
  expect(uncertain).toContain(`<code>${digest}</code>`);
  expect(uncertain).toContain('复制幂等键');
  const created = renderToStaticMarkup(<Receipt receipt={{ status: 'created', text: '已完成', entries: [] }} digest={digest} />);
  expect(created).not.toContain(digest);
});


it('uses Chinese labels for receipt entry statuses', () => {
  const entries = ['planned', 'created', 'uncertain', 'not_started'].map((status, index) => ({ ref: `T${index + 1}`, status }));
  const html = renderToStaticMarkup(<Receipt receipt={{ status: 'preview', text: '', entries }} />);
  for (const text of ['已通过预检', '已创建', '待核实', '未开始']) expect(html).toContain(`<span>${text}</span>`);
});

it('recognizes explicit confirmation messages for conversational confirm', () => {
  expect(isConfirmationMessage('确认')).toBe(true);
  expect(isConfirmationMessage('确认创建！')).toBe(true);
  expect(isConfirmationMessage('confirm')).toBe(true);
  expect(isConfirmationMessage('请把 T2 拆成两项')).toBe(false);
});

it('strips 64-char namespace prefix from displayed repository IDs', () => {
  expect(displayRepoId('737c3f403949b39b8adae7bee073569ea17a046b9a44731610ea87969efa315e:gitlab:w.src.corp.qihoo.net/fang/container/test-fangcloud-k8s'))
    .toBe('gitlab · w.src.corp.qihoo.net/fang/container/test-fangcloud-k8s');
  expect(displayRepoId('github:acme/web')).toBe('github · acme/web');
});

it('builds sparse runtime agentConfig from browser settings', () => {
  const base = { version: 1 as const, displayName: '', planner: 'claude' as const, executor: 'claude' as const, reviewBeforeRun: true, events: [], plugins: {}, bindings: [] };
  expect(runtimeAgentConfig(base, 'claude')).toBeUndefined();
  expect(runtimeAgentConfig({
    ...base,
    agentConfigs: {
      claude: { model: ' z-ai/glm-5.3-flash ', baseUrl: ' https://llm.example.invalid ', apiKey: ' temp-key ', command: ' ', args: ' ', enabled: true },
    },
  }, 'claude')).toEqual({
    model: 'z-ai/glm-5.3-flash',
    baseUrl: 'https://llm.example.invalid',
    apiKey: 'temp-key',
  });
  expect(runtimeAgentConfig({
    ...base,
    agentConfigs: {
      claude: { model: 'z-ai/glm-5.3-flash', baseUrl: 'https://llm.example.invalid', apiKey: 'temp-key', command: '', args: '', enabled: false },
    },
  }, 'claude')).toBeUndefined();
});
