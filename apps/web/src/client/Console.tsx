import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  Archive, ArrowLeft, ArrowUpRight, Bot, Boxes, Check, ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleDashed, Copy, Hand,
  CircleDot, Clock3, CornerDownRight, FileDiff, FileText, MessageSquareText, MoreHorizontal, Network,
  FolderGit2, GitBranch, GitCommitHorizontal, GitFork, GitPullRequest, History, Inbox, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Pencil, Play, Scale, ScrollText, SquarePen, Search,
  Settings, Star, Tag, Terminal, Trash2, X,
} from 'lucide-react';
import type { Connector, ContentTab, Project, RepoLanguage, RepoPull, RepositoryDetails, Run, RunContent, Snapshot, Task, TaskDetails } from '../model.js';
import type { ChatSessionSummary } from '../chatTypes.js';
import { activateSession, deleteSession, executeWorkItemApi, fetchSessions, patchSession, preferenceKey, query, saveAppSetting, type ExecuteWorkItemResponse } from './api.js';
import { hydrateSettingsFromServer } from './pluginSettings.js';
import { ConsoleIcon } from './ConsoleIcon.js';
import { PanelSkeleton } from './Skeleton.js';
import { GlobalSearchModal } from './GlobalSearchModal.js';
import { Chat, type SessionSummary } from './Chat.js';
import { PluginSlot, Settings as SettingsPanel, type SettingsPage } from './Settings.js';
import { Workflow, requestWorkflowNavigation, workflowUseTemplateEvent, type WorkflowTemplateSelection } from './Workflow.js';
import { Graph } from './Graph.js';
import { MarkdownContent } from './MarkdownContent.js';
import { RunPanel } from './RunPanel.js';
import { SearchSelect } from './SearchSelect.js';
import './console.css';

type RunTab = ContentTab | 'workspace';
type Tab = 'overview' | 'graph' | RunTab;
type Page = { kind: 'chat'; template?: WorkflowTemplateSelection; tryConnector?: { id: string; prompt?: string } } | { kind: 'workflow' | 'tasks' | 'review' | 'runs' | 'projects' | 'connectors' }
  | { kind: 'project'; id: string }
  | { kind: 'task'; id: string; tab?: Tab; runId?: string };
type Theme = 'system' | 'light' | 'dark';
type Filter = 'all' | 'active' | 'review' | 'standalone';
type TaskRole = 'parent' | 'child' | 'standalone';
type TaskRow = {
  item: Task;
  depth: number;
  role: TaskRole;
  context: 'group' | 'standalone';
  open: boolean;
  matchingChildren: Task[];
  itemsBelow: Task[];
  hidden: boolean;
};

const TASK_PAGE_SIZE = 100;
const recentTasksKey = () => preferenceKey('afk.console.recent-tasks');
const railSessionsCollapsedKey = () => preferenceKey('afk.console.rail.sessions-collapsed');
const railRecentTasksCollapsedKey = () => preferenceKey('afk.console.rail.recent-tasks-collapsed');

function readBoolPref(key: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeBoolPref(key: string, value: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}
export const SPLIT_OPEN_KEY = 'afk.workspace.split.open';
export const SPLIT_RATIO_KEY = 'afk.workspace.split.ratio';
export const SPLIT_RATIO_MIN = 32;
export const SPLIT_RATIO_MAX = 68;
export const SPLIT_RATIO_DEFAULT = 44;

export function clampWorkspaceRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return SPLIT_RATIO_DEFAULT;
  return Math.max(SPLIT_RATIO_MIN, Math.min(SPLIT_RATIO_MAX, Math.round(ratio)));
}

export function readSplitOpen(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = window.sessionStorage.getItem(SPLIT_OPEN_KEY);
    return raw === null ? true : raw === '1';
  } catch {
    return true;
  }
}

export function writeSplitOpen(open: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(SPLIT_OPEN_KEY, open ? '1' : '0');
  } catch {
    // Ignore storage errors.
  }
}

export function readSplitRatio(): number {
  if (typeof window === 'undefined') return SPLIT_RATIO_DEFAULT;
  try {
    const raw = Number(window.sessionStorage.getItem(SPLIT_RATIO_KEY));
    return raw > 0 ? clampWorkspaceRatio(raw) : SPLIT_RATIO_DEFAULT;
  } catch {
    return SPLIT_RATIO_DEFAULT;
  }
}

export function writeSplitRatio(ratio: number): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(SPLIT_RATIO_KEY, String(clampWorkspaceRatio(ratio)));
  } catch {
    // Ignore storage errors.
  }
}

function loadRecentTasks() {
  if (typeof localStorage === 'undefined') return [] as string[];
  try {
    const value = JSON.parse(localStorage.getItem(recentTasksKey()) ?? '[]');
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string').slice(0, 6) : [];
  } catch { return [] as string[]; }
}

const filters: [Filter, string][] = [
  ['all', '全部'], ['active', '执行中'], ['review', '待评审'],
  ['standalone', '独立项'],
];
const executing = new Set(['in_progress', 'verification', 'running', 'starting']);
const isDoneState = (state?: string) => state === 'done' || state === 'completed';
const runTabs: [RunTab, string][] = [['logs', '运行日志'], ['diff', '代码差异'], ['review', '人工评审'], ['workspace', '工作区']];
const labels: Record<string, [string, string]> = {
  waiting: ['等依赖', 'neutral'], ready: ['就绪', 'neutral'], queued: ['排队中', 'neutral'], pending: ['等待开始', 'neutral'], starting: ['启动中', 'run'],
  open: ['待处理', 'neutral'], planned: ['待规划', 'neutral'], todo: ['待处理', 'neutral'],
  in_progress: ['执行中', 'run'], running: ['运行中', 'run'], verification: ['验证中', 'run'],
  merge_ready: ['待评审', 'warn'], awaiting_human: ['等待人工处理', 'warn'], rework: ['待返工', 'warn'],
  done: ['已完成', 'good'], completed: ['已完成', 'good'], succeeded: ['成功', 'good'], blocked: ['阻塞', 'bad'],
  failed: ['失败', 'bad'], stale: ['心跳异常', 'bad'], cancelled: ['已取消', 'neutral'],
};

const statusLabel = (state: string) => Object.hasOwn(labels, state) ? labels[state][0] : state || '未知';

function Status({ state, list = false, iconOnly = false }: { state: string; list?: boolean; iconOnly?: boolean }) {
  const [label, tone] = Object.hasOwn(labels, state) ? labels[state] : [state || '未知', 'neutral'];
  const Icon = tone === 'run' ? CircleDot : tone === 'good' ? CircleCheck : state === 'merge_ready' ? MessageSquareText
    : state === 'waiting' ? Clock3 : tone === 'bad' || tone === 'warn' ? CircleAlert : CircleDashed;
  if (iconOnly) return <span className="afk-status-icon" data-tone={tone} title={label} aria-hidden="true"><Icon size={15} /></span>;
  return <span className="afk-status" data-tone={tone}>{list ? <Icon size={14} aria-hidden="true" /> : <i aria-hidden="true" />}{label}</span>;
}

function ReviewReference({ run, fallback }: { run: Run; fallback: string }) {
  const [reference, setReference] = useState('');
  const target = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      const params = new URLSearchParams({ taskId: run.taskId, runId: run.id, after: '0' });
      query<RunContent>(`review?${params}`, controller.signal).then(({ review }) => {
        const match = review?.url?.match(/\/(pull|merge_requests)\/([1-9]\d*)$/);
        if (match) setReference(`${match[1] === 'pull' ? 'PR #' : 'MR !'}${match[2]}`);
      }).catch(() => { /* Keep the run label when review evidence is unavailable. */ });
    });
    observer.observe(target.current!);
    return () => { observer.disconnect(); controller.abort(); };
  }, [run.taskId, run.id]);
  return <span ref={target}>{reference || fallback}</span>;
}

function useTaskDetails(task?: Task) {
  const [details, setDetails] = useState<TaskDetails>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!task) { setDetails(undefined); setFailed(false); return; }
    const controller = new AbortController();
    const { signal } = controller;
    setDetails(undefined);
    setFailed(false);
    query<TaskDetails>(`task?${new URLSearchParams({ taskId: task.id })}`, signal)
      .then(data => { if (!signal.aborted) setDetails(data); })
      .catch(() => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [task?.id]);
  return { details, failed };
}

export function ExecutionModeIcon({ mode, eligible, active }: { mode: TaskDetails['executionMode']; eligible: boolean; active: boolean }) {
  const label = mode === 'hitl' ? '人工参与' : '自动执行';
  const warning = !eligible && active ? '，当前不满足执行条件' : '';
  const Icon = mode === 'hitl' ? Hand : Bot;
  return <span className="afk-execution-mode" data-mode={mode} data-eligible={active ? eligible : true} title={`${label}${warning}`} role="img" aria-label={`${label}${warning}`}><Icon size={13} aria-hidden="true" /><span>{label}</span></span>;
}

export function TaskDescription({ details, failed }: { details?: TaskDetails; failed: boolean }) {
  if (failed) return <section className="afk-section afk-task-description"><h2>任务说明（描述与验收条件）</h2><p className="afk-subtle">无法读取，刷新后重试。</p></section>;
  if (!details?.description) return null;
  return <section className="afk-section afk-task-description">
    <h2>任务说明（描述与验收条件）</h2>
    <MarkdownContent source={details.description} className="afk-description" />
  </section>;
}

function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="afk-empty"><Inbox size={24} aria-hidden="true" /><h2>{title}</h2>{children}</div>;
}

function SearchBox({ value, onChange, label, placeholder = label }: { value: string; onChange: (value: string) => void; label: string; placeholder?: string }) {
  const field = useRef<HTMLInputElement>(null);
  return <div className="afk-search">
    <Search size={16} aria-hidden="true" />
    <input ref={field} aria-label={label} placeholder={placeholder} type="search" value={value} onChange={event => onChange(event.target.value)} />
    {value && <button type="button" className="afk-icon" aria-label={`清空${label}`} onClick={() => { onChange(''); field.current?.focus(); }}><X size={14} /></button>}
  </div>;
}

const dayFormatter = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
const clockFormatter = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

export function compactRunId(id: string) {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return id.slice(0, 8);
  if (id.length > 22) return `${id.slice(0, 9)}…${id.slice(-7)}`;
  return id;
}

export function formatRunDuration(startedAt: string, completedAt?: string) {
  if (!completedAt) return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  const totalSeconds = Math.round((end - start) / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) return seconds ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}

function runDayInfo(value: string) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return { key: 'unknown', label: '时间未知', clock: '—' };
  const date = new Date(ms);
  const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return { key, label: dayFormatter.format(date), clock: clockFormatter.format(date) };
}

type RunGroup = { key: string; label: string; runs: Run[] };

function groupRunsByDay(runs: Run[]): RunGroup[] {
  const groups: RunGroup[] = [];
  for (const run of runs) {
    const { key, label } = runDayInfo(run.startedAt);
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.runs.push(run);
    else groups.push({ key, label, runs: [run] });
  }
  return groups;
}

function readTheme(): Theme {
  try {
    const theme = localStorage.getItem('afk.console.theme');
    return theme === 'dark' || theme === 'light' ? theme : 'system';
  } catch { return 'system'; }
}

export function resolveRun(runs: readonly Run[], requestedId?: string) {
  return requestedId === undefined ? runs[0] : runs.find(run => run.id === requestedId);
}

type RootPage = 'chat' | 'workflow' | 'tasks' | 'review' | 'runs' | 'projects' | 'connectors';

export function refreshErrorMessage(error: unknown): string {
  if (error instanceof TypeError || (error instanceof Error && error.message.includes('Failed to fetch'))) return '网络连接失败，请检查服务是否可用后重试。';
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return '请稍后重试。';
}

function repoIconKind(platform: string): 'github' | 'gitlab' | 'other' {
  const normalized = platform.toLowerCase();
  return normalized.includes('gitlab') ? 'gitlab' : normalized.includes('github') ? 'github' : 'other';
}

function isRepositoryProject(project: Project): boolean {
  if (project.kind) return project.kind === 'repository';
  const kind = repoIconKind(project.platform);
  return kind === 'github' || kind === 'gitlab';
}

function repoSubtitle(project: Project): string {
  return [project.host, project.namespace || project.path || project.name].filter(Boolean).join(' · ');
}

const LANGUAGE_COLORS: Record<string, string> = {
  typescript: '#3178c6',
  javascript: '#f1e05a',
  python: '#3572a5',
  rust: '#dea584',
  go: '#00add8',
  java: '#b07219',
  kotlin: '#a97bff',
  swift: '#f05138',
  vue: '#41b883',
  html: '#e34c26',
  css: '#563d7c',
  shell: '#89e051',
  c: '#555555',
  'c++': '#f34b7d',
  'c#': '#178600',
  ruby: '#701516',
  php: '#4f5d95',
  yaml: '#cb171e',
};

function languageColor(language: string): string {
  return LANGUAGE_COLORS[language.trim().toLowerCase()] ?? 'var(--muted)';
}

function visibilityLabel(visibility: NonNullable<Project['visibility']>): string {
  return visibility === 'public' ? 'Public' : visibility === 'internal' ? 'Internal' : 'Private';
}

export function formatRelativeTime(value: string | undefined, nowMs = Date.now()): string | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return undefined;
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return '刚刚更新';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} 天前`;
  if (diffDay < 30) return `${Math.floor(diffDay / 7)} 周前`;
  const date = new Date(parsed);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function CommitSparkline({ weeks, label }: { weeks: readonly number[]; label: string }) {
  if (!weeks.length) return null;
  const max = Math.max(1, ...weeks);
  const w = 156;
  const h = 34;
  const pad = 2;
  const step = weeks.length > 1 ? (w - pad * 2) / (weeks.length - 1) : 0;
  const pts = weeks.map((v, i) => `${(pad + i * step).toFixed(1)},${(h - pad - (v / max) * (h - pad * 2)).toFixed(1)}`);
  const line = pts.join(' ');
  const area = `${pad},${h - pad} ${line} ${w - pad},${h - pad}`;
  return <svg className="afk-repo-sparkline" viewBox={`0 0 ${w} ${h}`} width={w} height={h} role="img" aria-label={label}>
    <title>{label}</title>
    <polygon points={area} className="afk-spark-area" />
    <polyline points={line} className="afk-spark-line" />
  </svg>;
}

function LanguageBar({ languages }: { languages: readonly RepoLanguage[] }) {
  if (!languages.length) return null;
  return <div className="afk-repo-langs">
    <div className="afk-repo-lang-track" aria-hidden="true">
      {languages.map(lang => <span key={lang.name} style={{ width: `${Math.max(lang.percent, 0.8)}%`, backgroundColor: languageColor(lang.name) }} title={`${lang.name} ${lang.percent}%`} />)}
    </div>
    <div className="afk-repo-lang-legend">
      {languages.map(lang => <span key={lang.name} className="afk-repo-meta-item">
        <i className="afk-repo-lang-dot" style={{ backgroundColor: languageColor(lang.name) }} aria-hidden="true" />
        <strong>{lang.name}</strong>
        <span className="afk-repo-lang-pct">{lang.percent}%</span>
      </span>)}
    </div>
  </div>;
}

function repoOwnerPrefix(project: Project): string | undefined {
  if (project.namespace) return project.namespace;
  if (project.host) return project.host;
  return undefined;
}

function RepoMetaBar({ project, issueCount, pullCount, branchLabel, updated }: {
  project: Project;
  issueCount: number;
  pullCount: number;
  branchLabel?: string;
  updated?: string;
}) {
  const isGitLab = repoIconKind(project.platform) === 'gitlab';
  const pullTitle = isGitLab ? 'Merge Requests' : 'Pull Requests';
  return <div className="afk-repo-meta">
    {project.language && <span className="afk-repo-meta-item">
      <i className="afk-repo-lang-dot" style={{ backgroundColor: languageColor(project.language) }} aria-hidden="true" />
      {project.language}
    </span>}
    {project.license && <span className="afk-repo-meta-item" title="开源协议">
      <Scale size={13} aria-hidden="true" />
      {project.license}
    </span>}
    {typeof project.forks === 'number' && <span className="afk-repo-meta-item" title="Forks">
      <GitFork size={13} aria-hidden="true" />
      {project.forks}
    </span>}
    {typeof project.stars === 'number' && <span className="afk-repo-meta-item" title="Stars">
      <Star size={13} aria-hidden="true" />
      {project.stars}
    </span>}
    {branchLabel && <span className="afk-repo-meta-item" title="分支">
      <GitBranch size={13} aria-hidden="true" />
      {branchLabel}
    </span>}
    <span className="afk-repo-meta-item" data-empty={issueCount === 0 ? 'true' : undefined} title="Issues">
      <CircleDot size={13} aria-hidden="true" />
      {issueCount}
    </span>
    <span className="afk-repo-meta-item" data-empty={pullCount === 0 ? 'true' : undefined} title={pullTitle}>
      <GitPullRequest size={13} aria-hidden="true" />
      {pullCount}
    </span>
    {updated && <span className="afk-repo-meta-item afk-repo-updated">更新于 {updated}</span>}
  </div>;
}

function repoDetailPath(project: Project): string {
  return [project.host, project.path || project.name].filter(Boolean).join(' · ');
}

function RepoGlyph({ kind, size = 16, large = false }: { kind: 'github' | 'gitlab' | 'other'; size?: number; large?: boolean }) {
  return <span className={`afk-repo-glyph${large ? ' is-large' : ''}`} data-kind={kind} aria-hidden="true">
    {kind === 'github' || kind === 'gitlab' ? <ConsoleIcon name={kind} size={size} /> : <FolderGit2 size={size} />}
  </span>;
}

export function Console({ snapshot, initialPage = 'chat' }: { snapshot: Snapshot; initialPage?: RootPage }) {
  const [trail, setTrail] = useState<Page[]>([{ kind: initialPage }]);
  const [taskQuery, setTaskQuery] = useState('');
  const [reviewQuery, setReviewQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [runFilter, setRunFilter] = useState('');
  const [runQuery, setRunQuery] = useState('');
  const [expandedRunGroups, setExpandedRunGroups] = useState<Set<string>>(new Set());
  const [repoQuery, setRepoQuery] = useState('');
  const [platform, setPlatform] = useState('');
  const [repoTab, setRepoTab] = useState<'overview' | 'tasks'>('overview');
  const [repoDetailsMap, setRepoDetailsMap] = useState<Map<string, RepositoryDetails>>(new Map());
  const [repoLoading, setRepoLoading] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [rowLimit, setRowLimit] = useState(TASK_PAGE_SIZE);
  const [recent, setRecent] = useState<string[]>(loadRecentTasks);
  const [theme, setTheme] = useState(readTheme);
  const [chatResetSignal, setChatResetSignal] = useState(0);
  const [copiedRunId, setCopiedRunId] = useState(false);
  const [recentSessions, setRecentSessions] = useState<ChatSessionSummary[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [showArchivedSessions, setShowArchivedSessions] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState<string>();
  const [sessionsCollapsed, setSessionsCollapsed] = useState<boolean>(() => readBoolPref(railSessionsCollapsedKey()));
  const [recentTasksCollapsed, setRecentTasksCollapsed] = useState<boolean>(() => readBoolPref(railRecentTasksCollapsedKey()));
  const [sessionMenu, setSessionMenu] = useState<{ session: ChatSessionSummary; top: number; left: number }>();
  const sessionMenuRef = useRef<HTMLDivElement>(null);
  const [executeConfirmTaskId, setExecuteConfirmTaskId] = useState<string>();
  const [executeTemplate, setExecuteTemplate] = useState('');
  const [workflowOptions, setWorkflowOptions] = useState<Array<{ name: string; source: string; template?: { scope?: 'task' | 'stage' } }>>([]);
  const [executingTaskId, setExecutingTaskId] = useState<string>();
  const [executeResult, setExecuteResult] = useState<ExecuteWorkItemResponse>();
  const [executeError, setExecuteError] = useState<string>();
  const [restoredSession, setRestoredSession] = useState<SessionSummary>();
  const [linkedSessions, setLinkedSessions] = useState<ChatSessionSummary[]>([]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen(prev => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const toggleSessionsCollapsed = () => {
    setSessionsCollapsed(prev => {
      const next = !prev;
      writeBoolPref(railSessionsCollapsedKey(), next);
      if (next) setSessionMenu(undefined);
      return next;
    });
  };
  const toggleRecentTasksCollapsed = () => {
    setRecentTasksCollapsed(prev => {
      const next = !prev;
      writeBoolPref(railRecentTasksCollapsedKey(), next);
      return next;
    });
  };

  useEffect(() => {
    if (!sessionMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (sessionMenuRef.current?.contains(target)) return;
      if ((target as Element | null)?.closest?.('.afk-recent-more-btn')) return;
      setSessionMenu(undefined);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSessionMenu(undefined);
    };
    const closeMenu = () => setSessionMenu(undefined);
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', closeMenu);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', closeMenu);
    };
  }, [sessionMenu]);

  const reloadSessions = () => {
    void fetchSessions({ includeArchived: showArchivedSessions })
      .then(list => setRecentSessions(list))
      .catch(() => {});
  };
  useEffect(() => {
    reloadSessions();
  }, [showArchivedSessions]);

  const openChatSession = async (summary: ChatSessionSummary) => {
    try {
      const conversation = await activateSession(summary.id);
      setActiveSessionId(summary.id);
      setRestoredSession({
        id: summary.id,
        title: summary.title,
        revision: conversation.revision,
        updatedAt: new Date(summary.updatedAt).toISOString(),
        conversation,
      });
      navigate([{ kind: 'chat' }]);
    } catch {
      // Keep current view if session cannot be restored.
    }
  };
  const renameChatSession = async (summary: ChatSessionSummary) => {
    const nextTitle = window.prompt('重命名对话', summary.title)?.trim();
    if (!nextTitle || nextTitle === summary.title) return;
    await patchSession(summary.id, { title: nextTitle }).catch(() => {});
    reloadSessions();
  };
  const toggleArchiveChatSession = async (summary: ChatSessionSummary) => {
    await patchSession(summary.id, { archived: !summary.archived }).catch(() => {});
    reloadSessions();
  };
  const removeChatSession = async (summary: ChatSessionSummary) => {
    await deleteSession(summary.id).catch(() => {});
    if (activeSessionId === summary.id) setActiveSessionId(undefined);
    reloadSessions();
  };
  const [workspaceOpen, setWorkspaceOpen] = useState<boolean>(readSplitOpen);
  const [workspaceRatio, setWorkspaceRatio] = useState<number>(readSplitRatio);
  const [workspaceFullscreen, setWorkspaceFullscreen] = useState(false);
  const [railOverride, setRailOverride] = useState<'collapsed' | 'expanded'>();
  const [railTip, setRailTip] = useState<{ label: string; top: number; left: number }>();
  const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent);
  const searchShortcutLabel = isMac ? '⌘K' : 'Ctrl K';
  const [doneContextOpen, setDoneContextOpen] = useState<Map<string, boolean>>(new Map());
  const [updatedConnectors, setConnectors] = useState(snapshot.connectors ?? []);
  const connectorSnapshot = { ...snapshot, connectors: updatedConnectors };
  const [settingsConnector, setSettingsConnector] = useState<Connector>();
  const [settingsInitialPage, setSettingsInitialPage] = useState<SettingsPage>('profile');
  const splitContainer = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const scrollPositions = useRef(new Map<string, [number, number]>());
  const focusTitle = useRef(false);

  const tasks = new Map(snapshot.tasks.map(task => [task.id, task]));
  const projects = new Map(snapshot.projects.map(project => [project.id, project]));
  const connectors = new Map(updatedConnectors.map(connector => [connector.id, connector]));
  const children = new Map<string, Task[]>();
  for (const task of tasks.values()) {
    if (task.parentId) {
      const siblings = children.get(task.parentId) ?? [];
      siblings.push(task);
      children.set(task.parentId, siblings);
    }
  }

  const chronological = [...new Map(snapshot.runs.map(run => [JSON.stringify([run.taskId, run.id]), run])).values()].sort((a, b) =>
    (Date.parse(a.startedAt) || 0) - (Date.parse(b.startedAt) || 0) || a.id.localeCompare(b.id));
  const runsByTask = new Map<string, Run[]>();
  const attempt = new Map<Run, number>();
  for (const run of chronological) {
    const runs = runsByTask.get(run.taskId) ?? [];
    runs.push(run);
    attempt.set(run, runs.length);
    runsByTask.set(run.taskId, runs);
  }
  const allRuns = chronological.reverse();
  const page = trail[trail.length - 1];
  const currentTaskId = page.kind === 'task' ? page.id : '';
  useEffect(() => {
    if (!currentTaskId) {
      setLinkedSessions([]);
      return;
    }
    let cancelled = false;
    void fetchSessions({ taskId: currentTaskId, includeArchived: true })
      .then(list => { if (!cancelled) setLinkedSessions(list); })
      .catch(() => { if (!cancelled) setLinkedSessions([]); });
    return () => { cancelled = true; };
  }, [currentTaskId]);
  const section = trail[0].kind;
  const taskPage = page.kind === 'task' ? page : undefined;
  const task = taskPage ? tasks.get(taskPage.id) : undefined;
  const requestedRunId = taskPage?.runId;
  const project = page.kind === 'project' ? projects.get(page.id) : undefined;
  const activeRepoDetails = project ? repoDetailsMap.get(project.id) : undefined;
  const projectKeyForEffect = project?.id;
  useEffect(() => {
    if (!projectKeyForEffect) return;
    setRepoTab('overview');
    if (repoDetailsMap.has(projectKeyForEffect)) return;
    let alive = true;
    setRepoLoading(true);
    query<RepositoryDetails>(`repository?id=${encodeURIComponent(projectKeyForEffect)}`)
      .then(data => {
        if (!alive) return;
        setRepoDetailsMap(prev => {
          const next = new Map(prev);
          next.set(projectKeyForEffect, data);
          return next;
        });
      })
      .catch(() => { /* keep quiet fallback metadata from snapshot */ })
      .finally(() => { if (alive) setRepoLoading(false); });
    return () => { alive = false; };
  }, [projectKeyForEffect]);
  const relatedRuns = task ? [...(runsByTask.get(task.id) ?? [])].reverse() : [];
  const isParent = (item: Task) => item.kind === 'prd' || children.has(item.id);
  const needsReview = (item: Task) => !isParent(item) && item.state === 'merge_ready';
  const review = [...tasks.values()].filter(needsReview);
  const selectedRun = resolveRun(relatedRuns, requestedRunId);
  const parentTask = task?.parentId ? tasks.get(task.parentId) : undefined;
  const taskDetails = useTaskDetails(task);
  const downstreamTasks = task ? snapshot.tasks.filter(item => item.dependsOn.includes(task.id)) : [];
  const graphRelatedCount = task ? new Set([
    ...task.dependsOn,
    ...(children.get(task.id) ?? []).map(item => item.id),
    ...downstreamTasks.map(item => item.id),
  ]).size : 0;
  const hasGraph = Boolean(task && (task.dependsOn.length || children.has(task.id) || downstreamTasks.length));
  const tabs: [Tab, string][] = [['overview', '概览']];
  if (hasGraph) tabs.push(['graph', '依赖图']);
  if (task && (!isParent(task) || relatedRuns.length > 0 || requestedRunId !== undefined)) tabs.push(...runTabs);
  const tab = tabs.find(([key]) => key === taskPage?.tab)?.[0] ?? 'overview';
  const scrollKeyFor = (entry: Page) => entry.kind === 'task'
    ? JSON.stringify([entry.kind, entry.id, entry.tab ?? 'overview', runTabs.some(([tab]) => tab === entry.tab) ? entry.runId : undefined])
    : JSON.stringify(entry);
  const scrollKey = scrollKeyFor(page);
  const title = task?.title ?? project?.name ?? ({ chat: '新建任务', workflow: '工作流', tasks: '任务列表', review: '待评审', runs: '运行记录', projects: '仓库列表', connectors: '连接器', task: '任务详情', project: '仓库详情' })[page.kind];

  useLayoutEffect(() => {
    const [left, top] = scrollPositions.current.get(scrollKey) ?? [0, 0];
    if (body.current) { body.current.scrollLeft = left; body.current.scrollTop = top; }
    if (focusTitle.current) { titleRef.current?.focus({ preventScroll: true }); focusTitle.current = false; }
  }, [scrollKey]);
  useEffect(() => {
    void hydrateSettingsFromServer();
  }, []);
  useEffect(() => {
    try { localStorage.setItem('afk.console.theme', theme); } catch { /* The current view still updates. */ }
    void saveAppSetting('theme', theme).catch(() => { /* Local cache remains updated. */ });
  }, [theme]);
  useEffect(() => {
    try { localStorage.setItem(recentTasksKey(), JSON.stringify(recent)); } catch { /* Recent navigation is optional. */ }
    void saveAppSetting('recent_tasks', recent).catch(() => { /* Local cache remains updated. */ });
  }, [recent]);
  useEffect(() => {
    if (recent.length || snapshot.runs.length === 0) return;
    const ids = [...new Set([...allRuns.map(run => run.taskId), ...tasks.keys()])].filter(id => tasks.has(id)).slice(0, 6);
    if (ids.length) setRecent(ids);
  }, [allRuns, recent.length, snapshot.runs.length, tasks]);
  useEffect(() => { setRowLimit(TASK_PAGE_SIZE); }, [scrollKey, taskQuery, reviewQuery, filter]);
  useEffect(() => { setExecuteConfirmTaskId(undefined); setExecuteResult(undefined); setExecuteError(undefined); }, [task?.id]);
  useEffect(() => {
    if (!workspaceFullscreen) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setWorkspaceFullscreen(false);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [workspaceFullscreen]);
  useEffect(() => {
    setWorkspaceFullscreen(false);
  }, [task?.id, selectedRun?.id, tab]);

  async function copySelectedRunId(id: string) {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedRunId(true);
      window.setTimeout(() => setCopiedRunId(false), 1600);
    } catch {
      // Clipboard API may be blocked in non-secure contexts.
    }
  }

  function renderTabIcon(key: Tab) {
    switch (key) {
      case 'overview': return <FileText size={14} aria-hidden="true" />;
      case 'graph': return <Network size={14} aria-hidden="true" />;
      case 'logs': return <ScrollText size={14} aria-hidden="true" />;
      case 'diff': return <FileDiff size={14} aria-hidden="true" />;
      case 'review': return <GitPullRequest size={14} aria-hidden="true" />;
      case 'workspace': return <Terminal size={14} aria-hidden="true" />;
    }
  }

  function toggleWorkspaceSplit() {
    setWorkspaceOpen(prev => {
      const next = !prev;
      writeSplitOpen(next);
      if (!next) setWorkspaceFullscreen(false);
      return next;
    });
  }

  function startSplitResize(event: React.PointerEvent<HTMLDivElement>) {
    const container = splitContainer.current;
    if (!container) return;
    event.preventDefault();
    const target = event.currentTarget;
    target.setPointerCapture?.(event.pointerId);
    const rect = container.getBoundingClientRect();
    function onMove(moveEvent: PointerEvent) {
      if (rect.width <= 0) return;
      const rightPct = ((rect.right - moveEvent.clientX) / rect.width) * 100;
      setWorkspaceRatio(clampWorkspaceRatio(rightPct));
    }
    function onUp(upEvent: PointerEvent) {
      if (rect.width > 0) {
        const rightPct = ((rect.right - upEvent.clientX) / rect.width) * 100;
        const finalRatio = clampWorkspaceRatio(rightPct);
        setWorkspaceRatio(finalRatio);
        writeSplitRatio(finalRatio);
      }
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
    }
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  }

  function onSplitKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const delta = event.key === 'ArrowLeft' ? 2 : -2;
    setWorkspaceRatio(prev => {
      const next = clampWorkspaceRatio(prev + delta);
      writeSplitRatio(next);
      return next;
    });
  }

  function navigate(nextTrail: Page[], focus = true) {
    if (body.current) scrollPositions.current.set(scrollKey, [body.current.scrollLeft, body.current.scrollTop]);
    focusTitle.current = focus && scrollKeyFor(nextTrail[nextTrail.length - 1]) !== scrollKey;
    if (page.kind === 'workflow') requestWorkflowNavigation(() => setTrail(nextTrail));
    else setTrail(nextTrail);
  }

  useEffect(() => {
    function useTemplate(event: Event) {
      event.preventDefault();
      setTrail([{ kind: 'chat', template: (event as CustomEvent<WorkflowTemplateSelection>).detail }]);
    }
    window.addEventListener(workflowUseTemplateEvent, useTemplate);
    return () => window.removeEventListener(workflowUseTemplateEvent, useTemplate);
  }, []);

  function openTask(id: string, tab?: Tab, runId?: string, from = trail) {
    const next: Page = { kind: 'task', id, ...(tab && tab !== 'overview' ? { tab } : {}), ...(runId ? { runId } : {}) };
    if (scrollKeyFor(next) === scrollKey && from === trail) return;
    navigate([...from, next]);
  }

  function deriveTaskState(item: Task, itemsBelow: Task[], waitingOn?: string) {
    const doneChildren = itemsBelow.filter(child => isDoneState(child.state)).length;
    const running = itemsBelow.filter(child => executing.has(child.state)).length;
    const blockedChildren = itemsBelow.some(child => child.state === 'blocked' || child.state === 'failed');
    if (itemsBelow.length && (!item.state || (item.state === 'pending' && (doneChildren > 0 || running > 0 || blockedChildren)))) {
      return doneChildren === itemsBelow.length ? 'done' : running ? 'in_progress' : blockedChildren ? 'blocked' : doneChildren > 0 ? 'in_progress' : 'pending';
    }
    if (!isDoneState(item.state) && waitingOn && (item.state === 'blocked' || item.state === 'ready' || item.state === 'pending' || item.state === 'todo')) {
      return 'waiting';
    }
    return item.state;
  }

  function switchTab(next: Tab, runId = requestedRunId ?? selectedRun?.id) {
    if (!taskPage) return;
    navigate([...trail.slice(0, -1), { ...taskPage, tab: next, runId }], false);
  }

  const projectLabel = (id: string) => projects.get(id)?.name ?? id;
  const issueLabel = (item: Task) => `${projectLabel(item.projectId)} #${item.issueNumber}`;
  const issueHref = (item: Task) => {
    if (item.webUrl && /^https?:\/\//i.test(item.webUrl)) return item.webUrl;
    const project = projects.get(item.projectId);
    if (!project) return undefined;
    const match = project.id.match(/(?:^|:)(github|gitlab):(.+)$/);
    if (!match) return undefined;
    const host = project.providerHost ?? (match[1] === 'github' ? 'github.com' : 'gitlab.com');
    const projectPath = match[2].startsWith(`${host}/`) ? match[2].slice(host.length + 1) : match[2];
    return match[1] === 'github'
      ? `https://${host}/${projectPath}/issues/${item.issueNumber}`
      : `https://${host}/${projectPath}/-/issues/${item.issueNumber}`;
  };
  const connectorLabel = (id?: string) => id ? connectors.get(id)?.label ?? `连接器 ${id.slice(0, 8)}` : '来源未知';
  const isMergeRequest = (item: Task) => /(?:\/pull\/|\/-\/merge_requests\/)[1-9]\d*(?:[/?#]|$)/i.test(item.webUrl ?? '');
  const workItemLabel = (item: Task) => isMergeRequest(item)
    ? `${projectLabel(item.projectId)}#${item.issueNumber}`
    : issueLabel(item);
  const activeRun = (id: string) => [...(runsByTask.get(id) ?? [])].reverse().find(run => ['starting', 'running', 'awaiting_human'].includes(run.status));
  const emptyTasks = (filtered: boolean, clear: () => void) => <Empty title={filtered ? '没有匹配的任务' : '暂无任务'}>
    {filtered && <button className="afk-button" onClick={clear}>清除筛选</button>}
  </Empty>;

  function taskRows(items: Task[], grouped: boolean, expand: boolean) {
    const visible = new Set(items.map(item => item.id));
    if (grouped && expand) {
      for (const item of items) {
        let parent = item.parentId;
        while (parent && tasks.has(parent) && !visible.has(parent)) {
          visible.add(parent);
          parent = tasks.get(parent)?.parentId;
        }
      }
    }
    const seen = new Set<string>();
    function visit(item: Task, depth: number, sink: TaskRow[], hidden = false) {
      if (seen.has(item.id)) return;
      seen.add(item.id);
      const itemsBelow = children.get(item.id) ?? [];
      const matchingChildren = grouped ? itemsBelow.filter(child => visible.has(child.id)) : [];
      const open = expand || !collapsed.has(item.id);
      const role: TaskRole = isParent(item) ? 'parent' : item.parentId ? 'child' : 'standalone';
      sink.push({ item, depth, role, context: role === 'standalone' ? 'standalone' : 'group', open, matchingChildren, itemsBelow, hidden });
      for (const child of matchingChildren) visit(child, depth + 1, sink, hidden || !open);
    }
    const groupRows: TaskRow[] = [];
    const standaloneRows: TaskRow[] = [];
    const flatRows: TaskRow[] = [];
    function add(item: Task, depth: number) {
      if (!grouped) { visit(item, depth, flatRows); return; }
      const role: TaskRole = isParent(item) ? 'parent' : item.parentId ? 'child' : 'standalone';
      visit(item, depth, role === 'standalone' ? standaloneRows : groupRows);
    }
    if (grouped) {
      for (const item of tasks.values()) if (visible.has(item.id) && (!item.parentId || !visible.has(item.parentId))) add(item, 0);
      for (const item of tasks.values()) if (visible.has(item.id)) add(item, 0);
    } else for (const item of items) add(item, 0);

    const ordered = grouped ? [...groupRows, ...standaloneRows] : flatRows;
    const shown = ordered.slice(0, rowLimit);
    const remaining = ordered.length - shown.length;
    const renderRow = (row: TaskRow) => {
      const { item, depth, role, context, open, matchingChildren, itemsBelow, hidden } = row;
      const doneChildren = itemsBelow.filter(child => isDoneState(child.state)).length;
      const waitingOn = item.dependsOn.find(id => !isDoneState(tasks.get(id)?.state));
      const dependency = waitingOn && tasks.get(waitingOn);
      const platform = projects.get(item.projectId)?.platform;
      const cover = [...new Set(itemsBelow.map(child => child.projectId))];
      const flat = !grouped && (page.kind !== 'tasks' || filter !== 'standalone') && page.kind !== 'task';
      const subtitle = flat && item.parentId ? `↳ ${tasks.get(item.parentId)?.title ?? item.parentId}` : undefined;
      const icon = !flat && role === 'child' ? <CornerDownRight size={14} aria-hidden="true" />
        : <ConsoleIcon name={role === 'parent' ? 'folder' : 'diamond'} size={17} />;
      const run = activeRun(item.id) ?? runsByTask.get(item.id)?.at(-1);
      const agent = run?.agent === 'codex' ? 'Codex' : run?.agent === 'claude' ? 'Claude' : run?.agent;
      const running = itemsBelow.filter(child => executing.has(child.state)).length;
      const state = deriveTaskState(item, itemsBelow, waitingOn);
      const foldable = !expand && matchingChildren.length > 0;
      return <li className="afk-task-row" key={item.id} data-role={role} data-flat={flat || undefined} data-depth={flat ? 0 : depth} data-context={context} data-collapsed={hidden || undefined} aria-hidden={hidden || undefined}>
        {foldable && <button type="button" className="afk-tree-control" style={{ marginInlineStart: Math.min(depth, 4) * 17 }} aria-expanded={open} aria-label={`${open ? '折叠' : '展开'} ${item.title}`} onClick={() => setCollapsed(old => {
          const next = new Set(old); if (next.has(item.id)) next.delete(item.id); else next.add(item.id); return next;
        })}>{icon}<ChevronDown className="afk-tree-chevron" size={15} aria-hidden="true" /></button>}
        <div className="afk-task-main" role="button" tabIndex={hidden ? -1 : 0} aria-label={`打开任务 ${item.title}`} onClick={() => openTask(item.id, page.kind === 'review' ? 'review' : undefined)} onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openTask(item.id, page.kind === 'review' ? 'review' : undefined); }
        }}>
          <span className="afk-task-subject" style={{ paddingInlineStart: flat ? 0 : Math.min(depth, 4) * 17 }}>
            {foldable ? <span className="afk-folder-space" /> : icon}
            <span className="afk-task-title"><span title={item.title}>{item.title}</span>{subtitle && <small title={subtitle}>{subtitle}</small>}</span>
          </span>
          {cover.length ? <span className="afk-task-repos" title={cover.map(projectLabel).join('、')}>
            {cover.slice(0, 3).map(id => <span key={id}>{projectLabel(id)}</span>)}
            {cover.length > 3 && <small>+{cover.length - 3}</small>}
          </span> : <span className="afk-issue" title={workItemLabel(item)}>
            {issueHref(item) ? <a className="afk-issue-link" data-kind={isMergeRequest(item) ? 'merge' : 'issue'} href={issueHref(item)} target="_blank" rel="noreferrer" onClick={event => event.stopPropagation()}>
              {isMergeRequest(item) ? <GitPullRequest size={14} aria-hidden="true" /> : (platform === 'github' || platform === 'gitlab') && <ConsoleIcon name={platform} size={14} />}
              <span>{workItemLabel(item)}</span>
            </a> : <>{(platform === 'github' || platform === 'gitlab') && <ConsoleIcon name={platform} size={14} />}<span>{workItemLabel(item)}</span></>}
          </span>}
          <Status state={state} list />
          <span className="afk-row-end">{itemsBelow.length ? <>
            <span className="afk-task-progress" aria-hidden="true">{itemsBelow.length <= 10
              ? itemsBelow.map(child => <i key={child.id} data-state={isDoneState(child.state) ? 'done' : executing.has(child.state) ? 'active' : undefined} />)
              : <>{[doneChildren, running, itemsBelow.length - doneChildren - running].map((count, i) => count > 0 &&
                <i key={i} style={{ flexGrow: count }} data-state={['done', 'active', 'pending'][i]} />)}</>}</span>
            <span>{doneChildren}/{itemsBelow.length}<span className="afk-visually-hidden"> 已完成</span></span>
          </> : waitingOn && !isDoneState(item.state) ? <span title={dependency ? `等待 ${issueLabel(dependency)}` : undefined}>等 {dependency ? issueLabel(dependency) : waitingOn}</span>
            : item.state === 'merge_ready' && run ? <ReviewReference key={run.id} run={run} fallback={agent ?? '—'} /> : agent ?? <span className="afk-row-empty" aria-hidden="true">—</span>}</span>
          <ChevronRight className="afk-task-open" size={15} aria-hidden="true" />
        </div>
      </li>;
    };
    const more = remaining > 0 && <div className="afk-row-more">
      <button type="button" className="afk-button" onClick={() => setRowLimit(limit => limit + TASK_PAGE_SIZE)}>
        显示更多（剩余 {remaining} 项）
      </button>
    </div>;
    const split = grouped && groupRows.length > 0 && groupRows.length < shown.length;
    return <><div className="afk-card afk-task-table">
      <div className="afk-task-columns" aria-hidden="true"><span>任务</span><span>仓库</span><span>状态</span><span>进度 / 执行信息</span></div>
      <ul className="afk-list">{(split ? shown.slice(0, groupRows.length) : shown).map(renderRow)}</ul>
      {split && <>
        <h2 className="afk-task-divider"><ConsoleIcon name="diamond" />独立 Backlog <small>{standaloneRows.length}</small></h2>
        <ul className="afk-list">{shown.slice(groupRows.length).map(renderRow)}</ul>
      </>}
    </div>{more}</>;
  }

  function toggleRunGroup(groupKey: string) {
    setExpandedRunGroups(previous => {
      const next = new Set(previous);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }

  function runRows(runs: Run[], autoExpand = false) {
    const groups = groupRunsByDay(runs);
    const renderRunItem = (run: Run, opts: { repeatCount?: number; expanded?: boolean; groupKey?: string; compact?: boolean }) => {
      const item = tasks.get(run.taskId);
      const titleText = item?.title ?? run.taskId;
      const runNumber = attempt.get(run);
      const { clock } = runDayInfo(run.startedAt);
      const duration = formatRunDuration(run.startedAt, run.completedAt);
      const shortId = compactRunId(run.id);
      const ariaLabel = `${titleText} 运行 #${runNumber} · ${statusLabel(run.status)}`;
      const info = <>
        <span className="afk-run-state-icon"><Status state={run.status} iconOnly /></span>
        <span className="afk-run-main">
          {!opts.compact && <span className="afk-run-title">
            <strong>{titleText}</strong>
          </span>}
          <span className="afk-run-meta">
            <span className="afk-run-seq">#{runNumber}</span>
            {run.branch && <span className="afk-run-branch" title={run.branch}><GitBranch size={12} aria-hidden="true" />{run.branch}</span>}
            {run.agent && <span className="afk-run-agent">{run.agent}</span>}
            <code className="afk-run-id" title={run.id}>{shortId}</code>
            {!item && <span className="afk-run-missing">任务数据不可用</span>}
          </span>
        </span>
        <span className="afk-run-aside">
          <span className="afk-run-time">
            <time dateTime={run.startedAt} title={run.startedAt}>{clock}</time>
            {duration && <span className="afk-run-duration">{duration}</span>}
          </span>
        </span>
      </>;
      return <div className="afk-run-row" data-compact={opts.compact || undefined}>
        {item ? <button className="afk-run-link" aria-label={ariaLabel} onClick={() => openTask(item.id, 'logs', run.id)}>{info}</button>
          : <div className="afk-run-link" aria-label={ariaLabel}>{info}</div>}
        <span className="afk-run-toggle-slot">
          {opts.repeatCount && opts.groupKey && <button
            type="button"
            className="afk-run-toggle"
            aria-expanded={opts.expanded}
            aria-label={opts.expanded ? `收起 ${titleText} 的其余 ${opts.repeatCount} 次运行` : `展开 ${titleText} 的其余 ${opts.repeatCount} 次运行`}
            title={opts.expanded ? '收起历史运行' : `展开其余 ${opts.repeatCount} 次运行`}
            onClick={() => toggleRunGroup(opts.groupKey!)}
          >
            <span>{opts.expanded ? '收起' : `+${opts.repeatCount}`}</span>
            <ChevronDown className="afk-collapse-chevron" size={13} aria-hidden="true" />
          </button>}
        </span>
        {item && <button className="afk-icon afk-row-action afk-run-action" title="打开工作区" aria-label={`打开 ${titleText} 运行 #${runNumber} 的工作区`} onClick={() => openTask(item.id, 'workspace', run.id)}><Terminal size={14} /></button>}
      </div>;
    };

    return <div className="afk-run-groups">
      {groups.map(group => {
        const clusters: { key: string; runs: Run[] }[] = [];
        for (const run of group.runs) {
          const last = clusters[clusters.length - 1];
          if (last?.runs[0].taskId === run.taskId) last.runs.push(run);
          else clusters.push({ key: `${group.key}:${run.taskId}:${run.id}`, runs: [run] });
        }
        return <section className="afk-run-day" key={group.key}>
          <header className="afk-run-day-head">
            <span>{group.label}</span>
            <small>{group.runs.length} 次运行</small>
          </header>
          <ul className="afk-list afk-run-list">{clusters.map(cluster => {
            const [head, ...rest] = cluster.runs;
            const expanded = rest.length > 0 && (autoExpand || expandedRunGroups.has(cluster.key));
            return <li className="afk-run-cluster" key={cluster.key} data-expanded={expanded || undefined}>
              {renderRunItem(head, {
                repeatCount: rest.length > 0 ? rest.length : undefined,
                expanded,
                groupKey: cluster.key,
              })}
              {rest.length > 0 && <div className="afk-collapse" data-open={expanded || undefined} aria-hidden={!expanded || undefined} inert={!expanded || undefined}>
                <div className="afk-collapse-inner">
                  <ul className="afk-list afk-run-children">
                    {rest.map(child => <li key={JSON.stringify([child.taskId, child.id])}>
                      {renderRunItem(child, { compact: true })}
                    </li>)}
                  </ul>
                </div>
              </div>}
            </li>;
          })}</ul>
        </section>;
      })}
    </div>;
  }

  const tryConnector = (id: string, prompt?: string) => {
    dialog.current?.close();
    navigate([{ kind: 'chat', tryConnector: { id, prompt } }]);
  };
  const connectorProps = { snapshot: connectorSnapshot, onConnectors: setConnectors, onTryConnector: tryConnector, theme, onTheme: setTheme };
  let content: ReactNode;
  if (page.kind === 'chat') {
    content = <Chat
      snapshot={connectorSnapshot}
      onConnectors={setConnectors}
      template={page.template}
      tryConnector={page.tryConnector}
      resetSignal={chatResetSignal}
      restoredSession={restoredSession}
      onSessionChange={sessionId => {
        setActiveSessionId(sessionId);
        reloadSessions();
      }}
      onSessionArchive={() => reloadSessions()}
      onNavigate={kind => navigate([{ kind }])}
      onOpenSettings={(section, connector) => {
        setSettingsConnector(connector);
        if (section === 'connectors' || section === 'plugins' || section === 'agents' || section === 'execution' || section === 'service' || section === 'profile' || section === 'appearance' || section === 'notifications') {
          setSettingsInitialPage(section);
        }
        dialog.current?.showModal();
      }}
    />;
  } else if (page.kind === 'connectors') {
    content = <SettingsPanel {...connectorProps} initialPage="connectors" marketTitleRef={titleRef} close={() => navigate([{ kind: 'chat' }])}
      onManageConnectors={() => {
        setSettingsInitialPage('connectors');
        dialog.current?.showModal();
      }} />;
  } else if (page.kind === 'workflow') {
    content = <Workflow snapshot={snapshot} titleRef={titleRef} />;
  } else if (page.kind === 'tasks' || page.kind === 'review') {
    const inReview = page.kind === 'review';
    const query = inReview ? reviewQuery : taskQuery;
    const setQuery = inReview ? setReviewQuery : setTaskQuery;
    const term = query.trim().toLocaleLowerCase();
    const matches = (item: Task, key: Filter) => {
      switch (key) {
        case 'active': return !isParent(item) && executing.has(item.state);
        case 'review': return needsReview(item);
        case 'standalone': return !item.parentId && !isParent(item);
        default: return true;
      }
    };
    const grouped = !inReview && filter === 'all';
    const containsTerm = (item: Task) =>
      [item.title, item.id, issueLabel(item), item.projectId, projects.get(item.projectId)?.platform ?? '', String(item.issueNumber)]
        .some(field => field.toLocaleLowerCase().includes(term));
    const items = (inReview ? review : [...tasks.values()].filter(item => matches(item, filter))).filter(item => {
      const parent = grouped && item.parentId ? tasks.get(item.parentId) : undefined;
      return !term || containsTerm(item) || Boolean(parent && containsTerm(parent));
    });
    const filtering = Boolean(term) || (!inReview && filter !== 'all');
    const total = inReview ? review.length : tasks.size;
    const activeFilterLabel = filters.find(([key]) => key === filter)?.[1] ?? '';
    const groupCount = [...tasks.values()].filter(item => isParent(item)).length;
    const standaloneCount = [...tasks.values()].filter(item => !item.parentId && !isParent(item)).length;
    const summary = <p className="afk-subtle afk-result-summary afk-visually-hidden" role="status" aria-live="polite">
      {inReview ? <>待评审 <strong>{items.length}</strong> 项{term && <> · 搜索“{query.trim()}”</>}</>
        : filtering ? <>筛选结果 <strong>{items.length}</strong> 项{items.length !== total && <> / 共 {total} 项</>}{filter !== 'all' && <> · {activeFilterLabel}</>}{term && <> · 搜索“{query.trim()}”</>}</>
          : <>共 <strong>{tasks.size}</strong> 项 Backlog{groupCount > 0 && <> · 关联 {groupCount} 组</>}{standaloneCount > 0 && <> · 独立 {standaloneCount} 项</>}</>}
      {snapshot.warning && <> · {snapshot.warning}</>}
    </p>;
    content = <>
      <div className="afk-toolbar afk-task-toolbar">
        {!inReview && <div className="afk-filter afk-filter-chips" role="tablist" aria-label="任务筛选">
          {filters.map(([key, label]) => {
            const count = [...tasks.values()].filter(item => matches(item, key)).length;
            return <button key={key} type="button" role="tab" aria-selected={filter === key} aria-label={`任务筛选：${label} (${count})`} className={filter === key ? 'afk-filter-chip is-active' : 'afk-filter-chip'} onClick={() => setFilter(key)}>{label}</button>;
          })}
        </div>}
        <SearchBox value={query} onChange={setQuery} label="搜索任务、仓库或 Issue" />
      </div>
      {summary}
      {items.length > 0 ? taskRows(items, grouped, filtering)
        : emptyTasks(filtering, () => { setQuery(''); if (!inReview) setFilter('all'); })}
    </>;
  } else if (page.kind === 'projects') {
    const repositories = snapshot.projects.filter(isRepositoryProject);
    const platforms = [...new Set(repositories.map(item => item.platform))].sort();
    const term = repoQuery.trim().toLocaleLowerCase();
    const items = repositories
      .map(item => ({
        project: item,
        count: item.taskCount ?? [...tasks.values()].filter(t => t.projectId === item.id).length,
      }))
      .filter(({ project: item }) => (!platform || item.platform === platform)
        && `${item.name} ${item.path ?? ''} ${item.host ?? ''} ${item.platform}`.toLocaleLowerCase().includes(term))
      .sort((a, b) => (b.count - a.count) || a.project.name.localeCompare(b.project.name));
    content = <>
      <div className="afk-toolbar">
        {platforms.length > 1 && <div className="afk-filter"><SearchSelect label="仓库平台" value={platform} onChange={setPlatform}
          options={[{ value: '', label: '全部平台' }, ...platforms.map(value => ({ value, label: value }))]} />
        </div>}
        <SearchBox label="搜索仓库" value={repoQuery} onChange={setRepoQuery} />
      </div>
      {items.length > 0 ? <ul className="afk-list afk-card afk-repo-list">{items.map(({ project: item, count }) => {
        const owner = repoOwnerPrefix(item);
        const issueCount = item.issueCount ?? count;
        const pullCount = item.pullCount ?? 0;
        const branchLabel = typeof item.branchCount === 'number'
          ? `${item.branchCount}`
          : item.activeBranchCount
            ? `${item.activeBranchCount} 活跃分支`
            : item.defaultBranch;
        const updated = formatRelativeTime(item.updatedAt);
        return <li className="afk-record-row" key={item.id}>
          <button className="afk-record-link afk-repo-link" onClick={() => navigate([...trail, { kind: 'project', id: item.id }])}>
            <RepoGlyph kind={repoIconKind(item.platform)} size={16} />
            <div className="afk-repo-main">
              <div className="afk-repo-title-row">
                <span className="afk-repo-title">
                  {owner && <span className="afk-repo-owner">{owner}/</span>}
                  <strong>{item.name}</strong>
                </span>
                {item.visibility && <span className="afk-repo-visibility">{visibilityLabel(item.visibility)}</span>}
                {item.host && item.namespace && <span className="afk-repo-host-tag">{item.host}</span>}
              </div>
              {item.description && <p className="afk-repo-desc">{item.description}</p>}
              <RepoMetaBar project={item} issueCount={issueCount} pullCount={pullCount} branchLabel={branchLabel} updated={updated} />
            </div>
            <ChevronRight size={15} className="afk-repo-chevron" aria-hidden="true" />
          </button>
        </li>;
      })}</ul> : <Empty title={term || platform ? '没有匹配的仓库' : '暂无仓库'}>
        {(term || platform) && <button className="afk-button" onClick={() => { setRepoQuery(''); setPlatform(''); }}>清除筛选</button>}
      </Empty>}
    </>;
  } else if (page.kind === 'project') {
    const items = project ? [...tasks.values()].filter(task => task.projectId === project.id) : [];
    const parents = [...new Set(items.flatMap(task => task.parentId ? [task.parentId] : []))].flatMap(id => {
      const parent = tasks.get(id); return parent && parent.projectId !== project?.id ? [parent] : [];
    });
    const d = activeRepoDetails;
    const owner = project ? repoOwnerPrefix(project) : undefined;
    const fullLabel = project ? `${owner ? `${owner}/` : ''}${project.name}` : '';
    const commit = d?.latestCommit;
    const tag = d?.latestTag;
    const weeks = d?.weeklyCommits;
    const totalYearCommits = weeks?.reduce((sum, n) => sum + n, 0) ?? 0;
    const languages = d?.languages ?? [];
    const pulls: RepoPull[] = d?.recentPulls ?? items.filter(isMergeRequest).slice(0, 5).map(item => ({
      number: item.issueNumber,
      title: item.title,
      state: isDoneState(item.state) ? 'merged' : 'open',
      url: issueHref(item),
    }));
    content = !project ? <Empty title="仓库不可用" /> : <>
      <div className="afk-repo-tabs" role="tablist" aria-label="仓库视图">
        <button type="button" role="tab" aria-selected={repoTab === 'overview'} className={`afk-repo-tab${repoTab === 'overview' ? ' is-active' : ''}`} onClick={() => setRepoTab('overview')}>
          概览
        </button>
        <button type="button" role="tab" aria-selected={repoTab === 'tasks'} className={`afk-repo-tab${repoTab === 'tasks' ? ' is-active' : ''}`} onClick={() => setRepoTab('tasks')}>
          关联任务 <span className="afk-repo-tab-count">{items.length}</span>
        </button>
      </div>
      {repoTab === 'overview' ? <div className="afk-repo-overview">
        {(commit || tag) && <section className="afk-repo-panel afk-repo-commit-bar">
          {commit ? <div className="afk-repo-commit-main">
            <GitCommitHorizontal size={15} className="afk-repo-commit-icon" aria-hidden="true" />
            <div className="afk-repo-commit-text">
              <strong title={commit.message}>{commit.message}</strong>
              <small>
                <span>{commit.author}</span>
                {commit.date && <><span>·</span><span>{formatRelativeTime(commit.date) ?? commit.date}</span></>}
              </small>
            </div>
            {commit.url ? <a className="afk-repo-sha" href={commit.url} target="_blank" rel="noreferrer">{commit.sha}</a> : <code className="afk-repo-sha">{commit.sha}</code>}
          </div> : <span className="afk-subtle">暂无提交记录</span>}
          {tag && (tag.url ? <a className="afk-repo-tag" href={tag.url} target="_blank" rel="noreferrer"><Tag size={13} aria-hidden="true" />{tag.name}</a> : <span className="afk-repo-tag"><Tag size={13} aria-hidden="true" />{tag.name}</span>)}
        </section>}
        {(weeks?.length || languages.length) ? <div className="afk-repo-grid">
          {weeks && weeks.length > 0 && <section className="afk-repo-panel">
            <div className="afk-repo-panel-head">
              <h2>提交活跃度</h2>
              <small>近一年 {totalYearCommits} 次提交</small>
            </div>
            <CommitSparkline weeks={weeks} label={`${fullLabel} 过去一年提交活跃度`} />
          </section>}
          {languages.length > 0 && <section className="afk-repo-panel">
            <div className="afk-repo-panel-head">
              <h2>语言栈</h2>
              <small>{languages.length} 种语言</small>
            </div>
            <LanguageBar languages={languages} />
          </section>}
        </div> : null}
        <section className="afk-repo-panel">
          <div className="afk-repo-panel-head">
            <h2>{repoIconKind(project.platform) === 'gitlab' ? '最近 Merge Requests' : '最近 Pull Requests'}</h2>
            {pulls.length > 0 && <small>{pulls.length} 条记录</small>}
          </div>
          {pulls.length > 0 ? <ul className="afk-repo-pulls">
            {pulls.map(pr => <li key={pr.number} className="afk-repo-pull-row">
              <GitPullRequest size={14} className="afk-repo-pull-icon" data-state={pr.state} aria-hidden="true" />
              {pr.url ? <a className="afk-repo-pull-title" href={pr.url} target="_blank" rel="noreferrer">{pr.title}</a> : <span className="afk-repo-pull-title">{pr.title}</span>}
              <span className="afk-repo-pull-meta">#{pr.number}{pr.author ? ` · ${pr.author}` : ''}{pr.updatedAt ? ` · ${formatRelativeTime(pr.updatedAt) ?? ''}` : ''}</span>
            </li>)}
          </ul> : <p className="afk-repo-panel-empty">暂无最近 PR / MR 记录</p>}
        </section>
        {d?.readme ? <section className="afk-repo-panel afk-repo-readme">
          <div className="afk-repo-panel-head">
            <h2>README</h2>
          </div>
          <div className="afk-repo-readme-body">
            <MarkdownContent
              source={d.readme}
              resolveUrl={(url, kind) => {
                const cleanPath = url.replace(/^\.\//, '').replace(/^\/+/, '');
                const branch = d.defaultBranch ?? project.defaultBranch ?? 'main';
                if (kind === 'image') {
                  if (d.source === 'local' || d.source === 'hybrid' || d.source === 'gitlab') {
                    return `/api/repository/asset?id=${encodeURIComponent(project.id)}&path=${encodeURIComponent(cleanPath)}`;
                  }
                  if (project.platform.toLowerCase() === 'github' && project.path) {
                    return `https://raw.githubusercontent.com/${project.path}/${encodeURIComponent(branch)}/${cleanPath}`;
                  }
                }
                if (project.webUrl) {
                  const segment = project.platform.toLowerCase() === 'gitlab' ? `/-/blob/${encodeURIComponent(branch)}` : `/blob/${encodeURIComponent(branch)}`;
                  return `${project.webUrl}${segment}/${cleanPath}`;
                }
                return url;
              }}
            />
          </div>
        </section> : repoLoading ? <section className="afk-repo-panel"><PanelSkeleton lines={5} label="正在读取仓库内容…" /></section> : !commit && !languages.length && !weeks?.length ? <section className="afk-repo-panel">
          <p className="afk-repo-panel-empty">暂未获取到该仓库的远端或本地 Git 内容（可检查 Token 配置或本地克隆）。</p>
        </section> : null}
      </div> : <>
        {parents.length > 0 && <section className="afk-section"><h2>关联父任务</h2><div className="afk-related">
          {parents.map(parent => <button className="afk-button" key={parent.id} onClick={() => openTask(parent.id)}>{issueLabel(parent)} · {parent.title}<ArrowUpRight size={14} /></button>)}
        </div></section>}
        <section className="afk-section">
          <div className="afk-repo-section-head">
            <h2>关联任务</h2>
            {items.length > 0 && <span className="afk-repo-count">{items.length} 项</span>}
          </div>
          {items.length > 0 ? taskRows(items, false, false) : <div className="afk-empty afk-repo-empty">
            <Inbox size={20} aria-hidden="true" />
            <p className="afk-repo-empty-title">暂无关联任务</p>
            <p className="afk-repo-empty-hint">同步到此仓库的任务会显示在这里</p>
          </div>}
        </section>
      </>}
    </>;
  } else if (page.kind === 'runs') {
    const statusCounts = new Map<string, number>();
    for (const run of allRuns) statusCounts.set(run.status, (statusCounts.get(run.status) ?? 0) + 1);
    const statuses = [...statusCounts.keys()].sort();
    const needle = runQuery.trim().toLowerCase();
    const items = allRuns.filter(run => {
      if (runFilter && run.status !== runFilter) return false;
      if (!needle) return true;
      const item = tasks.get(run.taskId);
      return [item?.title, run.taskId, run.branch, run.agent, run.id, statusLabel(run.status)]
        .some(value => value?.toLowerCase().includes(needle));
    });
    const hasRunFilter = Boolean(runFilter || needle);
    content = <>
      <div className="afk-toolbar afk-task-toolbar afk-run-toolbar">
        <div className="afk-filter afk-filter-chips" role="group" aria-label="按运行结果筛选">
          <button type="button" className={`afk-filter-chip${runFilter === '' ? ' is-active' : ''}`} aria-pressed={runFilter === ''} onClick={() => setRunFilter('')}>
            全部 <span className="afk-chip-count">{allRuns.length}</span>
          </button>
          {statuses.map(value => {
            const active = runFilter === value;
            return <button key={value} type="button" className={`afk-filter-chip${active ? ' is-active' : ''}`} aria-pressed={active} onClick={() => setRunFilter(active ? '' : value)}>
              {statusLabel(value)} <span className="afk-chip-count">{statusCounts.get(value) ?? 0}</span>
            </button>;
          })}
        </div>
        <SearchBox value={runQuery} onChange={setRunQuery} label="搜索运行记录" placeholder="搜索任务、分支或 ID…" />
      </div>
      {items.length > 0 ? runRows(items, hasRunFilter) : <Empty title={hasRunFilter ? '没有匹配的运行记录' : '暂无运行记录'}>{hasRunFilter && <button className="afk-button" onClick={() => { setRunFilter(''); setRunQuery(''); }}>清除筛选</button>}</Empty>}
    </>;
  } else if (!task) {
    content = <Empty title="任务不可用" />;
  } else if (tab === 'graph') {
    content = <Graph task={task} tasks={tasks} childrenByParent={children} label={issueLabel} status={state => <Status state={state} />}
      openTask={id => openTask(id, 'graph')} activeRun={activeRun} openWorkspace={(id, runId) => openTask(id, 'workspace', runId)} />;
  } else if (tab !== 'overview') {
    content = selectedRun ? <RunPanel key={JSON.stringify([task.id, selectedRun.id, tab])} task={task} run={selectedRun} runNumber={attempt.get(selectedRun)} initialTab={tab} />
      : <Empty title={requestedRunId !== undefined ? '所选运行不可用' : '该任务暂无运行记录'} />;
  } else {
    const directChildren = children.get(task.id) ?? [];
    content = <>
      <TaskDescription details={taskDetails.details} failed={taskDetails.failed} />
      {directChildren.length > 0 && <section className="afk-section"><h2>子任务 <small>{directChildren.filter(child => isDoneState(child.state)).length}/{directChildren.length} 已完成</small></h2>{taskRows(directChildren, false, false)}</section>}
    </>;
  }

  const navItems = [['chat', '新建任务'], ['tasks', '任务列表'], ['review', '待评审'], ['runs', '运行记录'], ['projects', '仓库列表'], ['workflow', '工作流'], ['connectors', '连接器']] as const;
  const chatHome = page.kind === 'chat';
  const primaryNav = navItems.slice(0, 4);
  const managementNav = navItems.slice(4);
  const taskContextItems = (() => {
    if (!task) return [] as { item: Task; depth: number }[];
    const root = task.parentId ? tasks.get(task.parentId) : task;
    const term = taskQuery.trim().toLocaleLowerCase();
    const matches = (item: Task) => !term || `${item.title} ${issueLabel(item)} ${item.projectId}`.toLocaleLowerCase().includes(term);
    let source: Task[];
    if (root && isParent(root)) {
      source = [root, ...(children.get(root.id) ?? [])];
    } else if (term) {
      source = [...tasks.values()].filter(matches).slice(0, 20);
    } else if (section === 'runs') {
      const recentRunTasks: Task[] = [];
      const seenRun = new Set<string>();
      for (const item of allRuns.map(run => tasks.get(run.taskId)).filter((t): t is Task => Boolean(t))) {
        if (seenRun.has(item.id)) continue;
        seenRun.add(item.id);
        recentRunTasks.push(item);
        if (recentRunTasks.length >= 12) break;
      }
      if (!seenRun.has(task.id)) recentRunTasks.push(task);
      source = recentRunTasks;
    } else {
      const standalones = [...tasks.values()].filter(item => !item.parentId && !isParent(item));
      const slice = standalones.slice(0, 8);
      source = slice.some(item => item.id === task.id) ? slice : [...slice, task];
    }
    const seen = new Set<string>();
    return source.filter(item => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return matches(item);
    }).map(item => ({ item, depth: item.id === root?.id ? 0 : root && isParent(root) ? 1 : 0 }));
  })();
  const railCollapsed = railOverride ? railOverride === 'collapsed' : Boolean(task);
  const inTaskDetail = Boolean(task);
  useEffect(() => { setRailOverride(undefined); }, [inTaskDetail]);
  useEffect(() => { if (!railCollapsed) setRailTip(undefined); }, [railCollapsed]);
  const railTipHandlers = (label: string) => ({
    onPointerEnter: (event: React.PointerEvent<HTMLElement>) => {
      if (!railCollapsed) return;
      const rect = event.currentTarget.getBoundingClientRect();
      setRailTip({ label, top: rect.top + rect.height / 2, left: rect.right + 10 });
    },
    onFocus: (event: React.FocusEvent<HTMLElement>) => {
      if (!railCollapsed) return;
      const rect = event.currentTarget.getBoundingClientRect();
      setRailTip({ label, top: rect.top + rect.height / 2, left: rect.right + 10 });
    },
    onPointerLeave: () => setRailTip(undefined),
    onBlur: () => setRailTip(undefined),
  });
  const renderNavItem = ([kind, label]: typeof navItems[number]) => {
    const count = kind === 'review' ? review.length : 0;
    return <button key={kind} title={railCollapsed ? undefined : label} aria-label={label} aria-current={section === kind ? 'page' : undefined} {...railTipHandlers(count > 0 ? `${label} (${count})` : label)} onClick={() => {
    setRailTip(undefined);
    if (kind === 'chat') {
      setActiveSessionId(undefined);
      setRestoredSession(undefined);
      setChatResetSignal(value => value + 1);
      if (section !== 'chat' || page.kind !== 'chat') navigate([{ kind: 'chat' }]);
    }
    else if (kind === 'review' && review.length === 1 && (section !== 'review' || task?.id !== review[0].id)) openTask(review[0].id, 'review', undefined, [{ kind }]);
    else navigate([{ kind }]);
  }}>{kind === 'chat' ? <SquarePen size={16} aria-hidden="true" /> : <ConsoleIcon name={kind} size={16} />}<span className="afk-rail-label">{label}</span>{count > 0 && <small className="afk-rail-label afk-nav-count">{count}</small>}</button>;
  };
  return <div className="afk-console" data-theme={theme} data-rail-collapsed={railCollapsed || undefined}>
    <aside className="afk-rail" onScroll={() => { setRailTip(undefined); setSessionMenu(undefined); }}>
      <div className="afk-brand" aria-label="AFK 控制台"><span className="afk-brand-mark" aria-hidden="true"><svg viewBox="0 0 32 32"><path d="M1 26 13.2 4.8Q16 0 18.8 4.8l2.1 3.7L10.8 26Z"/><path d="m14.6 26 8.2-14.2L31 26h-8.1l-2.1-3.6-2.1 3.6Z" opacity=".65"/></svg></span><div className="afk-rail-label"><strong>AFK</strong></div><button className="afk-rail-search-trigger" type="button" aria-label={`搜索 ${searchShortcutLabel}`} aria-haspopup="dialog" aria-expanded={searchOpen} onClick={() => setSearchOpen(true)}><Search size={16} aria-hidden="true" /><span className="afk-shortcut-tip" role="tooltip">搜索 <kbd>{searchShortcutLabel}</kbd></span></button><button className="afk-rail-toggle" type="button" title={railCollapsed ? undefined : '收起侧栏'} aria-label={railCollapsed ? '展开侧栏' : '收起侧栏'} aria-pressed={railCollapsed} {...railTipHandlers(railCollapsed ? '展开侧栏' : '收起侧栏')} onClick={() => { setRailTip(undefined); setRailOverride(railCollapsed ? 'expanded' : 'collapsed'); }}>{railCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}</button></div>
      <nav className="afk-nav" aria-label="主导航">{primaryNav.map(renderNavItem)}<span className="afk-nav-label afk-rail-label">管理</span>{managementNav.map(renderNavItem)}</nav>
      <div className="afk-rail-scroll" onScroll={() => setSessionMenu(undefined)}>
        {(recentSessions.length > 0 || showArchivedSessions) && <nav className="afk-recent afk-recent-sessions" aria-label="历史对话" data-collapsed={sessionsCollapsed || undefined}>
          <div className="afk-recent-head" data-pinned={showArchivedSessions || undefined}>
            <button
              type="button"
              className="afk-recent-toggle"
              aria-expanded={!sessionsCollapsed}
              aria-controls="afk-rail-sessions-list"
              onClick={toggleSessionsCollapsed}
            >
              <span>历史对话</span>
              {sessionsCollapsed && recentSessions.length > 0 && <small className="afk-recent-group-count">{recentSessions.length}</small>}
              <ChevronDown className="afk-collapse-chevron" size={13} aria-hidden="true" />
            </button>
            <div className="afk-recent-head-actions">
              <button
                type="button"
                className="afk-recent-head-btn"
                aria-label={showArchivedSessions ? '隐藏已归档' : '显示已归档'}
                title={showArchivedSessions ? '隐藏已归档' : '显示已归档'}
                aria-pressed={showArchivedSessions}
                onClick={() => setShowArchivedSessions(v => !v)}
              ><Archive size={13} aria-hidden="true" /></button>
              <button
                type="button"
                className="afk-recent-head-btn"
                aria-label="新建对话"
                title="新建对话"
                onClick={() => {
                  setActiveSessionId(undefined);
                  setRestoredSession(undefined);
                  setChatResetSignal(value => value + 1);
                  if (section !== 'chat' || page.kind !== 'chat') navigate([{ kind: 'chat' }]);
                }}
              ><SquarePen size={13} aria-hidden="true" /></button>
            </div>
          </div>
          <div className="afk-collapse" data-open={!sessionsCollapsed || undefined} aria-hidden={sessionsCollapsed || undefined} inert={sessionsCollapsed || undefined}>
            <div id="afk-rail-sessions-list" className="afk-recent-body afk-collapse-inner">
              {recentSessions.map(session => {
                const menuOpen = sessionMenu?.session.id === session.id;
                return (
                  <div key={session.id} className="afk-recent-session-row" data-active={activeSessionId === session.id || undefined} data-archived={session.archived || undefined} data-menu-open={menuOpen || undefined}>
                    <button
                      type="button"
                      className="afk-recent-session-main"
                      title={session.title}
                      aria-current={activeSessionId === session.id ? 'page' : undefined}
                      onClick={() => void openChatSession(session)}
                    >
                      <span>{session.title}</span>
                      {session.linkedTaskIds.length > 0 && <small className="afk-recent-linked-count" title={`关联 ${session.linkedTaskIds.length} 个任务`}>{session.linkedTaskIds.length}</small>}
                    </button>
                    <button
                      type="button"
                      className="afk-recent-more-btn"
                      aria-label="更多操作"
                      title="更多操作"
                      aria-haspopup="menu"
                      aria-expanded={menuOpen}
                      onClick={event => {
                        event.stopPropagation();
                        if (menuOpen) {
                          setSessionMenu(undefined);
                          return;
                        }
                        const rect = event.currentTarget.getBoundingClientRect();
                        const menuHeight = 112;
                        const top = rect.bottom + 4 + menuHeight > window.innerHeight
                          ? Math.max(8, rect.top - menuHeight - 4)
                          : rect.bottom + 4;
                        const left = Math.max(8, Math.min(rect.right - 136, window.innerWidth - 144));
                        setSessionMenu({ session, top, left });
                      }}
                    ><MoreHorizontal size={14} aria-hidden="true" /></button>
                  </div>
                );
              })}
              {recentSessions.length === 0 && <p className="afk-recent-empty">无匹配对话</p>}
            </div>
          </div>
        </nav>}
        {(() => {
          const visibleRecentTasks = recent.map(id => tasks.get(id)).filter((item): item is Task => Boolean(item));
          if (visibleRecentTasks.length === 0) return null;
          return (
            <nav className="afk-recent afk-recent-tasks" aria-label="最近任务" data-collapsed={recentTasksCollapsed || undefined}>
              <div className="afk-recent-head">
                <button
                  type="button"
                  className="afk-recent-toggle"
                  aria-expanded={!recentTasksCollapsed}
                  aria-controls="afk-rail-recent-tasks-list"
                  onClick={toggleRecentTasksCollapsed}
                >
                  <span>最近任务</span>
                  {recentTasksCollapsed && <small className="afk-recent-group-count">{visibleRecentTasks.length}</small>}
                  <ChevronDown className="afk-collapse-chevron" size={13} aria-hidden="true" />
                </button>
              </div>
              <div className="afk-collapse" data-open={!recentTasksCollapsed || undefined} aria-hidden={recentTasksCollapsed || undefined} inert={recentTasksCollapsed || undefined}>
                <div id="afk-rail-recent-tasks-list" className="afk-recent-body afk-collapse-inner">
                  {visibleRecentTasks.map(item => (
                    <button key={item.id} title={item.title} aria-current={task?.id === item.id ? 'page' : undefined} onClick={() => openTask(item.id, undefined, undefined, [{ kind: 'tasks' }])}>
                      <span>{item.title}</span>
                    </button>
                  ))}
                </div>
              </div>
            </nav>
          );
        })()}
      </div>
      <div className="afk-rail-footer">
        <button className="afk-settings-trigger" ref={settingsButton} title={railCollapsed ? undefined : '设置'} aria-label="设置" {...railTipHandlers('设置')} onClick={() => { setRailTip(undefined); dialog.current?.showModal(); }}><Settings size={16} aria-hidden="true" /><span className="afk-rail-label">设置</span><span className="afk-avatar afk-rail-label">SS</span></button>
      </div>
    </aside>
    {railCollapsed && railTip && <div className="afk-rail-tooltip" role="tooltip" style={{ top: railTip.top, left: railTip.left }}>{railTip.label}</div>}
    <GlobalSearchModal
      open={searchOpen}
      onClose={() => setSearchOpen(false)}
      sessions={recentSessions}
      tasks={[...tasks.values()]}
      projects={projects}
      onSelectSession={session => { void openChatSession(session); }}
      onSelectTask={selected => openTask(selected.id, undefined, undefined, [{ kind: 'tasks' }])}
    />
    {sessionMenu && (
      <div
        ref={sessionMenuRef}
        className="afk-recent-session-menu"
        role="menu"
        aria-label="对话操作"
        style={{ top: sessionMenu.top, left: sessionMenu.left }}
      >
        <button type="button" role="menuitem" onClick={() => {
          const target = sessionMenu.session;
          setSessionMenu(undefined);
          void renameChatSession(target);
        }}><Pencil size={13} aria-hidden="true" /><span>重命名</span></button>
        <button type="button" role="menuitem" onClick={() => {
          const target = sessionMenu.session;
          setSessionMenu(undefined);
          void toggleArchiveChatSession(target);
        }}><Archive size={13} aria-hidden="true" /><span>{sessionMenu.session.archived ? '取消归档' : '归档'}</span></button>
        <button type="button" role="menuitem" className="afk-recent-session-menu-del" onClick={() => {
          const target = sessionMenu.session;
          setSessionMenu(undefined);
          void removeChatSession(target);
        }}><Trash2 size={13} aria-hidden="true" /><span>删除对话</span></button>
      </div>
    )}
    <main className={chatHome ? 'afk-desk afk-chat-desk' : 'afk-desk'} data-page={page.kind}>
      {page.kind === 'project' ? (() => {
        const count = project ? (project.taskCount ?? [...tasks.values()].filter(item => item.projectId === project.id).length) : 0;
        return <header className="afk-header afk-repo-header">
          <div className="afk-repo-breadcrumb">
            <button className="afk-text-button afk-repo-back" onClick={() => navigate([{ kind: 'projects' }])}><ArrowLeft size={17} /><span>仓库列表</span></button>
            {project && <><span className="afk-repo-breadcrumb-sep" aria-hidden="true">/</span><span className="afk-repo-breadcrumb-current">{project.name}</span></>}
          </div>
          {project && (() => {
            const d = activeRepoDetails;
            const enriched: Project = d ? {
              ...project,
              defaultBranch: d.defaultBranch ?? project.defaultBranch,
              branchCount: d.branchCount ?? project.branchCount,
              description: d.description ?? project.description,
              visibility: d.visibility ?? project.visibility,
              license: d.license ?? project.license,
              stars: d.stars ?? project.stars,
              forks: d.forks ?? project.forks,
              language: d.languages?.[0]?.name ?? project.language,
              updatedAt: d.updatedAt ?? project.updatedAt,
            } : project;
            const issueCount = project.issueCount ?? count;
            const pullCount = project.pullCount ?? 0;
            const branchLabel = typeof enriched.branchCount === 'number'
              ? `${enriched.branchCount} 分支`
              : enriched.activeBranchCount
                ? `${enriched.activeBranchCount} 活跃分支`
                : enriched.defaultBranch;
            const updated = formatRelativeTime(enriched.updatedAt);
            return <div className="afk-repo-head-card">
              <RepoGlyph kind={repoIconKind(project.platform)} size={19} large />
              <div className="afk-repo-head-meta">
                <div className="afk-repo-title-row">
                  <h1 tabIndex={-1} ref={titleRef} title={title}>{title}</h1>
                  {enriched.visibility && <span className="afk-repo-visibility">{visibilityLabel(enriched.visibility)}</span>}
                </div>
                {enriched.description && <p className="afk-repo-desc">{enriched.description}</p>}
                <p className="afk-repo-head-path">
                  <span>{repoDetailPath(project)}</span>
                  {project.webUrl && <a href={project.webUrl} target="_blank" rel="noreferrer" aria-label="在远端打开仓库"><ArrowUpRight size={13} aria-hidden="true" /></a>}
                </p>
                <RepoMetaBar project={enriched} issueCount={issueCount} pullCount={pullCount} branchLabel={branchLabel} updated={updated} />
              </div>
              {d?.weeklyCommits?.length ? <div className="afk-repo-head-spark">
                <CommitSparkline weeks={d.weeklyCommits} label={`${repoOwnerPrefix(project) ? `${repoOwnerPrefix(project)}/` : ''}${project.name} 过去一年提交活跃度`} />
              </div> : null}
            </div>;
          })()}
        </header>;
      })() : !chatHome && !task && page.kind !== 'workflow' && page.kind !== 'connectors' && <h1 className="afk-visually-hidden" tabIndex={-1} ref={titleRef}>{title}</h1>}
      <div className="afk-body" data-page={page.kind} ref={body}>
        {task ? <div className="afk-task-detail-shell">
          <aside className="afk-task-context" aria-label="任务上下文">
            <div className="afk-task-context-heading">
              {(() => {
                const parentEntry = trail.length > 1 ? trail[trail.length - 2] : undefined;
                if (parentEntry?.kind === 'project') {
                  const parentProject = projects.get(parentEntry.id);
                  return <button className="afk-text-button" onClick={() => navigate(trail.slice(0, -1))}>
                    <ArrowLeft size={15} />{parentProject?.name ?? '仓库详情'}
                  </button>;
                }
                return <button className="afk-text-button" onClick={() => navigate([{ kind: section === 'runs' || section === 'review' ? section : 'tasks' }])}>
                  <ArrowLeft size={15} />{section === 'runs' ? '运行记录' : section === 'review' ? '待评审' : '任务列表'}
                </button>;
              })()}
              <span>{section === 'runs' ? '按最近运行' : taskContextItems.length > 0 && isParent(taskContextItems[0].item) ? `${taskContextItems.length - 1} 项子任务` : '全部状态'}</span>
            </div>
            <SearchBox value={taskQuery} onChange={setTaskQuery} label={section === 'runs' ? '搜索运行任务' : section === 'review' ? '搜索待评审' : '搜索任务'} />
            <nav className="afk-task-context-list">
              {(() => {
                const renderContextRow = ({ item, depth }: { item: Task; depth: number }) => {
                  const displayState = deriveTaskState(item, children.get(item.id) ?? []);
                  const done = isDoneState(displayState);
                  return <button key={item.id} className="afk-task-context-row" data-depth={depth} data-done={done || undefined} aria-current={item.id === task.id ? 'page' : undefined} title={item.title} onClick={() => openTask(item.id)}>
                    <span className="afk-task-context-title">{depth === 0 && <ConsoleIcon name={isParent(item) ? 'folder' : 'diamond'} size={15} />}<span>{item.title}</span></span>
                    <span className="afk-task-context-meta">
                      <span>{issueLabel(item)}</span>
                      {done ? <Check size={12} className="afk-context-done" aria-label="已完成" /> : <><span>·</span><Status state={displayState} /></>}
                    </span>
                  </button>;
                };
                const rootEntry = taskContextItems[0];
                const term = taskQuery.trim();
                const childEntries = taskContextItems.slice(1);
                const shouldGroupDone = !term && Boolean(rootEntry && isParent(rootEntry.item)) && childEntries.length >= 6;
                if (!shouldGroupDone) {
                  return taskContextItems.map(renderContextRow);
                }
                const activeChildren = childEntries.filter(({ item }) => !isDoneState(deriveTaskState(item, children.get(item.id) ?? [])));
                const doneChildrenEntries = childEntries.filter(({ item }) => isDoneState(deriveTaskState(item, children.get(item.id) ?? [])));
                if (activeChildren.length === 0 || doneChildrenEntries.length === 0) {
                  return taskContextItems.map(renderContextRow);
                }
                const groupKey = rootEntry.item.id;
                const selectedInDone = doneChildrenEntries.some(({ item }) => item.id === task.id);
                const expandedDone = doneContextOpen.get(groupKey) ?? selectedInDone;
                return <>
                  {renderContextRow(rootEntry)}
                  {activeChildren.map(renderContextRow)}
                  <button type="button" className="afk-context-group-toggle" aria-expanded={expandedDone} onClick={() => setDoneContextOpen(old => {
                    const next = new Map(old);
                    next.set(groupKey, !expandedDone);
                    return next;
                  })}>
                    <ChevronDown className="afk-collapse-chevron" size={13} aria-hidden="true" />
                    <span>已完成</span>
                    <span className="afk-context-group-count">{doneChildrenEntries.length}</span>
                  </button>
                  <div className="afk-collapse afk-context-done-collapse" data-open={expandedDone || undefined} aria-hidden={!expandedDone || undefined} inert={!expandedDone || undefined}>
                    <div className="afk-collapse-inner afk-context-done-list">
                      {doneChildrenEntries.map(renderContextRow)}
                    </div>
                  </div>
                </>;
              })()}
              {taskContextItems.length === 0 && <span className="afk-subtle">没有匹配的任务</span>}
            </nav>
          </aside>
          <section className="afk-task-detail-main">
            <div className="afk-task-detail-heading">
              <div>
                <div className="afk-task-detail-meta">
                  {(() => {
                    const taskPlatform = projects.get(task.projectId)?.platform;
                    const platformLabel = taskPlatform === 'gitlab' ? 'GitLab' : taskPlatform === 'github' ? 'GitHub' : (taskPlatform ?? '来源未知');
                    const icon = taskPlatform === 'gitlab' || taskPlatform === 'github'
                      ? <ConsoleIcon name={taskPlatform} size={13} />
                      : <GitBranch size={13} aria-hidden="true" />;
                    const href = issueHref(task);
                    const badgeContent = <>{icon}<span>{issueLabel(task)}</span>{href && <ArrowUpRight size={12} aria-hidden="true" />}</>;
                    return href
                      ? <a className="afk-issue-link afk-task-detail-issue" data-kind={isMergeRequest(task) ? 'merge' : 'issue'} href={href} target="_blank" rel="noreferrer" title={`${platformLabel} · ${task.id}`}>{badgeContent}</a>
                      : <span className="afk-issue-link afk-task-detail-issue" data-kind={isMergeRequest(task) ? 'merge' : 'issue'} title={`${platformLabel} · ${task.id}`}>{badgeContent}</span>;
                  })()}
                  {!isParent(task) && taskDetails.details && <ExecutionModeIcon mode={taskDetails.details.executionMode} eligible={taskDetails.details.eligible} active={!isDoneState(task.state) && task.state !== 'merge_ready'} />}
                  {parentTask && <button type="button" className="afk-text-button afk-task-parent-link" title={`父任务：${parentTask.title}`} onClick={() => openTask(parentTask.id)}><ArrowUpRight size={13} aria-hidden="true" /><span>{issueLabel(parentTask)}</span></button>}
                  {linkedSessions.map(session => (
                    <button
                      key={session.id}
                      type="button"
                      className="afk-text-button afk-task-source-session"
                      title={`来源对话：${session.title}`}
                      onClick={() => void openChatSession(session)}
                    >
                      <MessageSquareText size={13} aria-hidden="true" />
                      <span>{session.title}</span>
                    </button>
                  ))}
                </div>
                <h1 tabIndex={-1} ref={titleRef}>{task.title}</h1>
              </div>
              <div className="afk-task-detail-heading-actions">
                <Status state={task.state} />
                {!isParent(task) && !isDoneState(task.state) && taskDetails.details?.eligible !== false && (
                  executeResult && executeResult.workItemId === task.id ? (
                    <span className="afk-subtle" role="status">
                      已启动{executeResult.template ? ` · ${executeResult.template}` : ''} ({executeResult.executionId})
                    </span>
                  ) : executeConfirmTaskId === task.id ? (
                    <div className="afk-task-execute-confirm" role="group" aria-label={`确认执行 ${task.title}`}>
                      <select
                        aria-label="选择执行工作流"
                        className="afk-task-execute-template"
                        value={executeTemplate}
                        disabled={executingTaskId === task.id}
                        onChange={event => setExecuteTemplate(event.target.value)}
                      >
                        <option value="">默认工作流</option>
                        {workflowOptions.map(option => (
                          <option key={option.name} value={option.name}>{option.name}</option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="afk-button afk-button-primary"
                        disabled={executingTaskId === task.id}
                        onClick={() => {
                          setExecutingTaskId(task.id);
                          setExecuteError(undefined);
                          void executeWorkItemApi(task.id, executeTemplate || undefined)
                            .then(res => { setExecuteResult(res); setExecuteConfirmTaskId(undefined); })
                            .catch(err => setExecuteError(err instanceof Error ? err.message : '启动后台执行失败。'))
                            .finally(() => setExecutingTaskId(undefined));
                        }}
                      >
                        {executingTaskId === task.id ? '启动中…' : '确认执行'}
                      </button>
                      <button
                        type="button"
                        className="afk-button"
                        disabled={executingTaskId === task.id}
                        onClick={() => setExecuteConfirmTaskId(undefined)}
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="afk-button"
                      onClick={() => {
                        setExecuteConfirmTaskId(task.id);
                        setExecuteTemplate('');
                        void query<{ workflows: Array<{ name: string; source: string; template?: { scope?: 'task' | 'stage' } }> }>('workflows')
                          .then(payload => setWorkflowOptions((payload.workflows ?? []).filter(item => item.template?.scope !== 'stage')))
                          .catch(() => setWorkflowOptions([]));
                      }}
                    >
                      <Play size={14} aria-hidden="true" />
                      <span>执行</span>
                    </button>
                  )
                )}
                {executeError && <span className="afk-subtle" role="alert">{executeError}</span>}
              </div>
            </div>
            <div className="afk-task-detail-controls"><nav className="afk-tabs" aria-label="任务详情">{tabs.map(([key, label]) => <button key={key} aria-current={key === tab ? 'page' : undefined} onClick={() => switchTab(key)}>{renderTabIcon(key)}<span>{key === 'graph' && hasGraph ? `${label} ${graphRelatedCount}` : label}</span></button>)}</nav>{(relatedRuns.length > 0 || (selectedRun && !isParent(task) && tab !== 'workspace')) && <div className="afk-task-detail-tools">{relatedRuns.length > 0 && <div className="afk-run-select"><span>运行</span><SearchSelect label="选择运行" align="end" missingLabel="所选运行不可用" value={requestedRunId ?? selectedRun?.id ?? ''} onChange={runId => switchTab(tab, runId)} options={relatedRuns.map(run => ({ value: run.id, label: `#${attempt.get(run)} · ${statusLabel(run.status)}`, keywords: `${run.status} ${run.startedAt}`, detail: run.branch ? `${run.id} · ${run.branch}` : run.id }))} />{selectedRun && <button type="button" className="afk-icon afk-run-copy" onClick={() => void copySelectedRunId(selectedRun.id)} aria-label={copiedRunId ? '已复制运行 ID' : '复制运行 ID'} title={copiedRunId ? '已复制' : `复制 ${selectedRun.id}`}>{copiedRunId ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}</button>}</div>}{selectedRun && !isParent(task) && tab !== 'workspace' && <button type="button" className="afk-icon afk-split-toggle" aria-pressed={workspaceOpen} aria-label="工作区分屏" title={workspaceOpen ? '收起工作区分屏' : '展开工作区分屏'} onClick={toggleWorkspaceSplit}>{workspaceOpen ? <PanelRightClose size={16} aria-hidden="true" /> : <PanelRightOpen size={16} aria-hidden="true" />}</button>}</div>}</div>
            {selectedRun && !isParent(task) && tab !== 'workspace' && workspaceOpen ? <div
              ref={splitContainer}
              className="afk-task-split"
              data-split="open"
              style={{ '--afk-split-right': `${workspaceRatio}%` } as React.CSSProperties}
            >
              <div className="afk-task-split-main afk-task-detail-content">{content}{task && tab === 'overview' && <PluginSlot slot="task" scope={task.id} />}</div>
              <div
                className="afk-split-handle"
                role="separator"
                aria-orientation="vertical"
                aria-label="调整工作区宽度"
                aria-valuemin={SPLIT_RATIO_MIN}
                aria-valuemax={SPLIT_RATIO_MAX}
                aria-valuenow={workspaceRatio}
                tabIndex={0}
                onPointerDown={startSplitResize}
                onKeyDown={onSplitKeyDown}
              />
              <aside className="afk-task-split-pane" aria-label="工作区侧栏">
                <RunPanel
                  key={JSON.stringify([task.id, selectedRun.id, 'workspace', 'docked'])}
                  task={task}
                  run={selectedRun}
                  runNumber={attempt.get(selectedRun)}
                  initialTab="workspace"
                  docked
                  fullscreen={workspaceFullscreen}
                  onToggleFullscreen={() => setWorkspaceFullscreen(value => !value)}
                  onClose={() => { setWorkspaceOpen(false); setWorkspaceFullscreen(false); writeSplitOpen(false); }}
                />
              </aside>
            </div> : <div className="afk-task-detail-content">{content}{task && tab === 'overview' && <PluginSlot slot="task" scope={task.id} />}</div>}
          </section>
        </div> : <>{content}{project && <PluginSlot slot="repository" scope={project.id} />}</>}
      </div>
    </main>
    <dialog className="afk-dialog" ref={dialog} aria-labelledby="afk-settings-title" onClose={() => { setSettingsConnector(undefined); setSettingsInitialPage('profile'); settingsButton.current?.focus(); }}>
      <SettingsPanel {...connectorProps}
        onBrowseMarket={() => {
          dialog.current?.close();
          navigate([{ kind: 'connectors' }]);
        }}
        initialPage={settingsInitialPage} initialConnector={settingsConnector}
        close={() => dialog.current?.close()}
      />
    </dialog>
  </div>;
}
