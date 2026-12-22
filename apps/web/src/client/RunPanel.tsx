import { useEffect, useRef, useState } from 'react';
import {
  Bot, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, CircleAlert,
  Container, Eye, FileText, FolderGit2, GitBranch, HeartPulse, Maximize2,
  Minimize2, PanelRightClose, RefreshCw, Terminal, Unplug,
} from 'lucide-react';
import type { ContentTab, Run, RunContent, Task, Workspace, WorkspaceStep } from '../model.js';
import { query } from './api.js';
import './run.css';

type Props = {
  task: Task;
  run: Run;
  initialTab: ContentTab | 'workspace';
  docked?: boolean;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onClose?: () => void;
};

function timeLabel(value?: string | number) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatStepDuration(durationMs?: number) {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return undefined;
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const seconds = Math.round(durationMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem ? `${minutes}m ${rem}s` : `${minutes}m`;
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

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
  const [retry, setRetry] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number>();
  const [replayIndex, setReplayIndex] = useState<number | null>(null);
  const [stepsExpanded, setStepsExpanded] = useState(true);
  const cursor = useRef(0);
  const active = run.status === 'running' || run.status === 'starting';
  const params = new URLSearchParams({ taskId: task.id, runId: run.id }).toString();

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
  const replay = resolveReplayState(steps, replayIndex, active);
  const status = !connected ? 'disconnected' : error ? 'error' : replayIndex !== null ? 'replay' : view?.available ? 'live' : view ? 'unavailable' : 'connecting';
  const statusLabel = !connected ? '未接入' : error ? '连接异常' : replayIndex !== null ? '历史回放' : view?.available ? '只读接入中' : view ? '不可接入' : '连接中';

  if (workspace) {
    return <section className={`afk-run-view afk-workspace-window${docked ? ' is-docked' : ''}${fullscreen ? ' is-fullscreen' : ''}`} aria-label="工作区面板">
      <header className="afk-workspace-chrome">
        <div className="afk-workspace-chrome-left">
          <span className="afk-workspace-dots" aria-hidden="true"><i /><i /><i /></span>
          <span className="afk-workspace-title"><Terminal size={14} aria-hidden="true" />工作区现场</span>
          <span className="afk-workspace-run-id afk-code" title={run.id}>{run.id.slice(0, 12)}</span>
        </div>
        <div className="afk-workspace-chrome-right">
          {connected && <span className={`afk-live-indicator afk-live-indicator-${status}`} role="status"><i />{statusLabel}</span>}
          {connected && !error && <button type="button" className="afk-icon afk-chrome-btn" onClick={disconnect} title="断开查看" aria-label="断开查看"><Unplug size={14} aria-hidden="true" /></button>}
          {onToggleFullscreen && <button type="button" className="afk-icon afk-chrome-btn" onClick={onToggleFullscreen} title={fullscreen ? '退出全屏' : '全屏查看'} aria-label={fullscreen ? '退出全屏' : '全屏查看'}>{fullscreen ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}</button>}
          {onClose && <button type="button" className="afk-icon afk-chrome-btn" onClick={onClose} title="收起工作区" aria-label="收起工作区"><PanelRightClose size={14} aria-hidden="true" /></button>}
        </div>
      </header>

      <div className="afk-workspace-body">
        {!connected ? <div className="afk-workspace-empty">
          <span className="afk-workspace-empty-icon"><Eye size={23} /></span>
          <h2>{active ? '只读查看工作区' : '查看保留的输出'}</h2>
          <p>终端输出可能包含敏感信息。确认后本会话内无需重复确认，断开不会停止 Agent。</p>
          <button type="button" className="afk-button afk-button-primary" onClick={reconnect}>{retry ? '重新接入' : '只读接入'}</button>
        </div> : error ? <div className="afk-run-error" role="alert">
          <CircleAlert size={18} />
          <div><strong>工作区暂时不可用</strong><span>{error}</span></div>
          <button type="button" className="afk-button" onClick={reconnect}><RefreshCw size={14} />重试</button>
        </div> : !view ? <p className="afk-loading afk-workspace-loading" role="status"><RefreshCw size={15} />正在读取工作区…</p> : <>
          <div className={`afk-workspace-status afk-workspace-status-${view.available ? 'live' : 'idle'}`} role="status">
            <div className="afk-workspace-status-copy">
              <span className="afk-status"><i />{view.available ? '只读接入中' : '只读接入不可用'}</span>
              <span>{view.available ? '仅捕获已登记资源的输出，不会控制或修改运行环境。' : view.reason}</span>
            </div>
            <div className="afk-refresh-state">
              {view.available && replayIndex === null && <><span className={refreshing ? 'afk-refreshing' : ''}><RefreshCw size={13} />{refreshing ? '正在刷新' : '自动刷新中'}</span><small>{updatedAt ? `更新于 ${timeLabel(updatedAt)}` : ''}</small></>}
              {!view.available && active && <button type="button" className="afk-button" onClick={reconnect}><RefreshCw size={14} />重新连接</button>}
            </div>
          </div>

          {steps.length > 0 && <section className="afk-workspace-steps" aria-label="执行步骤">
            <button type="button" className="afk-steps-toggle" aria-expanded={stepsExpanded} onClick={() => setStepsExpanded(open => !open)}>
              <ChevronDown size={14} className={stepsExpanded ? 'is-open' : ''} aria-hidden="true" />
              <strong>执行步骤</strong>
              <small>{steps.length} 步</small>
            </button>
            {stepsExpanded && <ol className="afk-step-list">
              {steps.map((step, index) => {
                const selected = replay.index === index;
                const duration = formatStepDuration(step.durationMs);
                return <li key={step.id}>
                  <button type="button" className={`afk-step-item${selected ? ' is-selected' : ''}`} data-status={step.status} onClick={() => setReplayIndex(index === steps.length - 1 && active ? null : index)}>
                    {step.status === 'succeeded' ? <CheckCircle2 size={14} aria-hidden="true" />
                      : step.status === 'failed' ? <CircleAlert size={14} aria-hidden="true" />
                        : <i className={`afk-step-dot afk-step-dot-${step.status}`} aria-hidden="true" />}
                    <span className="afk-step-label">{index + 1}. {step.label}</span>
                    {duration && <span className="afk-step-duration afk-code">{duration}</span>}
                  </button>
                </li>;
              })}
            </ol>}
          </section>}

          {fields?.some(([, , value]) => value) && <dl className="afk-workspace-facts afk-card">{fields.map(([icon, label, value]) => value &&
            <div key={label}><dt>{icon}{label}</dt><dd className="afk-code" title={value}>{value}</dd></div>)}</dl>}

          {artifacts.length > 0 && <ul className="afk-workspace-artifacts" aria-label="关联产物">
            {artifacts.map(artifact => <li key={artifact.name} className="afk-artifact-chip">
              <FileText size={13} aria-hidden="true" />
              <span className="afk-code" title={artifact.name}>{artifact.name}</span>
              <small>{formatBytes(artifact.sizeBytes)}</small>
            </li>)}
          </ul>}

          {view.output && <div className="afk-workspace-output"><div className="afk-output-heading"><span><Terminal size={14} />{view.available ? '终端快照' : '历史输出'}</span><small>{replayIndex !== null && replay.selectedStep ? `步骤 ${replay.index + 1} · ${replay.selectedStep.label}` : view.available ? '仅可读 · 自动刷新' : '运行已停止 · 已停止刷新'}</small></div>
            <pre className="afk-output afk-terminal" tabIndex={0}>{view.output}</pre></div>}
        </>}
      </div>

      {connected && replay.total > 0 && <footer className="afk-replay-bar" aria-label="回放时间轴">
        <div className="afk-replay-nav">
          <button type="button" className="afk-icon afk-chrome-btn" disabled={replay.index <= 0} onClick={() => setReplayIndex(Math.max(0, replay.index - 1))} aria-label="上一步"><ChevronLeft size={14} aria-hidden="true" /></button>
          <span className="afk-replay-count afk-code">{replay.index + 1}/{replay.total}</span>
          <button type="button" className="afk-icon afk-chrome-btn" disabled={replay.index >= replay.total - 1} onClick={() => setReplayIndex(Math.min(replay.total - 1, replay.index + 1))} aria-label="下一步"><ChevronRight size={14} aria-hidden="true" /></button>
        </div>
        <input
          type="range"
          className="afk-replay-scrubber"
          min={0}
          max={Math.max(0, replay.total - 1)}
          value={replay.index}
          aria-label="回放步骤进度"
          onChange={e => {
            const next = Number(e.target.value);
            setReplayIndex(next === replay.total - 1 && active ? null : next);
          }}
        />
        {replay.isLive ? <span className="afk-replay-live"><i />实时</span>
          : active ? <button type="button" className="afk-button afk-jump-live" onClick={() => setReplayIndex(null)}><i />跳回实时</button>
            : <span className="afk-replay-history">历史回放</span>}
      </footer>}
    </section>;
  }

  return <section className="afk-run-view">
    <header className="afk-run-header">
      <div>
        <div className="afk-run-kicker"><Terminal size={14} /> {tab === 'logs' ? '运行日志' : tab === 'diff' ? '代码变更' : '评审记录'}</div>
        <span className="afk-code">Run · {run.id}</span>
      </div>
    </header>

    {error ? <div className="afk-run-error" role="alert">
      <CircleAlert size={18} />
      <div><strong>内容暂时不可用</strong><span>{error}</span></div>
      <button type="button" className="afk-button" onClick={reconnect}><RefreshCw size={14} />重试</button>
    </div> : !content && <p className="afk-loading" role="status"><RefreshCw size={15} />正在读取…</p>}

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
