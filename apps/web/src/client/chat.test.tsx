import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CONNECTOR_CATALOG } from './connectorCatalog.js';
import { isChatConnector } from '../model.js';
import type { Connector, Project, Snapshot, Task } from '../model.js';
import type { Conversation, PlanItem } from '../chatTypes.js';
import type { WorkflowTemplateSelection } from './Workflow.js';
import { invokeGoogleCalendar, invokeGoogleDrive, post, RetryablePlanningError } from './api.js';
import { HtmlPreview } from './HtmlPreview.js';
import { MarkdownContent } from './MarkdownContent.js';
import { MermaidDiagram } from './MermaidDiagram.js';
import { Chat, ComposerAction, ConnectorSubmenu, GoogleAccounts, ConnectorTraces, ThinkingBlock, TraceInspector, MessageActions, formatDurationLabel, formatMessageDayLabel, formatMessageTime, composeChatMessage, connectorDisplayName, connectorSubtitleText, connectorTraceActionLabel, displayRepoId, isConfirmationMessage, normalizeConnectors, projectMatchesConnectors, runtimeAgentConfig, shouldSubmitOnEnter, Receipt, canRetryPlanning, retryAfterFailure, retryPlanningCommand, confirmationDigest, conversationError, dependencyConflict, MAX_CHAT_MESSAGE_LENGTH, planProblem, referenceId, resolvePlannerAgent, templateDraft, upsertConnectorTrace } from './Chat.js';

const repo = 'github:acme/web';
const issue = `${repo}#42`;
const docs = 'gitlab:org/group/docs';
const docIssue = `${docs}#7`;
const task = (id: string, projectId: string): Task => ({ id, projectId, title: '已有任务', issueNumber: 42, state: '', dependsOn: [] });
const parent: PlanItem = { ref: 'P', title: '计划', project: repo, description: '验收条件', dependsOn: [] };
const child = (ref: string, dependsOn: string[] = [], project = repo): PlanItem => ({ ...parent, ref, parentId: 'P', dependsOn, project });

const template: WorkflowTemplateSelection = {
  name: 'parallel-verification',
  description: '开发和并行验证',
  steps: [
    { id: 'build', kind: 'agent', role: 'implementer', prompt: '具体实现细节' },
    { id: 'test', kind: 'agent', role: 'verifier', dependsOn: ['build'], prompt: '运行验证' },
    { id: 'review', kind: 'agent', role: 'reviewer', dependsOn: ['build'], prompt: '审查变更' },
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
  it('uses the configured planner for new and reset conversations', () => {
    const empty: Conversation = { revision: 0, history: [], items: [], projects: [], references: [], agent: 'codex' };
    expect(resolvePlannerAgent('claude', empty)).toBe('claude');
    expect(resolvePlannerAgent('codex', { ...empty, revision: 5, agent: 'claude' })).toBe('codex');
    expect(resolvePlannerAgent('claude', empty, 'codex')).toBe('codex');
  });

  it('keeps Google authorization errors separate from the local console session', async () => {
    const removeItem = vi.fn();
    vi.stubGlobal('sessionStorage', { getItem: () => 'local', removeItem });
    vi.stubGlobal('fetch', async (path: string) => Response.json({ error: '请重新授权' }, { status: path.includes('calendar') ? 401 : 403 }));
    try {
      await expect(invokeGoogleCalendar({ action: 'list_events' })).rejects.toThrow('请重新授权');
      await expect(invokeGoogleDrive({ action: 'create_folder' })).rejects.toThrow('请重新授权');
      expect(removeItem).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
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

  it('formats the workflow template with dependencies as editable planning text', () => {
    expect(templateDraft(template)).toBe([
      '工作流参考：parallel-verification',
      '开发和并行验证',
      '1. build（implementer）',
      '2. test（verifier）（前置：build）',
      '3. review（reviewer）（前置：build）',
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

describe('connector submenu and filtering', () => {
  const ghConnector: Connector = {
    id: 'conn-gh-1',
    provider: 'github',
    providerPluginId: 'tracker.github',
    connectorKind: 'tracker',
    displayName: 'GitHub',
    label: 'tracker.github',
    namespace: 'github:acme',
    host: 'github.com',
    status: 'ready',
    lastSyncAt: '刚刚',
    projectCount: 2,
    taskCount: 5,
    sources: [],
  };
  const ghDuplicate: Connector = {
    ...ghConnector,
    id: 'conn-gh-2',
    label: 'github · github.com',
    projectCount: 1,
    taskCount: 3,
  };
  const glDisabled: Connector = {
    id: 'conn-gl-off',
    provider: 'gitlab',
    providerPluginId: 'tracker.gitlab',
    connectorKind: 'tracker',
    label: 'tracker.gitlab',
    namespace: 'gitlab:corp',
    host: 'gitlab.example.com',
    enabled: false,
    status: 'disconnected',
    lastSyncAt: '',
    projectCount: 0,
    taskCount: 0,
    sources: [],
  };
  const mcpConnector: Connector = {
    id: 'mcp-docs',
    url: 'https://docs.example.org/rpc',
    provider: 'mcp',
    providerPluginId: 'mcp.custom',
    connectorKind: 'mcp',
    displayName: '内部文档 MCP',
    label: '内部文档 MCP',
    namespace: 'mcp:docs',
    toolCount: 12,
    status: 'ready',
    lastSyncAt: '',
    projectCount: 0,
    taskCount: 0,
    sources: [],
  };

  it('deduplicates connectors by provider/host and filters out disabled ones', () => {
    const normalized = normalizeConnectors([ghConnector, ghDuplicate, glDisabled, mcpConnector]);
    expect(normalized).toHaveLength(2);
    expect(normalized[0].projectCount).toBe(3);
    expect(normalized[0].taskCount).toBe(8);
    expect(normalized[1].id).toBe('mcp-docs');
  });

  it('separates visible switches from selectable connectors and keeps sources and unverified OAuth out', () => {
    const off = { ...mcpConnector, id: 'off', displayName: '已关闭', enabled: false };
    const pending = { ...mcpConnector, id: 'pending', displayName: 'Notion', providerPluginId: 'connector.notion' };
    const connectors = [ghConnector, mcpConnector, off, pending];
    expect(connectors.filter(isChatConnector)).toEqual([mcpConnector]);
    const html = renderToStaticMarkup(<ConnectorSubmenu connectors={connectors} selectedIds={['mcp-docs', 'off']}
      onToggle={vi.fn()} onAdd={vi.fn()} setConnectors={vi.fn()} onManage={vi.fn()} />);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html.match(/role="switch"/g)).toHaveLength(2);
    expect(html).toContain('启用 已关闭');
    expect(html).toContain('内部文档 MCP');
    expect(html).toContain('添加连接器');
    expect(html).toContain('管理连接器');
    expect(html).toContain('搜索连接器');
    expect(html).not.toContain('GitHub');
    expect(html).not.toContain('Notion');
    expect(html).not.toContain('mcp.custom');
    expect(connectorDisplayName({ ...ghConnector, displayName: undefined })).toBe('GitHub');
    expect(connectorSubtitleText(ghConnector)).toBe('github.com · 已连接');
  });

  it.each([['google-calendar', 'Google Calendar'], ['google-drive', 'Google Drive']])('provides a separate %s account menu', (id, name) => {
    const connector = { ...mcpConnector, id, providerPluginId: `connector.${id}`, displayName: name, authStatus: 'verified' as const };
    const actions = { onToggle: vi.fn(), setConnectors: vi.fn(), onManage: vi.fn() };
    const menu = (enabled: boolean) => renderToStaticMarkup(<ConnectorSubmenu connectors={[{ ...connector, enabled }]} selectedIds={[id]} onAdd={vi.fn()} {...actions} />);
    expect(menu(true)).toContain(`aria-label="${name} 账户"`);
    expect(menu(false)).not.toContain(`aria-label="${name} 账户"`);
    const card = renderToStaticMarkup(<GoogleAccounts connector={connector} selected busy={false} onClose={vi.fn()} onLogin={vi.fn()}
      account={{ connected: true, email: 'dev@example.org', scopes: [], hasReadonly: true, hasWrite: false }} {...actions} />);
    for (const label of [`启用 ${name}`, `${name} 账户`, 'dev@example.org', 'lucide-check', '连接另一个账户', '管理连接器']) expect(card).toContain(label);
    expect(card).not.toContain('Gmail');
  });

  it('keeps account and hover management actions separate from the row and switch', () => {
    const gmail = { ...mcpConnector, id: 'mail', providerPluginId: 'connector.gmail', displayName: 'Gmail', authStatus: 'verified' as const };
    const actions = { onToggle: vi.fn(), setConnectors: vi.fn(), onManage: vi.fn() };
    const menu = renderToStaticMarkup(<ConnectorSubmenu connectors={[gmail, ghConnector]} selectedIds={['mail']} onAdd={vi.fn()} {...actions} />);
    const previews = menu.split('afk-chat-connector-preview')[1].split('</button>')[0];
    expect(previews.match(/<svg /g)).toHaveLength(2);
    // tracker.github is not the GitHub app; only Gmail is configured.
    const available = CONNECTOR_CATALOG.filter(entry => entry.implemented && entry.id !== 'gmail');
    expect(previews).toContain(`<small>+${available.length}</small>`);
    expect(menu).toMatch(/<\/button><button[^>]+aria-label="管理 Gmail"[^>]*><svg[^>]+lucide-sliders-horizontal/);
    const css = readFileSync(new URL('./chat.css', import.meta.url), 'utf8');
    expect(css).toMatch(/li:is\(:hover, :focus-within\) \.afk-chat-connector-manage\s*\{\s*opacity: 1/);
    expect(menu).toContain('aria-haspopup="dialog" aria-expanded="false"');
    expect(menu).not.toContain('role="switch"');
    const card = renderToStaticMarkup(<GoogleAccounts connector={gmail} selected busy={false} onClose={vi.fn()} onLogin={vi.fn()}
      account={{ connected: true, email: 'alex@example.org', scopes: [], hasReadonly: true, hasSend: false }} {...actions} />);
    expect(card).toContain('aria-label="Gmail 账户"');
    expect(card).toContain('aria-label="启用 Gmail"');
    expect(card).toContain('>A</span>');
    expect(card).toContain('alex@example.org');
    expect(card).toContain('lucide-check');
    expect(card).toContain('连接另一个账户');
    expect(card).toContain('管理连接器');
  });

  it('filters repositories by selected tracker connectors while keeping MCP neutral', () => {
    const ghProject: Project = { id: 'github:acme/web', name: 'web', platform: 'github', host: 'github.com', connectorId: 'conn-gh-1' };
    const glProject: Project = { id: 'gitlab:corp/api', name: 'api', platform: 'gitlab', host: 'gitlab.example.com' };
    expect(projectMatchesConnectors(ghProject, [ghConnector])).toBe(true);
    expect(projectMatchesConnectors(glProject, [ghConnector])).toBe(false);
    expect(projectMatchesConnectors(ghProject, [mcpConnector])).toBe(true);
    expect(projectMatchesConnectors(glProject, [mcpConnector])).toBe(true);
  });

  it('preserves connectorIds when rebuilding a retry send command', () => {
    const failed = { action: 'send' as const, revision: 1, agent: 'codex' as const, message: 'old', projects: [repo], references: [], connectorIds: ['conn-gh-1'] };
    expect(retryPlanningCommand(failed, {
      revision: 2, agent: 'codex', message: 'new', projects: [repo], references: [], connectorIds: ['conn-gh-1', 'mcp-docs'],
    })).toMatchObject({ connectorIds: ['conn-gh-1', 'mcp-docs'] });
    expect(retryPlanningCommand(failed, { ...failed, connectorIds: [] })).not.toHaveProperty('connectorIds');
  });

  it('shows auth failure hint without leaking internal IDs and keeps manage action available', () => {
    const failedConnector: Connector = {
      ...mcpConnector,
      id: 'mcp-figma',
      providerPluginId: 'mcp.figma.internal',
      displayName: 'Figma',
      authStatus: 'failed',
      status: 'error',
    };
    const html = renderToStaticMarkup(
      <ConnectorSubmenu
        connectors={[failedConnector]}
        selectedIds={[]}
        onToggle={() => {}}
        onAdd={vi.fn()} setConnectors={vi.fn()} onManage={vi.fn()}
      />,
    );
    expect(html).toContain('data-auth-failed="true"');
    expect(html).toContain('认证失败 · 请前往设置');
    expect(html).toContain('管理连接器');
    expect(html).not.toContain('mcp.figma.internal');
    expect(html).not.toContain('mcp-figma');
    expect(connectorSubtitleText(failedConnector)).toBe('认证失败 · 请前往设置');
  });

  it('renders natural-language connector steps without exposing raw tool names', () => {
    const event = { type: 'connector', connectorId: 'notes', displayName: 'Notion', action: 'notion-search', status: 'running' } as const;
    let traces = upsertConnectorTrace([], { ...event, action: 'tools/list', callId: '1', status: 'done', durationMs: 110, message: '已读取 3 项能力' });
    traces = upsertConnectorTrace(traces, { ...event, callId: '2' });
    traces = upsertConnectorTrace(traces, { ...event, callId: '3', action: 'unknown_internal_rpc', status: 'done', durationMs: 2414, message: '已返回 1191 个字符' });
    traces = upsertConnectorTrace(traces, { ...event, callId: '4' });
    traces = upsertConnectorTrace(traces, { ...event, callId: '2', status: 'error', durationMs: 27, message: '工具调用失败' });
    const html = renderToStaticMarkup(<ConnectorTraces traces={traces} />);
    expect(html).toContain('读取 Notion 可用能力');
    expect(html).toContain('检索 Notion 内容');
    expect(html).toContain('调用 Notion');
    expect(html).toContain('0.1s');
    expect(html).toContain('2.4s');
    expect(html).toContain('失败');
    expect(html).not.toContain('tools/list');
    expect(html).not.toContain('notion-search');
    expect(html).not.toContain('afk-chat-trace-io');
    expect(html).not.toContain('unknown_internal_rpc');
    expect(html).not.toContain('已返回 1191 个字符');
    expect(html).toContain('data-status="running"');
    expect(html).toContain('data-status="error"');
  });

  it('collapses completed connector traces into a concise Manus-style summary', () => {
    const traces = [
      { callId: '1', connectorId: 'gmail', displayName: 'Gmail', action: 'tools/list', status: 'done' as const, durationMs: 110, message: '已读取 3 项能力' },
      { callId: '2', connectorId: 'notes', displayName: 'Notion', action: 'tools/list', status: 'done' as const, durationMs: 3453, message: '已读取 5 项能力' },
      { callId: '3', connectorId: 'gmail', displayName: 'Gmail', action: 'gmail_list_messages', status: 'done' as const, durationMs: 2414, message: '已返回 1191 个字符' },
      { callId: '4', connectorId: 'notes', displayName: 'Notion', action: 'notion-search', status: 'done' as const, durationMs: 988, message: '已返回 594 个字符' },
    ];
    const html = renderToStaticMarkup(<ConnectorTraces traces={traces} />);
    expect(html).toContain('已调用 Gmail、Notion · 2 项操作');
    expect(html).not.toContain('tools/list');
    expect(html).not.toContain('gmail_list_messages');
    expect(html).not.toContain('notion-search');
    expect(html).not.toContain('已返回 1191 个字符');
    expect(html).not.toContain(' open=""');
  });

  it('tracks connector streaming trace events by connectorId and action', () => {
    const started = upsertConnectorTrace([], {
      type: 'connector',
      connectorId: 'mcp-figma',
      displayName: 'Figma',
      action: '读取设计稿',
      status: 'running',
    });
    expect(started).toEqual([
      { connectorId: 'mcp-figma', displayName: 'Figma', action: '读取设计稿', status: 'running' },
    ]);

    const completed = upsertConnectorTrace(started, {
      type: 'connector',
      connectorId: 'mcp-figma',
      displayName: 'Figma',
      action: '读取设计稿',
      status: 'done',
      durationMs: 320,
    });
    expect(completed).toEqual([
      { connectorId: 'mcp-figma', displayName: 'Figma', action: '读取设计稿', status: 'done', durationMs: 320 },
    ]);

    const withError = upsertConnectorTrace(completed, {
      type: 'connector',
      connectorId: 'mcp-figma',
      displayName: 'Figma',
      action: '读取组件树',
      status: 'error',
      durationMs: 120,
      message: '请求超时',
    });
    expect(withError).toHaveLength(2);
    expect(withError[1]).toEqual({
      connectorId: 'mcp-figma',
      displayName: 'Figma',
      action: '读取组件树',
      status: 'error',
      durationMs: 120,
      message: '请求超时',
    });
  });

  it('formats Manus-style timestamps, durations, and message action bar', () => {
    const now = new Date('2026-12-24T12:00:00');
    const todayIso = new Date('2026-12-24T11:40:00').toISOString();
    const yesterdayIso = new Date('2026-12-23T18:05:00').toISOString();
    expect(formatMessageTime(todayIso)).toBe('11:40');
    expect(formatMessageDayLabel(todayIso, now)).toBe('今天 11:40');
    expect(formatMessageDayLabel(yesterdayIso, now)).toBe('昨天 18:05');
    expect(formatDurationLabel(17_000)).toBe('工作了 17s');
    expect(formatDurationLabel(75_000)).toBe('工作了 1m 15s');

    const html = renderToStaticMarkup(
      <MessageActions role="assistant" text="测试内容" createdAt={todayIso} onRetry={() => {}} />,
    );
    expect(html).toContain('aria-label="复制"');
    expect(html).toContain('aria-label="重新生成"');
    expect(html).toContain('11:40');
  });

  it('renders compact rows in ConnectorTraces and opens full I/O inside TraceInspector', () => {
    const traces = [
      {
        callId: '1',
        connectorId: 'gmail',
        displayName: 'Gmail',
        action: 'gmail_list_messages',
        status: 'done' as const,
        durationMs: 380,
        input: '{\n  "query": "is:unread"\n}',
        output: '找到 3 封未读邮件',
      },
    ];
    const listHtml = renderToStaticMarkup(
      <ConnectorTraces
        defaultOpen
        groupKey="g1"
        activeTraceKey="g1::1"
        traces={traces}
        onInspectTrace={() => {}}
      />,
    );
    expect(listHtml).toContain('afk-chat-trace-row');
    expect(listHtml).toContain('data-selected="true"');
    expect(listHtml).toContain('0.4s');
    expect(listHtml).not.toContain('找到 3 封未读邮件');
    expect(listHtml).not.toContain('afk-chat-trace-io-pre');

    const inspectorHtml = renderToStaticMarkup(
      <TraceInspector
        selection={{ groupKey: 'g1', traceKey: 'g1::1', trace: traces[0], groupTraces: traces, index: 0 }}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );
    expect(inspectorHtml).toContain('afk-chat-inspector');
    expect(inspectorHtml).toContain('参数');
    expect(inspectorHtml).toContain('结果');
    expect(inspectorHtml).toContain('is:unread');
    expect(inspectorHtml).toContain('找到 3 封未读邮件');
    expect(inspectorHtml).toContain('0.4s');
    expect(listHtml).not.toContain('is:unread');
  });

  it('renders the configured badge, icon and field order for a non-repository list', () => {
    const trace = {
      callId: 'build', connectorId: 'ci', displayName: 'CI', action: 'search_builds', status: 'done' as const,
      output: JSON.stringify([{ name: 'build 17', state: 'ok', retries: 0, runner: 'linux', stargazers_count: 45 }]),
    };
    const html = renderToStaticMarkup(
      <TraceInspector selection={{ groupKey: 'g', traceKey: 'g::build', trace, groupTraces: [trace], index: 0 }}
        onSelect={() => {}} onClose={() => {}}
        schemas={[{ match: 'search_builds', view: 'list', listLabel: '构建',
          badges: [{ field: 'state', labels: { ok: '通过' } }],
          metadata: [
            { type: 'text', field: 'runner' },
            { type: 'number', field: 'retries', label: '重试', icon: 'circle-dot' },
          ],
        }]} />,
    );
    expect(html).toContain('1 个构建');
    expect(html).toContain('通过');
    expect(html).toContain('lucide-circle-dot');
    expect(html).toMatch(/linux.*重试 0/);
    expect(html).not.toContain('Stars');
  });

  it('shows repository metadata and links to PRs without inventing a separate PR count', () => {
    const trace = {
      callId: 'repo', connectorId: 'gh', displayName: 'GitHub', action: 'search_repositories', status: 'done' as const,
      output: JSON.stringify({ total_count: 24, _truncated: true, _totalCount: 24, items: [{
        name: 'web', full_name: 'acme/web', private: false, html_url: 'https://github.com/acme/web',
        language: 'TypeScript', default_branch: 'main', stargazers_count: 4, forks_count: 0,
        open_issues_count: 22, updated_at: '2024-02-01T12:00:00Z',
      }] }),
    };
    const html = renderToStaticMarkup(
      <TraceInspector selection={{ groupKey: 'g', traceKey: 'g::repo', trace, groupTraces: [trace], index: 0 }}
        onSelect={() => {}} onClose={() => {}} />,
    );
    expect(html).toContain('24 个仓库');
    expect(html).toContain('已显示 1 个');
    expect(html).toContain('acme/web');
    expect(html).toContain('Public');
    expect(html).toContain('TypeScript');
    expect(html).toContain('#3178c6');
    expect(html).toContain('main');
    expect(html).toContain('Stars 4');
    expect(html).toContain('Forks 0');
    expect(html).toContain('未关闭的 Issue 和 PR 合计');
    expect(html).toContain('>22</span>');
    expect(html).not.toContain('Issue + PR');
    expect(html).toContain('href="https://github.com/acme/web/pulls"');
    expect(html).not.toContain('Pull Requests 0');
  });

  it('renders single email detail card and unwraps MCP text envelopes in TraceInspector', () => {
    const singleMail = {
      callId: 'm1',
      connectorId: 'gmail',
      displayName: 'Gmail',
      action: 'gmail_get_message',
      status: 'done' as const,
      input: JSON.stringify({ id: 'abc123' }),
      output: JSON.stringify({
        message: {
          id: 'abc123',
          subject: 'Your security code',
          from: 'Vercel <system@vercel.com>',
          date: 'Wed, 23 Dec 2026 15:11:24 +0000',
          labelIds: ['INBOX'],
          body: 'Use code 123456',
        },
      }),
    };
    const mailHtml = renderToStaticMarkup(
      <TraceInspector
        selection={{ groupKey: 'g', traceKey: 'g::m1', trace: singleMail, groupTraces: [singleMail], index: 0 }}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );
    expect(mailHtml).toContain('afk-chat-email-detail');
    expect(mailHtml).toContain('Your security code');
    expect(mailHtml).toContain('Use code 123456');
    expect(mailHtml).not.toContain('afk-chat-code-copy-btn');

    const notionSearch = {
      callId: 'n1',
      connectorId: 'notion',
      displayName: 'Notion',
      action: 'notion-search',
      status: 'done' as const,
      output: JSON.stringify({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              results: [
                { id: 'p1', title: 'MCP 指南', url: 'https://app.notion.com/p/1', path: '设计文档', highlight: '标准**验证**流程' },
              ],
            }),
          },
        ],
      }),
    };
    const notionHtml = renderToStaticMarkup(
      <TraceInspector
        selection={{ groupKey: 'g', traceKey: 'g::n1', trace: notionSearch, groupTraces: [notionSearch], index: 0 }}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );
    expect(notionHtml).toContain('afk-chat-result-card');
    expect(notionHtml).toContain('MCP 指南');
    expect(notionHtml).toContain('设计文档');
    expect(notionHtml).toContain('标准验证流程');

    const htmlMail = {
      callId: 'm-html',
      connectorId: 'gmail',
      displayName: 'Gmail',
      action: 'gmail_get_message',
      status: 'done' as const,
      output: JSON.stringify({
        message: {
          subject: 'HiFox 验证码：350463',
          from: 'HiFox <no-reply@hifox.com>',
          date: 'Wed, 23 Dec 2026 15:11:24 +0000',
          body: '<div style="background:#f3f4f6;"><div>350463</div></div>',
        },
      }),
    };
    const htmlMailMarkup = renderToStaticMarkup(
      <TraceInspector
        selection={{ groupKey: 'g', traceKey: 'g::m-html', trace: htmlMail, groupTraces: [htmlMail], index: 0 }}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );
    expect(htmlMailMarkup).toContain('afk-chat-email-frame');
    expect(htmlMailMarkup).toContain('sandbox=""');
    expect(htmlMailMarkup).toContain('referrerPolicy="no-referrer"');
    expect(htmlMailMarkup).not.toContain('allow-scripts');
    expect(htmlMailMarkup).toContain('>HTML<');
    expect(htmlMailMarkup).toContain('>原文<');
  });

  it('renders an inline animated ThinkingBlock and distinguishes Vercel tool labels', () => {
    const html = renderToStaticMarkup(<ThinkingBlock text="先检查已挂载的连接器权限，再汇总报告。" defaultOpen />);
    expect(html).toContain('思考过程');
    expect(html).toContain('先检查已挂载的连接器权限');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('afk-collapse');
    expect(html).toContain('data-open="true"');
    expect(connectorTraceActionLabel('Vercel', 'create_sandbox')).toBe('操作 Vercel 沙箱');
    expect(connectorTraceActionLabel('Vercel', 'list_projects')).toBe('查询 Vercel 项目');
    expect(connectorTraceActionLabel('Vercel', 'list_deployments')).toBe('查询 Vercel 部署');
  });

  it('keeps HTML and Mermaid in stable source mode while streaming to prevent iframe reload jitter', () => {
    const htmlDoc = '<!DOCTYPE html><html><body><h1>报告</h1></body></html>';
    const streamingHtml = renderToStaticMarkup(<HtmlPreview code={htmlDoc} streaming />);
    expect(streamingHtml).toContain('生成中…');
    expect(streamingHtml).not.toContain('<iframe');
    const finishedHtml = renderToStaticMarkup(<HtmlPreview code={htmlDoc} />);
    expect(finishedHtml).toContain('<iframe');
    expect(finishedHtml).toContain('HTML 预览');

    const streamingMermaid = renderToStaticMarkup(<MermaidDiagram code="flowchart LR\nA-->B" streaming />);
    expect(streamingMermaid).toContain('生成中…');
    expect(streamingMermaid).toContain('afk-mermaid-source');
  });

  it('unwraps an outer markdown code fence so reports render as rich formatted Markdown', () => {
    const wrapped = '```markdown\n## 简报\n\n| 栏目 | 主题 |\n| --- | --- |\n| AI | 发布 |\n```';
    const html = renderToStaticMarkup(<MarkdownContent source={wrapped} />);
    expect(html).toContain('<h2>简报</h2>');
    expect(html).toContain('<table>');
    expect(html).not.toContain('<pre>');

    const nested = '````markdown\n## 外层\n\n```mermaid\nflowchart LR\nA-->B\n```\n````';
    const nestedHtml = renderToStaticMarkup(<MarkdownContent source={nested} streaming />);
    expect(nestedHtml).toContain('<h2>外层</h2>');
    expect(nestedHtml).toContain('生成中…');

    const codeHtml = renderToStaticMarkup(<MarkdownContent source={'```ts\nconst x = 1;\n```'} />);
    expect(codeHtml).toContain('afk-code-card');
    expect(codeHtml).toContain('aria-label="复制代码"');
    expect(codeHtml).toContain('>ts<');
  });
});
