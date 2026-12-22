import { useEffect, useRef, useState } from 'react';
import {
  Bot, Check, ChevronLeft, ChevronRight, CircleAlert, CircleCheck, CircleDot, Clock3, Container, Copy, Download, Eye,
  FileText, FolderGit2, GitBranch, HeartPulse, Lock, Maximize2, Minimize2,
  PanelLeftClose, PanelLeftOpen, PanelRightClose, RefreshCw, Terminal, Unplug,
} from 'lucide-react';
import type { ContentTab, Run, RunContent, Task, Workspace, WorkspaceStep } from '../model.js';
import { downloadWorkspaceArtifact, query } from './api.js';
import './run.css';

type Props = {
  task: Task;
  run: Run;
  runNumber?: number;
  initialTab: ContentTab | 'workspace';
  docked?: boolean;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onClose?: () => void;
};

export type WorkspaceCopy = {
  kind: 'live' | 'failed' | 'snapshot';
  windowTitle: string;
  badge: string;
  heading: string;
  description: string;
  action: string;
};

const activeStatuses = new Set(['running', 'starting']);
const failedStatuses = new Set(['failed', 'blocked', 'stale', 'cancelled']);

export function workspaceCopy(status: string, retry: boolean): WorkspaceCopy {
  if (activeStatuses.has(status)) {
    return {
      kind: 'live',
      windowTitle: '终端 · 实时现场',
      badge: '运行中 · 实时',
      heading: '接入实时终端',
      description: '终端输出可能包含敏感信息。仅镜像观看本次运行，断开连接不会停止 Agent。',
      action: retry ? '重新接入' : '只读接入',
    };
  }
  if (failedStatuses.has(status)) {
    const badge = status === 'cancelled'
      ? '已取消 · 只读'
      : status === 'stale'
        ? '心跳异常 · 只读'
        : status === 'blocked'
          ? '已阻塞 · 只读'
          : '异常退出 · 只读';
    return {
      kind: 'failed',
      windowTitle: '终端 · 失败现场',
      badge,
      heading: '查看失败现场',
      description: '本次运行已异常结束，终端输出可能包含环境变量或敏感日志，默认已隐藏。',
      action: retry ? '重新读取' : '查看失败输出',
    };
  }
  return {
    kind: 'snapshot',
    windowTitle: '终端 · 只读快照',
    badge: '已完成 · 只读',
    heading: '输出默认已隐藏',
    description: '本次运行已结束，保留的终端记录可能包含敏感信息，确认后再展开查看。',
    action: retry ? '重新读取' : '查看保留输出',
  };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatStepDuration(durationMs?: number): string | undefined {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return undefined;
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function shortRunId(id: string) {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return id.slice(0, 8);
  if (id.length > 22) return `${id.slice(0, 9)}…${id.slice(-7)}`;
  return id;
}

function formatDuration(startedAt: string, completedAt?: string) {
  if (!completedAt) return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return formatStepDuration(end - start);
}

function timeLabel(value?: string | number) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function downloadText(filename: string, text: string) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

const backdropLines = [
  '$ afk runtime attach --read-only',
  'connecting to recorded workspace session...',
  'workspace: verified owner and run identity',
  'stream: output masked until explicit confirmation',
  '[stdout] ........................................',
  '[stdout] ..............................  [done]',
  '[stdout] ....................................',
  '$ exit 0',
];

export const WORKSPACE_CONSENT_KEY = 'afk.workspace.consent';
let sessionConsent = false;

export function hasWorkspaceConsent(): boolean {
  if (sessionConsent) return true;
  if (typeof window === 'undefined') return false;
  try {
    sessionConsent = window.sessionStorage.getItem(WORKSPACE_CONSENT_KEY) === '1';
  } catch {
    return false;
  }
  return sessionConsent;
}

export function grantWorkspaceConsent(): void {
  sessionConsent = true;
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(WORKSPACE_CONSENT_KEY, '1');
  } catch {
    // Keep the in-memory flag when sessionStorage is unavailable.
  }
}

export function clearWorkspaceConsent(): void {
  sessionConsent = false;
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(WORKSPACE_CONSENT_KEY);
  } catch {
    // Ignore storage removal errors.
  }
}

export interface ReplayState {
  index: number;
  total: number;
  isLive: boolean;
  selectedStep?: WorkspaceStep;
}

export function resolveReplayState(
  steps: WorkspaceStep[] | undefined,
  cursorIndex: number | null,
  active: boolean,
): ReplayState {
  const total = steps?.length ?? 0;
  if (total === 0) return { index: 0, total: 0, isLive: active, selectedStep: undefined };
  const clamped = cursorIndex === null
    ? total - 1
    : Math.max(0, Math.min(total - 1, cursorIndex));
  const isLive = active && cursorIndex === null;
  return { index: clamped, total, isLive, selectedStep: steps?.[clamped] };
}

// The parent keys this panel by task, attempt and tab. Never carry a cursor to a different run;
// read-only workspace viewing consent is remembered once per browser session until explicitly disconnected.
export function RunPanel({
  task,
  run,
  runNumber,
  initialTab: tab,
  docked = false,
  fullscreen = false,
  onToggleFullscreen,
  onClose,
}: Props) {
  const workspace = tab === 'workspace';
  const [connected, setConnected] = useState(!workspace || hasWorkspaceConsent());
  const [view, setView] = useState<Workspace>();
  const [content, setContent] = useState<RunContent>();
  const [error, setError] = useState('');
  const [artifactError, setArtifactError] = useState('');
  const [retry, setRetry] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number>();
  const [copiedId, setCopiedId] = useState(false);
  const [copiedOutput, setCopiedOutput] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [replayIndex, setReplayIndex] = useState<number | null>(null);
  const cursor = useRef(0);
  const active = activeStatuses.has(run.status);
  const params = new URLSearchParams({ taskId: task.id, runId: run.id }).toString();
  const copy = workspaceCopy(run.status, retry > 0);
  const duration = formatDuration(run.startedAt, run.completedAt);

  useEffect(() => {
    if (!connected) return;
    if (workspace && replayIndex !== null) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    async function update() {
      setRefreshing(true);
      try {
        if (tab === 'workspace') {
          const next = await query<Workspace>(`workspace?${params}`, signal);
          if (signal.aborted) return;
          setView(next);
          setError('');
          setUpdatedAt(Date.now());
          if (next.available || active) timer = window.setTimeout(update, next.available ? 2500 : 5000);
        } else {
          const page = await query<RunContent>(`${tab}?${params}&after=${cursor.current}`, signal);
          if (signal.aborted) return;
          cursor.current = page.cursor;
          setContent(previous => previous && tab === 'logs' ? { ...page, lines: previous.lines.concat(page.lines) } : page);
          setError('');
          setUpdatedAt(Date.now());
          if (tab === 'logs' && (page.more || active)) timer = window.setTimeout(update, page.more ? 0 : 3000);
        }
      } catch (e) {
        if (signal.aborted) return;
        setError(e instanceof Error ? e.message : '连接已断开，请检查本地服务后重试。');
        if (workspace && active) timer = window.setTimeout(update, 5000);
      } finally {
        if (!signal.aborted) setRefreshing(false);
      }
    }
    void update();
    return () => { controller.abort(); if (timer !== undefined) window.clearTimeout(timer); };
  }, [connected, retry, params, tab, active, workspace, replayIndex]);

  function reconnect() {
    if (workspace) grantWorkspaceConsent();
    setArtifactError('');
    setError('');
    setView(undefined);
    setReplayIndex(null);
    setRefreshing(true);
    setRetry(n => n + 1);
    setConnected(true);
  }

  function disconnect() {
    clearWorkspaceConsent();
    setConnected(false);
    setView(undefined);
    setReplayIndex(null);
  }

  async function copyRunId() {
    try {
      await navigator.clipboard.writeText(run.id);
      setCopiedId(true);
      window.setTimeout(() => setCopiedId(false), 1600);
    } catch {
      // Clipboard API may be blocked in non-secure contexts.
    }
  }

  async function copyOutput() {
    if (!view?.output) return;
    try {
      await navigator.clipboard.writeText(view.output);
      setCopiedOutput(true);
      window.setTimeout(() => setCopiedOutput(false), 1600);
    } catch {
      // Clipboard API may be blocked in non-secure contexts.
    }
  }

  async function handleDownloadArtifact(name: string) {
    setArtifactError('');
    try {
      await downloadWorkspaceArtifact(task.id, run.id, name);
    } catch (e) {
      setArtifactError(e instanceof Error ? e.message : '产物下载失败。');
    }
  }

  const fields = view && [
    [<Bot size={14} />, 'Agent', view.agent],
    [<Container size={14} />, '运行环境', view.environment],
    [<Terminal size={14} />, '接入目标', view.target],
    [<GitBranch size={14} />, '分支', view.branch],
    [<FolderGit2 size={14} />, '工作目录', view.directory],
    [<HeartPulse size={14} />, '最后心跳', timeLabel(view.lastActivity)],
  ] as const;
  const steps = view?.steps ?? [];
  const artifacts = view?.artifacts ?? [];
  const hasSidebar = steps.length > 0 || artifacts.length > 0;
  const replay = resolveReplayState(steps, replayIndex, active);
  function selectStep(index: number) {
    setReplayIndex(active && index === replay.total - 1 ? null : index);
  }
  const status = !connected ? copy.kind : error ? 'error' : replayIndex !== null ? 'replay' : view?.available ? 'live' : view ? 'unavailable' : 'connecting';
  const statusLabel = !connected
    ? copy.badge
    : error ? '连接异常' : replayIndex !== null ? '历史回放' : view?.available ? '只读接入中' : view ? '只读 · 已保留' : '连接中';
  const runTag = runNumber ? `Run #${runNumber}` : 'Run';
  const safeFilename = `${run.id.replace(/[^A-Za-z0-9_.-]+/g, '_')}.log`;
  const outputSummary = view?.outputMeta
    ? view.outputMeta.truncated
      ? `${formatBytes(view.outputMeta.bytes)} · 超出单页上限`
      : `${formatBytes(view.outputMeta.bytes)} · ${view.outputMeta.lines} 行`
    : undefined;

  if (workspace) {
    return <section className={`afk-run-view afk-workspace-stage${docked ? ' is-docked' : ''}${fullscreen ? ' is-fullscreen' : ''}`} aria-label="工作区面板">
      <div className="afk-workspace-shell" data-sidebar={hasSidebar && sidebarOpen ? 'open' : 'closed'}>
        {hasSidebar && sidebarOpen && <aside className="afk-workspace-rail" aria-label="执行轨迹与产物">
          {steps.length > 0 && <div className="afk-rail-section">
            <div className="afk-rail-section-head">
              <strong>执行轨迹</strong>
              <small>{steps.length} 步</small>
            </div>
            <ol className="afk-step-list">
              {steps.map((step, index) => {
                const stepDuration = formatStepDuration(step.durationMs);
                const Icon = step.status === 'succeeded' ? CircleCheck : step.status === 'failed' ? CircleAlert : CircleDot;
                return <li key={step.id}>
                  <button type="button" className="afk-step-item" data-status={step.status}
                    aria-current={replay.index === index ? 'step' : undefined} onClick={() => selectStep(index)}>
                    <Icon size={14} aria-hidden="true" />
                    <span className="afk-step-label" title={step.id}>{index + 1}. {step.label}</span>
                    {stepDuration && <span className="afk-step-duration afk-code">{stepDuration}</span>}
                  </button>
                </li>;
              })}
            </ol>
          </div>}
          {artifacts.length > 0 && <div className="afk-rail-section">
            <div className="afk-rail-section-head">
              <strong>关联产物</strong>
              <small>{artifacts.length}</small>
            </div>
            <ul className="afk-artifact-list">
              {artifacts.map(artifact => <li key={artifact.name} className="afk-artifact-item">
                <div className="afk-artifact-meta">
                  <FileText size={13} aria-hidden="true" />
                  <span className="afk-code" title={artifact.name}>{artifact.name}</span>
                  <small>{formatBytes(artifact.sizeBytes)}</small>
                </div>
                {artifact.downloadable && <button type="button" className="afk-icon afk-copy-btn" onClick={() => void handleDownloadArtifact(artifact.name)} aria-label={`下载 ${artifact.name}`} title={`下载 ${artifact.name}`}>
                  <Download size={13} aria-hidden="true" />
                </button>}
              </li>)}
            </ul>
            {artifactError && <p className="afk-artifact-error" role="alert">{artifactError}</p>}
          </div>}
        </aside>}

        <div className="afk-workspace-window" data-kind={copy.kind}>
          <header className="afk-workspace-chrome">
            <div className="afk-workspace-chrome-left">
              {hasSidebar && <button type="button" className="afk-icon afk-copy-btn" onClick={() => setSidebarOpen(open => !open)} aria-label={sidebarOpen ? '收起执行轨迹' : '展开执行轨迹'} title={sidebarOpen ? '收起执行轨迹' : '展开执行轨迹'}>
                {sidebarOpen ? <PanelLeftClose size={14} aria-hidden="true" /> : <PanelLeftOpen size={14} aria-hidden="true" />}
              </button>}
              <span className="afk-workspace-dots" aria-hidden="true"><i /><i /><i /></span>
              <span className="afk-workspace-title"><Terminal size={13} aria-hidden="true" />{copy.windowTitle}</span>
              <span className="afk-workspace-run-meta">
                <span className="afk-workspace-run-seq">{runTag}</span>
                <span className="afk-workspace-run-sep" aria-hidden="true">·</span>
                <code className="afk-code" title={run.id}>{shortRunId(run.id)}</code>
                <button type="button" className="afk-icon afk-copy-btn" onClick={() => void copyRunId()} aria-label={copiedId ? '已复制运行 ID' : '复制运行 ID'} title={copiedId ? '已复制' : `复制 ${run.id}`}>
                  {copiedId ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                </button>
              </span>
            </div>
            <div className="afk-workspace-chrome-right">
              <span className={`afk-live-indicator afk-live-indicator-${status}`} role="status"><i />{statusLabel}</span>
              {connected && !error && <button type="button" className="afk-icon afk-chrome-btn" onClick={disconnect} title="断开查看" aria-label="断开查看"><Unplug size={14} aria-hidden="true" /></button>}
              {onToggleFullscreen && <button type="button" className="afk-icon afk-chrome-btn" onClick={onToggleFullscreen} title={fullscreen ? '退出全屏' : '全屏查看'} aria-label={fullscreen ? '退出全屏' : '全屏查看'}>{fullscreen ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}</button>}
              {onClose && <button type="button" className="afk-icon afk-chrome-btn" onClick={onClose} title="收起工作区" aria-label="收起工作区"><PanelRightClose size={14} aria-hidden="true" /></button>}
            </div>
          </header>

          <div className="afk-workspace-body">
            {!connected ? <div className="afk-workspace-gate">
              <div className="afk-workspace-backdrop" aria-hidden="true">
                {backdropLines.map((line, i) => <div key={i} className="afk-backdrop-line">{line}</div>)}
              </div>
              <div className="afk-workspace-veil">
                <div className="afk-workspace-card">
                  <span className="afk-workspace-card-icon" data-kind={copy.kind}>
                    {copy.kind === 'live' ? <Eye size={20} aria-hidden="true" /> : <Lock size={20} aria-hidden="true" />}
                  </span>
                  <h2>{copy.heading}</h2>
                  <p>{copy.description}确认后本会话内无需重复确认。</p>
                  {(duration || run.agent || run.branch) && <div className="afk-workspace-chips">
                    {duration && <span><Clock3 size={12} aria-hidden="true" />耗时 {duration}</span>}
                    {run.agent && <span><Bot size={12} aria-hidden="true" />{run.agent}</span>}
                    {run.branch && <span className="afk-code" title={run.branch}><GitBranch size={12} aria-hidden="true" />{run.branch}</span>}
                  </div>}
                  <button type="button" className="afk-button afk-button-ink" onClick={reconnect}>{copy.action}</button>
                </div>
              </div>
            </div> : error ? <div className="afk-run-error afk-workspace-inner-alert" role="alert">
              <CircleAlert size={18} aria-hidden="true" />
              <div><strong>工作区暂时不可用</strong><span>{error}</span></div>
              <button type="button" className="afk-button" onClick={reconnect}><RefreshCw size={14} aria-hidden="true" />重试</button>
            </div> : !view ? <p className="afk-loading afk-workspace-loading" role="status"><RefreshCw size={15} aria-hidden="true" />正在读取工作区…</p> : <>
              <div className={`afk-workspace-status afk-workspace-status-${view.available ? 'live' : 'idle'}`} role="status">
                <div className="afk-workspace-status-copy">
                  <span className="afk-status"><i aria-hidden="true" />{view.available ? '只读接入中' : '只读接入不可用'}</span>
                  <span>{view.available ? '仅捕获已登记资源的输出，不会控制或修改运行环境。' : view.reason}</span>
                </div>
                <div className="afk-refresh-state">
                  {view.eventCount !== undefined && <small>{view.eventCount} 条事件</small>}
                  {view.available && replayIndex === null && <><span className={refreshing ? 'afk-refreshing' : ''}><RefreshCw size={13} aria-hidden="true" />{refreshing ? '正在刷新' : '自动刷新中'}</span><small>{updatedAt ? `更新于 ${timeLabel(updatedAt)}` : ''}</small></>}
                  {!view.available && active && <button type="button" className="afk-button afk-button-compact" onClick={reconnect}><RefreshCw size={14} aria-hidden="true" />重新连接</button>}
                </div>
              </div>
              {fields?.some(([, , value]) => value) && <dl className="afk-workspace-facts">{fields.map(([icon, label, value]) => value &&
                <div key={label}><dt>{icon}{label}</dt><dd className="afk-code" title={value}>{value}</dd></div>)}</dl>}
              {view.output ? <div className="afk-workspace-output">
                <div className="afk-output-heading">
                  <span><Terminal size={14} aria-hidden="true" />{view.available ? '终端快照' : '历史输出'}{outputSummary && <small className="afk-output-summary">{outputSummary}</small>}</span>
                  <div className="afk-output-tools">
                    <small>{replayIndex !== null && replay.selectedStep ? `步骤 ${replay.index + 1} · ${replay.selectedStep.label}` : view.available ? '仅可读 · 自动刷新' : '运行已停止 · 已停止刷新'}</small>
                    <button type="button" className="afk-button afk-button-ghost afk-button-compact" onClick={() => void copyOutput()} aria-label={copiedOutput ? '已复制输出' : '复制输出'}>
                      {copiedOutput ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}<span>{copiedOutput ? '已复制' : '复制'}</span>
                    </button>
                    <button type="button" className="afk-button afk-button-ghost afk-button-compact" onClick={() => downloadText(safeFilename, view.output ?? '')} aria-label="下载日志">
                      <Download size={13} aria-hidden="true" /><span>下载日志</span>
                    </button>
                  </div>
                </div>
                <pre className="afk-output afk-terminal" tabIndex={0}>{view.output}</pre>
              </div> : <div className="afk-workspace-no-output">
                <Terminal size={18} aria-hidden="true" />
                <span>{view.outputMeta?.truncated
                  ? `保留的终端输出为 ${formatBytes(view.outputMeta.bytes)}，超过单次预览上限（256 KB）。`
                  : '本次运行暂无保留的终端输出。'}</span>
              </div>}
            </>}
          </div>
          {connected && replay.total > 0 && <footer className="afk-replay-bar" aria-label="回放时间轴">
            <div className="afk-replay-nav">
              <button type="button" className="afk-icon afk-chrome-btn" disabled={replay.index <= 0} onClick={() => selectStep(replay.index - 1)} aria-label="上一步"><ChevronLeft size={14} aria-hidden="true" /></button>
              <span className="afk-replay-count afk-code">{replay.index + 1}/{replay.total}</span>
              <button type="button" className="afk-icon afk-chrome-btn" disabled={replay.index >= replay.total - 1} onClick={() => selectStep(replay.index + 1)} aria-label="下一步"><ChevronRight size={14} aria-hidden="true" /></button>
            </div>
            <input
              type="range"
              className="afk-replay-scrubber"
              min={0}
              max={Math.max(0, replay.total - 1)}
              value={replay.index}
              aria-label="回放步骤进度"
              onChange={e => selectStep(Number(e.target.value))}
            />
            {replay.isLive ? <span className="afk-replay-live"><i />实时</span>
              : active ? <button type="button" className="afk-button afk-jump-live" onClick={() => setReplayIndex(null)}><i />跳回实时</button>
                : <span className="afk-replay-history">历史回放</span>}
          </footer>}
        </div>
      </div>
    </section>;
  }

  return <section className="afk-run-view">
    <header className="afk-run-header">
      <div className="afk-run-header-title">
        <div className="afk-run-kicker"><Terminal size={14} aria-hidden="true" />{tab === 'logs' ? '运行日志' : tab === 'diff' ? '代码差异' : '人工评审'}</div>
        <span className="afk-run-id-chip">
          <span className="afk-code" title={run.id}>{runTag} · {shortRunId(run.id)}</span>
          <button type="button" className="afk-icon afk-copy-btn" onClick={() => void copyRunId()} aria-label={copiedId ? '已复制运行 ID' : '复制运行 ID'} title={copiedId ? '已复制' : `复制 ${run.id}`}>
            {copiedId ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          </button>
        </span>
      </div>
    </header>

    {error ? <div className="afk-run-error" role="alert">
      <CircleAlert size={18} aria-hidden="true" />
      <div><strong>内容暂时不可用</strong><span>{error}</span></div>
      <button type="button" className="afk-button" onClick={reconnect}><RefreshCw size={14} aria-hidden="true" />重试</button>
    </div> : !content && <p className="afk-loading" role="status"><RefreshCw size={15} aria-hidden="true" />正在读取…</p>}

    {content?.review && <>
      <dl className="afk-card afk-facts">
        <div><dt>记录的提交</dt><dd className="afk-code">{content.review.commit ?? '暂无提交记录'}</dd></div>
        <div><dt>质量检查</dt><dd>{content.review.qa}</dd></div>
        <div><dt>人工关卡</dt><dd>{content.review.gate}</dd></div>
        <div><dt>变更请求</dt><dd>{content.review.url
          ? <a className="afk-text-button" href={content.review.url} target="_blank" rel="noopener noreferrer">前往平台评审 ↗</a>
          : '未找到可核实的变更链接'}</dd></div>
      </dl>
      <p className="afk-subtle">以上记录仅对应本次运行。请在平台核对最新提交后再评审或合并。</p>
    </>}
    {content?.reason && <p className="afk-subtle" role="status">{content.reason}</p>}
    {!!content?.lines.length && <>
      <span className="afk-subtle">{tab === 'diff' ? '本次运行最后记录的提交' : `已读取 ${content.cursor} 条事件`}</span>
      <pre className="afk-output" tabIndex={0}>{tab === 'logs' ? content.lines.join('\n') : content.lines.map((line, i) =>
        <span key={i} data-change={line[0]}>{line}{'\n'}</span>)}</pre>
    </>}
  </section>;
}
