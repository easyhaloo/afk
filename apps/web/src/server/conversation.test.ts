import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { openConversation } from './conversation.js';
import { InputError, RetryablePlanningError } from './http.js';
import { plan } from './planner.js';
import { syncManifest } from './manifest.js';
import type { PlanItem } from '../planning.js';

vi.mock('./planner.js', () => ({ plan: vi.fn() }));
vi.mock('./manifest.js', () => ({ syncManifest: vi.fn() }));
vi.mock('./inventory.js', () => ({ readInventory: async () => ({
  projects: projects.flatMap(id => [
    { id, platform: id.split(':')[0] },
    { id: `${namespace}:${id}`, platform: id.split(':')[0], connectorId: id },
  ]),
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
  namespace = randomBytes(32).toString('hex');
  store = openConversation(namespace);
  vi.mocked(plan).mockResolvedValue({ text: 'proposal', items });
  vi.mocked(syncManifest).mockImplementation(async (_items, _key, dry) => ({ status: dry ? 'preview' : 'created', text: 'ok', entries: [] }));
});
afterEach(() => { store.close(); vi.resetAllMocks(); });
const start = () => store.change({ ...send, references: [...send.references] }, signal);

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
  );
  expect(JSON.stringify(next)).not.toContain('runtime-only-secret');
  expect(JSON.stringify(store.current())).not.toContain('runtime-only-secret');
  expect(JSON.stringify(store.current())).not.toContain('agentConfig');
});
