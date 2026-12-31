import { getGoogleCalendarStatus } from './googleCalendarConnector.js';
import { getGoogleDriveStatus } from './googleDriveConnector.js';
import { invoke as invokeOAuth } from './builtinOAuthMcp.js';
import { oauthProviders } from '../builtinOAuthSpecs.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createConnectorGateway } from './connectorGateway.js';
import { clearChatMcpToolsCache } from './chatMcp.js';
import { getGmailConnectorStatus, invokeGmailAction } from './gmailConnector.js';
import { invokeNotionAction } from './notionConnector.js';
import { openConversation } from './conversation.js';
import { InputError, RetryablePlanningError } from './inputError.js';
import { runAgentTurn as plan } from './agentRunner.js';
import { syncManifest } from './manifest.js';
import type { PlanItem } from '../chatTypes.js';

vi.mock('./googleCalendarConnector.js', () => ({ getGoogleCalendarStatus: vi.fn(), invokeGoogleCalendarAction: vi.fn() }));
vi.mock('./googleDriveConnector.js', () => ({ getGoogleDriveStatus: vi.fn(), invokeGoogleDriveAction: vi.fn() }));
vi.mock('./builtinOAuthMcp.js', () => ({ invoke: vi.fn() }));
vi.mock('./gmailConnector.js', () => ({ getGmailConnectorStatus: vi.fn(), invokeGmailAction: vi.fn() }));
vi.mock('./notionConnector.js', async original => ({ ...await original<typeof import('./notionConnector.js')>(), invokeNotionAction: vi.fn() }));
vi.mock('./agentRunner.js', async original => ({ ...await original<typeof import('./agentRunner.js')>(), runAgentTurn: vi.fn() }));
vi.mock('./manifest.js', () => ({ syncManifest: vi.fn() }));
vi.mock('./inventory.js', () => ({ readInventory: async () => ({
  projects: projects.flatMap(id => [
    { id, platform: id.split(':')[0] },
    { id: `${namespace}:${id}`, platform: id.split(':')[0], connectorId: id },
  ]),
  connectors: [
    ...['calendar', 'drive'].map(id => ({ id, providerPluginId: `connector.google-${id}`, connectorKind: 'mcp', authStatus: 'verified', enabled: true, accessLevel: 'readonly', displayName: id })),
    { id: 'pending', providerPluginId: 'connector.google-drive', connectorKind: 'mcp', authStatus: 'unverified', credentialConfigured: true, displayName: 'Drive' },
    { id: 'mail', connectorKind: 'mcp', authStatus: 'verified', providerPluginId: 'connector.gmail', enabled: true, accessLevel: 'readonly', displayName: 'Gmail' },
    { id: 'off', providerPluginId: 'connector.gmail', enabled: false },
    ...oauthProviders.map(p => ({ id: p.id, connectorKind: 'mcp', providerPluginId: p.pluginId, enabled: true, accessLevel: 'readonly', authStatus: 'verified', displayName: p.name })),
    { id: 'notes', connectorKind: 'mcp', authStatus: 'verified', providerPluginId: 'connector.notion', enabled: true, accessLevel: 'readwrite', displayName: 'Notion' },
    ...['docs', 'failed', 'disabled', 'unselected'].map(id => ({
      id, displayName: id, connectorKind: 'mcp', transport: 'http', url: 'https://docs.example/rpc',
      enabled: id !== 'disabled', authStatus: id === 'failed' ? 'failed' : 'verified',
    })),
  ],
  providers: projects.map(connectorId => ({ connectorId })),
  tasks: ['', `${namespace}:`].map(prefix => ({ id: prefix + existing, title: 'ready', projectId: prefix + projects[0] })),
}) }));
const projects = ['github:org/app', 'gitlab:org/api'];
const existing = `${projects[0]}#17`;
const items: PlanItem[] = ['P', 'T1', 'T2', 'T3'].map((ref, i) => ({
  ref, project: projects[i % 2], title: ref, description: 'Done when verified.',
  dependsOn: i === 3 ? ['T1', 'T2', existing] : [], ...(i ? { parentId: 'P' } : {}),
}));
const send = { action: 'send', agent: 'codex', message: 'plan', projects, references: [existing, existing], revision: 0 } as const;
let store: ReturnType<typeof openConversation>;
let namespace: string;
const signal = new AbortController().signal;
beforeEach(() => {
  clearChatMcpToolsCache();
  namespace = randomBytes(32).toString('hex');
  store = openConversation(namespace);
  vi.mocked(plan).mockResolvedValue({ text: 'proposal', items });
  vi.mocked(syncManifest).mockImplementation(async (_items, _key, dry) => ({ status: dry ? 'preview' : 'created', text: 'ok', entries: [] }));
});
afterEach(() => { store.close(); vi.resetAllMocks(); });
const start = () => store.change({ ...send, references: [...send.references] }, signal);

it('probes capabilities without reading mail, mounts them only while planning and then revokes access', async () => {
  const emit = vi.fn();
  vi.mocked(getGmailConnectorStatus).mockResolvedValue({ connected: true, scopes: [], hasReadonly: true, hasSend: false });
  let url = '';
  vi.mocked(plan).mockImplementationOnce(async (_input, _signal, _emit, config) => {
    const { mail } = config!.mcpServers;
    url = mail.url;
    const response = await fetch(url, { method: 'POST', headers: { ...mail.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
    expect(response.status).toBe(200);
    return { text: 'ok' };
  });
  vi.mocked(invokeNotionAction).mockResolvedValue({ ok: true, status: 200, data: { result: {
    tools: [{ name: 'search', description: 'hidden' }, { name: 'ntn_hidden' }],
  } } });
  const result = await store.change({ ...send, references: [existing], connectorIds: ['mail', 'off', 'notes'] }, signal, emit);
  expect(result.connectorIds).toEqual(['mail', 'notes']);
  await expect(fetch(url)).rejects.toThrow();
  expect(invokeGmailAction).not.toHaveBeenCalled();
  expect(invokeNotionAction).toHaveBeenCalledWith('tools/list', {}, 'readwrite', expect.any(Object));
  const contexts = vi.mocked(plan).mock.calls[0][0].connectors!;
  expect(contexts).toHaveLength(2);
  expect(contexts[0].summary).toContain('gmail_list_messages');
  expect(contexts[1]).toMatchObject({ toolCount: 1, summary: expect.stringContaining('search') });
  expect(JSON.stringify(contexts)).not.toContain('hidden');
  const traces = emit.mock.calls.flat().filter(e => e.type === 'connector');
  expect(traces).toEqual([]);
  expect(JSON.stringify([traces, store.current()])).not.toMatch(/hidden|sender|report|search/);
});

it('revokes the mounted session even when the planner fails', async () => {
  vi.mocked(getGmailConnectorStatus).mockResolvedValue({ connected: true, scopes: [], hasReadonly: true, hasSend: false });
  vi.mocked(plan).mockRejectedValueOnce(new InputError('cancelled'));
  await expect(store.change({ ...send, references: [], connectorIds: ['mail'] }, signal)).rejects.toThrow(RetryablePlanningError);
  const { mail } = vi.mocked(plan).mock.calls[0][3]!.mcpServers;
  expect(mail.headers.Authorization.length).toBe(0);
  await expect(fetch(mail.url)).rejects.toThrow();
});

it('keeps provider exceptions and JSON-RPC errors private and still plans', async () => {
  const emit = vi.fn();
  vi.mocked(getGmailConnectorStatus).mockRejectedValue(new Error('hidden'));
  vi.mocked(invokeNotionAction).mockResolvedValue({ ok: true, status: 200, data: { error: { message: 'hidden' } } });
  await store.change({ ...send, references: [existing], connectorIds: ['mail', 'notes'] }, signal, emit);
  const contexts = vi.mocked(plan).mock.calls[0][0].connectors!;
  expect(contexts.map(c => c.summary)).toEqual([expect.stringContaining('失败'), expect.stringContaining('失败')]);
  expect(emit.mock.calls.flat().filter(e => e.type === 'connector')).toEqual([]);
  expect(JSON.stringify([contexts, emit.mock.calls])).not.toContain('hidden');
});

it('reports only a safe failed probe summary and revokes the session before planning', async () => {
  const detail = randomBytes(32).toString('hex');
  const fetchImpl = vi.fn(async () => Response.json({ error: detail }, { status: 503 }));
  const gateway = createConnectorGateway({ fetchImpl });
  store.close();
  store = openConversation(namespace, { gateway });
  const emit = vi.fn();
  vi.mocked(plan).mockImplementationOnce(async input => {
    expect(gateway.activeSessions()).toBe(0);
    expect(input.connectors).toMatchObject([{ id: 'docs', summary: '读取失败（HTTP 503）' }]);
    expect(JSON.stringify(input).includes(detail)).toBe(false);
    return { text: 'ok' };
  });
  const saved = await store.change({ ...send, references: [], connectorIds: ['docs', 'failed', 'disabled'] }, signal, emit);
  expect(saved.connectorIds).toEqual(['docs']);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(invokeGmailAction).not.toHaveBeenCalled();
  expect(invokeNotionAction).not.toHaveBeenCalled();
  const traces = emit.mock.calls.flat().filter(event => event.type === 'connector');
  expect(traces).toEqual([]);
  expect(JSON.stringify(traces).includes(detail)).toBe(false);
});

it('allows questions across connectors without granting a write target', async () => {
  vi.mocked(plan).mockResolvedValueOnce({ text: '在的' });
  const command = { ...send, message: '在吗？', projects: projects.map(id => `${namespace}:${id}`), references: [] };
  const answer = await store.change(command, signal);
  expect(answer.connectorId).toBeUndefined();
  expect(answer.history.at(-1)?.text).toBe('在的');
  vi.mocked(plan).mockResolvedValueOnce({ text: 'proposal', items: [{ ...items[0], project: command.projects[0] }] });
  await expect(store.change({ ...command, revision: 1 }, signal)).rejects.toThrow('多个连接器');
  expect(syncManifest).not.toHaveBeenCalled();
});

it('validates aggregate project and issue IDs without losing the connector scope before preview', async () => {
  const project = `${namespace}:${projects[0]}`;
  const reference = `${namespace}:${existing}`;
  const proposal = [{ ...items[0], project, dependsOn: [reference] }];
  vi.mocked(plan).mockResolvedValueOnce({ text: 'proposal', items: proposal });
  const answer = await store.change({ ...send, projects: [project], references: [reference] }, signal);
  expect(answer.items).toEqual(proposal);
  expect(syncManifest).not.toHaveBeenCalled();
  const preview = await store.change({ action: 'preview', revision: answer.revision }, signal);
  expect(syncManifest).toHaveBeenCalledWith([{ ...items[0], dependsOn: [existing] }], preview.digest, true, namespace, projects[0]);
});

it('requires explicit approval of the current preview and preserves one receipt after reopening', async () => {
  expect((await start()).references).toEqual([existing]);
  expect(syncManifest).not.toHaveBeenCalled();
  await expect(store.change({ action: 'confirm', digest: 'fake', revision: 1 }, signal)).rejects.toThrow('预检');
  const preview = await store.change({ action: 'preview', revision: 1 }, signal);
  const confirm = { action: 'confirm', revision: preview.revision, digest: preview.digest! } as const;
  expect(syncManifest).toHaveBeenCalledWith(items, preview.digest, true, undefined);
  const concurrent = await Promise.allSettled([store.change(confirm, signal), store.change(confirm, signal)]);
  expect(concurrent.every(r => r.status === 'fulfilled')).toBe(true);
  store.close();
  store = openConversation(namespace);
  expect((await store.change(confirm, signal)).receipt?.status).toBe('created');
  expect(syncManifest).toHaveBeenCalledTimes(2);
});

it('rejects cycles, foreign references, disallowed projects and stale approvals', async () => {
  await start();
  const preview = await store.change({ action: 'preview', revision: 1 }, signal);
  const edit = (patch: Partial<PlanItem>) => store.change({ action: 'edit', revision: 2, items: items.map(i => i.ref === 'T1' ? { ...i, ...patch } : i) }, signal);
  await expect(edit({ dependsOn: ['T3'] })).rejects.toThrow('循环');
  await expect(edit({ dependsOn: ['github:org/app#19'] })).rejects.toThrow('前置');
  await expect(edit({ project: 'github:org/other' })).rejects.toThrow('范围');
  expect((await edit({ title: 'Updated' })).digest).toBeUndefined();
  await expect(store.change({ action: 'confirm', revision: 2, digest: preview.digest! }, signal)).rejects.toThrow('已更新');
  expect(syncManifest).toHaveBeenCalledTimes(1);
});

it('lets a rejected plan retry the same revision without changing the conversation', async () => {
  const previous = await start();
  const retry = () => store.change({ ...send, revision: previous.revision, references: [existing] }, signal);
  vi.mocked(plan).mockRejectedValueOnce(new InputError('planner unavailable'));
  await expect(retry()).rejects.toBeInstanceOf(RetryablePlanningError);
  vi.mocked(plan).mockResolvedValueOnce({ text: 'bad', items: [items[1]] });
  await expect(retry()).rejects.toBeInstanceOf(RetryablePlanningError);
  expect(store.current()).toEqual(previous);
  expect((await retry()).revision).toBe(previous.revision + 1);
  await expect(retry()).rejects.toThrow('已更新');
});

it.each(['rejected', 'successful'])('requires a fresh read if another writer wins during a %s plan', async outcome => {
  vi.mocked(plan).mockImplementationOnce(async () => {
    await store.change({ action: 'reset', revision: 0 }, signal);
    if (outcome === 'rejected') throw new InputError('planner unavailable');
    return { text: 'late', items };
  });
  const result = start();
  await expect(result).rejects.toThrow('已更新');
  await expect(result).rejects.not.toBeInstanceOf(RetryablePlanningError);
  expect(store.current()).toMatchObject({ revision: 1, history: [] });
});

it('does not expose unexpected planner errors as retryable input errors', async () => {
  const internal = new Error('private');
  vi.mocked(plan).mockRejectedValueOnce(internal);
  await expect(start()).rejects.toBe(internal);
});

it('drops a late model reply after cancellation and does not save a malformed proposal', async () => {
  const cancel = new AbortController();
  vi.mocked(plan).mockImplementationOnce(async () => { cancel.abort(); return { text: 'late', items }; });
  await expect(store.change({ ...send, references: [existing] }, cancel.signal)).rejects.toThrow();
  vi.mocked(plan).mockResolvedValueOnce({ text: 'bad', items: [items[1]] });
  await expect(start()).rejects.toThrow('主任务');
  expect(store.current().revision).toEqual(0);
});

it('keeps a pending write reserved across reloads and does not automatically retry an unknown result', async () => {
  await start();
  const preview = await store.change({ action: 'preview', revision: 1 }, signal);
  const confirm = { action: 'confirm', digest: preview.digest!, revision: preview.revision } as const;
  vi.mocked(syncManifest).mockImplementationOnce(async () => {
    const other = openConversation(namespace);
    try {
      const { revision } = other.current();
      await expect(other.change({ action: 'reset', revision }, signal)).rejects.toThrow('待核实');
    } finally { other.close(); }
    throw new Error('response lost');
  });
  expect((await store.change(confirm, signal)).receipt?.status).toBe('uncertain');
  expect((await store.change(confirm, signal)).receipt?.status).toBe('uncertain');
  expect(syncManifest).toHaveBeenCalledTimes(2);
});

it('persists clarify cards, reloads them from SQLite, and expires prior interactive cards on next turn', async () => {
  vi.mocked(plan).mockResolvedValueOnce({
    text: '请确认粒度',
    clarify: [{
      id: 'granularity',
      prompt: '拆到什么粒度？',
      mode: 'single',
      allowOther: true,
      options: [
        { id: 'single', label: '单个任务' },
        { id: 'split', label: '父子拆分' },
      ],
    }],
  });
  const first = await store.change({ ...send, references: [] }, signal);
  expect(first.history.at(-1)?.cards?.[0]).toMatchObject({ type: 'clarify', state: 'interactive' });

  const reopened = openConversation(namespace);
  try {
    expect(reopened.current().history.at(-1)?.cards?.[0]).toMatchObject({ type: 'clarify', state: 'interactive' });
  } finally {
    reopened.close();
  }

  vi.mocked(plan).mockResolvedValueOnce({ text: '已生成方案', items });
  const second = await store.change({ ...send, revision: first.revision, message: '父子拆分', references: [existing] }, signal);
  expect(second.history[1]?.cards?.[0]?.state).toBe('expired');
});

it('expires interactive clarify cards when editing or previewing a plan', async () => {
  vi.mocked(plan).mockResolvedValueOnce({
    text: '需要确认',
    items,
    clarify: [{
      id: 'confirm_scope',
      prompt: '是否包含文档？',
      mode: 'single',
      options: [
        { id: 'yes', label: '包含' },
        { id: 'no', label: '不包含' },
      ],
    }],
  });
  const first = await store.change({ ...send, references: [existing] }, signal);
  expect(first.history.at(-1)?.cards?.[0]?.state).toBe('interactive');
  const edited = await store.change({ action: 'edit', revision: first.revision, items }, signal);
  expect(edited.history.at(-1)?.cards?.[0]?.state).toBe('expired');
});

it('forwards normalized runtime agentConfig in memory without persisting it to SQLite', async () => {
  const next = await store.change({
    ...send,
    references: [existing],
    agent: 'claude',
    agentConfig: {
      model: ' z-ai/glm-5.3-flash ',
      baseUrl: ' https://llm.example.invalid ',
      apiKey: 'runtime-only-secret',
      command: '  ',
      args: '--verbose',
    },
  }, signal);
  expect(vi.mocked(plan)).toHaveBeenCalledWith(
    expect.objectContaining({
      agent: 'claude',
      agentConfig: {
        model: 'z-ai/glm-5.3-flash',
        baseUrl: 'https://llm.example.invalid',
        apiKey: 'runtime-only-secret',
        args: '--verbose',
      },
    }),
    signal,
    undefined,
    undefined,
  );
  expect(JSON.stringify(next)).not.toContain('runtime-only-secret');
  expect(JSON.stringify(store.current())).not.toContain('runtime-only-secret');
  expect(JSON.stringify(store.current())).not.toContain('agentConfig');
});

it('streams only selected OAuth probes and exposes only authorized tool names to the planner', async () => {
  const emit = vi.fn();
  vi.mocked(invokeOAuth).mockImplementation(async id => id === 'stripe'
    ? { ok: false, status: 401, error: 'hidden' }
    : { ok: true, status: 200, data: { result: { tools: [
      { name: 'list_issues', description: 'hidden' }, { name: 'update_issue' }, { name: 'hidden' },
    ] } } });
  await store.change({ ...send, references: [existing], connectorIds: ['linear', 'stripe'] }, signal, emit);
  expect(vi.mocked(invokeOAuth).mock.calls.map(call => call.slice(0, 4))).toEqual([['linear', 'tools/list', {}, 'readonly'], ['stripe', 'tools/list', {}, 'readonly']]);
  const contexts = vi.mocked(plan).mock.calls[0][0].connectors!;
  expect(contexts[0].summary).toContain('list_issues');
  expect(contexts[1].summary).toContain('重新授权 Stripe');
  expect(JSON.stringify(contexts)).not.toMatch(/hidden|update_issue/);
  const traces = emit.mock.calls.flat().filter(e => e.type === 'connector');
  expect(traces).toEqual([]);
  expect(JSON.stringify([store.current(), traces])).not.toMatch(/hidden|list_issues|update_issue/);
});

it('remounts only verified, selected Google apps on each chat turn', async () => {
  const grant = { connected: true, hasReadonly: true, hasWrite: false, scopes: [] };
  vi.mocked(getGoogleCalendarStatus).mockResolvedValue(grant);
  vi.mocked(getGoogleDriveStatus).mockResolvedValue(grant);
  vi.mocked(plan).mockResolvedValue({ text: 'ok' });
  const first = await store.change({ ...send, references: [], connectorIds: ['calendar', 'drive', 'pending'] }, signal);
  expect(first.connectorIds).toEqual(['calendar', 'drive']);
  const second = await store.change({ ...send, revision: first.revision, references: [], connectorIds: ['drive'] }, signal);
  expect(second.connectorIds).toEqual(['drive']);
  const [a, b] = vi.mocked(plan).mock.calls;
  expect(a[0].connectors?.map(c => c.toolCount)).toEqual([3, 4]);
  expect(b[0].connectors?.map(c => c.toolCount)).toEqual([4]);
  expect(Object.keys(b[3]!.mcpServers)).toEqual(['drive']);
  for (const call of [a, b]) expect(call[3]!.mcpServers.drive.headers.Authorization.length).toBe(0);
});

it('regenerates the last turn in place instead of appending a duplicate', async () => {
  vi.mocked(plan)
    .mockResolvedValueOnce({ text: '第一次回复' })
    .mockResolvedValueOnce({ text: '重新生成后的回复' });
  const first = await store.change({ ...send, references: [], message: '请查周报' }, signal);
  expect(first.history).toHaveLength(2);
  const second = await store.change({ ...send, revision: first.revision, references: [], message: '请查周报', regenerate: true }, signal);
  expect(second.history).toHaveLength(2);
  expect(second.history[0].text).toBe('请查周报');
  expect(second.history[1].text).toBe('重新生成后的回复');
  expect(second.history[0].createdAt).toBeTruthy();
  expect(second.history[1].durationMs).toBeGreaterThanOrEqual(0);
  expect(vi.mocked(plan).mock.calls[1][0].history).toEqual([]);
});

it('resumes agent session on follow-up turns and forks on regenerate with transparent fallback', async () => {
  vi.mocked(plan)
    .mockResolvedValueOnce({ text: '第一轮', sessionId: 'sess-1111-aaaa' })
    .mockResolvedValueOnce({ text: '第二轮', sessionId: 'sess-2222-bbbb' })
    .mockResolvedValueOnce({ text: '第二轮分叉重生成', sessionId: 'sess-3333-cccc' });
  const r1 = await store.change({ ...send, references: [], message: '你好' }, signal);
  expect(r1.history[1].agentSessionId).toBe('sess-1111-aaaa');
  expect(vi.mocked(plan).mock.calls[0][0].session).toEqual({ mode: 'new' });

  const r2 = await store.change({ ...send, revision: r1.revision, references: [], message: '继续' }, signal);
  expect(vi.mocked(plan).mock.calls[1][0].session).toEqual({ mode: 'resume', id: 'sess-1111-aaaa' });
  expect(r2.history[3].agentSessionId).toBe('sess-2222-bbbb');

  const r3 = await store.change({ ...send, revision: r2.revision, references: [], message: '继续', regenerate: true }, signal);
  expect(vi.mocked(plan).mock.calls[2][0].session).toEqual({ mode: 'fork', id: 'sess-1111-aaaa' });
  expect(r3.history).toHaveLength(4);
  expect(r3.history[3].text).toBe('第二轮分叉重生成');
  expect(r3.history[3].agentSessionId).toBe('sess-3333-cccc');

  // Expired session transparently falls back to a fresh session.
  vi.mocked(plan)
    .mockRejectedValueOnce(new InputError('session not found'))
    .mockResolvedValueOnce({ text: '降级新会话回复', sessionId: 'sess-4444-dddd' });
  const r4 = await store.change({ ...send, revision: r3.revision, references: [], message: '再问一次' }, signal);
  expect(vi.mocked(plan).mock.calls[3][0].session).toEqual({ mode: 'resume', id: 'sess-3333-cccc' });
  expect(vi.mocked(plan).mock.calls[4][0].session).toEqual({ mode: 'new' });
  expect(r4.history[5].agentSessionId).toBe('sess-4444-dddd');
  expect(store.listSessions({ agentSessionId: 'sess-4444-dddd' }).map(s => s.agentSessionId)).toEqual(['sess-4444-dddd']);
});

it('persists chat sessions with search, rename, archive, delete, activate, and linked task filtering', async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.mocked(plan)
    .mockResolvedValueOnce({ text: '已整理需求' })
    .mockResolvedValueOnce({ text: '另一段对话' });
  const r1 = await store.change({ ...send, references: [], message: '帮我规划登录功能' }, signal);
  expect(r1.sessionId).toBeTruthy();
  const s1Id = r1.sessionId!;
  await store.change({ action: 'reset', revision: r1.revision }, signal);
  const r2 = await store.change({ action: 'send', revision: r1.revision + 1, agent: 'claude', message: '查询本周周报', projects: [], references: [] }, signal);
  expect(r2.sessionId).not.toBe(s1Id);

  const list = store.listSessions();
  expect(list).toHaveLength(2);
  expect(list[0].title).toContain('查询本周周报');
  expect(store.listSessions({ q: '登录' }).map(s => s.id)).toEqual([s1Id]);

  const patched = store.patchSession(s1Id, { title: '登录功能规划', linkedTaskIds: ['github:owner/repo#42'] });
  expect(patched?.title).toBe('登录功能规划');
  expect(store.listSessions({ taskId: 'github:owner/repo#42' }).map(s => s.id)).toEqual([s1Id]);

  store.patchSession(s1Id, { archived: true });
  expect(store.listSessions()).toHaveLength(1);
  expect(store.listSessions({ includeArchived: true })).toHaveLength(2);

  const restored = store.activateSession(s1Id);
  expect(restored.sessionId).toBe(s1Id);
  expect(store.listSessions({ includeArchived: true })[0].id).toBe(s1Id);
  expect(restored.history[0].text).toBe('帮我规划登录功能');
  expect(restored.linkedTaskIds).toEqual(['github:owner/repo#42']);

  expect(store.deleteSession(r2.sessionId!)).toBe(true);
  expect(store.listSessions({ includeArchived: true })).toHaveLength(1);
});

it('persists toolCalls with input and output onto historical assistant entries', async () => {
  vi.mocked(plan).mockImplementationOnce(async (_input, _signal, emit) => {
    emit?.({
      type: 'connector',
      callId: '1',
      connectorId: 'notes',
      displayName: 'Notion',
      action: 'notion-search',
      status: 'running',
      input: '{\n  "query": "周报"\n}',
    });
    emit?.({
      type: 'connector',
      callId: '1',
      connectorId: 'notes',
      displayName: 'Notion',
      action: 'notion-search',
      status: 'done',
      durationMs: 420,
      input: '{\n  "query": "周报"\n}',
      output: '找到 2 条周报页面',
    });
    emit?.({
      type: 'thinking',
      text: '先查 Notion 周报，再整理重点。',
    });
    return { text: '已找到周报' };
  });
  const emit = vi.fn();
  const next = await store.change({ ...send, references: [], message: '查周报' }, signal, emit);
  expect(next.history[1].thinking).toBe('先查 Notion 周报，再整理重点。');
  expect(next.history[1].toolCalls).toEqual([
    expect.objectContaining({
      callId: '1',
      connectorId: 'notes',
      displayName: 'Notion',
      action: 'notion-search',
      status: 'done',
      durationMs: 420,
      input: '{\n  "query": "周报"\n}',
      output: '找到 2 条周报页面',
    }),
  ]);
  const reopened = openConversation(namespace);
  try {
    expect(reopened.current().history[1].toolCalls?.[0]?.output).toBe('找到 2 条周报页面');
  } finally {
    reopened.close();
  }
});
