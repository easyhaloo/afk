import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { planBacklogManifest } from '@afk/application';
import { localStoragePaths, requireNodeSqlite } from '@afk/runtime/storage';
import type { Command, Conversation, PlanItem, Receipt } from '../planning.js';
import { readInventory } from './inventory.js';
import { syncManifest } from './manifest.js';
import { plan } from './planner.js';
import { InputError } from './http.js';

function check(valid: unknown, message: string): asserts valid {
  if (!valid) throw new InputError(message);
}
function string(value: unknown, limit = 1024): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= limit && !value.includes('\0');
}
function ids(value: unknown): string[] {
  check(Array.isArray(value) && value.length <= 100 && value.every(v => string(v)), '所选范围无效。');
  return [...new Set<string>(value)];
}

function validate(items: PlanItem[], projects: string[], references: string[]) {
  check(Array.isArray(items) && items.length > 0 && items.length <= 100, '方案需包含 1 到 100 个工作项。');
  const safe = items.map(item => {
    check(item && string(item.ref) && string(item.title, 256) && string(item.description, 16000), '请填写任务名称、描述和验收条件。');
    const { ref, project, title, description, parentId } = item;
    check(projects.includes(project), '任务超出了所选仓库范围。');
    check(ref === 'P' ? parentId === undefined : /^T[1-9]\d*$/.test(ref) && parentId === 'P', '每个子任务都需要指向父任务 P。');
    const dependsOn = ids(item.dependsOn);
    check(dependsOn.every(id => /^T[1-9]\d*$/.test(id) || references.includes(id)), '前置只能是方案中的子任务或明确选中的已有任务。');
    check(ref !== 'P' || items.length === 1 || !dependsOn.length, '父任务只负责组织子任务，请在子任务上配置前置。');
    return { ref, project, title: title.trim(), description: description.trim(), dependsOn, ...(parentId && { parentId }) };
  });
  check(safe.some(item => item.ref === 'P'), '方案缺少主任务。');
  try { planBacklogManifest({ items: safe.map(item => ({ ...item, tags: [] })) }); }
  catch { throw new InputError('请检查重复编号、缺失的前置或循环依赖。'); }
  return safe;
}

const initial: Conversation = { revision: 0, items: [], agent: 'codex', projects: [], references: [], history: [] };
const conflict = '方案已更新，请重新打开对话，核对最新版本。';

// One local conversation per inventory. Immutable revisions double as a compare-and-swap
// across separate console processes. Persist the write intent before starting the CLI.
export function openConversation(namespace: string) {
  const root = join(localStoragePaths().root, 'web');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = requireNodeSqlite<typeof import('node:sqlite')>(createRequire(import.meta.url));
  const db = new DatabaseSync(join(root, `${namespace}.sqlite`));
  db.exec(`CREATE TABLE IF NOT EXISTS revisions (revision INTEGER PRIMARY KEY, recorded_at INTEGER NOT NULL, body TEXT NOT NULL)`);
  function current(): Conversation {
    const row = db.prepare('SELECT body FROM revisions ORDER BY revision DESC LIMIT 1').get();
    return row ? JSON.parse(String(row.body)) : initial;
  }
  function save(state: Conversation) {
    const next = { ...state, revision: state.revision + 1 };
    const insert = db.prepare('INSERT OR IGNORE INTO revisions VALUES (?, ?, ?)');
    check(insert.run(next.revision, Date.now(), JSON.stringify(next)).changes === 1, conflict);
    return next;
  }
  async function change(command: Command, signal: AbortSignal): Promise<Conversation> {
    const state = current();
    check(command && typeof command === 'object', '请求格式错误。');
    if (command.action === 'confirm' && state.digest && command.digest === state.digest && state.receipt?.status !== 'preview') return state;
    check(command.revision === state.revision, conflict);
    if (command.action === 'reset') {
      if (state.receipt?.status === 'uncertain') {
        // Preserve the revision reserved for a confirmed CLI write, including after a disconnect.
        const row = db.prepare('SELECT recorded_at FROM revisions WHERE revision = ?').get(state.revision);
        check(Date.now() - Number(row?.recorded_at) > 180_000, '创建结果待核实，请在三分钟后核对回执再开新对话。');
      }
      return save({ ...initial, revision: state.revision, agent: state.agent });
    }
    check(state.receipt?.status !== 'created' && state.receipt?.status !== 'uncertain', '请先核对已有回执，再新建对话。');
    const { revision, history } = state;
    const next = { ...state, receipt: undefined, digest: undefined };
    const projects = command.action === 'send' ? ids(command.projects) : state.projects;
    const references = command.action === 'send' ? ids(command.references) : state.references;
    const snapshot = await readInventory();
    check(projects.every(id => snapshot.projects.some(p => p.id === id && ['github', 'gitlab'].includes(p.platform))), '仓库不可用，请刷新并选择 GitHub 或 GitLab 仓库。');
    const selected = references.map(id => {
      const task = snapshot.tasks.find(t => t.id === id && projects.includes(t.projectId));
      check(task, '引用的工作项不在所选仓库中。');
      return { id, title: task.title };
    });
    signal.throwIfAborted();
    if (command.action === 'send') {
      const { agent, message } = command;
      check((agent === 'claude' || agent === 'codex') && string(message, 16000), '请选择规划 Agent 并输入有效消息。');
      const changedScope = state.projects.some(id => !projects.includes(id)) || state.references.some(id => !references.includes(id));
      check(!changedScope || !state.items.length, '当前方案已使用所选范围。缩小授权范围前请新建对话。');
      const reply = await plan({ agent, message, projects, references: selected, history: changedScope ? [] : history, items: state.items }, signal);
      signal.throwIfAborted();
      check(string(reply.text, 32000), '没有收到有效的规划答复。');
      const items = reply.items ? validate(reply.items, projects, references) : state.items;
      return save({ revision, agent, projects, references, items, history: [...(changedScope ? [] : history),
        { role: 'user', text: message }, { role: 'assistant', text: reply.text }] });
    }
    const items = validate(command.action === 'edit' ? command.items : state.items, projects, references);
    if (command.action === 'edit') return save({ ...next, items });
    if (command.action === 'preview') {
      const digest = createHash('sha256').update(JSON.stringify([namespace, revision, items])).digest('hex');
      const receipt = await syncManifest(items, digest, true);
      signal.throwIfAborted();
      return save({ ...next, items, receipt, digest: receipt.status === 'preview' ? digest : undefined });
    }
    const { digest } = state;
    check(command.action === 'confirm' && state.receipt?.status === 'preview' && digest && command.digest === digest, '请先预检当前方案并核对摘要。');
    const pending: Receipt = { status: 'uncertain', text: '已提交创建请求，核实结果前请勿重复创建。', entries: [] };
    const latest = current();
    if (latest.digest === digest && latest.receipt?.status !== 'preview') return latest;
    const locked = save({ ...state, receipt: pending });
    // A browser disconnect must not interrupt a confirmed operation or lose its receipt.
    const receipt = await syncManifest(items, digest, false).catch(() => pending);
    return save({ ...locked, receipt });
  }
  return { current, change, close: () => db.close() };
}
