import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ArrowLeft, ArrowUp, Check, ChevronRight, CircleAlert, Copy, FileDown, GitBranch, ListChecks, Paperclip, Plus, Puzzle, RotateCw, Search, Settings2, ShieldCheck, SlidersHorizontal, Square, Terminal, Wrench, X } from 'lucide-react';
import { connectorPluginId, isAddedConnector, isChatConnector } from '../model.js';
import { MANUS_CONNECTOR_CATALOG } from './manusConnectors.js';
import type { Connector, Project, Snapshot, Task } from '../model.js';
import type { AgentRuntimeConfig, AgentToolMode, Command, Conversation, PlanItem, StreamEvent, StreamStage, ToolCallTrace } from '../chatTypes.js';
import { CardRenderer } from './cards/CardRenderer.js';
import { ConsoleIcon } from './ConsoleIcon.js';
import { MarkdownContent } from './MarkdownContent.js';
import { fetchConnectors, googleAccount, type GoogleAccountStatus, post, query, RequestError, RetryablePlanningError, streamConversation } from './api.js';
import { parseSettings, useSettingsRaw } from './pluginSettings.js';
import { SearchSelect, type SelectOption } from './SearchSelect.js';
import { ConnectorToggle, connectorIconKind, filterConnectors, type SetConnectors, useDefaultPlannerAgent } from './Settings.js';
import type { WorkflowTemplateSelection } from './Workflow.js';
import './chat.css';

const suggestions = ['登录设备验证', '优化知识库检索', '支持深色模式'];
export const MAX_CHAT_MESSAGE_LENGTH = 16000;
const BUILTIN_SKILLS = [
  { id: 'afk-to-prd', label: '需求转 PRD', detail: 'afk-to-prd' },
  { id: 'afk-to-issues', label: '拆分可执行 Issue', detail: 'afk-to-issues' },
  { id: 'afk-diagnose', label: '问题诊断与排查', detail: 'afk-diagnose' },
  { id: 'afk-ui-cards', label: '交互式卡片输出', detail: 'afk-ui-cards' },
] as const;
const agentLabel = { claude: 'Claude Code', codex: 'Codex' };
const agentIcon: Record<'claude' | 'codex', string> = {
  claude: '/icons/claude-official.ico',
  codex: '/icons/codex-openai-official.png',
};
const agentOptions = Object.entries(agentLabel).map(([value, label]) => ({ value, label }));

function AgentAvatar({ agent }: { agent: 'claude' | 'codex' }) {
  return (
    <span className="afk-chat-avatar" data-agent={agent} title={agentLabel[agent]}>
      <img src={agentIcon[agent]} alt={agentLabel[agent]} width={18} height={18} />
    </span>
  );
}
const receiptStatus = new Map([
  ['planned', '已通过预检'], ['created', '已创建'], ['uncertain', '待核实'], ['not_started', '未开始'],
  ['failed', '失败'], ['existing', '已有'], ['skipped', '已跳过'],
]);
const childRef = /^T[1-9]\d*$/;
const sameSelection = (left: string[], right: string[]) =>
  left.length === right.length && left.every(value => right.includes(value));

export function referenceId(input: string, tasks: readonly Task[]): string | undefined {
  let id = input.trim();
  if (/^https:\/\//i.test(id)) {
    let url: URL;
    try { url = new URL(id); } catch { return; }
    const { host, pathname } = url;
    if (url.username || url.password) return;
    const issue = host === 'github.com' ? pathname.match(/^\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)\/?$/)
      : host === 'gitlab.com' ? pathname.match(/^\/(.+)\/-\/issues\/([1-9]\d*)\/?$/) : undefined;
    if (!issue) return;
    id = `${host === 'github.com' ? 'github' : 'gitlab'}:${issue[1]}#${issue[2]}`;
  }
  return tasks.find(task => task.id === id ||
    (id.startsWith('github:') && task.id.toLowerCase() === id.toLowerCase()))?.id;
}

function dependencyPath(items: readonly PlanItem[], start: string, target: string): string[] | undefined {
  const dependencies = new Map(items.map(item => [item.ref, item.dependsOn]));
  const visited = new Set<string>();
  function walk(ref: string): string[] | undefined {
    if (ref === target) return [ref];
    if (visited.has(ref)) return;
    visited.add(ref);
    for (const dependency of dependencies.get(ref) ?? []) {
      const path = walk(dependency);
      if (path) return [ref, ...path];
    }
  }
  return walk(start);
}

export function dependencyConflict(items: readonly PlanItem[], from: string, to: string): string | undefined {
  if (from === to) return '不能依赖自身';
  if (to === 'P') return '子任务不能依赖它的父任务';
  if (from === 'P' && items.length > 1) return '父任务只组织子任务，请在子任务上配置前置';
  const path = dependencyPath(items, to, from);
  if (path) return `循环依赖 ${[from, ...path].join(' → ')}`;
}

export function planProblem(items: readonly PlanItem[], projects: readonly string[], references: readonly string[]): string | undefined {
  if (!items.length) return '当前没有待创建的任务。';
  if (items.length > 100) return '方案最多包含 100 个任务。';
  if (!projects.length) return '请先选择 GitHub 或 GitLab 仓库。';
  if (items.filter(item => item.ref === 'P').length !== 1) return '方案必须有一个编号为 P 的任务。';
  const refs = new Set(items.map(item => item.ref));
  const allowed = new Set([...refs, ...references]);
  if (refs.size !== items.length) return '任务编号重复，请在对话中修订方案。';
  for (const item of items) {
    if (item.ref === 'P' ? item.parentId !== undefined : !childRef.test(item.ref) || item.parentId !== 'P') {
      return `${item.ref} 的父子关系无效。子任务必须挂在 P 下。`;
    }
    if (!projects.includes(item.project)) return `${item.ref} 的目标仓库不在已选范围内。`;
    if (!item.title.trim() || item.title.trim().length > 256) return `${item.ref} 的任务标题须为 1 到 256 个字符。`;
    if (!item.description.trim() || item.description.trim().length > 16000) return `${item.ref} 的描述与验收条件须为 1 到 16000 个字符。`;
    if (new Set(item.dependsOn).size !== item.dependsOn.length) return `${item.ref} 有重复前置。`;
    for (const ref of item.dependsOn) {
      if (!allowed.has(ref)) return `${item.ref} 的前置 ${ref} 不在方案或已引用 Issue 中。`;
      const conflict = dependencyConflict(items, item.ref, ref);
      if (conflict) return `${item.ref}：${conflict}。`;
    }
  }
}

export function confirmationDigest(conversation: Conversation, currentScope: boolean, problem?: string): string | undefined {
  if (currentScope && !problem && conversation.items.length && conversation.receipt?.status === 'preview') {
    return conversation.digest || undefined;
  }
}

const withItem = (items: readonly PlanItem[], item: PlanItem) => items.some(row => row.ref === item.ref)
  ? items.map(row => row.ref === item.ref ? item : row)
  : [...items, item];

export function Receipt({ receipt, digest }: { receipt: NonNullable<Conversation['receipt']>; digest?: string }) {
  const [copyStatus, setCopyStatus] = useState('');
  async function copyKey(key: string) {
    try {
      await navigator.clipboard.writeText(key);
      setCopyStatus('已复制幂等键。');
    } catch {
      setCopyStatus('请手动选中幂等键并复制。');
    }
  }
  const title = { preview: '预检结果', created: '创建回执', uncertain: '创建结果待核实', failed: '创建失败' };
  return <section className="afk-chat-receipt" data-status={receipt.status} aria-label={title[receipt.status]}>
    <strong>{title[receipt.status]}</strong>
    {receipt.text && <MarkdownContent source={receipt.text} className="afk-chat-text" />}
    {receipt.status === 'uncertain' && digest && <div className="afk-chat-digest">
      <div className="afk-chat-actions">
        <strong>幂等键</strong>
        <button type="button" className="afk-button" onClick={() => void copyKey(digest)}>
          <Copy size={14} aria-hidden="true" /> 复制幂等键
        </button>
      </div>
      <code>{digest}</code>
      <span className="afk-subtle" role="status">{copyStatus}</span>
    </div>}
    {receipt.entries.length > 0 && <ul className="afk-list">
      {receipt.entries.map(({ ref, id, status }, index) => <li key={`${ref}-${index}`}>
        <code>{ref}</code><span>{receiptStatus.get(status) ?? status}</span>{id && <code>{id}</code>}
      </li>)}
    </ul>}
  </section>;
}

function ItemEditor({ item, items, projects, references, onChange, onCancel, formId, onApply, disabled }: {
  item: PlanItem;
  items: PlanItem[];
  projects: Project[];
  references: Task[];
  onChange: (item: PlanItem) => void;
  onCancel: () => void;
  formId: string;
  onApply: () => void;
  disabled: boolean;
}) {
  const title = useRef<HTMLInputElement>(null);
  useEffect(() => { title.current?.focus(); }, [item.ref]);
  const projectOptions: SelectOption[] = projects.map(project => ({ value: project.id, label: project.name, detail: project.id }));
  if (item.project && !projects.some(project => project.id === item.project)) {
    projectOptions.unshift({ value: item.project, label: `${item.project} · 范围外`, disabled: true });
  }
  const choices = [
    ...items.map(row => ({ ref: row.ref, label: row.title, existing: false })),
    ...references.map(task => ({ ref: task.id, label: task.title, existing: true })),
  ];
  const known = new Set(choices.map(choice => choice.ref));
  for (const ref of item.dependsOn) {
    if (!known.has(ref)) choices.push({ ref, label: '范围外引用', existing: true });
  }
  return <form id={formId} className="afk-chat-editor" onSubmit={event => {
    event.preventDefault();
    onApply();
  }} onKeyDown={event => {
    if (event.key === 'Escape' && !event.nativeEvent.isComposing && !disabled) {
      event.stopPropagation();
      onCancel();
    }
  }}>
    <fieldset disabled={disabled}>
      <legend>{item.ref === 'P' ? '编辑 P' : `编辑子任务 ${item.ref} · 父任务 P`}</legend>
      <label className="afk-chat-field">任务标题
        <input ref={title} value={item.title} required maxLength={256} onChange={event => onChange({ ...item, title: event.target.value })} />
      </label>
      <div className="afk-chat-field">目标仓库
        <SearchSelect label="目标仓库" options={projectOptions} value={item.project} missingLabel="选择仓库" align="end"
          disabled={disabled} onChange={project => {
            if (!disabled && projects.some(option => option.id === project)) onChange({ ...item, project });
          }} />
      </div>
      <fieldset className="afk-chat-deps">
        <legend>前置依赖</legend>
        <p className="afk-subtle">可多选。所有前置完成后开始。已有 Issue 仅引用。</p>
        <div className="afk-chat-choices">
          {choices.map(choice => {
            const checked = item.dependsOn.includes(choice.ref);
            const conflict = known.has(choice.ref) ? dependencyConflict(items, item.ref, choice.ref) : '不在已引用范围内';
            return <label className="afk-chat-choice" key={choice.ref}>
              <input type="checkbox" checked={checked} disabled={Boolean(conflict) && !checked} onChange={event => {
                const dependsOn = event.target.checked ? [...item.dependsOn, choice.ref] : item.dependsOn.filter(ref => ref !== choice.ref);
                onChange({ ...item, dependsOn });
              }} />
              <span><code>{choice.ref}</code> {choice.label}
                {(conflict || choice.existing) && <small>{conflict ?? '已有 Issue · 仅引用'}</small>}
              </span>
            </label>;
          })}
        </div>
      </fieldset>
      <label className="afk-chat-field">描述与验收条件
        <textarea value={item.description} rows={4} required maxLength={16000} onChange={event => onChange({ ...item, description: event.target.value })} />
      </label>
    </fieldset>
  </form>;
}

type Request = { action: Command['action'] | 'read'; controller: AbortController; submittedDraft?: string };
type PlannerAgent = Conversation['agent'];
type Selection = Pick<Conversation, 'projects' | 'references'> & { agentOverride?: PlannerAgent };
const selectionOf = ({ projects, references }: Conversation): Selection => ({ projects, references });
const hasConversationContent = ({ history, items, receipt }: Conversation) => Boolean(history.length || items.length || receipt);

export function resolvePlannerAgent(defaultAgent: PlannerAgent, conversation?: Conversation, override?: PlannerAgent): PlannerAgent {
  if (override) return override;
  return conversation && hasConversationContent(conversation) ? conversation.agent : defaultAgent;
}

export function canRetryPlanning(action: Command['action'], error: unknown): boolean {
  return action === 'send' && error instanceof RetryablePlanningError;
}

export function retryAfterFailure(command: Command, error: unknown): Extract<Command, { action: 'send' }> | undefined {
  if (command.action !== 'send' || !(error instanceof RetryablePlanningError)) return undefined;
  return command;
}

export function retryPlanningCommand(
  _failed: Extract<Command, { action: 'send' }>,
  current: Pick<Extract<Command, { action: 'send' }>, 'revision' | 'agent' | 'message' | 'projects' | 'references' | 'connectorIds' | 'agentConfig' | 'toolMode'>,
): Extract<Command, { action: 'send' }> {
  return {
    action: 'send',
    revision: current.revision,
    agent: current.agent,
    message: current.message,
    projects: [...current.projects],
    references: [...current.references],
    ...(current.connectorIds?.length ? { connectorIds: [...current.connectorIds] } : {}),
    ...(current.agentConfig ? { agentConfig: current.agentConfig } : {}),
    ...(current.toolMode ? { toolMode: current.toolMode } : {}),
  };
}

export function conversationError(action: Request['action'] | 'receipt', error: unknown): string {
  if (error instanceof RequestError) return error.message;
  switch (action) {
    case 'read': return '暂时无法加载对话。';
    case 'send': return '暂时无法确认消息是否送达，草稿已保留。';
    case 'confirm': return '尚未确认任务是否创建成功，请勿重复提交。';
    case 'receipt': return '暂时无法获取创建结果，请稍后再试。';
    default: return '暂时无法确认操作结果，请先同步对话。';
  }
}

export function templateDraft(template: WorkflowTemplateSelection): string {
  const steps = template.steps.map((step, index) => {
    const label = step.kind === 'system' ? `系统动作：${step.action ?? step.id}` : `${step.id}${step.role ? `（${step.role}）` : ''}`;
    const predecessors = step.dependsOn ?? [];
    return `${index + 1}. ${label}${predecessors.length ? `（前置：${predecessors.join('、')}）` : ''}`;
  });
  return [`工作流参考：${template.name}`, ...(template.description ? [template.description] : []), ...steps].join('\n');
}

const NAMESPACE_PREFIX = /^[a-f\d]{64}:/;
export function displayRepoId(id: string): string {
  return id.replace(NAMESPACE_PREFIX, '').replace(/^(github|gitlab):/, '$1 · ');
}

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  linear: 'Linear',
  jira: 'Jira',
  geelib: 'Geelib',
};
const INTERNAL_PLUGIN_ID = /\b(?:tracker|mcp|host|notification|verification|policy|artifact|trigger)\.[a-z0-9._-]+/gi;

function stripInternalPluginIds(text: string): string {
  return text.replace(INTERNAL_PLUGIN_ID, '').replace(/\s*[·\-–—]\s*$/, '').trim();
}

export function connectorDisplayName(connector: Pick<Connector, 'provider' | 'providerPluginId' | 'displayName' | 'label' | 'host'>): string {
  const explicit = connector.displayName?.trim();
  if (explicit && !INTERNAL_PLUGIN_ID.test(explicit)) {
    INTERNAL_PLUGIN_ID.lastIndex = 0;
    return explicit;
  }
  INTERNAL_PLUGIN_ID.lastIndex = 0;
  const providerKey = connector.provider.trim().toLowerCase();
  const mapped = PROVIDER_DISPLAY_NAMES[providerKey]
    ?? (providerKey.includes('github') ? 'GitHub'
      : providerKey.includes('gitlab') ? 'GitLab'
        : providerKey.includes('linear') ? 'Linear'
          : providerKey.includes('jira') ? 'Jira'
            : providerKey.includes('geelib') ? 'Geelib'
              : providerKey.includes('mcp') ? '连接器'
                : undefined);
  const rawLabel = connector.label.trim();
  const cleanedLabel = stripInternalPluginIds(rawLabel);
  if (cleanedLabel && !/^(github|gitlab|linear|jira|geelib)\s*·\s*/i.test(cleanedLabel)) {
    return cleanedLabel;
  }
  return mapped ?? (cleanedLabel || connector.host?.trim() || '连接器');
}

export function connectorStatusText(status: Connector['status']): string {
  if (status === 'ready') return '已连接';
  if (status === 'partial') return '待同步';
  return '未连接';
}

export type ConnectorTrace = ToolCallTrace;

export function upsertConnectorTrace(
  traces: readonly ConnectorTrace[],
  event: Extract<StreamEvent, { type: 'connector' }>,
): ConnectorTrace[] {
  const index = traces.findIndex(item => item.callId === event.callId && item.connectorId === event.connectorId && item.action === event.action);
  const existing = index >= 0 ? traces[index] : undefined;
  const next: ConnectorTrace = {
    callId: event.callId,
    connectorId: event.connectorId,
    displayName: event.displayName,
    action: event.action,
    status: event.status,
    ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : existing?.durationMs !== undefined ? { durationMs: existing.durationMs } : {}),
    ...(event.message !== undefined ? { message: event.message } : existing?.message !== undefined ? { message: existing.message } : {}),
    ...(event.summary !== undefined ? { summary: event.summary } : existing?.summary !== undefined ? { summary: existing.summary } : {}),
    ...(event.input !== undefined ? { input: event.input } : existing?.input !== undefined ? { input: existing.input } : {}),
    ...(event.output !== undefined ? { output: event.output } : existing?.output !== undefined ? { output: existing.output } : {}),
  };
  if (index === -1) return [...traces, next];
  return traces.map((item, i) => (i === index ? next : item));
}

export function formatMessageTime(iso?: string): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

export function formatMessageDayLabel(iso?: string, now = new Date()): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  const time = formatMessageTime(iso);
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOf(now) - startOf(date)) / 86_400_000);
  if (diffDays === 0) return `今天 ${time}`;
  if (diffDays === 1) return `昨天 ${time}`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

export function formatDurationLabel(durationMs?: number): string | undefined {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return undefined;
  const seconds = Math.max(1, Math.round(durationMs / 1000));
  if (seconds < 60) return `工作了 ${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem ? `工作了 ${mins}m ${rem}s` : `工作了 ${mins}m`;
}

function shouldShowDayDivider(currentIso?: string, previousIso?: string): boolean {
  if (!currentIso) return false;
  const cur = new Date(currentIso).getTime();
  if (Number.isNaN(cur)) return false;
  if (!previousIso) return true;
  const prev = new Date(previousIso).getTime();
  if (Number.isNaN(prev)) return true;
  return cur - prev >= 30 * 60 * 1000;
}

function exportElementToPdf(source: HTMLElement | null) {
  if (!source || typeof window === 'undefined') return;
  const clone = source.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('.afk-mermaid-bar, .afk-mermaid-modal-backdrop, .afk-chat-msg-actions').forEach(node => node.remove());
  const popup = window.open('', '_blank', 'width=960,height=780');
  if (!popup) return;
  const doc = popup.document;
  doc.open();
  doc.write(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>导出 PDF</title><style>
    @page { margin: 16mm 14mm; }
    body { margin: 0; font-family: Inter, -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif; color: #1d1d1b; line-height: 1.65; font-size: 13px; }
    h1, h2, h3, h4 { margin: 1.2em 0 .5em; line-height: 1.35; break-after: avoid; }
    p, ul, ol, pre, blockquote, table, figure { margin: 0 0 .85em; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { border: 1px solid #d7d7d2; padding: 6px 8px; text-align: left; }
    th { background: #f5f5f2; }
    pre { padding: 10px 12px; border: 1px solid #e5e5e0; border-radius: 8px; background: #fafaf8; white-space: pre-wrap; word-break: break-word; font-size: 12px; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .92em; }
    img { max-width: 100%; height: auto; }
    .afk-mermaid-card { border: 1px solid #e5e5e0; border-radius: 10px; padding: 12px; break-inside: avoid; }
    .afk-mermaid-canvas { display: flex; justify-content: center; }
    .afk-mermaid-canvas svg { max-width: 100%; height: auto; }
  </style></head><body></body></html>`);
  doc.close();
  doc.body.appendChild(doc.importNode(clone, true));
  popup.focus();
  window.setTimeout(() => popup.print(), 250);
}

export function MessageActions({
  text,
  createdAt,
  role,
  onRetry,
  disabled,
}: {
  text: string;
  createdAt?: string;
  role: 'user' | 'assistant';
  onRetry?: () => void;
  disabled?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const time = formatMessageTime(createdAt);
  async function handleCopy() {
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }
  return (
    <div className="afk-chat-msg-actions" data-role={role}>
      <button
        type="button"
        className="afk-chat-msg-action-btn"
        aria-label={copied ? '已复制' : '复制'}
        title={copied ? '已复制' : '复制'}
        data-copied={copied || undefined}
        onClick={() => void handleCopy()}
      >
        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      </button>
      {role === 'assistant' && (
        <button
          type="button"
          className="afk-chat-msg-action-btn"
          aria-label="导出 PDF"
          title="导出 PDF"
          onClick={event => {
            const target = event.currentTarget.closest('.afk-chat-entry-body')?.querySelector<HTMLElement>('.afk-markdown') ?? null;
            exportElementToPdf(target);
          }}
        >
          <FileDown size={14} aria-hidden="true" />
        </button>
      )}
      {onRetry && (
        <button
          type="button"
          className="afk-chat-msg-action-btn"
          aria-label="重新生成"
          title="重新生成"
          disabled={disabled}
          onClick={onRetry}
        >
          <RotateCw size={13} aria-hidden="true" />
        </button>
      )}
      {time && <time className="afk-chat-msg-time" dateTime={createdAt}>{time}</time>}
    </div>
  );
}

export function connectorTraceActionLabel(displayName: string, action: string): string {
  const normalized = action.trim().toLowerCase();
  if (displayName === '内置工具') {
    if (normalized === 'bash' || normalized === 'command') return '执行命令';
    if (normalized === 'file_change' || normalized === 'edit' || normalized === 'multiedit') return '修改文件';
    if (normalized === 'read') return '读取文件';
    if (normalized === 'write') return '写入文件';
    if (normalized === 'glob' || normalized === 'grep' || normalized === 'ls') return '检索文件';
    if (normalized === 'websearch' || normalized === 'webfetch') return '联网检索';
    if (normalized === 'tool_result') return '工具执行结果';
    return `内置工具 · ${action}`;
  }
  if (normalized === 'tools/list') return `读取 ${displayName} 可用能力`;
  if (normalized.includes('list_messages') || normalized.includes('search_messages')) return `检索 ${displayName} 邮件`;
  if (normalized.includes('get_message') || normalized.includes('read_message')) return `读取 ${displayName} 邮件内容`;
  if (normalized.includes('send_message')) return `发送 ${displayName} 邮件`;
  if (normalized.includes('notion-search') || normalized.includes('search')) return `检索 ${displayName} 内容`;
  if (normalized.includes('fetch') || normalized.includes('get_page')) return `读取 ${displayName} 页面`;
  if (normalized.includes('calendar') || normalized.includes('event')) return `查询 ${displayName} 日程`;
  if (normalized.includes('drive') || normalized.includes('file')) return `检索 ${displayName} 文件`;
  if (normalized.includes('sandbox')) return normalized.includes('create') || normalized.includes('write') ? `操作 ${displayName} 沙箱` : `查询 ${displayName} 沙箱`;
  if (normalized.includes('deploy')) return normalized.includes('create') ? `创建 ${displayName} 部署` : `查询 ${displayName} 部署`;
  if (normalized.includes('project')) return normalized.includes('create') ? `创建 ${displayName} 项目` : `查询 ${displayName} 项目`;
  if (normalized.includes('build')) return `查询 ${displayName} 构建`;
  if (normalized.includes('log')) return `读取 ${displayName} 日志`;
  if (normalized.includes('domain')) return `查询 ${displayName} 域名`;
  if (normalized.includes('team')) return `查询 ${displayName} 团队`;
  if (normalized.includes('issue')) return `查询 ${displayName} Issue`;
  if (normalized.includes('repo')) return `查询 ${displayName} 仓库`;
  if (normalized.includes('env')) return `读取 ${displayName} 环境变量`;
  if (/^[a-z0-9_./:-]+$/i.test(action.trim())) return `调用 ${displayName}`;
  return `${displayName} · ${action.trim()}`;
}

export function formatTraceDuration(durationMs?: number): string | undefined {
  if (durationMs === undefined || !Number.isFinite(durationMs)) return undefined;
  if (durationMs < 100) return '<0.1s';
  return `${(durationMs / 1000).toFixed(1)}s`;
}

export function connectorTraceSummary(traces: readonly ConnectorTrace[]): string {
  const names = Array.from(new Set(traces.map(trace => trace.displayName)));
  const running = traces.some(trace => trace.status === 'running');
  const failed = traces.filter(trace => trace.status === 'error').length;
  const actions = traces.filter(trace => trace.action.trim().toLowerCase() !== 'tools/list');
  const actionCount = actions.length;
  const target = names.slice(0, 2).join('、') + (names.length > 2 ? ` 等 ${names.length} 项` : '');
  if (running) {
    const active = [...traces].reverse().find(trace => trace.status === 'running');
    return active ? connectorTraceActionLabel(active.displayName, active.action) : `正在调用 ${target}…`;
  }
  if (failed > 0) {
    const succeeded = traces.filter(trace => trace.status === 'done').length;
    return `已执行 ${succeeded} 项 · ${failed} 项失败`;
  }
  if (actionCount > 0) {
    return `已调用 ${target} · ${actionCount} 项操作`;
  }
  return `已检查 ${target} 连接`;
}

export function ThinkingBlock({
  text,
  running,
  defaultOpen,
}: {
  text: string;
  running?: boolean;
  defaultOpen?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultOpen ?? false);
  const trimmed = text.trim();
  if (!trimmed) return null;
  return (
    <details
      className="afk-chat-thinking-block"
      data-running={running || undefined}
      open={expanded}
      onToggle={event => setExpanded(event.currentTarget.open)}
      aria-label="思考过程"
    >
      <summary className="afk-chat-thinking-summary">
        <span className="afk-chat-trace-icon" aria-hidden="true">
          {running ? <span className="afk-chat-thinking-dot" /> : <ConsoleIcon name="workflow" size={12} />}
        </span>
        <span>{running ? '思考中…' : '思考过程'}</span>
        <ChevronRight size={14} className="afk-chat-trace-chevron" aria-hidden="true" />
      </summary>
      <div className="afk-chat-thinking-body">{trimmed}</div>
    </details>
  );
}

function TracePayloadBlock({ label, value, isError }: { label: string; value: string; isError?: boolean }) {
  const [copied, setCopied] = useState(false);
  async function handleCopy() {
    try {
      await navigator.clipboard?.writeText(value);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }
  return (
    <div className="afk-chat-trace-io-block" data-error={isError || undefined}>
      <div className="afk-chat-trace-io-head">
        <span>{label}</span>
        <button
          type="button"
          className="afk-chat-trace-io-copy"
          aria-label={`复制${label}`}
          title={copied ? '已复制' : `复制${label}`}
          onClick={event => {
            event.preventDefault();
            event.stopPropagation();
            void handleCopy();
          }}
        >
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="afk-chat-trace-io-pre"><code>{value}</code></pre>
    </div>
  );
}

export function ConnectorTraces({ traces, defaultOpen }: { traces: readonly ConnectorTrace[]; defaultOpen?: boolean }) {
  const hasRunning = traces.some(trace => trace.status === 'running');
  const [expanded, setExpanded] = useState(defaultOpen ?? false);
  useEffect(() => {
    if (defaultOpen !== undefined) return;
    if (!hasRunning && traces.length > 0) setExpanded(false);
  }, [hasRunning, traces.length, defaultOpen]);

  if (!traces.length) return null;
  const summary = connectorTraceSummary(traces);
  const failed = traces.some(trace => trace.status === 'error');
  return (
    <details
      className="afk-chat-trace-group"
      data-running={hasRunning || undefined}
      data-error={failed || undefined}
      open={expanded}
      onToggle={event => setExpanded(event.currentTarget.open)}
      aria-label="连接器调用过程"
    >
      <summary className="afk-chat-trace-summary">
        <span className="afk-chat-trace-icon" aria-hidden="true">
          {hasRunning ? <span className="afk-chat-thinking-dot" /> : <Wrench size={12} />}
        </span>
        <span className="afk-chat-trace-summary-text">{summary}</span>
        <ChevronRight size={14} className="afk-chat-trace-chevron" aria-hidden="true" />
      </summary>
      <ul className="afk-chat-connector-traces" aria-label="连接器调用轨迹">
        {traces.map(trace => {
          const duration = formatTraceDuration(trace.durationMs);
          const hasInput = trace.input !== undefined && trace.input !== '';
          const hasOutput = trace.output !== undefined && trace.output !== '';
          const hasDetail = hasInput || hasOutput;
          const label = connectorTraceActionLabel(trace.displayName, trace.action);
          return (
            <li key={trace.callId ?? `${trace.connectorId}:${trace.action}`} data-status={trace.status}>
              <span className="afk-chat-trace-icon" aria-hidden="true">
                <Wrench size={11} />
              </span>
              <div className="afk-chat-trace-item-body">
                {hasDetail ? (
                  <details className="afk-chat-trace-step">
                    <summary className="afk-chat-trace-step-head">
                      <span className="afk-chat-trace-item-title">{label}</span>
                      {duration && <span className="afk-chat-trace-duration">{duration}</span>}
                      {trace.status === 'error' && <span className="afk-chat-trace-badge" data-status="error">失败</span>}
                      <ChevronRight size={13} className="afk-chat-trace-step-chevron" aria-hidden="true" />
                    </summary>
                    <div className="afk-chat-trace-io">
                      {hasInput && <TracePayloadBlock label="输入" value={trace.input!} />}
                      {hasOutput && (
                        <TracePayloadBlock
                          label="输出"
                          value={trace.output!}
                          isError={trace.status === 'error'}
                        />
                      )}
                    </div>
                  </details>
                ) : (
                  <span className="afk-chat-trace-item-line">
                    <span className="afk-chat-trace-item-title">{label}</span>
                    {duration && <span className="afk-chat-trace-duration">{duration}</span>}
                    {trace.status === 'error' && <span className="afk-chat-trace-badge" data-status="error">失败</span>}
                  </span>
                )}
                {trace.status === 'error' && trace.message && !hasOutput && (
                  <small className="afk-chat-trace-item-msg">{trace.message}</small>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

export function connectorSubtitleText(connector: Pick<Connector, 'subtitle' | 'host' | 'toolCount' | 'status' | 'connectorKind' | 'authStatus'>): string {
  if (connector.authStatus === 'failed') return '认证失败 · 请前往设置';
  const parts: string[] = [];
  const sub = connector.subtitle?.trim();
  if (sub) {
    const cleaned = stripInternalPluginIds(sub);
    if (cleaned) parts.push(cleaned);
  } else if (connector.host?.trim()) {
    parts.push(connector.host.trim());
  } else if (typeof connector.toolCount === 'number' && connector.toolCount > 0) {
    parts.push(`${connector.toolCount} 个工具`);
  } else if (connector.connectorKind === 'mcp') {
    parts.push('连接器');
  }
  parts.push(connectorStatusText(connector.status));
  return parts.join(' · ');
}

export function normalizeConnectors(connectors: readonly Connector[] | undefined): Connector[] {
  if (!connectors?.length) return [];
  const byKey = new Map<string, Connector>();
  const byId = new Set<string>();
  for (const item of connectors) {
    if (item.enabled === false) continue;
    if (byId.has(item.id)) continue;
    const providerKey = item.provider.trim().toLowerCase();
    const hostKey = (item.host ?? item.providerHost ?? 'local').trim().toLowerCase();
    const dedupeKey = item.connectorKind === 'mcp' ? `mcp:${item.id}` : `${providerKey}:${hostKey}`;
    const existing = byKey.get(dedupeKey);
    if (!existing) {
      byId.add(item.id);
      byKey.set(dedupeKey, {
        ...item,
        sources: [...(item.sources ?? [])],
      });
      continue;
    }
    byId.add(item.id);
    const mergedStatus: Connector['status'] = existing.status === 'ready' || item.status === 'ready'
      ? 'ready'
      : existing.status === 'partial' || item.status === 'partial'
        ? 'partial'
        : existing.status;
    byKey.set(dedupeKey, {
      ...existing,
      displayName: existing.displayName || item.displayName,
      subtitle: existing.subtitle || item.subtitle,
      status: mergedStatus,
      projectCount: (existing.projectCount ?? 0) + (item.projectCount ?? 0),
      taskCount: (existing.taskCount ?? 0) + (item.taskCount ?? 0),
      toolCount: typeof existing.toolCount === 'number' || typeof item.toolCount === 'number'
        ? (existing.toolCount ?? 0) + (item.toolCount ?? 0)
        : undefined,
      sources: [...(existing.sources ?? []), ...(item.sources ?? [])],
    });
  }
  return [...byKey.values()];
}

export function isTrackerConnector(connector: Pick<Connector, 'connectorKind' | 'provider'>): boolean {
  if (connector.connectorKind) return connector.connectorKind !== 'mcp';
  return !connector.provider.toLowerCase().includes('mcp');
}

export function projectMatchesConnectors(project: Project, selectedConnectors: readonly Connector[]): boolean {
  const trackers = selectedConnectors.filter(isTrackerConnector);
  if (trackers.length === 0) return true;
  return trackers.some(connector => {
    if (project.connectorId && project.connectorId === connector.id) return true;
    if (project.sourceIds?.includes(connector.id)) return true;
    const providerKey = connector.provider.trim().toLowerCase();
    const platformKey = project.platform.trim().toLowerCase();
    if (providerKey && platformKey && (platformKey === providerKey || providerKey.includes(platformKey))) {
      const connectorHost = (connector.host ?? connector.providerHost ?? '').trim().toLowerCase();
      const projectHost = (project.host ?? project.providerHost ?? '').trim().toLowerCase();
      if (!connectorHost || !projectHost || connectorHost === projectHost) return true;
    }
    return false;
  });
}

function ConnectorIcon({ connector }: { connector: Pick<Connector, 'provider' | 'connectorKind' | 'providerPluginId'> }) {
  const kind = connectorIconKind(connector);
  if (kind === 'mcp' || kind === 'other') return <Wrench size={15} aria-hidden="true" />;
  return <ConsoleIcon name={kind} size={16} />;
}

export function GoogleAccounts({ connector, account, selected, onToggle, setConnectors, onManage, onLogin, busy, onClose }: {
  connector: Connector;
  account?: GoogleAccountStatus | null;
  selected: boolean;
  onToggle: () => void;
  setConnectors: SetConnectors;
  onManage: () => void;
  onLogin: () => void;
  busy: boolean;
  onClose: () => void;
}) {
  const card = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string>();
  useLayoutEffect(() => {
    const panel = card.current!;
    const row = panel.parentElement!;
    const menu = row.closest('.afk-chat-connectors')!;
    function position() {
      const { left, right } = menu.getBoundingClientRect();
      const { top, bottom } = row.getBoundingClientRect();
      const maxX = window.innerWidth - panel.offsetWidth - 8;
      const maxY = window.innerHeight - panel.offsetHeight - 8;
      const x = right <= maxX ? right : left - panel.offsetWidth;
      // When neither side fits, leave the row and its management button accessible.
      const y = x >= 8 ? top - 6 : bottom <= maxY ? bottom : top - panel.offsetHeight;
      panel.style.left = `${Math.max(8, Math.min(x < 8 ? left : x, maxX))}px`;
      panel.style.top = `${Math.max(8, Math.min(y, maxY))}px`;
    }
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !row.contains(event.target)) onClose();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.stopPropagation();
      row.querySelector<HTMLButtonElement>('[aria-haspopup]')?.focus({ preventScroll: true });
      onClose();
    }
    panel.showPopover();
    position();
    const observer = new ResizeObserver(position);
    observer.observe(panel);
    observer.observe(menu.closest('.afk-chat') ?? menu);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [onClose]);
  const name = connectorDisplayName(connector);
  const email = account?.email?.trim();
  return <div ref={card} popover="manual" role="dialog" aria-label={`${name} 账户`} className="afk-chat-accounts">
    <header><ConnectorIcon connector={connector} /><strong>{name}</strong>
      <ConnectorToggle connector={connector} setConnectors={setConnectors} onError={setError} onEnabled={selected ? undefined : onToggle} />
    </header>
    {account?.connected ? <button type="button" className="afk-chat-popover-action" disabled={!isChatConnector(connector)}
      aria-pressed={selected} onClick={onToggle}>
      <span className="afk-gmail-avatar" aria-hidden="true">{email?.[0]?.toUpperCase() || 'G'}</span>
      <span className="afk-gmail-account-email">{email || '已授权账户'}</span>
      {selected && <Check size={16} aria-hidden="true" />}
    </button> : <p className="afk-subtle">{account === null ? `无法读取 ${name} 账户，请重试。` : account ? `请重新授权 ${name}` : '正在读取账户…'}</p>}
    {error && <p role="alert">{error}</p>}
    <footer>
      <button type="button" className="afk-chat-popover-action" disabled={busy} onClick={onLogin} title={`重新授权将替换当前 ${name} 账户`}>
        <Plus size={16} aria-hidden="true" />{busy ? '正在授权…' : '连接另一个账户'}
      </button>
      <button type="button" className="afk-chat-popover-action" onClick={onManage}>
        <Settings2 size={16} aria-hidden="true" />管理连接器
      </button>
    </footer>
  </div>;
}

export function ConnectorSubmenu({ connectors, selectedIds, onToggle, setConnectors, onAdd, onManage }: {
  connectors: readonly Connector[];
  selectedIds: readonly string[];
  onToggle: (id: string) => void;
  setConnectors: SetConnectors;
  onAdd: () => void;
  onManage: (connector?: Connector) => void;
}) {
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string>();
  const added = connectors.filter(isAddedConnector);
  const configured = new Set(added.map(connectorPluginId));
  const remaining = MANUS_CONNECTOR_CATALOG.filter(entry => entry.pluginId && !configured.has(entry.pluginId));
  const [accounts, setAccounts] = useState<Record<string, GoogleAccountStatus | null>>({});
  const [busy, setBusy] = useState(false);
  const [openId, setOpenId] = useState<string>();
  const closeAccounts = useCallback(() => setOpenId(undefined), []);
  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    for (const connector of connectors) {
      const app = googleAccount(connectorPluginId(connector));
      if (!app || !isChatConnector(connector)) continue;
      app.status(controller.signal).catch(() => null).then(account => {
        if (!controller.signal.aborted) setAccounts(prev => ({ ...prev, [connector.id]: account }));
      });
    }
    return () => controller.abort();
  }, [connectors, busy]);
  async function authorize(connector: Connector) {
    const app = googleAccount(connectorPluginId(connector));
    if (!app || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const account = await app.login({ connectorId: connector.id, accessLevel: connector.accessLevel ?? 'readonly' });
      setAccounts(prev => ({ ...prev, [connector.id]: account }));
      setConnectors(await fetchConnectors());
    } catch {
      setError('Google 授权未完成，请重试。');
    } finally {
      setBusy(false);
    }
  }
  const visible = added.filter(c => !googleAccount(connectorPluginId(c)) || isChatConnector(c));
  const matches = filterConnectors(visible, search);
  return <div className="afk-chat-submenu-panel afk-chat-connectors" aria-label="连接器">
    <div className="afk-chat-connector-actions">
      <button type="button" className="afk-chat-popover-action" onClick={onAdd}>
        <Plus size={16} aria-hidden="true" />添加连接器
        <span className="afk-chat-connector-preview">
          {remaining.slice(0, 2).map(entry => <ConnectorIcon key={entry.id} connector={{ provider: entry.pluginId! }} />)}
          <small>+{remaining.length}</small>
        </span>
      </button>
      <button type="button" className="afk-chat-popover-action" onClick={() => onManage()}>
        <Settings2 size={16} aria-hidden="true" />管理连接器
      </button>
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="afk-chat-submenu-scroll">
      {matches.length ? <ul className="afk-list afk-chat-submenu-list">
        {matches.map(connector => {
          const available = isChatConnector(connector);
          const checked = available && selectedIds.includes(connector.id);
          const failed = connector.authStatus === 'failed';
          const hasAccounts = !!googleAccount(connectorPluginId(connector));
          const account = accounts[connector.id];
          const accountsOpen = openId === connector.id;
          return <li key={connector.id} onMouseEnter={() => setOpenId(hasAccounts ? connector.id : undefined)}>
            <button type="button" className="afk-chat-popover-row" aria-pressed={checked} data-checked={checked || undefined}
              disabled={!available && !hasAccounts} data-auth-failed={failed || undefined}
              onClick={() => hasAccounts ? setOpenId(connector.id) : onToggle(connector.id)}>
              <ConnectorIcon connector={connector} />
              <span className="afk-chat-popover-row-text">
                <strong>{connectorDisplayName(connector)}</strong>
                {failed && <small>{connectorSubtitleText(connector)}</small>}
              </span>
            </button>
            <button type="button" className="afk-chat-connector-manage" aria-label={`管理 ${connectorDisplayName(connector)}`}
              onClick={() => onManage(connector)}><SlidersHorizontal size={15} aria-hidden="true" /></button>
            {hasAccounts ? <>
              <button type="button" className="afk-chat-account-count" aria-haspopup="dialog" aria-expanded={accountsOpen}
                aria-label={`${connectorDisplayName(connector)} 账户`} onClick={() => setOpenId(connector.id)}>
                {account === null ? '—' : account ? Number(account.connected) : '…'}<ChevronRight size={14} aria-hidden="true" />
              </button>
              {accountsOpen && <GoogleAccounts connector={connector} account={account} selected={checked} busy={busy}
                onToggle={() => onToggle(connector.id)} setConnectors={setConnectors} onClose={closeAccounts}
                onLogin={() => authorize(connector)} onManage={() => onManage()} />}
            </> : <ConnectorToggle connector={connector} setConnectors={setConnectors} onError={setError} />}
          </li>;
        })}
      </ul> : <p className="afk-subtle afk-chat-popover-empty">{visible.length ? '没有匹配的连接器' : '暂未添加连接器'}</p>}
    </div>
    <div className="afk-chat-bottom-search">
      <Search size={14} aria-hidden="true" />
      <input type="search" aria-label="搜索连接器" placeholder="搜索连接器" value={search}
        onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }}
        onChange={event => setSearch(event.target.value)} />
    </div>
  </div>;
}

function ProviderIcon({ platform }: { platform: string }) {
  return platform === 'github' || platform === 'gitlab'
    ? <ConsoleIcon name={platform} size={15} /> : <GitBranch size={15} aria-hidden="true" />;
}

type EnterKeyEvent = Pick<ReactKeyboardEvent<HTMLTextAreaElement>, 'key' | 'shiftKey' | 'altKey' | 'repeat'> &
  { nativeEvent: Pick<ReactKeyboardEvent<HTMLTextAreaElement>['nativeEvent'], 'isComposing' | 'keyCode'> };

const CONFIRM_PATTERNS = /^(确认|确认创建|确认执行|提交创建|confirm|yes)$/i;
export function isConfirmationMessage(text: string): boolean {
  return CONFIRM_PATTERNS.test(text.trim().replace(/[。！!.,，\s]+$/g, ''));
}

export function shouldSubmitOnEnter(event: EnterKeyEvent) {
  return event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.repeat
    && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229;
}

export function composeChatMessage(rawText: string, selectedSkills: readonly string[], attachedFiles: readonly { name: string }[]): string {
  const text = rawText.trim();
  if (!text) return '';
  const prefixLines: string[] = [];
  if (selectedSkills.length > 0) prefixLines.push(`参考技能：${selectedSkills.join('、')}`);
  if (attachedFiles.length > 0) prefixLines.push(`附件：${attachedFiles.map(file => file.name).join('、')}`);
  return prefixLines.length > 0 ? `${prefixLines.join('\n')}\n\n${text}` : text;
}

export function ComposerAction({ canSend, onStop }: { canSend: boolean; onStop?: () => void }) {
  const state = onStop ? 'running' : canSend ? 'ready' : 'disabled';
  return onStop
    ? <button type="button" className="afk-chat-send" data-state={state} aria-busy="true" aria-label="停止生成" title="停止生成" onClick={event => {
        // React reuses this node as a submit button before the click's default action.
        event.preventDefault();
        onStop();
      }}>
        <Square size={14} fill="currentColor" aria-hidden="true" />
      </button>
    : <button type="submit" className="afk-chat-send" data-state={state} aria-label="发送" title="Enter 发送，Shift + Enter 换行" disabled={!canSend}>
        <ArrowUp size={21} aria-hidden="true" />
      </button>;
}

export interface SessionSummary {
  id: string;
  title: string;
  revision: number;
  updatedAt: string;
  conversation: Conversation;
}

export function runtimeAgentConfig(
  settings: ReturnType<typeof parseSettings>,
  agent: Conversation['agent'],
): AgentRuntimeConfig | undefined {
  const configured = settings.agentConfigs?.[agent];
  if (!configured || configured.enabled === false) return undefined;
  const result: AgentRuntimeConfig = {};
  if (configured.model.trim()) result.model = configured.model.trim();
  if (configured.baseUrl.trim()) result.baseUrl = configured.baseUrl.trim();
  if (configured.apiKey.trim()) result.apiKey = configured.apiKey.trim();
  if (configured.command.trim()) result.command = configured.command.trim();
  if (configured.args.trim()) result.args = configured.args.trim();
  return Object.keys(result).length > 0 ? result : undefined;
}

export function Chat({ snapshot, onConnectors, template, tryConnector, resetSignal = 0, onSessionArchive, onSessionChange, restoredSession, onNavigate, onOpenSettings }: {
  snapshot: Snapshot;
  template?: WorkflowTemplateSelection;
  tryConnector?: { id: string; prompt?: string };
  resetSignal?: number;
  onSessionArchive?: (session: SessionSummary) => void;
  onSessionChange?: (sessionId?: string) => void;
  restoredSession?: SessionSummary;
  onConnectors?: SetConnectors;
  onNavigate?: (page: 'tasks' | 'projects' | 'workflow' | 'connectors') => void;
  onOpenSettings?: (section: string, connector?: Connector) => void;
}) {
  const settingsRaw = useSettingsRaw();
  const browserSettings = parseSettings(settingsRaw);
  const defaultPlannerAgent = useDefaultPlannerAgent(snapshot);
  const [conversation, setConversation] = useState<Conversation>();
  const [selection, setSelection] = useState<Selection>();
  const [request, setRequest] = useState<Request['action'] | null>('read');
  const [draft, setDraft] = useState('');
  const [pendingMessage, setPendingMessage] = useState('');
  const [regenerating, setRegenerating] = useState(false);
  const [streamStage, setStreamStage] = useState<StreamStage>('context');
  const [streamStageText, setStreamStageText] = useState('');
  const [streamThinking, setStreamThinking] = useState('');
  const [streamText, setStreamText] = useState('');
  const [connectorTraces, setConnectorTraces] = useState<ConnectorTrace[]>([]);
  const [settings, setSettings] = useState(false);
  const [scopeView, setScopeView] = useState<'root' | 'repos' | 'issues' | 'skills' | 'connectors' | 'picker'>('root');
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [selectedConnectors, setSelectedConnectors] = useState<string[]>([]);
  const [attachedFiles, setAttachedFiles] = useState<Array<{ name: string; size: number }>>([]);
  const [skillSearch, setSkillSearch] = useState('');
  const [projectSearch, setProjectSearch] = useState('');
  const scopeAnchor = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [issueInput, setIssueInput] = useState('');
  const [issueError, setIssueError] = useState('');
  const [editor, setEditor] = useState<PlanItem>();
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();
  const [failedSend, setFailedSend] = useState<Extract<Command, { action: 'send' }>>();
  const [verifyConfirm, setVerifyConfirm] = useState<Extract<Command, { action: 'confirm' }>>();
  const [needsSync, setNeedsSync] = useState(false);
  const active = useRef<Request | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const scrollBox = useRef<HTMLDivElement>(null);
  const tail = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);
  const appliedConnector = useRef<typeof tryConnector>(undefined);
  const appliedTemplate = useRef<WorkflowTemplateSelection | undefined>(undefined);
  const lastResetSignal = useRef(resetSignal);
  const editorForm = useId();
  const messageId = useId();
  const settingsId = useId();

  const [localConnectors, setLocalConnectors] = useState(snapshot.connectors ?? []);
  const [toolMode, setToolMode] = useState<AgentToolMode>(() => conversation?.toolMode === 'full' ? 'full' : 'safe');
  const [toolModeOpen, setToolModeOpen] = useState(false);
  const toolModeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (conversation?.toolMode === 'full' || conversation?.toolMode === 'safe') setToolMode(conversation.toolMode);
  }, [conversation?.toolMode]);
  useEffect(() => {
    if (!toolModeOpen) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !toolModeRef.current?.contains(event.target)) setToolModeOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') setToolModeOpen(false);
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [toolModeOpen]);
  const allConnectors = onConnectors ? snapshot.connectors ?? [] : localConnectors;
  const connectors = normalizeConnectors(allConnectors.filter(isChatConnector));
  const activeConnectors = connectors.filter(connector => selectedConnectors.includes(connector.id));
  const connectorIds = activeConnectors.map(connector => connector.id);
  const defaultConnectorsApplied = useRef(false);
  useEffect(() => {
    if (defaultConnectorsApplied.current || !conversation) return;
    if (conversation.connectorIds?.length) {
      defaultConnectorsApplied.current = true;
      return;
    }
    const verifiedChatIds = connectors
      .filter(connector => connector.authStatus === 'verified')
      .map(connector => connector.id);
    if (verifiedChatIds.length > 0) {
      defaultConnectorsApplied.current = true;
      setSelectedConnectors(verifiedChatIds);
    }
  }, [conversation, connectors]);
  useEffect(() => {
    if (connectorIds.length !== selectedConnectors.length) setSelectedConnectors(connectorIds);
  }, [allConnectors, selectedConnectors]);
  const toggleConnector = (id: string) => setSelectedConnectors(previous =>
    previous.includes(id) ? previous.filter(item => item !== id) : [...previous, id]);

  const allProjects = snapshot.projects.filter(project => project.platform === 'github' || project.platform === 'gitlab');
  const projects = allProjects.filter(project => projectMatchesConnectors(project, activeConnectors));
  const selectable = new Set(allProjects.map(project => project.id));
  const chosen = selection?.projects.filter(project => selectable.has(project)) ?? [];
  const filteredChosen = chosen.filter(id => {
    const proj = allProjects.find(item => item.id === id);
    return proj ? projectMatchesConnectors(proj, activeConnectors) : true;
  });
  const issueScopeIds = activeConnectors.some(isTrackerConnector) ? filteredChosen : chosen;
  const scopedTasks = snapshot.tasks.filter(task => issueScopeIds.includes(task.projectId));
  const availableReferences = new Set(snapshot.tasks.filter(task => chosen.includes(task.projectId)).map(task => task.id));
  const references = selection?.references.filter(ref => availableReferences.has(ref)) ?? [];
  const savedProjects = allProjects.filter(project => conversation?.projects.includes(project.id));
  const savedReferences = snapshot.tasks.filter(task => conversation?.references.includes(task.id) && savedProjects.some(project => project.id === task.projectId));
  const inScope = Boolean(conversation && selection && sameSelection(chosen, conversation.projects) && sameSelection(references, conversation.references));
  const items = conversation?.items ?? [];
  const problem = planProblem(items, savedProjects.map(project => project.id), savedReferences.map(task => task.id));
  const editedItems = editor ? withItem(items, { ...editor, title: editor.title.trim(), description: editor.description.trim() }) : items;
  const editProblem = editor && planProblem(editedItems, savedProjects.map(project => project.id), savedReferences.map(task => task.id));
  const downstream = editor ? items.filter(item => item.dependsOn.includes(editor.ref)).map(item => item.ref) : [];
  const receipt = conversation?.receipt;
  const writeFinished = receipt?.status === 'created' || (receipt?.status === 'failed' && Boolean(conversation?.digest));
  const checkingOutcome = Boolean(verifyConfirm) || receipt?.status === 'uncertain';
  const busy = request !== null;
  const locked = busy || checkingOutcome || needsSync;
  const canPlan = !locked && !writeFinished;
  const digest = conversation && inScope && !editor && !locked ? confirmationDigest(conversation, inScope, problem) : undefined;
  const landing = !pendingMessage && (!conversation || !hasConversationContent(conversation));
  const shrinkingScope = Boolean(items.length && conversation && (conversation.projects.some(id => !chosen.includes(id)) ||
    conversation.references.some(id => !references.includes(id))));
  const composedDraft = composeChatMessage(draft, selectedSkills, attachedFiles);
  const canSend = canPlan && !shrinkingScope && Boolean(composedDraft) && composedDraft.length <= MAX_CHAT_MESSAGE_LENGTH;
  const agent = resolvePlannerAgent(defaultPlannerAgent, conversation, selection?.agentOverride);

  useEffect(() => {
    if (!settings) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !scopeAnchor.current?.contains(event.target)) setSettings(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return;
      setSettings(false);
      input.current?.focus();
    }
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape);
    };
  }, [settings]);

  function begin(action: Request['action']) {
    if (active.current) return;
    const operation: Request = { action, controller: new AbortController() };
    active.current = operation;
    setRequest(action);
    return operation;
  }

  function finish(operation: Request) {
    if (active.current !== operation) return;
    active.current = null;
    setRequest(null);
    setPendingMessage('');
    setRegenerating(false);
    setStreamStage('context');
    setStreamStageText('');
    setStreamThinking('');
    setStreamText('');
    if (operation.action === 'reset') setConnectorTraces([]);
  }

  async function load(initial: boolean) {
    const operation = begin('read');
    if (!operation) return;
    setMessage(undefined);
    try {
      let next = await query<Conversation>('conversation', operation.controller.signal);
      if (active.current !== operation) return;
      if (initial && hasConversationContent(next) && next.receipt?.status !== 'uncertain') {
        // Keep the landing view empty locally without bumping the server revision for other open tabs.
        needsFreshResetRef.current = true;
        next = {
          ...next,
          history: [],
          items: [],
          digest: undefined,
          receipt: undefined,
          references: [],
          connectorIds: undefined,
          sessionId: undefined,
        };
        setConnectorTraces([]);
        onSessionChange?.(undefined);
      } else {
        needsFreshResetRef.current = false;
      }
      setConversation(next);
      if (initial) {
        setSelection(selectionOf(next));
        if (next.connectorIds?.length) setSelectedConnectors(next.connectorIds);
      } else if (conversation) {
        setSelection(previous => previous && {
          projects: sameSelection(previous.projects, conversation.projects) ? next.projects : previous.projects,
          references: sameSelection(previous.references, conversation.references) ? next.references : previous.references,
          agentOverride: next.revision !== conversation.revision && !hasConversationContent(next) ? undefined : previous.agentOverride,
        });
      }
      setNeedsSync(false);
      setVerifyConfirm(previous => {
        if (!previous || next.receipt?.status === 'created' || next.receipt?.status === 'failed') return undefined;
        if (next.revision > previous.revision && next.digest !== previous.digest) return undefined;
        return previous;
      });
      if (!initial && next.revision !== conversation?.revision) {
        if (editor) {
          setEditor(undefined);
          setMessage({ text: '已载入新版方案。当前编辑基于旧版本，请在新版中重新应用修改。' });
        } else {
          setMessage({ text: '已载入新版对话。请核对最新方案和回执。' });
        }
      }
    } catch (error) {
      if (active.current === operation) setMessage({ text: conversationError(checkingOutcome ? 'receipt' : 'read', error), error: true });
    } finally {
      finish(operation);
    }
  }

  useEffect(() => {
    void load(true);
    return () => {
      const operation = active.current;
      active.current = null;
      if (operation?.action !== 'confirm') operation?.controller.abort();
    };
    // Loading the session is a mount operation. Later reads are explicit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!template) {
      appliedTemplate.current = undefined;
      return;
    }
    if (!conversation || !canPlan || appliedTemplate.current === template) return;
    appliedTemplate.current = template;
    setDraft(previous => [templateDraft(template), previous].filter(Boolean).join('\n\n'));
  }, [template, conversation, canPlan]);

  useEffect(() => {
    if (!restoredSession) return;
    needsFreshResetRef.current = false;
    setConnectorTraces([]);
    setConversation(restoredSession.conversation);
    setSelection(selectionOf(restoredSession.conversation));
    setSelectedConnectors(restoredSession.conversation.connectorIds ?? []);
    setEditor(undefined);
    setFailedSend(undefined);
    setSettings(false);
    setMessage(undefined);
  }, [restoredSession]);

  useEffect(() => {
    if (!conversation || !tryConnector || appliedConnector.current === tryConnector) return;
    appliedConnector.current = tryConnector;
    const { id, prompt } = tryConnector;
    setSelectedConnectors(previous => previous.includes(id) ? previous : [...previous, id]);
    if (prompt) setDraft(previous => [prompt, previous].filter(Boolean).join('\n\n'));
  }, [conversation, tryConnector]);

  const pendingResetRef = useRef(false);
  const needsFreshResetRef = useRef(false);

  useEffect(() => {
    if (resetSignal === lastResetSignal.current) return;
    lastResetSignal.current = resetSignal;
    pendingResetRef.current = true;
    const operation = active.current;
    if (operation?.action === 'send') {
      finish(operation);
      operation.controller.abort();
    }
  }, [resetSignal]);

  useEffect(() => {
    if (!pendingResetRef.current || !conversation || busy) return;
    pendingResetRef.current = false;
    if (hasConversationContent(conversation) && !checkingOutcome && !needsSync) {
      const titleSource = conversation.items.find(item => item.ref === 'P')?.title
        ?? conversation.history.find(entry => entry.role === 'user')?.text
        ?? '未命名会话';
      const title = titleSource.trim().replace(/\s+/g, ' ').slice(0, 28);
      onSessionArchive?.({
        id: `session-r${conversation.revision}-${Date.now()}`,
        title,
        revision: conversation.revision,
        updatedAt: new Date().toISOString(),
        conversation,
      });
      void submit({ action: 'reset', revision: conversation.revision });
    } else {
      input.current?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetSignal, conversation, busy, checkingOutcome, needsSync]);

  useEffect(() => {
    if (!pendingMessage && !streamText && !connectorTraces.length && !conversation?.history.length && !receipt) return;
    const box = scrollBox.current;
    // During streaming, avoid yanking the user down if they intentionally scrolled up to read earlier content.
    if (streamText && box) {
      const distanceToBottom = box.scrollHeight - box.scrollTop - box.clientHeight;
      if (distanceToBottom > 180) return;
    }
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      tail.current?.scrollIntoView({ block: 'end' });
    });
  }, [conversation?.history.length, pendingMessage, streamText, connectorTraces.length, receipt]);

  useEffect(() => () => {
    if (scrollRafRef.current !== null) window.cancelAnimationFrame(scrollRafRef.current);
  }, []);

  async function submit(command: Command) {
    const operation = begin(command.action);
    if (!operation) return;
    setMessage(undefined);
    setFailedSend(undefined);
    if (command.action === 'send') {
      // A clarification card can send an answer unrelated to the composer draft.
      if (!command.regenerate && command.message === composedDraft) {
        operation.submittedDraft = draft;
        setDraft('');
      }
      setPendingMessage(command.message);
      setRegenerating(Boolean(command.regenerate));
      setStreamStage('context');
      setStreamStageText('正在整理所选仓库与引用…');
      setStreamThinking('');
      setStreamText('');
      setConnectorTraces([]);
    }
    try {
      let effectiveCommand = command;
      if (command.action === 'send' && needsFreshResetRef.current) {
        const latest = await query<Conversation>('conversation', operation.controller.signal);
        if (active.current !== operation) return;
        let baseRevision = latest.revision;
        if (hasConversationContent(latest) && latest.receipt?.status !== 'uncertain') {
          const fresh = await post<Conversation>('conversation', { action: 'reset', revision: latest.revision }, operation.controller.signal);
          if (active.current !== operation) return;
          baseRevision = fresh.revision;
        }
        needsFreshResetRef.current = false;
        effectiveCommand = { ...command, revision: baseRevision };
      } else if (command.action === 'reset') {
        needsFreshResetRef.current = false;
      }
      const next = effectiveCommand.action === 'send'
        ? await streamConversation(effectiveCommand, operation.controller.signal, event => {
            if (active.current !== operation) return;
            if (event.type === 'stage') {
              setStreamStage(event.stage);
              setStreamStageText(event.message);
            } else if (event.type === 'thinking') {
              setStreamThinking(event.text);
            } else if (event.type === 'connector') {
              setConnectorTraces(previous => upsertConnectorTrace(previous, event));
            } else if (event.type === 'delta') {
              setStreamText(event.text);
            }
          })
        : await post<Conversation>('conversation', command, operation.controller.signal);
      if (active.current !== operation) return;
      setConversation(next);
      onSessionChange?.(next.sessionId);
      if (command.action === 'send' || command.action === 'reset') setSelection(selectionOf(next));
      if (command.action === 'edit' || command.action === 'reset') setEditor(undefined);
      if (command.action === 'reset') {
        setDraft('');
        setIssueInput('');
        setIssueError('');
        defaultConnectorsApplied.current = false;
        setSelectedConnectors([]);
        setSettings(false);
      }
      if (command.action === 'confirm' && (!next.receipt || next.receipt.status === 'preview')) setVerifyConfirm(command);
    } catch (error) {
      if (active.current !== operation) return;
      if (operation.submittedDraft) setDraft(operation.submittedDraft);
      setMessage({ text: conversationError(command.action, error), error: true });
      if (command.action === 'confirm') {
        setVerifyConfirm(command);
      } else {
        setFailedSend(retryAfterFailure(command, error));
        setNeedsSync(!canRetryPlanning(command.action, error));
      }
    } finally {
      finish(operation);
    }
  }

  function stop() {
    const operation = active.current;
    if (operation?.action !== 'send') return;
    if (operation.submittedDraft) setDraft(operation.submittedDraft);
    finish(operation);
    operation.controller.abort();
    setMessage({ text: '已停止生成。输入与上一个完整方案已保留。' });
    input.current?.focus();
  }

  function changeProject(project: string, checked: boolean) {
    if (!selection) return;
    const next = checked ? [...chosen, project] : chosen.filter(id => id !== project);
    setSelection({ ...selection, projects: next, references: references.filter(id =>
      scopedTasks.some(task => task.id === id && next.includes(task.projectId))) });
    setIssueError('');
  }

  function addReference(id: string) {
    if (!selection) return;
    if (!availableReferences.has(id)) {
      setIssueError('请从所选仓库中选择可读取的 Issue，或输入其规范 ID。');
      return;
    }
    setSelection({ ...selection, references: [...new Set([...references, id])] });
    setIssueError('');
    setIssueInput('');
  }

  function sendText(rawText: string, options?: { regenerate?: boolean }) {
    const text = rawText.trim();
    const messageToSend = options?.regenerate ? text : composeChatMessage(rawText, selectedSkills, attachedFiles);
    if (!conversation || !canPlan || shrinkingScope || !messageToSend || messageToSend.length > MAX_CHAT_MESSAGE_LENGTH) return;
    setSettings(false);
    setScopeView('root');
    if (!options?.regenerate && digest && isConfirmationMessage(text)) {
      setDraft('');
      void submit({ action: 'confirm', revision: conversation.revision, digest });
      return;
    }
    const agentConfig = runtimeAgentConfig(browserSettings, agent);
    void submit({
      action: 'send', revision: conversation.revision, message: messageToSend, agent, projects: chosen, references,
      connectorIds,
      toolMode,
      ...(agentConfig ? { agentConfig } : {}),
      ...(options?.regenerate ? { regenerate: true } : {}),
    });
  }

  function send() {
    if (!canSend) return;
    sendText(draft);
  }

  function closeEditor() {
    setEditor(undefined);
    requestAnimationFrame(() => input.current?.focus());
  }

  function edit(next: PlanItem[]) {
    if (!conversation || !editor || !canPlan || !inScope ||
      planProblem(next, savedProjects.map(project => project.id), savedReferences.map(task => task.id))) return;
    void submit({ action: 'edit', revision: conversation.revision, items: next });
  }

  function createChild() {
    const next = 1 + Math.max(0, ...items.filter(item => childRef.test(item.ref)).map(item => Number(item.ref.slice(1))));
    setEditor({ ref: `T${next}`, parentId: 'P', project: items.find(item => item.ref === 'P')?.project ?? '', title: '', description: '', dependsOn: [] });
  }

  const projectFilter = projectSearch.trim().toLowerCase();
  const matchingProjects = projects.filter(project => `${project.name} ${project.id}`.toLowerCase().includes(projectFilter));
  const issueSearch = issueInput.trim().toLowerCase();
  const matchingIssues = issueSearch ? scopedTasks.filter(task => !references.includes(task.id) &&
    `${task.id} ${task.title}`.toLowerCase().includes(issueSearch)).slice(0, 8) : [];

  const reloadLabel = checkingOutcome ? '刷新回执' : needsSync ? '同步对话' : !conversation && !busy ? '重新加载' : undefined;
  const retryCommand = failedSend && conversation && canSend ? retryPlanningCommand(failedSend, {
    revision: conversation.revision,
    agent,
    message: composedDraft,
    projects: chosen,
    references,
    connectorIds,
    agentConfig: runtimeAgentConfig(browserSettings, agent),
  }) : undefined;
  const inlineEditorActions = editor && <div className="afk-chat-inline-edit-actions" onKeyDown={event => {
    if (event.key === 'Escape' && !busy) { event.stopPropagation(); closeEditor(); }
  }}>
    {editProblem && <p className="afk-chat-error">{editProblem}</p>}
    {downstream.length > 0 && <p className="afk-subtle">{downstream.join('、')} 仍依赖 {editor.ref}。移除前置引用后可删除该项。</p>}
    <div className="afk-chat-actions">
      {editor.ref !== 'P' && items.some(item => item.ref === editor.ref) && <button type="button" className="afk-text-button afk-chat-delete"
        disabled={!canPlan || !inScope || downstream.length > 0} onClick={() => edit(items.filter(item => item.ref !== editor.ref))}>删除子任务</button>}
      <button type="button" className="afk-button" disabled={busy} onClick={closeEditor}>取消</button>
      <button type="submit" form={editorForm} className="afk-button afk-chat-primary" disabled={!canPlan || !inScope || Boolean(editProblem)}>
        {request === 'edit' ? '正在应用…' : '应用修改'}
      </button>
    </div>
  </div>;

  const skillFilter = skillSearch.trim().toLowerCase();
  const matchingSkills = BUILTIN_SKILLS.filter(skill => `${skill.label} ${skill.detail}`.toLowerCase().includes(skillFilter));
  const toggleSkill = (id: string) => setSelectedSkills(previous => previous.includes(id) ? previous.filter(item => item !== id) : [...previous, id]);
  const activeSubmenu = scopeView !== 'root' ? scopeView : undefined;
  const picker = scopeView === 'picker';
  const scopeCard = settings && selection && conversation && <div id={settingsId} className="afk-chat-popover-wrap" role="dialog" aria-label={picker ? '连接器' : '添加上下文与能力'}
    onMouseLeave={picker ? undefined : () => setScopeView('root')}>
    {!picker && <div className="afk-chat-menu-panel" role="menu">
      <button type="button" className="afk-chat-menu-item" role="menuitem" data-active={activeSubmenu === 'repos' || undefined}
        onMouseEnter={() => { setProjectSearch(''); setScopeView('repos'); }}
        onFocus={() => { setProjectSearch(''); setScopeView('repos'); }}
        onClick={() => { setProjectSearch(''); setScopeView('repos'); }}>
        <GitBranch size={16} aria-hidden="true" />
        <span>代码仓库</span>
        {chosen.length > 0 && <small className="afk-chat-menu-count">{chosen.length}</small>}
        <ChevronRight size={14} className="afk-chat-menu-arrow" aria-hidden="true" />
      </button>
      <button type="button" className="afk-chat-menu-item" role="menuitem" data-active={activeSubmenu === 'connectors' || undefined}
        onMouseEnter={() => setScopeView('connectors')}
        onFocus={() => setScopeView('connectors')}
        onClick={() => setScopeView('connectors')}>
        <ConsoleIcon name="connectors" />
        <span>连接器</span>
        {(activeConnectors.length > 0 || connectors.length > 0) && <small className="afk-chat-menu-count">{activeConnectors.length || connectors.length}</small>}
        <ChevronRight size={14} className="afk-chat-menu-arrow" aria-hidden="true" />
      </button>
      <div className="afk-chat-menu-sep" role="separator" />
      <button type="button" className="afk-chat-menu-item" role="menuitem" data-active={activeSubmenu === 'skills' || undefined}
        onMouseEnter={() => { setSkillSearch(''); setScopeView('skills'); }}
        onFocus={() => { setSkillSearch(''); setScopeView('skills'); }}
        onClick={() => { setSkillSearch(''); setScopeView('skills'); }}>
        <Puzzle size={16} aria-hidden="true" />
        <span>使用技能</span>
        {selectedSkills.length > 0 && <small className="afk-chat-menu-count">{selectedSkills.length}</small>}
        <ChevronRight size={14} className="afk-chat-menu-arrow" aria-hidden="true" />
      </button>
      <button type="button" className="afk-chat-menu-item" role="menuitem" data-active={activeSubmenu === 'issues' || undefined}
        disabled={!chosen.length}
        onMouseEnter={() => { if (chosen.length) setScopeView('issues'); }}
        onFocus={() => { if (chosen.length) setScopeView('issues'); }}
        onClick={() => setScopeView('issues')}>
        <ListChecks size={16} aria-hidden="true" />
        <span>引用已有 Issue</span>
        {references.length > 0 && <small className="afk-chat-menu-count">{references.length}</small>}
        <ChevronRight size={14} className="afk-chat-menu-arrow" aria-hidden="true" />
      </button>
      <div className="afk-chat-menu-sep" role="separator" />
      <button type="button" className="afk-chat-menu-item" role="menuitem"
        onMouseEnter={() => setScopeView('root')}
        onClick={() => fileInput.current?.click()}>
        <Paperclip size={16} aria-hidden="true" />
        <span>本地文件</span>
      </button>
    </div>}
    {activeSubmenu === 'repos' && <div key="repos" className="afk-chat-submenu-panel" aria-label="代码仓库列表">
      <div className="afk-chat-submenu-scroll">
        {matchingProjects.length ? <ul className="afk-list afk-chat-submenu-list">
          {matchingProjects.map(project => {
            const checked = chosen.includes(project.id);
            const lockedProject = items.length > 0 && conversation.projects.includes(project.id);
            return <li key={project.id}>
              <button type="button" className="afk-chat-popover-row" data-checked={checked || undefined} title={project.id}
                disabled={lockedProject} onClick={() => changeProject(project.id, !checked)}>
                <ProviderIcon platform={project.platform} />
                <span className="afk-chat-popover-row-text">
                  <strong>{project.name}</strong>
                  <small>{displayRepoId(project.id)}</small>
                </span>
                {checked && <Check size={14} className="afk-chat-popover-check" aria-hidden="true" />}
              </button>
            </li>;
          })}
        </ul> : <p className="afk-subtle afk-chat-popover-empty" role="status">{projects.length ? '没有匹配的仓库。' : '当前没有可用的 GitHub 或 GitLab 仓库。'}</p>}
      </div>
      {items.length > 0 && <p className="afk-chat-popover-foot">已有方案可扩大范围，缩小范围请新开会话。</p>}
      {projects.length > 0 && <div className="afk-chat-bottom-search">
        <Search size={14} aria-hidden="true" />
        <input type="search" aria-label="搜索仓库范围" placeholder="搜索仓库" value={projectSearch}
          onChange={event => setProjectSearch(event.target.value)} />
      </div>}
    </div>}
    {activeSubmenu === 'skills' && <div key="skills" className="afk-chat-submenu-panel" aria-label="使用技能">
      <div className="afk-chat-submenu-scroll">
        {matchingSkills.length ? <ul className="afk-list afk-chat-submenu-list">
          {matchingSkills.map(skill => {
            const checked = selectedSkills.includes(skill.id);
            return <li key={skill.id}>
              <button type="button" className="afk-chat-popover-row" data-checked={checked || undefined} onClick={() => toggleSkill(skill.id)}>
                <Puzzle size={15} aria-hidden="true" />
                <span className="afk-chat-popover-row-text">
                  <strong>{skill.label}</strong>
                  <small>{skill.detail}</small>
                </span>
                {checked && <Check size={14} className="afk-chat-popover-check" aria-hidden="true" />}
              </button>
            </li>;
          })}
        </ul> : <p className="afk-subtle afk-chat-popover-empty">没有匹配的技能。</p>}
      </div>
      <div className="afk-chat-bottom-search">
        <Search size={14} aria-hidden="true" />
        <input type="search" aria-label="搜索技能" placeholder="搜索技能" value={skillSearch}
          onChange={event => setSkillSearch(event.target.value)} />
      </div>
    </div>}
    {activeSubmenu === 'issues' && <div key="issues" className="afk-chat-submenu-panel" aria-label="引用已有 Issue">
      <div className="afk-chat-submenu-scroll">
        {issueError && <p className="afk-chat-error afk-chat-popover-msg" role="alert">{issueError}</p>}
        {references.length > 0 && <div className="afk-chat-popover-section">
          <span className="afk-chat-popover-label">已引用</span>
          <ul className="afk-list afk-chat-submenu-list">
            {references.map(ref => <li key={ref} className="afk-chat-popover-row" data-checked="true">
              <code className="afk-chat-popover-code">{ref}</code>
              <button type="button" className="afk-chat-popover-close" aria-label={`移除引用 ${ref}`}
                disabled={items.length > 0 && conversation.references.includes(ref)}
                onClick={() => setSelection({ ...selection, references: references.filter(id => id !== ref) })}>
                <X size={13} aria-hidden="true" />
              </button>
            </li>)}
          </ul>
        </div>}
        {matchingIssues.length > 0 ? <ul className="afk-list afk-chat-submenu-list">
          {matchingIssues.map(task => <li key={task.id}>
            <button type="button" className="afk-chat-popover-row" onClick={() => addReference(task.id)}>
              <span className="afk-chat-popover-row-text">
                <strong>{task.title}</strong>
                <small>{task.id}</small>
              </span>
              <Plus size={14} aria-hidden="true" />
            </button>
          </li>)}
        </ul> : !issueSearch && <p className="afk-subtle afk-chat-popover-empty">输入关键词搜索或直接粘贴 Issue 链接。</p>}
      </div>
      <form className="afk-chat-bottom-search" onSubmit={event => {
        event.preventDefault();
        const id = referenceId(issueInput, scopedTasks);
        if (id) addReference(id);
        else setIssueError('请从所选仓库中选择可读取的 Issue，或输入其规范 ID。');
      }}>
        <Search size={14} aria-hidden="true" />
        <input type="search" aria-label="查找已有 Issue" value={issueInput} placeholder="搜索 Issue 或粘贴链接"
          onChange={event => { setIssueInput(event.target.value); setIssueError(''); }} />
        {issueSearch && <button type="submit" className="afk-chat-popover-apply">引用</button>}
      </form>
    </div>}
    {(picker || activeSubmenu === 'connectors') && <ConnectorSubmenu
      connectors={allConnectors} selectedIds={connectorIds} onToggle={toggleConnector}
      setConnectors={onConnectors ?? setLocalConnectors}
      onAdd={() => { setSettings(false); onNavigate?.('connectors'); }}
      onManage={connector => { setSettings(false); onOpenSettings?.('connectors', connector); }}
    />}
  </div>;

  const hasContextChips = Boolean(chosen.length || references.length || selectedSkills.length || attachedFiles.length);
  const placeholder = landing
    ? '描述你想完成的任务，或点 + 添加仓库、技能与文件…'
    : digest
      ? '补充修改，或直接发送“确认创建”授权写入…'
      : items.length
        ? '继续讨论、修改卡片，或让 AI 调整方案…'
        : '回复选择题或补充细节…';

  const composer = conversation && selection && !writeFinished && receipt?.status !== 'uncertain' && <div className={landing ? 'afk-chat-composer afk-chat-landing-composer' : 'afk-chat-composer'}>
    <input ref={fileInput} type="file" multiple className="afk-chat-sr" aria-label="上传本地文件" onChange={event => {
      const files = Array.from(event.target.files ?? []).map(file => ({ name: file.name, size: file.size }));
      if (files.length > 0) setAttachedFiles(previous => [...previous, ...files]);
      event.target.value = '';
      setSettings(false);
      setScopeView('root');
    }} />
    <form onSubmit={event => { event.preventDefault(); send(); }}>
      {hasContextChips && <div className="afk-chat-context-bar" aria-label="已选上下文">
        {chosen.map(id => {
          const project = allProjects.find(item => item.id === id);
          if (!project) return null;
          const lockedProject = items.length > 0 && conversation.projects.includes(id);
          return <span className="afk-chat-ctx-chip" key={id} title={id}>
            <ProviderIcon platform={project.platform} />
            <span>{project.name}</span>
            {!lockedProject && <button type="button" aria-label={`移除仓库 ${project.name}`} disabled={locked}
              onClick={() => changeProject(id, false)}>
              <X size={12} aria-hidden="true" />
            </button>}
          </span>;
        })}
        {references.map(ref => {
          const lockedRef = items.length > 0 && conversation.references.includes(ref);
          return <span className="afk-chat-ctx-chip" key={ref} title={ref}>
            <code>{ref}</code>
            {!lockedRef && <button type="button" aria-label={`移除引用 ${ref}`} disabled={locked}
              onClick={() => setSelection({ ...selection, references: references.filter(id => id !== ref) })}>
              <X size={12} aria-hidden="true" />
            </button>}
          </span>;
        })}
        {selectedSkills.map(id => {
          const skill = BUILTIN_SKILLS.find(item => item.id === id);
          return <span className="afk-chat-ctx-chip" key={`skill:${id}`}>
            <Puzzle size={12} aria-hidden="true" />
            <span>{skill?.label ?? id}</span>
            <button type="button" aria-label={`移除技能 ${skill?.label ?? id}`} disabled={locked} onClick={() => toggleSkill(id)}>
              <X size={12} aria-hidden="true" />
            </button>
          </span>;
        })}
        {attachedFiles.map((file, index) => <span className="afk-chat-ctx-chip" key={`file:${file.name}:${index}`}>
          <Paperclip size={12} aria-hidden="true" />
          <span>{file.name}</span>
          <button type="button" aria-label={`移除文件 ${file.name}`} disabled={locked}
            onClick={() => setAttachedFiles(previous => previous.filter((_, i) => i !== index))}>
            <X size={12} aria-hidden="true" />
          </button>
        </span>)}
      </div>}
      <label className="afk-chat-sr" htmlFor={messageId}>{landing ? '需求描述' : '对话消息'}</label>
      <textarea ref={input} id={messageId} rows={landing ? 3 : 2} value={draft} onChange={event => setDraft(event.target.value)}
        placeholder={placeholder}
        readOnly={busy || checkingOutcome} onKeyDown={event => {
          if (shouldSubmitOnEnter(event)) {
            event.preventDefault();
            send();
          }
        }} />
      <div className="afk-chat-tools">
        <div className="afk-chat-tool-anchor" ref={scopeAnchor}>
          {scopeCard}
          <button type="button" className="afk-chat-plus-btn" aria-label="添加上下文与能力" title="添加上下文、技能或文件"
            aria-controls={settings && !picker ? settingsId : undefined} aria-expanded={settings && !picker} disabled={locked}
            onClick={() => {
              setProjectSearch(''); setScopeView('root');
              setSettings(!settings || picker);
            }}>
            <Plus size={16} aria-hidden="true" />
          </button>
          <button type="button" className="afk-chat-plus-btn afk-chat-connector-pill" aria-label="连接器"
            aria-expanded={settings && picker} aria-controls={settings && picker ? settingsId : undefined}
            title={connectors.map(connectorDisplayName).join('、') || '连接器'} disabled={locked}
            onClick={() => { setScopeView('picker'); setSettings(!settings || !picker); }}>
            {connectors.length ? connectors.slice(0, 4).map(connector => <ConnectorIcon key={connector.id} connector={connector} />)
              : <ConsoleIcon name="connectors" size={15} />}
            {connectors.length > 4 && <small>+{connectors.length - 4}</small>}
          </button>
        </div>
        <div className="afk-chat-toolmode" ref={toolModeRef}>
          <button
            type="button"
            className="afk-chat-toolmode-btn"
            data-mode={toolMode}
            aria-haspopup="menu"
            aria-expanded={toolModeOpen}
            aria-label={toolMode === 'full' ? '工具权限：全部工具' : '工具权限：仅连接器'}
            title={toolMode === 'full' ? '已开启全部内置工具权限（文件 / Bash 等）' : '仅允许调用已启用的 MCP 连接器（默认安全）'}
            disabled={locked}
            onClick={() => setToolModeOpen(open => !open)}
          >
            {toolMode === 'full' ? <Terminal size={13} aria-hidden="true" /> : <ShieldCheck size={13} aria-hidden="true" />}
            <span>{toolMode === 'full' ? '全部工具' : '仅连接器'}</span>
          </button>
          {toolModeOpen && (
            <div className="afk-chat-toolmode-menu" role="menu" aria-label="工具权限模式">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={toolMode === 'safe'}
                className="afk-chat-toolmode-option"
                data-active={toolMode === 'safe' || undefined}
                onClick={() => { setToolMode('safe'); setToolModeOpen(false); }}
              >
                <ShieldCheck size={15} aria-hidden="true" />
                <span className="afk-chat-toolmode-option-copy">
                  <strong>仅连接器</strong>
                  <small>仅调用已启用的 MCP 连接器，禁止文件写入与命令执行</small>
                </span>
                {toolMode === 'safe' && <Check size={14} aria-hidden="true" className="afk-chat-toolmode-check" />}
              </button>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={toolMode === 'full'}
                className="afk-chat-toolmode-option"
                data-active={toolMode === 'full' || undefined}
                data-warn="true"
                onClick={() => { setToolMode('full'); setToolModeOpen(false); }}
              >
                <Terminal size={15} aria-hidden="true" />
                <span className="afk-chat-toolmode-option-copy">
                  <strong>全部工具</strong>
                  <small>允许文件读写、Bash、命令执行与联网等全部内置工具</small>
                </span>
                {toolMode === 'full' && <Check size={14} aria-hidden="true" className="afk-chat-toolmode-check" />}
              </button>
            </div>
          )}
        </div>
        <fieldset className="afk-chat-agent" disabled={locked}>
          <SearchSelect label={landing ? '配置规划 Agent' : '规划 Agent'} options={agentOptions} value={agent} disabled={locked} onChange={agent => {
            if (!locked && (agent === 'claude' || agent === 'codex')) setSelection({ ...selection, agentOverride: agent });
          }} />
        </fieldset>
        <ComposerAction canSend={canSend} onStop={request === 'send' ? stop : undefined} />
      </div>
    </form>
    {landing && <div className="afk-chat-suggestions" aria-label="对话灵感">
      {suggestions.map(suggestion => <button key={suggestion} type="button" className="afk-button" disabled={locked}
        onClick={() => { setDraft(suggestion); input.current?.focus(); }}>{suggestion}</button>)}
    </div>}
    {landing && <div className="afk-chat-start-links">
      <button type="button" className="afk-text-button" onClick={() => onNavigate?.('tasks')}><ConsoleIcon name="tasks" />查看任务</button>
      <button type="button" className="afk-text-button" onClick={() => onNavigate?.('projects')}><ConsoleIcon name="projects" />浏览仓库</button>
      <button type="button" className="afk-text-button" onClick={() => onNavigate?.('workflow')}><ConsoleIcon name="workflow" />编排工作流</button>
    </div>}
  </div>;

  return <section className="afk-chat" data-landing={landing} aria-label="对话创建任务">
    <div className="afk-chat-scroll" ref={scrollBox}>
      <div className="afk-chat-width afk-chat-thread">
        {landing && <header className="afk-chat-welcome"><h1>今天想完成什么任务？</h1></header>}
        {(() => {
          const history = conversation?.history ?? [];
          const visibleHistory = pendingMessage && regenerating && history.length >= 2
            ? history.slice(0, -2)
            : history;
          return visibleHistory.map((entry, index) => {
          const entryAgent = entry.agent ?? conversation?.agent ?? agent;
          const previous = visibleHistory[index - 1];
          const showDivider = shouldShowDayDivider(entry.createdAt, previous?.createdAt);
          const dayLabel = showDivider ? formatMessageDayLabel(entry.createdAt) : undefined;
          const isLastAssistant = !pendingMessage
            && entry.role === 'assistant'
            && index === visibleHistory.length - 1;
          const entryTraces = entry.role === 'assistant'
            ? (entry.toolCalls?.length ? entry.toolCalls : (isLastAssistant ? connectorTraces : []))
            : [];
          const hasTraces = entryTraces.length > 0;
          const durationLabel = entry.role === 'assistant' ? formatDurationLabel(entry.durationMs) : undefined;
          const retryText = isLastAssistant && previous?.role === 'user' ? previous.text : undefined;
          return <div key={index} className="afk-chat-turn">
            {dayLabel && <div className="afk-chat-time-divider" role="separator"><span>{dayLabel}</span></div>}
            <article className="afk-chat-entry" data-role={entry.role}>
              <span className="afk-chat-sr">{entry.role === 'user' ? '你' : agentLabel[entryAgent]}</span>
              {entry.role === 'assistant' ? <>
                <AgentAvatar agent={entryAgent} />
                <div className="afk-chat-entry-body">
                  <div className="afk-chat-assistant-head">
                    <span className="afk-chat-assistant-name">{agentLabel[entryAgent]}</span>
                    {durationLabel && !hasTraces && <span className="afk-chat-duration-pill">{durationLabel}</span>}
                  </div>
                  {entry.thinking && <ThinkingBlock text={entry.thinking} defaultOpen={false} />}
                  {hasTraces && <ConnectorTraces traces={entryTraces} defaultOpen={false} />}
                  <MarkdownContent source={entry.text} className="afk-chat-text" />
                  {entry.cards && entry.cards.length > 0 && <div className="afk-chat-entry-cards">
                    {entry.cards.map(card => <CardRenderer key={card.id} card={card} handlers={{
                      disabled: !canPlan || shrinkingScope,
                      replyText: visibleHistory[index + 1]?.role === 'user' ? visibleHistory[index + 1]?.text : undefined,
                      onClarifySubmit: answer => sendText(answer),
                    }} />)}
                  </div>}
                  <MessageActions
                    role="assistant"
                    text={entry.text}
                    createdAt={entry.createdAt}
                    disabled={!canPlan || busy}
                    onRetry={retryText ? () => sendText(retryText, { regenerate: true }) : undefined}
                  />
                </div>
              </> : <div className="afk-chat-user-wrap">
                <div className="afk-chat-user-bubble"><MarkdownContent source={entry.text} className="afk-chat-text" /></div>
                <MessageActions role="user" text={entry.text} createdAt={entry.createdAt} />
              </div>}
            </article>
          </div>;
        });
        })()}
        {pendingMessage && <div className="afk-chat-entry" data-role="user"><div className="afk-chat-user-wrap"><div className="afk-chat-user-bubble"><MarkdownContent source={pendingMessage} className="afk-chat-text" /></div></div></div>}
        {pendingMessage && (() => {
          const hasRunningConnector = connectorTraces.some(trace => trace.status === 'running');
          const stageLabel = (streamStageText || '').replace(/^(Claude Code|Codex|OpenCode)\s+/, '').trim()
            || (streamStage === 'planning' ? '正在回复…' : '思考中…');
          return <article className="afk-chat-entry" data-role="assistant" aria-live="polite">
            <AgentAvatar agent={agent} />
            <div className="afk-chat-entry-body">
              <div className="afk-chat-assistant-head">
                <span className="afk-chat-assistant-name">{agentLabel[agent]}</span>
              </div>
              {streamThinking && (
                <ThinkingBlock text={streamThinking} running={!streamText && !hasRunningConnector} />
              )}
              {connectorTraces.length > 0 && <ConnectorTraces traces={connectorTraces} />}
              {(!hasRunningConnector || streamText) && (
                <div className="afk-chat-plan-progress" role="status">
                  {!hasRunningConnector && !streamThinking && (
                    <div className="afk-chat-thinking"><span className="afk-chat-thinking-dot" aria-hidden="true" /><span>{stageLabel}</span></div>
                  )}
                  {streamText && <MarkdownContent source={streamText} streaming className="afk-chat-text afk-chat-stream-text" />}
                </div>
              )}
            </div>
          </article>;
        })()}
        {conversation && items.length > 0 && <section className="afk-chat-plan" aria-label="任务方案">
          <header><ListChecks size={19} aria-hidden="true" /> <h2>任务方案</h2><small>版本 {conversation.revision}</small></header>
          <ul className="afk-list afk-chat-rows">
            {items.map((item, index) => <li key={`${item.ref}-${index}`}>
              {editor?.ref === item.ref && index === items.findIndex(row => row.ref === item.ref) ?
                <div className="afk-chat-inline-editor">
                  <ItemEditor item={editor} items={editedItems} projects={savedProjects} references={savedReferences}
                    onChange={setEditor} onCancel={closeEditor} formId={editorForm} onApply={() => edit(editedItems)} disabled={!canPlan} />
                  {inlineEditorActions}
                </div> :
                <button type="button" className="afk-chat-row" aria-label={`编辑 ${item.ref} ${item.title}`} disabled={!canPlan || !inScope || Boolean(editor)}
                  onClick={() => { setSettings(false); setEditor({ ...item }); }}>
                  <code>{item.ref}</code>
                  <span><strong>{item.title}</strong><small>
                    {savedProjects.find(project => project.id === item.project)?.name ?? item.project}
                    {item.dependsOn.length > 0 && <> · 前置 {item.dependsOn.join('、')}</>}
                  </small></span>
                  {!writeFinished && !checkingOutcome && <ChevronRight size={16} aria-hidden="true" />}
                </button>}
            </li>)}
          </ul>
          {editor && !items.some(item => item.ref === editor.ref) && <div className="afk-chat-inline-editor">
            <ItemEditor item={editor} items={editedItems} projects={savedProjects}
              references={savedReferences} onChange={setEditor} onCancel={closeEditor} formId={editorForm} onApply={() => edit(editedItems)} disabled={!canPlan} />
            {inlineEditorActions}
          </div>}
          {!editor && !writeFinished && !checkingOutcome && <div className="afk-chat-plan-actions">
            {inScope && problem && <p className="afk-chat-error">{problem}</p>}
            {!inScope && <p className="afk-subtle">{shrinkingScope ? '当前仓库或引用已不可用。请开始新对话，重新选择范围。' : '范围或引用已变更。请发送一条消息，用当前范围更新方案。'}</p>}
            <div className="afk-chat-actions">
              <button className="afk-text-button" disabled={!canPlan || !inScope || Boolean(problem) || items.length >= 100 || (items.length === 1 && Boolean(items[0]?.dependsOn.length))} onClick={createChild}>
                <Plus size={15} aria-hidden="true" /> 添加子任务
              </button>
              {!digest && <button className="afk-button" disabled={!canPlan || !inScope || Boolean(problem)}
                onClick={() => void submit({ action: 'preview', revision: conversation.revision })}>
                {request === 'preview' ? '正在预检…' : '预检方案'}
              </button>}
            </div>
            {items.length === 1 && items[0]?.dependsOn.length > 0 && <p className="afk-subtle">拆分前请先移除 P 的前置，再将它们分配给子任务。</p>}
          </div>}
          {digest && <div className="afk-chat-approval">
            <details><summary>核对写入范围和任务关系</summary>
              <p className="afk-subtle">目标仓库 {Array.from(new Set(items.map(item => item.project))).join('、')}</p>
              <ul className="afk-list">
                {items.map(item => <li key={item.ref}>
                  <strong>{item.ref} · {item.title}</strong><p className="afk-subtle">{item.project}{item.parentId && ` · 父任务 ${item.parentId}`}
                    {item.dependsOn.length > 0 && ` · 前置 ${item.dependsOn.join('、')}`}</p>
                  {item.description && <MarkdownContent source={item.description} className="afk-chat-text" />}
                </li>)}
              </ul>
            </details>
            {receipt && <Receipt receipt={receipt} />}
            <div className="afk-chat-actions">
              <button className="afk-button afk-chat-primary" onClick={() => void submit({ action: 'confirm', revision: conversation.revision, digest })}>
                <Check size={16} aria-hidden="true" /> 确认创建 {items.length} 项
              </button>
            </div>
          </div>}
          {request === 'confirm' && <p className="afk-chat-plan-actions" role="status">正在提交已确认的方案…</p>}
        </section>}
        {receipt && receipt.status !== 'preview' && <Receipt key={conversation?.digest} receipt={receipt} digest={conversation?.digest} />}
        <div ref={tail} />
      </div>
    </div>
    <div className="afk-chat-footer"><div className="afk-chat-width">
      {!conversation && request === 'read' && <p className="afk-subtle" role="status">正在加载对话…</p>}
      {message?.error || reloadLabel ? <div className="afk-chat-feedback">
        {request !== 'read' && <CircleAlert size={16} aria-hidden="true" />}
        <p role={message?.error ? 'alert' : 'status'}>{request === 'read'
          ? (checkingOutcome ? '正在查询创建结果…' : '正在同步对话…')
          : message?.text ?? '任务创建结果待确认，请勿重复提交。'}</p>
        {reloadLabel && <button type="button" className="afk-text-button" disabled={busy} onClick={() => void load(!conversation)}>
          <RotateCw size={14} aria-hidden="true" />{reloadLabel}
        </button>}
        {!reloadLabel && canPlan && retryCommand && <button type="button" className="afk-text-button" disabled={busy}
          onClick={() => { setFailedSend(undefined); void submit(retryCommand); }}>
          <RotateCw size={14} aria-hidden="true" /> 重发消息
        </button>}
      </div> : message && <p className="afk-subtle" role="status">{message.text}</p>}
      {template && composer && !editor && <p className="afk-subtle">已引入工作流「{template.name}」，可按当前任务继续编辑。</p>}
      {composedDraft.length > MAX_CHAT_MESSAGE_LENGTH && <p className="afk-chat-error" role="alert">消息超过 16000 字符，请缩短后发送。</p>}
      {composer}
    </div></div>
  </section>;
}
