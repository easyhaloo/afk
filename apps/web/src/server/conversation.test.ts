import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { openConversation } from './conversation.js';
import { plan } from './planner.js';
import { syncManifest } from './manifest.js';
import type { PlanItem } from '../planning.js';

vi.mock('./planner.js', () => ({ plan: vi.fn() }));
vi.mock('./manifest.js', () => ({ syncManifest: vi.fn() }));
vi.mock('./inventory.js', () => ({ readInventory: async () => ({
  projects: projects.map(id => ({ id, platform: id.split(':')[0] })),
  tasks: [{ id: existing, title: 'ready', projectId: projects[0] }],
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
