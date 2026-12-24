import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { planBacklogManifest } from '@afk/application';
import type { ProviderCatalog } from '@afk/runtime/domain/work-item/provider-types';
import { localStoragePaths, requireNodeSqlite } from '@afk/runtime/storage';
import type { AgentRuntimeConfig, Command, Conversation, PlanItem, PlanReply, Receipt, StreamEvent, UiCard } from '../planning.js';
import type { ConnectorGateway } from './connectorGateway.js';
import { isChatConnector } from '../model.js';
import { openChatMcp } from './chatMcp.js';
import { readInventory } from './inventory.js';
import { syncManifest } from './manifest.js';
import { plan } from './planner.js';
import { InputError, RetryablePlanningError } from './http.js';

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

const agentConfigLimits: Readonly<Record<keyof AgentRuntimeConfig, number>> = {
  model: 160,
  baseUrl: 300,
  apiKey: 512,
  command: 200,
  args: 400,
};

function normalizeAgentConfig(value: unknown): AgentRuntimeConfig | undefined {
  if (value === undefined || value === null) return undefined;
  check(typeof value === 'object' && !Array.isArray(value), 'Agent 运行时配置格式无效。');
  const source = value as Record<string, unknown>;
  const result: AgentRuntimeConfig = {};
  let hasField = false;
  for (const [key, maxLen] of Object.entries(agentConfigLimits) as Array<[keyof AgentRuntimeConfig, number]>) {
    const raw = source[key];
    if (raw === undefined || raw === null) continue;
    check(typeof raw === 'string' && raw.length <= maxLen && !raw.includes('\0'), 'Agent 运行时配置格式无效。');
    const trimmed = raw.trim();
    if (!trimmed) continue;
    result[key] = trimmed;
    hasField = true;
  }
  return hasField ? result : undefined;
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
  const normalized = canonicalItems(safe);
  try { planBacklogManifest({ items: normalized.items.map(item => ({ ...item, tags: [] })) }); }
  catch { throw new InputError('请检查重复编号、缺失的前置或循环依赖。'); }
  return safe;
}

const initial: Conversation = { revision: 0, items: [], agent: 'codex', projects: [], references: [], history: [] };
const conflict = '方案已更新，请重新打开对话，核对最新版本。';
const sourceIdPattern = /^([a-f\d]{64}):(.*)$/;

function canonicalSourceId(value: string): { namespace?: string; id: string } {
  const match = value.match(sourceIdPattern);
  return match ? { namespace: match[1], id: match[2] } : { id: value };
}

function canonicalItems(items: PlanItem[]): { items: PlanItem[]; namespace?: string } {
  const namespaces = new Set<string>();
  const map = (value: string) => {
    const parsed = canonicalSourceId(value);
    if (parsed.namespace) namespaces.add(parsed.namespace);
    return parsed.id;
  };
  const normalized = items.map(item => ({ ...item, project: map(item.project), dependsOn: item.dependsOn.map(dependency => /^T[1-9]\d*$/.test(dependency) ? dependency : map(dependency)) }));
  check(namespaces.size <= 1, '当前方案跨越多个账号连接器，暂不支持在一次写入中混合创建。');
  return { items: normalized, namespace: [...namespaces][0] };
}

function selectedConnectorId(projectIds: string[], snapshot: Awaited<ReturnType<typeof readInventory>>): string | undefined {
  const selected = projectIds.map(id => snapshot.projects.find(project => project.id === id)).filter((project): project is NonNullable<typeof snapshot.projects[number]> => Boolean(project));
  const connectorIds = new Set(selected.map(project => {
    const connector = project.connectorId;
    return connector && snapshot.providers?.some(provider => provider.connectorId === connector
      && provider.providerPluginId === project.providerPluginId
      && (!provider.providerHost || provider.providerHost === project.providerHost)) ? connector : undefined;
  }).filter((id): id is string => Boolean(id)));
  check(connectorIds.size <= 1, '当前方案跨越多个连接器，请分别创建。');
  return [...connectorIds][0];
}

function expireInteractiveCards(history: Conversation['history']): Conversation['history'] {
  return history.map(entry => entry.cards?.length
    ? { ...entry, cards: entry.cards.map(card => card.state === 'interactive' ? { ...card, state: 'expired' as const } : card) }
    : entry);
}

// One local conversation per inventory. Immutable revisions double as a compare-and-swap
// across separate console processes. Persist the write intent before starting the CLI.
export function openConversation(namespace: string, options: { gateway?: ConnectorGateway; listProviderCatalogs?: () => readonly ProviderCatalog[] } = {}) {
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
  async function change(command: Command, signal: AbortSignal, onEvent?: (event: StreamEvent) => void): Promise<Conversation> {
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
      const agentConfig = normalizeAgentConfig(command.agentConfig);
      const requested = new Set(ids(command.connectorIds ?? []));
      const connectors = (snapshot.connectors ?? []).filter(c => requested.has(c.id) && isChatConnector(c));
      const connectorIds = connectors.map(c => c.id);
      const changedScope = state.projects.some(id => !projects.includes(id)) || state.references.some(id => !references.includes(id));
      check(!changedScope || !state.items.length, '当前方案已使用所选范围。缩小授权范围前请新建对话。');
      const regenerate = command.regenerate === true
        && history.length >= 2
        && history.at(-1)?.role === 'assistant'
        && history.at(-2)?.role === 'user'
        && history.at(-2)?.text === message;
      const baseHistory = changedScope ? [] : (regenerate ? history.slice(0, -2) : history);
      let mcp: Awaited<ReturnType<typeof openChatMcp>> | undefined;
      let reply: PlanReply;
      let items: PlanItem[];
      let connectorId: string | undefined;
      const startedAt = Date.now();
      const sentAt = new Date(startedAt).toISOString();
      try {
        onEvent?.({ type: 'stage', stage: 'context', message: '正在整理所选仓库与引用…' });
        if (connectors.length) mcp = await openChatMcp(connectors, signal, onEvent, options.gateway);
        const parentAssistant = [...baseHistory].reverse().find(entry => entry.role === 'assistant');
        const canContinueSession = Boolean(parentAssistant?.agentSessionId && parentAssistant.agent === agent);
        const session = canContinueSession
          ? { mode: regenerate ? 'fork' as const : 'resume' as const, id: parentAssistant!.agentSessionId }
          : { mode: 'new' as const };
        const baseInput = {
          agent,
          message,
          projects,
          references: selected,
          history: baseHistory,
          items: state.items,
          ...(mcp && { connectors: mcp.contexts }),
          ...(agentConfig && { agentConfig }),
        };
        try {
          reply = await plan({ ...baseInput, session }, signal, onEvent, mcp?.config);
        } catch (sessionError) {
          if (session.mode === 'new' || signal.aborted || !(sessionError instanceof InputError)) throw sessionError;
          // Transparently fall back to a fresh session if the persisted CLI session expired or is missing.
          reply = await plan({ ...baseInput, session: { mode: 'new' } }, signal, onEvent, mcp?.config);
        }
        signal.throwIfAborted();
        check(string(reply.text, 32000), '没有收到有效的规划答复。');
        items = reply.items ? validate(reply.items, projects, references) : state.items;
        // Plain answers have no write target, even when several sources are selected.
        if (items.length) connectorId = selectedConnectorId(projects, snapshot);
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        check(current().revision === revision, conflict);
        throw new RetryablePlanningError(error.message);
      } finally {
        mcp?.close();
      }
      const priorHistory = expireInteractiveCards(baseHistory);
      const cards: UiCard[] = [];
      if (reply.clarify?.length) {
        cards.push({
          id: `card_clarify_r${revision + 1}`,
          type: 'clarify',
          version: 1,
          state: 'interactive',
          title: '需要确认几个细节',
          payload: { questions: reply.clarify, submitLabel: '提交选择并继续' },
        });
      }
      return save({
        revision, agent, projects, references, connectorId,
        ...(connectorIds.length ? { connectorIds } : {}),
        items,
        history: [
          ...priorHistory,
          { role: 'user', text: message, createdAt: sentAt },
          {
            role: 'assistant',
            agent,
            text: reply.text,
            ...(cards.length ? { cards } : {}),
            createdAt: new Date().toISOString(),
            durationMs: Math.max(0, Date.now() - startedAt),
            ...(reply.sessionId ? { agentSessionId: reply.sessionId } : {}),
          },
        ],
      });
    }
    selectedConnectorId(projects, snapshot);
    const items = validate(command.action === 'edit' ? command.items : state.items, projects, references);
    const convergedHistory = expireInteractiveCards(next.history);
    if (command.action === 'edit') return save({ ...next, history: convergedHistory, items });
    const catalogs = options.listProviderCatalogs?.() ?? [];
    const sync = (manifest: PlanItem[], key: string, dryRun: boolean, targetNamespace?: string) => catalogs.length
      ? syncManifest(manifest, key, dryRun, targetNamespace, state.connectorId, catalogs)
      : syncManifest(manifest, key, dryRun, targetNamespace, ...(state.connectorId ? [state.connectorId] : []));
    if (command.action === 'preview') {
      const digest = createHash('sha256').update(JSON.stringify([
        state.connectorId,
        state.connectorId ? catalogs.find(catalog => catalog.connectorId === state.connectorId)?.providerPluginId : undefined,
        state.connectorId ? catalogs.find(catalog => catalog.connectorId === state.connectorId)?.scopeKey : undefined,
        namespace, revision, items,
      ])).digest('hex');
      const normalized = canonicalItems(items);
      const receipt = await sync(normalized.items, digest, true, normalized.namespace);
      signal.throwIfAborted();
      return save({ ...next, history: convergedHistory, items, receipt, digest: receipt.status === 'preview' ? digest : undefined });
    }
    const { digest } = state;
    check(command.action === 'confirm' && state.receipt?.status === 'preview' && digest && command.digest === digest, '请先预检当前方案并核对摘要。');
    const pending: Receipt = { status: 'uncertain', text: '已提交创建请求，核实结果前请勿重复创建。', entries: [] };
    const latest = current();
    if (latest.digest === digest && latest.receipt?.status !== 'preview') return latest;
    const locked = save({ ...state, receipt: pending });
    // A browser disconnect must not interrupt a confirmed operation or lose its receipt.
    const normalized = canonicalItems(items);
    const receipt = await sync(normalized.items, digest, false, normalized.namespace).catch(() => pending);
    return save({ ...locked, receipt });
  }
  return { current, change, close: () => db.close() };
}
