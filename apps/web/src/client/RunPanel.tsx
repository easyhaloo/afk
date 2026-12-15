import { useEffect, useRef, useState } from 'react';
import { Eye, Unplug } from 'lucide-react';
import type { ContentTab, Run, RunContent, Task, Workspace } from '../model.js';
import { query } from './api.js';
import './run.css';

type Props = { task: Task; run: Run; initialTab: ContentTab | 'workspace' };

// The parent keys this panel by task, attempt and tab. Never carry consent or a cursor to a different run.
export function RunPanel({ task, run, initialTab: tab }: Props) {
  const workspace = tab === 'workspace';
  const [connected, setConnected] = useState(!workspace);
  const [view, setView] = useState<Workspace>();
  const [content, setContent] = useState<RunContent>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const cursor = useRef(0);
  const active = run.status === 'running' || run.status === 'starting';
  const params = new URLSearchParams({ taskId: task.id, runId: run.id }).toString();

  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function update() {
      try {
        if (tab === 'workspace') {
          const next = await query<Workspace>(`workspace?${params}`, signal);
          if (signal.aborted) return;
          setView(next);
          if (next.available) timer = window.setTimeout(update, 2500);
        } else {
          const page = await query<RunContent>(`${tab}?${params}&after=${cursor.current}`, signal);
          if (signal.aborted) return;
          cursor.current = page.cursor;
          setContent(previous => previous && tab === 'logs' ? { ...page, lines: previous.lines.concat(page.lines) } : page);
          if (tab === 'logs' && (page.more || active)) timer = window.setTimeout(update, page.more ? 0 : 3000);
        }
      } catch (e) {
        if (signal.aborted) return;
        setView(undefined);
        setError(e instanceof Error ? e.message : '连接已断开');
      }
    }
    void update();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [connected, retry, params, tab, active]);

  function reconnect() {
    setError('');
    setView(undefined);
    setRetry(n => n + 1);
    setConnected(true);
  }
  const fields = view && [['执行环境', [view.agent, view.environment].filter(Boolean).join(' · ')],
    ['目标', view.target], ['分支', view.branch], ['目录', view.directory], ['最后心跳', view.lastActivity]];
  return <section className="afk-run-view">
    <div className="afk-run-bar">
      <span className="afk-code">Run · {run.id}</span>
      {workspace && connected && !error && <button className="afk-button" onClick={() => { setConnected(false); setView(undefined); }}>
        <Unplug size={15} />断开查看</button>}
    </div>
    {!connected ? <div className="afk-empty">
      <Eye size={24} /><h2>{active ? '只读查看工作区' : '查看保留的输出'}</h2>
      <p>终端输出可能包含敏感信息。仅查看这次运行，断开不会停止 Agent。</p>
      <button className="afk-button" onClick={reconnect}>{retry ? '重新接入' : '只读接入'}</button>
    </div> : error ? <div className="afk-run-bar" role="alert">{error}<button className="afk-button" onClick={reconnect}>重试</button></div>
      : !view && !content && <p role="status">正在读取…</p>}
    {view && <>
      <div className="afk-run-bar" role="status">{view.available ? <span className="afk-status" data-tone="run"><i />只读接入中</span> : view.reason}
        {!view.available && active && <button className="afk-button" onClick={reconnect}>重新连接</button>}
      </div>
      {view.output && <><span className="afk-subtle">{view.available ? '终端快照 · 自动刷新' : '历史输出 · 已停止刷新'}</span>
        <pre className="afk-output afk-terminal" tabIndex={0}>{view.output}</pre></>}
      {fields?.some(([, value]) => value) && <dl className="afk-card afk-facts">{fields.map(([label, value]) => value &&
        <div key={label}><dt>{label}</dt><dd className="afk-code">{value}</dd></div>)}</dl>}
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
