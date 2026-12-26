import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { Connector, Project, Task } from '../../model.js';
import type { AgentRuntimeConfig, Command, Conversation, PlanItem, StreamEvent, ToolCallTrace } from '../../chatTypes.js';
import { RequestError, RetryablePlanningError } from '../api.js';
import type { parseSettings } from '../pluginSettings.js';
import type { WorkflowTemplateSelection } from '../Workflow.js';

export const suggestions = ['登录设备验证', '优化知识库检索', '支持深色模式'];
export const MAX_CHAT_MESSAGE_LENGTH = 16000;

export const BUILTIN_SKILLS = [
  { id: 'afk-to-prd', label: '需求转 PRD', detail: 'afk-to-prd' },
  { id: 'afk-to-issues', label: '拆分可执行 Issue', detail: 'afk-to-issues' },
  { id: 'afk-diagnose', label: '问题诊断与排查', detail: 'afk-diagnose' },
  { id: 'afk-ui-cards', label: '交互式卡片输出', detail: 'afk-ui-cards' },
] as const;

export const agentLabel = { claude: 'Claude Code', codex: 'Codex' };
export const agentIcon: Record<'claude' | 'codex', string> = {
  claude: '/icons/claude-official.ico',
  codex: '/icons/codex-openai-official.png',
};
export const agentOptions = Object.entries(agentLabel).map(([value, label]) => ({ value, label }));

export const receiptStatus = new Map([
  ['planned', '已通过预检'],
  ['created', '已创建'],
  ['uncertain', '待核实'],
  ['not_started', '未开始'],
  ['failed', '失败'],
  ['existing', '已有'],
  ['skipped', '已跳过'],
]);

export const childRef = /^T[1-9]\d*$/;
export const sameSelection = (left: string[], right: string[]) =>
  left.length === right.length && left.every(value => right.includes(value));

export function referenceId(input: string, tasks: readonly Task[]): string | undefined {
  let id = input.trim();
  if (/^https:\/\//i.test(id)) {
    let url: URL;
    try { url = new URL(id); } catch { return; }
    const { host, pathname } = url;
    if (url.username || url.password) return;
    const issue = host === 'github.com'
      ? pathname.match(/^\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)\/?$/)
      : host === 'gitlab.com'
        ? pathname.match(/^\/(.+)\/-\/issues\/([1-9]\d*)\/?$/)
        : undefined;
    if (!issue) return;
    id = `${host === 'github.com' ? 'github' : 'gitlab'}:${issue[1]}#${issue[2]}`;
  }
  return tasks.find(
    task => task.id === id || (id.startsWith('github:') && task.id.toLowerCase() === id.toLowerCase()),
  )?.id;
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

export const withItem = (items: readonly PlanItem[], item: PlanItem) =>
  items.some(row => row.ref === item.ref)
    ? items.map(row => (row.ref === item.ref ? item : row))
    : [...items, item];

export type ChatRequest = { action: Command['action'] | 'read'; controller: AbortController; submittedDraft?: string };
export type PlannerAgent = Conversation['agent'];
export type Selection = Pick<Conversation, 'projects' | 'references'> & { agentOverride?: PlannerAgent };
export const selectionOf = ({ projects, references }: Conversation): Selection => ({ projects, references });
export const hasConversationContent = ({ history, items, receipt }: Conversation) =>
  Boolean(history.length || items.length || receipt);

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

export function conversationError(action: ChatRequest['action'] | 'receipt', error: unknown): string {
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

export function stripInternalPluginIds(text: string): string {
  return text.replace(INTERNAL_PLUGIN_ID, '').replace(/\s*[·\-–—]\s*$/, '').trim();
}

export function connectorDisplayName(
  connector: Pick<Connector, 'provider' | 'providerPluginId' | 'displayName' | 'label' | 'host'>,
): string {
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
  const index = traces.findIndex(
    item => item.callId === event.callId && item.connectorId === event.connectorId && item.action === event.action,
  );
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

export function shouldShowDayDivider(currentIso?: string, previousIso?: string): boolean {
  if (!currentIso) return false;
  const cur = new Date(currentIso).getTime();
  if (Number.isNaN(cur)) return false;
  if (!previousIso) return true;
  const prev = new Date(previousIso).getTime();
  if (Number.isNaN(prev)) return true;
  return cur - prev >= 30 * 60 * 1000;
}

export function exportElementToPdf(source: HTMLElement | null) {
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

export function connectorSubtitleText(
  connector: Pick<Connector, 'subtitle' | 'host' | 'toolCount' | 'status' | 'connectorKind' | 'authStatus'>,
): string {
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
      byKey.set(dedupeKey, { ...item, sources: [...(item.sources ?? [])] });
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
