import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  GitPullRequest,
  Play,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { executeWorkItemApi, fetchHitlInbox, type ExecuteWorkItemResponse, type HitlInboxItem } from './api.js';

export interface HitlInboxProps {
  initialItems?: HitlInboxItem[];
  onOpenTask: (taskId: string) => void;
  onExecuted?: (result: ExecuteWorkItemResponse) => void;
}

type InboxFilter = 'all' | 'merge_ready' | 'blocked';

const PAGE_SIZE = 60;

const stateLabel = (state: string) => (state === 'merge_ready' ? '待评审' : state === 'blocked' ? '阻塞' : state);
const stateTone = (state: string) => (state === 'blocked' ? 'bad' : state === 'merge_ready' ? 'warn' : undefined);

function shortProjectLabel(projectId: string): string {
  const withoutScheme = projectId.replace(/^[a-z]+:[^/]*\//i, '').replace(/^[a-z]+:/i, '');
  const parts = withoutScheme.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? projectId;
}

function shortExecutionId(id: string): string {
  return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

export function HitlInbox({ initialItems, onOpenTask, onExecuted }: HitlInboxProps) {
  const [items, setItems] = useState<HitlInboxItem[]>(initialItems ?? []);
  const [loading, setLoading] = useState(initialItems === undefined);
  const [error, setError] = useState<string>();
  const [filter, setFilter] = useState<InboxFilter>('all');
  const [query, setQuery] = useState('');
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);
  const [confirmingId, setConfirmingId] = useState<string>();
  const [executingId, setExecutingId] = useState<string>();
  const [results, setResults] = useState<Record<string, ExecuteWorkItemResponse>>({});

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(undefined);
    try {
      const res = await fetchHitlInbox(signal);
      setItems(res.items ?? []);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(err instanceof Error ? err.message : '加载 HITL 收件箱失败。');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialItems !== undefined) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [initialItems, load]);

  useEffect(() => {
    setVisibleLimit(PAGE_SIZE);
  }, [filter, query]);

  const counts = useMemo(() => {
    let mergeReady = 0;
    let blocked = 0;
    for (const item of items) {
      if (item.state === 'merge_ready') mergeReady += 1;
      else if (item.state === 'blocked') blocked += 1;
    }
    return { all: items.length, merge_ready: mergeReady, blocked };
  }, [items]);

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    return items.filter(item => {
      if (filter !== 'all' && item.state !== filter) return false;
      if (!term) return true;
      const repo = shortProjectLabel(item.projectId).toLowerCase();
      return (
        item.title.toLowerCase().includes(term) ||
        item.projectId.toLowerCase().includes(term) ||
        repo.includes(term) ||
        `#${item.issueNumber}`.includes(term)
      );
    });
  }, [items, filter, query]);

  const visibleItems = filtered.slice(0, visibleLimit);
  const remaining = Math.max(0, filtered.length - visibleItems.length);
  const hasFilters = filter !== 'all' || query.trim().length > 0;

  async function handleExecute(item: HitlInboxItem) {
    setExecutingId(item.id);
    setError(undefined);
    try {
      const result = await executeWorkItemApi(item.id);
      setResults(prev => ({ ...prev, [item.id]: result }));
      setConfirmingId(undefined);
      onExecuted?.(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : '启动后台执行失败。');
    } finally {
      setExecutingId(undefined);
    }
  }

  return (
    <section className="afk-section afk-hitl-inbox" aria-label="HITL 待办收件箱">
      <div className="afk-hitl-toolbar">
        <div className="afk-hitl-filters" role="tablist" aria-label="按状态筛选">
          {([
            ['all', '全部', counts.all],
            ['merge_ready', '待评审', counts.merge_ready],
            ['blocked', '阻塞', counts.blocked],
          ] as [InboxFilter, string, number][]).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filter === key}
              className="afk-filter-chip"
              data-active={filter === key || undefined}
              onClick={() => setFilter(key)}
            >
              <span>{label}</span>
              <span className="afk-chip-count">{count}</span>
            </button>
          ))}
        </div>
        <div className="afk-hitl-toolbar-end">
          <div className="afk-search afk-hitl-search">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder="搜索标题、仓库或 #编号"
              aria-label="搜索待办任务"
            />
            {query && (
              <button
                type="button"
                className="afk-icon"
                aria-label="清空搜索"
                onClick={() => setQuery('')}
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </div>
          <button
            type="button"
            className="afk-icon afk-hitl-refresh"
            data-loading={loading || undefined}
            aria-label={loading ? '正在刷新收件箱' : '刷新收件箱'}
            title="刷新"
            onClick={() => void load()}
            disabled={loading}
          >
            <RefreshCw size={15} aria-hidden="true" />
          </button>
        </div>
      </div>

      {error && (
        <div className="afk-hitl-error" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {items.length > 0 && (
        <p className="afk-result-summary afk-subtle">
          {hasFilters ? (
            <>显示 <strong>{filtered.length}</strong> / {items.length} 项待处理</>
          ) : (
            <>共 <strong>{items.length}</strong> 项需要人工处理</>
          )}
        </p>
      )}

      {filtered.length === 0 && !loading ? (
        <div className="afk-empty afk-hitl-empty">
          <CheckCircle2 size={20} aria-hidden="true" />
          <p>{hasFilters ? '没有符合筛选条件的待办任务。' : '当前没有需要人工处理的待办任务。'}</p>
          {hasFilters && (
            <button
              type="button"
              className="afk-button"
              onClick={() => { setFilter('all'); setQuery(''); }}
            >
              清除筛选
            </button>
          )}
        </div>
      ) : (
        <>
          <ul className="afk-list afk-hitl-inbox-list">
            {visibleItems.map(item => {
              const isConfirming = confirmingId === item.id;
              const isExecuting = executingId === item.id;
              const started = results[item.id];
              const tone = stateTone(item.state);
              const repo = shortProjectLabel(item.projectId);
              const fullRef = `${item.projectId}#${item.issueNumber}`;
              return (
                <li
                  key={item.id}
                  className="afk-hitl-inbox-item"
                  data-state={item.state}
                  data-confirming={isConfirming || undefined}
                >
                  <button
                    type="button"
                    className="afk-hitl-inbox-main"
                    onClick={() => onOpenTask(item.id)}
                  >
                    <span className="afk-hitl-state-icon" data-tone={tone} aria-hidden="true">
                      {item.state === 'merge_ready' ? <GitPullRequest size={15} /> : <AlertTriangle size={15} />}
                    </span>
                    <span className="afk-hitl-text">
                      <span className="afk-hitl-title">{item.title}</span>
                      <span className="afk-hitl-meta" title={fullRef}>
                        <span className="afk-hitl-repo">{repo}</span>
                        <span className="afk-hitl-num">#{item.issueNumber}</span>
                        <span className="afk-hitl-sep" aria-hidden="true">·</span>
                        <span className="afk-status" data-tone={tone}>
                          <i aria-hidden="true" />
                          <span>{stateLabel(item.state)}</span>
                        </span>
                      </span>
                    </span>
                  </button>
                  <div className="afk-hitl-inbox-actions">
                    {item.webUrl && (
                      <a
                        className="afk-icon afk-hitl-ext"
                        href={item.webUrl}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={`在远端打开 ${repo} #${item.issueNumber}`}
                        title="在远端打开"
                      >
                        <ArrowUpRight size={14} aria-hidden="true" />
                      </a>
                    )}
                    {started ? (
                      <span className="afk-hitl-started" role="status" title={started.executionId}>
                        已启动 · {shortExecutionId(started.executionId)}
                      </span>
                    ) : isConfirming ? (
                      <div className="afk-hitl-confirm" role="group" aria-label={`确认执行 ${item.title}`}>
                        <button
                          type="button"
                          className="afk-button afk-button-primary"
                          disabled={isExecuting}
                          onClick={() => void handleExecute(item)}
                        >
                          {isExecuting ? '启动中…' : '确认执行'}
                        </button>
                        <button
                          type="button"
                          className="afk-button"
                          disabled={isExecuting}
                          onClick={() => setConfirmingId(undefined)}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="afk-button afk-hitl-exec"
                        onClick={() => setConfirmingId(item.id)}
                      >
                        <Play size={13} aria-hidden="true" />
                        <span>执行</span>
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {remaining > 0 && (
            <div className="afk-row-more">
              <button
                type="button"
                className="afk-button"
                onClick={() => setVisibleLimit(limit => limit + PAGE_SIZE)}
              >
                显示更多（剩余 {remaining} 项）
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
