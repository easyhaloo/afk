import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Play, RefreshCw } from 'lucide-react';
import { executeWorkItemApi, fetchHitlInbox, type ExecuteWorkItemResponse, type HitlInboxItem } from './api.js';

export interface HitlInboxProps {
  initialItems?: HitlInboxItem[];
  onOpenTask: (taskId: string) => void;
  onExecuted?: (result: ExecuteWorkItemResponse) => void;
}

const stateLabel = (state: string) => (state === 'merge_ready' ? '待评审' : state === 'blocked' ? '阻塞' : state);

export function HitlInbox({ initialItems, onOpenTask, onExecuted }: HitlInboxProps) {
  const [items, setItems] = useState<HitlInboxItem[]>(initialItems ?? []);
  const [loading, setLoading] = useState(initialItems === undefined);
  const [error, setError] = useState<string>();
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
      <div className="afk-toolbar">
        <p className="afk-subtle">
          共 <strong>{items.length}</strong> 项需要人工处理（待评审或阻塞）
        </p>
        <button type="button" className="afk-button" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={14} aria-hidden="true" />
          <span>{loading ? '刷新中…' : '刷新'}</span>
        </button>
      </div>
      {error && <p className="afk-subtle" role="alert">{error}</p>}
      {items.length === 0 && !loading ? (
        <div className="afk-empty">
          <CheckCircle2 size={20} aria-hidden="true" />
          <p>当前没有需要人工处理的待办任务。</p>
        </div>
      ) : (
        <ul className="afk-hitl-inbox-list">
          {items.map(item => {
            const isConfirming = confirmingId === item.id;
            const isExecuting = executingId === item.id;
            const started = results[item.id];
            return (
              <li key={item.id} className="afk-hitl-inbox-item" data-state={item.state}>
                <div className="afk-hitl-inbox-main">
                  <button type="button" className="afk-record-link" onClick={() => onOpenTask(item.id)}>
                    <span>{item.title}</span>
                  </button>
                  <div className="afk-subtle">
                    <span>{item.projectId}#{item.issueNumber}</span>
                    <span> · </span>
                    <span className="afk-status" data-state={item.state}>
                      <AlertTriangle size={12} aria-hidden="true" />
                      <span>{stateLabel(item.state)}</span>
                    </span>
                  </div>
                </div>
                <div className="afk-hitl-inbox-actions">
                  {started ? (
                    <span className="afk-subtle" role="status">已启动 ({started.executionId})</span>
                  ) : isConfirming ? (
                    <div role="group" aria-label={`确认执行 ${item.title}`}>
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
                      className="afk-button"
                      onClick={() => setConfirmingId(item.id)}
                    >
                      <Play size={14} aria-hidden="true" />
                      <span>执行</span>
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
