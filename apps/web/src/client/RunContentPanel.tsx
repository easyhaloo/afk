import { useEffect, useRef, useState } from 'react';
import {
  Check, CircleAlert, Copy, FileDiff, GitPullRequest, Info, RefreshCw, ScrollText,
} from 'lucide-react';
import type { ContentTab, Run, RunContent, Task } from '../model.js';
import { query } from './api.js';
import { shortRunId } from './runFormat.js';
import './run.css';

export type RunContentPanelProps = {
  task: Task;
  run: Run;
  tab: ContentTab;
};

const activeStatuses = new Set(['running', 'starting']);

const tabMeta: Record<ContentTab, { label: string; Icon: typeof ScrollText }> = {
  logs: { label: '运行日志', Icon: ScrollText },
  diff: { label: '代码差异', Icon: FileDiff },
  review: { label: '人工评审', Icon: GitPullRequest },
};

export function RunContentPanel({ task, run, tab }: RunContentPanelProps) {
  const [content, setContent] = useState<RunContent>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [copiedId, setCopiedId] = useState(false);
  const cursor = useRef(0);
  const active = activeStatuses.has(run.status);
  const params = new URLSearchParams({ taskId: task.id, runId: run.id }).toString();
  const { label, Icon } = tabMeta[tab];

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    async function update() {
      try {
        const page = await query<RunContent>(`${tab}?${params}&after=${cursor.current}`, signal);
        if (signal.aborted) return;
        cursor.current = page.cursor;
        setContent(previous => previous && tab === 'logs' ? { ...page, lines: previous.lines.concat(page.lines) } : page);
        setError('');
        if (tab === 'logs' && (page.more || active)) timer = window.setTimeout(update, page.more ? 0 : 3000);
      } catch (e) {
        if (signal.aborted) return;
        setError(e instanceof Error ? e.message : '连接已断开，请检查本地服务后重试。');
      }
    }
    void update();
    return () => { controller.abort(); if (timer !== undefined) window.clearTimeout(timer); };
  }, [retry, params, tab, active]);

  function retryLoad() {
    setError('');
    cursor.current = 0;
    setContent(undefined);
    setRetry(n => n + 1);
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

  const hasLoadedBody = Boolean(content && (content.lines.length > 0 || content.review));
  const showEmptyReason = Boolean(content?.reason && !content.lines.length && !content.review);

  return <section className="afk-run-view" data-tab={tab}>
    <header className="afk-run-header">
      <div className="afk-run-header-title">
        <div className="afk-run-kicker"><Icon size={14} aria-hidden="true" />{label}</div>
        <span className="afk-run-id-chip">
          <code className="afk-code" title={run.id}>{shortRunId(run.id)}</code>
          <button type="button" className="afk-icon afk-copy-btn" onClick={() => void copyRunId()} aria-label={copiedId ? '已复制运行 ID' : '复制运行 ID'} title={copiedId ? '已复制' : `复制 ${run.id}`}>
            {copiedId ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          </button>
        </span>
      </div>
    </header>

    {error && !content ? <div className="afk-run-error" role="alert">
      <CircleAlert size={18} aria-hidden="true" />
      <div><strong>内容暂时不可用</strong><span>{error}</span></div>
      <button type="button" className="afk-button" onClick={retryLoad}><RefreshCw size={14} aria-hidden="true" />重试</button>
    </div> : !content && <p className="afk-loading" role="status"><RefreshCw size={15} aria-hidden="true" />正在读取…</p>}

    {error && content && <div className="afk-run-warning" role="alert">
      <CircleAlert size={15} aria-hidden="true" />
      <span>{error}</span>
      <button type="button" className="afk-button afk-button-compact" onClick={retryLoad}><RefreshCw size={13} aria-hidden="true" />重试</button>
    </div>}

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

    {showEmptyReason && content?.reason && <div className="afk-run-reason" role="status">
      <Info size={16} aria-hidden="true" />
      <span>{content.reason}</span>
    </div>}
    {hasLoadedBody && content?.reason && <p className="afk-subtle" role="status">{content.reason}</p>}

    {!!content?.lines.length && <>
      <span className="afk-subtle">{tab === 'diff' ? '本次运行最后记录的提交' : `已读取 ${content.cursor} 条事件`}</span>
      <pre className="afk-output" tabIndex={0}>{tab === 'logs' ? content.lines.join('\n') : content.lines.map((line, i) =>
        <span key={i} data-change={line[0]}>{line}{'\n'}</span>)}</pre>
    </>}
  </section>;
}
