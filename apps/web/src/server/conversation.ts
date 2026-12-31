import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { planBacklogManifest } from '@afk/application';
import type { ProviderCatalog } from '@afk/runtime/domain/work-item/provider-types';
import { localStoragePaths, requireNodeSqlite } from '@afk/runtime/storage';
import { defaultAfkDbPath } from './afkStore.js';
import type { AgentRuntimeConfig, ChatSessionRecord, ChatSessionSummary, Command, Conversation, MessageSegment, PlanItem, PlanReply, Receipt, StreamEvent, ToolCallTrace, UiCard } from '../chatTypes.js';
import { applyStreamEventToSegments, upsertTraceList } from '../chatSegments.js';
import { hydrateHistorySegments } from './agentSessionReader.js';
import type { ConnectorGateway } from './connectorGateway.js';
import { isChatConnector } from '../model.js';
import { openChatMcp } from './chatMcp.js';
import { readInventory } from './inventory.js';
import { syncManifest } from './manifest.js';
import { runAgentTurn } from './agentRunner.js';
import { InputError, RetryablePlanningError } from './inputError.js';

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

function deriveSessionTitle(history: Conversation['history']): string {
  const firstUser = history.find(entry => entry.role === 'user')?.text.trim() ?? '';
  if (!firstUser) return '新对话';
  const singleLine = firstUser.replace(/\s+/g, ' ');
  return singleLine.length > 26 ? `${singleLine.slice(0, 26)}…` : singleLine;
}

function createdTaskIds(receipt?: Receipt): string[] {
  if (!receipt || receipt.status !== 'created') return [];
  return [...new Set(receipt.entries.map(entry => entry.id).filter((id): id is string => typeof id === 'string' && !!id.trim()))];
}

function latestAgentSessionId(history: Conversation['history']): string | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (entry?.role === 'assistant' && entry.agentSessionId) return entry.agentSessionId;
  }
  return undefined;
}

// One local conversation per inventory. Immutable revisions double as a compare-and-swap
// across separate console processes. Persist the write intent before starting the CLI.
export function openConversation(namespace: string, options: { gateway?: ConnectorGateway; listProviderCatalogs?: () => readonly ProviderCatalog[] } = {}) {
  const dbPath = defaultAfkDbPath();
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const { DatabaseSync } = requireNodeSqlite<typeof import('node:sqlite')>(createRequire(import.meta.url));
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(`CREATE TABLE IF NOT EXISTS revisions (
    namespace TEXT NOT NULL,
    revision INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (namespace, revision)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS chat_sessions (
    namespace TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    agent TEXT NOT NULL,
    agent_session_id TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    linked_task_ids TEXT NOT NULL DEFAULT '[]',
    message_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (namespace, id)
  )`);
  const sessionColumns = db.prepare('PRAGMA table_info(chat_sessions)').all() as Array<{ name?: string }>;
  if (!sessionColumns.some(col => col.name === 'agent_session_id')) {
    db.exec('ALTER TABLE chat_sessions ADD COLUMN agent_session_id TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_chat_sessions_agent_session_id ON chat_sessions(agent_session_id)');

  // One-time automatic migration from legacy ~/.afk/web/<namespace>.sqlite into afk.sqlite.
  const revCount = Number((db.prepare('SELECT COUNT(*) AS cnt FROM revisions WHERE namespace = ?').get(namespace) as { cnt: number } | undefined)?.cnt ?? 0);
  const existingSessionCount = Number((db.prepare('SELECT COUNT(*) AS cnt FROM chat_sessions WHERE namespace = ?').get(namespace) as { cnt: number } | undefined)?.cnt ?? 0);
  const legacyPath = join(localStoragePaths().root, 'web', `${namespace}.sqlite`);
  if (revCount === 0 && existingSessionCount === 0 && existsSync(legacyPath)) {
    try {
      const legacyDb = new DatabaseSync(legacyPath, { readOnly: true });
      try {
        const legacyRevs = legacyDb.prepare('SELECT revision, recorded_at, body FROM revisions').all() as Array<{ revision: number; recorded_at: number; body: string }>;
        const insertRev = db.prepare('INSERT OR IGNORE INTO revisions (namespace, revision, recorded_at, body) VALUES (?, ?, ?, ?)');
        for (const r of legacyRevs) {
          insertRev.run(namespace, r.revision, r.recorded_at, r.body);
        }
        const legacyCols = legacyDb.prepare('PRAGMA table_info(chat_sessions)').all() as Array<{ name?: string }>;
        if (legacyCols.length > 0) {
          const hasAgentSessionId = legacyCols.some(col => col.name === 'agent_session_id');
          const selectSql = hasAgentSessionId
            ? 'SELECT id, title, agent, agent_session_id, archived, linked_task_ids, message_count, created_at, updated_at, body FROM chat_sessions'
            : 'SELECT id, title, agent, NULL AS agent_session_id, archived, linked_task_ids, message_count, created_at, updated_at, body FROM chat_sessions';
          const legacySessions = legacyDb.prepare(selectSql).all() as Array<Record<string, unknown>>;
          const insertSess = db.prepare(`INSERT OR IGNORE INTO chat_sessions (namespace, id, title, agent, agent_session_id, archived, linked_task_ids, message_count, created_at, updated_at, body)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
          for (const s of legacySessions) {
            insertSess.run(
              namespace,
              String(s.id),
              String(s.title),
              String(s.agent),
              s.agent_session_id === null || s.agent_session_id === undefined ? null : String(s.agent_session_id),
              Number(s.archived ?? 0),
              String(s.linked_task_ids ?? '[]'),
              Number(s.message_count ?? 0),
              Number(s.created_at ?? 0),
              Number(s.updated_at ?? 0),
              String(s.body),
            );
          }
        }
      } finally {
        legacyDb.close();
      }
    } catch {
      // If legacy DB cannot be read, start cleanly in afk.sqlite.
    }
  }

  function readSessionRow(row: Record<string, unknown>): ChatSessionSummary {
    let linkedTaskIds: string[] = [];
    try {
      const parsed = JSON.parse(String(row.linked_task_ids ?? '[]'));
      if (Array.isArray(parsed)) linkedTaskIds = parsed.filter((id): id is string => typeof id === 'string');
    } catch {
      linkedTaskIds = [];
    }
    const agentSessionId = typeof row.agent_session_id === 'string' && row.agent_session_id.trim()
      ? row.agent_session_id.trim()
      : undefined;
    return {
      id: String(row.id),
      title: String(row.title),
      agent: row.agent === 'codex' ? 'codex' : 'claude',
      ...(agentSessionId ? { agentSessionId } : {}),
      archived: Number(row.archived) === 1,
      linkedTaskIds,
      messageCount: Number(row.message_count ?? 0),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  function syncSession(state: Conversation, now = Date.now()) {
    if (!state.history.length) return;
    const id = state.sessionId || randomUUID();
    const existing = db.prepare('SELECT id, title, archived, linked_task_ids, created_at FROM chat_sessions WHERE namespace = ? AND id = ?').get(namespace, id) as Record<string, unknown> | undefined;
    const existingLinked = existing ? readSessionRow({ ...existing, agent: state.agent, updated_at: now }).linkedTaskIds : [];
    const linked = [...new Set([...existingLinked, ...(state.linkedTaskIds ?? []), ...createdTaskIds(state.receipt)])];
    const title = existing ? String(existing.title) : deriveSessionTitle(state.history);
    const archived = existing ? Number(existing.archived) : 0;
    const createdAt = existing ? Number(existing.created_at) : now;
    const agentSessionId = latestAgentSessionId(state.history) ?? null;
    const storedState: Conversation = { ...state, sessionId: id, ...(linked.length ? { linkedTaskIds: linked } : {}) };
    db.prepare(`INSERT OR REPLACE INTO chat_sessions (namespace, id, title, agent, agent_session_id, archived, linked_task_ids, message_count, created_at, updated_at, body)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      namespace,
      id,
      title,
      state.agent,
      agentSessionId,
      archived,
      JSON.stringify(linked),
      state.history.length,
      createdAt,
      now,
      JSON.stringify(storedState),
    );
  }

  function current(): Conversation {
    const row = db.prepare('SELECT body FROM revisions WHERE namespace = ? ORDER BY revision DESC LIMIT 1').get(namespace);
    if (!row) return initial;
    const parsed = JSON.parse(String(row.body)) as Conversation;
    return { ...parsed, history: hydrateHistorySegments(parsed.history ?? []) };
  }

  // Migrate the latest non-empty legacy single-conversation revision into chat_sessions once.
  const sessionCount = Number((db.prepare('SELECT COUNT(*) AS cnt FROM chat_sessions WHERE namespace = ?').get(namespace) as { cnt: number } | undefined)?.cnt ?? 0);
  if (sessionCount === 0) {
    const latestRev = db.prepare('SELECT recorded_at, body FROM revisions WHERE namespace = ? ORDER BY revision DESC LIMIT 1').get(namespace) as { recorded_at: number; body: string } | undefined;
    if (latestRev) {
      const legacy = JSON.parse(String(latestRev.body)) as Conversation;
      if (legacy.history?.length) {
        const migratedId = legacy.sessionId || `legacy-${legacy.revision}`;
        syncSession({ ...legacy, sessionId: migratedId }, Number(latestRev.recorded_at) || Date.now());
      }
    }
  }

  function save(state: Conversation) {
    const linked = [...new Set([...(state.linkedTaskIds ?? []), ...createdTaskIds(state.receipt)])];
    const sessionId = state.history.length > 0 ? (state.sessionId || randomUUID()) : state.sessionId;
    const next: Conversation = {
      ...state,
      ...(sessionId ? { sessionId } : {}),
      ...(linked.length ? { linkedTaskIds: linked } : {}),
      revision: state.revision + 1,
    };
    const now = Date.now();
    const insert = db.prepare('INSERT OR IGNORE INTO revisions (namespace, revision, recorded_at, body) VALUES (?, ?, ?, ?)');
    check(insert.run(namespace, next.revision, now, JSON.stringify(next)).changes === 1, conflict);
    if (next.history.length > 0) syncSession(next, now);
    return next;
  }

  function listSessions(options: { taskId?: string; agentSessionId?: string; includeArchived?: boolean; q?: string } = {}): ChatSessionSummary[] {
    const rows = db.prepare('SELECT id, title, agent, agent_session_id, archived, linked_task_ids, message_count, created_at, updated_at FROM chat_sessions WHERE namespace = ? ORDER BY updated_at DESC, rowid DESC LIMIT 100').all(namespace) as Array<Record<string, unknown>>;
    const query = options.q?.trim().toLowerCase();
    return rows.map(readSessionRow).filter(item => {
      if (!options.includeArchived && item.archived) return false;
      if (options.taskId && !item.linkedTaskIds.includes(options.taskId)) return false;
      if (options.agentSessionId && item.agentSessionId !== options.agentSessionId) return false;
      if (query && !item.title.toLowerCase().includes(query)) return false;
      return true;
    });
  }

  function getSession(id: string): ChatSessionRecord | undefined {
    if (!string(id, 128)) return undefined;
    const row = db.prepare('SELECT id, title, agent, agent_session_id, archived, linked_task_ids, message_count, created_at, updated_at, body FROM chat_sessions WHERE namespace = ? AND id = ?').get(namespace, id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const parsed = JSON.parse(String(row.body)) as Conversation;
    return { ...readSessionRow(row), conversation: { ...parsed, history: hydrateHistorySegments(parsed.history ?? []) } };
  }

  // Backfill agent_session_id for rows created before the column existed.
  const unlinkedRows = db.prepare('SELECT id, body FROM chat_sessions WHERE namespace = ? AND agent_session_id IS NULL').all(namespace) as Array<{ id: string; body: string }>;
  for (const row of unlinkedRows) {
    try {
      const parsed = JSON.parse(String(row.body)) as Conversation;
      const agentSessionId = latestAgentSessionId(parsed.history ?? []);
      if (agentSessionId) {
        db.prepare('UPDATE chat_sessions SET agent_session_id = ? WHERE namespace = ? AND id = ?').run(agentSessionId, namespace, String(row.id));
      }
    } catch {
      // Ignore malformed legacy body entries.
    }
  }

  function activateSession(id: string): Conversation {
    const target = getSession(id);
    check(target, '未找到该历史对话。');
    const latest = current();
    return save({ ...target.conversation, revision: latest.revision, sessionId: target.id, linkedTaskIds: target.linkedTaskIds });
  }

  function patchSession(id: string, patch: { title?: string; archived?: boolean; linkedTaskIds?: string[] }): ChatSessionSummary | undefined {
    const existing = getSession(id);
    if (!existing) return undefined;
    const nextTitle = patch.title !== undefined ? patch.title.trim().slice(0, 80) : existing.title;
    check(nextTitle.length > 0, '对话标题不能为空。');
    const nextArchived = patch.archived !== undefined ? (patch.archived ? 1 : 0) : (existing.archived ? 1 : 0);
    const nextLinked = patch.linkedTaskIds !== undefined ? [...new Set([...existing.linkedTaskIds, ...ids(patch.linkedTaskIds)])] : existing.linkedTaskIds;
    const nextConversation: Conversation = { ...existing.conversation, sessionId: id, ...(nextLinked.length ? { linkedTaskIds: nextLinked } : {}) };
    db.prepare('UPDATE chat_sessions SET title = ?, archived = ?, linked_task_ids = ?, body = ? WHERE namespace = ? AND id = ?')
      .run(nextTitle, nextArchived, JSON.stringify(nextLinked), JSON.stringify(nextConversation), namespace, id);
    return {
      id,
      title: nextTitle,
      agent: existing.agent,
      archived: nextArchived === 1,
      linkedTaskIds: nextLinked,
      messageCount: existing.messageCount,
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
    };
  }

  function deleteSession(id: string): boolean {
    if (!string(id, 128)) return false;
    return db.prepare('DELETE FROM chat_sessions WHERE namespace = ? AND id = ?').run(namespace, id).changes > 0;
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
      const toolMode = command.toolMode === 'full' ? 'full' as const : 'safe' as const;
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
      let recordedTraces: ToolCallTrace[] = [];
      let recordedSegments: MessageSegment[] = [];
      let recordedThinking = '';
      const emitTrace = (event: StreamEvent) => {
        recordedSegments = applyStreamEventToSegments(recordedSegments, event);
        if (event.type === 'thinking') {
          recordedThinking = event.text;
        } else if (event.type === 'connector') {
          recordedTraces = upsertTraceList(recordedTraces, event);
        }
        onEvent?.(event);
      };
      try {
        emitTrace({ type: 'stage', stage: 'thinking', message: '思考中…' });
        if (connectors.length) mcp = await openChatMcp(connectors, signal, emitTrace, options.gateway);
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
          toolMode,
          ...(mcp && { connectors: mcp.contexts }),
          ...(agentConfig && { agentConfig }),
        };
        try {
          reply = await runAgentTurn({ ...baseInput, session }, signal, onEvent ? emitTrace : undefined, mcp?.config);
        } catch (sessionError) {
          if (session.mode === 'new' || signal.aborted || !(sessionError instanceof InputError)) throw sessionError;
          // Transparently fall back to a fresh session if the persisted CLI session expired or is missing.
          reply = await runAgentTurn({ ...baseInput, session: { mode: 'new' } }, signal, onEvent ? emitTrace : undefined, mcp?.config);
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
        revision, agent, toolMode, projects, references, connectorId,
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
            ...(recordedTraces.length ? { toolCalls: recordedTraces } : {}),
            ...(recordedSegments.length ? { segments: recordedSegments } : {}),
            ...((reply.thinking || recordedThinking) ? { thinking: reply.thinking || recordedThinking } : {}),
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
  return { current, change, listSessions, getSession, activateSession, patchSession, deleteSession, close: () => db.close() };
}
