import { useEffect, useRef, useState } from 'react';
import { Bot, CircleAlert, Container, Eye, FolderGit2, GitBranch, HeartPulse, RefreshCw, Terminal, Unplug } from 'lucide-react';
import type { ContentTab, Run, RunContent, Task, Workspace } from '../model.js';
import { query } from './api.js';
import './run.css';

type Props = { task: Task; run: Run; initialTab: ContentTab | 'workspace' };

function timeLabel(value?: string | number) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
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

// The parent keys this panel by task, attempt and tab. Never carry a cursor to a different run;
// read-only workspace viewing consent is remembered once per browser session until explicitly disconnected.
export function RunPanel({ task, run, initialTab: tab }: Props) {
  const workspace = tab === 'workspace';
  const [connected, setConnected] = useState(!workspace || hasWorkspaceConsent());
  const [view, setView] = useState<Workspace>();
  const [content, setContent] = useState<RunContent>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number>();
  const cursor = useRef(0);
  const active = run.status === 'running' || run.status === 'starting';
  const params = new URLSearchParams({ taskId: task.id, runId: run.id }).toString();

  useEffect(() => {
    if (!connected) return;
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
  }, [connected, retry, params, tab, active, workspace]);

  function reconnect() {
    if (workspace) grantWorkspaceConsent();
    setError('');
    setView(undefined);
    setRefreshing(true);
    setRetry(n => n + 1);
    setConnected(true);
  }

  function disconnect() {
    clearWorkspaceConsent();
    setConnected(false);
    setView(undefined);
  }

  const fields = view && [
    [<Bot size={14} />, 'Agent', view.agent],
    [<Container size={14} />, '运行环境', view.environment],
    [<Terminal size={14} />, '接入目标', view.target],
    [<GitBranch size={14} />, '分支', view.branch],
    [<FolderGit2 size={14} />, '工作目录', view.directory],
    [<HeartPulse size={14} />, '最后心跳', timeLabel(view.lastActivity)],
  ] as const;
  const status = !connected ? 'disconnected' : error ? 'error' : view?.available ? 'live' : view ? 'unavailable' : 'connecting';
  const statusLabel = !connected ? '未接入' : error ? '连接异常' : view?.available ? '只读接入中' : view ? '不可接入' : '连接中';

  return <section className="afk-run-view">
    <header className="afk-run-header">
      <div>
        <div className="afk-run-kicker"><Terminal size={14} /> 工作区现场</div>
        <span className="afk-code">Run · {run.id}</span>
      </div>
      <div className="afk-run-actions">
        {workspace && connected && <span className={`afk-live-indicator afk-live-indicator-${status}`} role="status"><i />{statusLabel}</span>}
        {workspace && connected && !error && <button className="afk-button" onClick={disconnect}>
          <Unplug size={15} />断开查看</button>}
      </div>
    </header>

    {!connected ? <div className="afk-workspace-empty">
      <span className="afk-workspace-empty-icon"><Eye size={23} /></span>
      <h2>{active ? '只读查看工作区' : '查看保留的输出'}</h2>
      <p>终端输出可能包含敏感信息。确认后本会话内无需重复确认，断开不会停止 Agent。</p>
      <button className="afk-button afk-button-primary" onClick={reconnect}>{retry ? '重新接入' : '只读接入'}</button>
    </div> : error ? <div className="afk-run-error" role="alert">
      <CircleAlert size={18} />
      <div><strong>工作区暂时不可用</strong><span>{error}</span></div>
      <button className="afk-button" onClick={reconnect}><RefreshCw size={14} />重试</button>
    </div> : !view && !content && <p className="afk-loading" role="status"><RefreshCw size={15} />正在读取工作区…</p>}

    {view && <>
      <div className={`afk-workspace-status afk-workspace-status-${view.available ? 'live' : 'idle'}`} role="status">
        <div className="afk-workspace-status-copy">
          <span className="afk-status"><i />{view.available ? '只读接入中' : '只读接入不可用'}</span>
          <span>{view.available ? '仅捕获已登记资源的输出，不会控制或修改运行环境。' : view.reason}</span>
        </div>
        <div className="afk-refresh-state">
          {view.available && <><span className={refreshing ? 'afk-refreshing' : ''}><RefreshCw size={13} />{refreshing ? '正在刷新' : '自动刷新中'}</span><small>{updatedAt ? `更新于 ${timeLabel(updatedAt)}` : ''}</small></>}
          {!view.available && active && <button className="afk-button" onClick={reconnect}><RefreshCw size={14} />重新连接</button>}
        </div>
      </div>
      {fields?.some(([, , value]) => value) && <dl className="afk-workspace-facts afk-card">{fields.map(([icon, label, value]) => value &&
        <div key={label}><dt>{icon}{label}</dt><dd className="afk-code" title={value}>{value}</dd></div>)}</dl>}
      {view.output && <div className="afk-workspace-output"><div className="afk-output-heading"><span><Terminal size={14} />{view.available ? '终端快照' : '历史输出'}</span><small>{view.available ? '仅可读 · 自动刷新' : '运行已停止 · 已停止刷新'}</small></div>
        <pre className="afk-output afk-terminal" tabIndex={0}>{view.output}</pre></div>}
    </>}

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
