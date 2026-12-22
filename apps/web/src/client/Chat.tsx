import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ArrowLeft, ArrowUp, Check, ChevronRight, CircleAlert, Copy, GitBranch, ListChecks, Paperclip, Plug, Plus, Puzzle, RotateCw, Search, Square, X } from 'lucide-react';
import type { Project, Snapshot, Task } from '../model.js';
import type { AgentRuntimeConfig, Command, Conversation, PlanItem, StreamStage } from '../planning.js';
import { CardRenderer } from './cards/CardRenderer.js';
import { ConsoleIcon } from './ConsoleIcon.js';
import { MarkdownContent } from './MarkdownContent.js';
import { post, query, RequestError, RetryablePlanningError, streamConversation } from './api.js';
import { parseSettings, useSettingsRaw } from './pluginSettings.js';
import { SearchSelect, type SelectOption } from './SearchSelect.js';
import { useDefaultPlannerAgent } from './Settings.js';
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

export function defaultLandingProjects(projects: readonly Project[]): string[] {
  const find = (platform: string, name: string) => projects.find(project => project.platform === platform &&
    (project.name.toLocaleLowerCase() === name || project.name.toLocaleLowerCase().endsWith(`/${name}`))) ??
    projects.find(project => project.platform === platform);
  return [...new Set([find('github', 'web'), find('gitlab', 'api')].filter((project): project is Project => Boolean(project)).map(project => project.id))];
}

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
  current: Pick<Extract<Command, { action: 'send' }>, 'revision' | 'agent' | 'message' | 'projects' | 'references' | 'agentConfig'>,
): Extract<Command, { action: 'send' }> {
  return {
    action: 'send',
    revision: current.revision,
    agent: current.agent,
    message: current.message,
    projects: [...current.projects],
    references: [...current.references],
    ...(current.agentConfig ? { agentConfig: current.agentConfig } : {}),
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
  const names = new Map(template.steps.map(step => [step.id, step.name]));
  const steps = template.steps.map((step, index) => {
    const predecessors = step.dependsOn.map(id => names.get(id) ?? id);
    return `${index + 1}. ${step.name}${predecessors.length ? `（前置：${predecessors.join('、')}）` : ''}`;
  });
  return [`规划参考：${template.name} · v${template.version}`, ...steps].join('\n');
}

const NAMESPACE_PREFIX = /^[a-f\d]{64}:/;
export function displayRepoId(id: string): string {
  return id.replace(NAMESPACE_PREFIX, '').replace(/^(github|gitlab):/, '$1 · ');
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

export function Chat({ snapshot, template, resetSignal = 0, onSessionArchive, restoredSession, onNavigate }: {
  snapshot: Snapshot;
  template?: WorkflowTemplateSelection;
  resetSignal?: number;
  onSessionArchive?: (session: SessionSummary) => void;
  restoredSession?: SessionSummary;
  onNavigate?: (page: 'tasks' | 'projects' | 'workflow') => void;
}) {
  const settingsRaw = useSettingsRaw();
  const browserSettings = parseSettings(settingsRaw);
  const defaultPlannerAgent = useDefaultPlannerAgent(snapshot);
  const [conversation, setConversation] = useState<Conversation>();
  const [selection, setSelection] = useState<Selection>();
  const [request, setRequest] = useState<Request['action'] | null>('read');
  const [draft, setDraft] = useState('');
  const [pendingMessage, setPendingMessage] = useState('');
  const [streamStage, setStreamStage] = useState<StreamStage>('context');
  const [streamStageText, setStreamStageText] = useState('');
  const [streamText, setStreamText] = useState('');
  const [settings, setSettings] = useState(false);
  const [scopeView, setScopeView] = useState<'root' | 'repos' | 'issues' | 'skills' | 'connectors'>('root');
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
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
  const tail = useRef<HTMLDivElement>(null);
  const appliedTemplate = useRef<WorkflowTemplateSelection | undefined>(undefined);
  const lastResetSignal = useRef(resetSignal);
  const editorForm = useId();
  const messageId = useId();
  const settingsId = useId();

  const projects = snapshot.projects.filter(project => project.platform === 'github' || project.platform === 'gitlab');
  const selectable = new Set(projects.map(project => project.id));
  const chosen = selection?.projects.filter(project => selectable.has(project)) ?? [];
  const scopedTasks = snapshot.tasks.filter(task => chosen.includes(task.projectId));
  const availableReferences = new Set(scopedTasks.map(task => task.id));
  const references = selection?.references.filter(ref => availableReferences.has(ref)) ?? [];
  const savedProjects = projects.filter(project => conversation?.projects.includes(project.id));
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
  const templateProject = template && projects.find(project => project.id === template.projectId);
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
    setStreamStage('context');
    setStreamStageText('');
    setStreamText('');
  }

  async function load(initial: boolean) {
    const operation = begin('read');
    if (!operation) return;
    setMessage(undefined);
    try {
      const next = await query<Conversation>('conversation', operation.controller.signal);
      if (active.current !== operation) return;
      setConversation(next);
      if (initial) {
        const initialSelection = selectionOf(next);
        setSelection({ ...initialSelection, projects: initialSelection.projects.length ? initialSelection.projects : defaultLandingProjects(projects) });
      }
      else if (conversation) {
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
    if (templateProject) {
      setSelection(previous => previous && {
        ...previous, projects: [...new Set([...previous.projects, templateProject.id])],
      });
    }
  }, [template, templateProject, conversation, canPlan]);

  useEffect(() => {
    if (!restoredSession) return;
    setConversation(restoredSession.conversation);
    setSelection(selectionOf(restoredSession.conversation));
    setEditor(undefined);
    setFailedSend(undefined);
    setSettings(false);
    setMessage({ text: `已打开历史会话：${restoredSession.title}` });
  }, [restoredSession]);

  const pendingResetRef = useRef(false);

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
    if (pendingMessage || conversation?.history.length || receipt) tail.current?.scrollIntoView({ block: 'end' });
  }, [conversation?.history.length, pendingMessage, receipt]);

  async function submit(command: Command) {
    const operation = begin(command.action);
    if (!operation) return;
    setMessage(undefined);
    setFailedSend(undefined);
    if (command.action === 'send') {
      // A clarification card can send an answer unrelated to the composer draft.
      if (command.message === composedDraft) {
        operation.submittedDraft = draft;
        setDraft('');
      }
      setPendingMessage(command.message);
      setStreamStage('context');
      setStreamStageText('正在整理所选仓库与引用…');
      setStreamText('');
    }
    try {
      const next = command.action === 'send'
        ? await streamConversation(command, operation.controller.signal, event => {
            if (active.current !== operation) return;
            if (event.type === 'stage') {
              setStreamStage(event.stage);
              setStreamStageText(event.message);
            } else if (event.type === 'delta') {
              setStreamText(event.text);
            }
          })
        : await post<Conversation>('conversation', command, operation.controller.signal);
      if (active.current !== operation) return;
      setConversation(next);
      if (command.action === 'send' || command.action === 'reset') setSelection(selectionOf(next));
      if (command.action === 'edit' || command.action === 'reset') setEditor(undefined);
      if (command.action === 'reset') {
        setDraft('');
        setIssueInput('');
        setIssueError('');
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

  function sendText(rawText: string) {
    const text = rawText.trim();
    const messageToSend = composeChatMessage(rawText, selectedSkills, attachedFiles);
    if (!conversation || !canPlan || shrinkingScope || !messageToSend || messageToSend.length > MAX_CHAT_MESSAGE_LENGTH) return;
    setSettings(false);
    setScopeView('root');
    if (digest && isConfirmationMessage(text)) {
      setDraft('');
      void submit({ action: 'confirm', revision: conversation.revision, digest });
      return;
    }
    const agentConfig = runtimeAgentConfig(browserSettings, agent);
    void submit({
      action: 'send', revision: conversation.revision, message: messageToSend, agent, projects: chosen, references,
      ...(agentConfig ? { agentConfig } : {}),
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

  const connectors = snapshot.connectors ?? [];
  const skillFilter = skillSearch.trim().toLowerCase();
  const matchingSkills = BUILTIN_SKILLS.filter(skill => `${skill.label} ${skill.detail}`.toLowerCase().includes(skillFilter));
  const toggleSkill = (id: string) => setSelectedSkills(previous => previous.includes(id) ? previous.filter(item => item !== id) : [...previous, id]);
  const activeSubmenu = scopeView !== 'root' ? scopeView : undefined;
  const scopeCard = settings && selection && conversation && <div id={settingsId} className="afk-chat-popover-wrap" role="dialog" aria-label="添加上下文与能力"
    onMouseLeave={() => setScopeView('root')}>
    <div className="afk-chat-menu-panel" role="menu">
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
        <Plug size={16} aria-hidden="true" />
        <span>连接器 / MCP</span>
        {connectors.length > 0 && <small className="afk-chat-menu-count">{connectors.length}</small>}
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
    </div>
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
    {activeSubmenu === 'connectors' && <div key="connectors" className="afk-chat-submenu-panel" aria-label="连接器与 MCP">
      <div className="afk-chat-submenu-scroll">
        {connectors.length > 0 ? <ul className="afk-list afk-chat-submenu-list">
          {connectors.map(connector => <li key={connector.id} className="afk-chat-popover-row">
            <Plug size={15} aria-hidden="true" />
            <span className="afk-chat-popover-row-text">
              <strong>{connector.label}</strong>
              <small>{connector.providerPluginId ?? connector.provider} · {connector.status === 'ready' ? '已连接' : '待同步'}</small>
            </span>
          </li>)}
        </ul> : <p className="afk-subtle afk-chat-popover-empty">暂未连接外部 MCP / 数据源连接器，可在“设置 → 插件管理”中添加。</p>}
      </div>
    </div>}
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
          const project = projects.find(item => item.id === id);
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
            aria-controls={settings ? settingsId : undefined} aria-expanded={settings} disabled={locked}
            onClick={() => {
              if (!settings) { setProjectSearch(''); setScopeView('root'); }
              setSettings(!settings);
            }}>
            <Plus size={16} aria-hidden="true" />
          </button>
          <button type="button" className="afk-chat-plus-btn" aria-label="连接器与 MCP" title="连接器 / MCP"
            disabled={locked} onClick={() => { setScopeView('connectors'); setSettings(true); }}>
            <Plug size={15} aria-hidden="true" />
          </button>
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
    <div className="afk-chat-scroll">
      <div className="afk-chat-width afk-chat-thread">
        {landing && <header className="afk-chat-welcome"><h1>今天想完成什么任务？</h1></header>}
        {conversation?.history.map((entry, index) => {
          const entryAgent = entry.agent ?? conversation.agent ?? agent;
          return <article key={index} className="afk-chat-entry" data-role={entry.role}>
            <span className="afk-chat-sr">{entry.role === 'user' ? '你' : agentLabel[entryAgent]}</span>
            {entry.role === 'assistant' ? <>
              <AgentAvatar agent={entryAgent} />
              <div className="afk-chat-entry-body">
                <MarkdownContent source={entry.text} className="afk-chat-text" />
                {entry.cards && entry.cards.length > 0 && <div className="afk-chat-entry-cards">
                  {entry.cards.map(card => <CardRenderer key={card.id} card={card} handlers={{
                    disabled: !canPlan || shrinkingScope,
                    replyText: conversation.history[index + 1]?.role === 'user' ? conversation.history[index + 1]?.text : undefined,
                    onClarifySubmit: answer => sendText(answer),
                  }} />)}
                </div>}
              </div>
            </> : <MarkdownContent source={entry.text} className="afk-chat-text" />}
          </article>;
        })}
        {pendingMessage && <div className="afk-chat-entry" data-role="user"><MarkdownContent source={pendingMessage} className="afk-chat-text" /></div>}
        {pendingMessage && (() => {
          const isPlanningMode = items.length > 0
            || selectedSkills.includes('afk-to-prd')
            || selectedSkills.includes('afk-to-issues')
            || /(PRD|拆分|拆解|子任务|排期|验收条件|创建任务|新建任务|issue|backlog)/i.test(pendingMessage);
          return <div className="afk-chat-plan-progress" role="status">
            <div className="afk-chat-thinking"><AgentAvatar agent={agent} /><span className="afk-chat-spinner" aria-hidden="true" />{streamStageText || `${agentLabel[agent]} ${isPlanningMode ? '正在分析需求…' : '正在思考…'}`}</div>
            {isPlanningMode && <ul className="afk-chat-plan-steps">
              <li data-active={streamStage === 'context' || undefined}>1. 整理上下文与引用</li>
              <li data-active={(streamStage === 'thinking' || streamStage === 'planning') || undefined}>2. 识别澄清项或拆解任务</li>
              <li data-active={streamStage === 'validating' || undefined}>3. 校验依赖与卡片协议</li>
            </ul>}
            {streamText && <MarkdownContent source={streamText} className="afk-chat-text afk-chat-stream-text" />}
          </div>;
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
      {template && composer && !editor && <p className="afk-subtle">{templateProject
        ? '模板内容作为可编辑的规划参考。' : '模板所属仓库当前不可用，请在发送前核对范围。'}</p>}
      {composedDraft.length > MAX_CHAT_MESSAGE_LENGTH && <p className="afk-chat-error" role="alert">消息超过 16000 字符，请缩短后发送。</p>}
      {composer}
    </div></div>
  </section>;
}
