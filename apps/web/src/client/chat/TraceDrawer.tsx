import { useEffect, useId, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileCode2,
  FilePenLine,
  FileText,
  Globe,
  Search,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import {
  connectorTraceActionLabel,
  connectorTraceSummary,
  extractTraceTargetPreview,
  formatGroupDuration,
  formatTraceDuration,
  type ConnectorTrace,
} from './helpers.js';

export interface InspectedTraceSelection {
  groupKey: string;
  traceKey: string;
  trace: ConnectorTrace;
  groupTraces: readonly ConnectorTrace[];
  index: number;
}

export function traceIdentityKey(groupKey: string, trace: ConnectorTrace, index: number): string {
  return `${groupKey}::${trace.callId ?? `${trace.connectorId}:${trace.action}:${index}`}`;
}

function TraceTypeIcon({ trace, size = 13 }: { trace: ConnectorTrace; size?: number }) {
  if (trace.status === 'running') return <span className="afk-chat-thinking-dot" aria-hidden="true" />;
  if (trace.status === 'error') return <AlertCircle size={size} className="afk-chat-trace-glyph" data-kind="error" aria-hidden="true" />;
  const action = trace.action.toLowerCase();
  if (action === 'bash' || action === 'command' || action.includes('sandbox')) {
    return <Terminal size={size} className="afk-chat-trace-glyph" data-kind="terminal" aria-hidden="true" />;
  }
  if (action === 'read' || action.includes('get_page') || action.includes('get_message') || action.includes('read_message')) {
    return <FileText size={size} className="afk-chat-trace-glyph" data-kind="read" aria-hidden="true" />;
  }
  if (action === 'write' || action === 'edit' || action === 'multiedit' || action === 'file_change') {
    return <FilePenLine size={size} className="afk-chat-trace-glyph" data-kind="edit" aria-hidden="true" />;
  }
  if (action === 'glob' || action === 'grep' || action === 'ls' || action.includes('search') || action.includes('list_messages')) {
    return <Search size={size} className="afk-chat-trace-glyph" data-kind="search" aria-hidden="true" />;
  }
  if (action.includes('web') || action.includes('fetch') || action.includes('domain')) {
    return <Globe size={size} className="afk-chat-trace-glyph" data-kind="web" aria-hidden="true" />;
  }
  if (action.includes('code') || action.includes('repo') || action.includes('build')) {
    return <FileCode2 size={size} className="afk-chat-trace-glyph" data-kind="code" aria-hidden="true" />;
  }
  return <Wrench size={size} className="afk-chat-trace-glyph" data-kind="tool" aria-hidden="true" />;
}

export function ThinkingBlock({
  text,
  running,
  defaultOpen,
}: {
  text: string;
  running?: boolean;
  defaultOpen?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultOpen ?? Boolean(running));
  const bodyId = useId();
  const trimmed = text.trim();
  if (!trimmed) return null;
  return (
    <div
      className="afk-chat-thinking-block"
      data-running={running || undefined}
      data-open={expanded ? 'true' : 'false'}
      aria-label="思考过程"
    >
      <button
        type="button"
        className="afk-chat-thinking-summary"
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={() => setExpanded(prev => !prev)}
      >
        {running && <span className="afk-chat-thinking-dot" aria-hidden="true" />}
        <span className={running ? 'afk-chat-shimmer' : undefined}>{running ? '思考中…' : '思考过程'}</span>
        <ChevronDown size={13} className="afk-collapse-chevron" aria-hidden="true" />
      </button>
      <div
        id={bodyId}
        className="afk-collapse"
        data-open={expanded ? 'true' : 'false'}
        aria-hidden={!expanded}
        inert={!expanded || undefined}
      >
        <div className="afk-collapse-inner">
          <div className="afk-chat-thinking-body">{trimmed}</div>
        </div>
      </div>
    </div>
  );
}

function formatPayloadForDisplay(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return value;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return value;
  }
}

function TracePayloadBlock({ label, value, isError }: { label: string; value: string; isError?: boolean }) {
  const [copied, setCopied] = useState(false);
  const formatted = formatPayloadForDisplay(value);
  async function handleCopy() {
    try {
      await navigator.clipboard?.writeText(formatted);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }
  return (
    <section className="afk-chat-inspector-section" data-error={isError || undefined}>
      <header className="afk-chat-inspector-sec-head">
        <span>{label}</span>
        <button
          type="button"
          className="afk-chat-trace-io-copy"
          aria-label={`复制${label}`}
          title={copied ? '已复制' : `复制${label}`}
          onClick={() => void handleCopy()}
        >
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </header>
      <pre className="afk-chat-inspector-pre"><code>{formatted}</code></pre>
    </section>
  );
}

export function ConnectorTraces({
  traces,
  defaultOpen,
  groupKey = 'traces',
  activeTraceKey,
  onInspectTrace,
}: {
  traces: readonly ConnectorTrace[];
  defaultOpen?: boolean;
  groupKey?: string;
  activeTraceKey?: string;
  onInspectTrace?: (selection: InspectedTraceSelection) => void;
}) {
  const hasRunning = traces.some(trace => trace.status === 'running');
  const [expanded, setExpanded] = useState(defaultOpen ?? hasRunning);
  const listId = useId();
  useEffect(() => {
    if (defaultOpen !== undefined) return;
    if (hasRunning) {
      setExpanded(true);
    } else if (traces.length > 0) {
      setExpanded(false);
    }
  }, [hasRunning, traces.length, defaultOpen]);

  if (!traces.length) return null;
  const summary = connectorTraceSummary(traces);
  const groupDuration = formatGroupDuration(traces);
  const failed = traces.some(trace => trace.status === 'error');

  return (
    <div
      className="afk-chat-trace-group"
      data-running={hasRunning || undefined}
      data-error={failed || undefined}
      data-open={expanded ? 'true' : 'false'}
      aria-label="工具调用过程"
    >
      <button
        type="button"
        className="afk-chat-trace-summary"
        aria-expanded={expanded}
        aria-controls={listId}
        onClick={() => setExpanded(prev => !prev)}
      >
        {hasRunning && <span className="afk-chat-thinking-dot" aria-hidden="true" />}
        <span className={`afk-chat-trace-summary-text${hasRunning ? ' afk-chat-shimmer' : ''}`}>{summary}</span>
        {!hasRunning && groupDuration && <span className="afk-chat-trace-duration">{groupDuration}</span>}
        <ChevronDown size={13} className="afk-collapse-chevron" aria-hidden="true" />
      </button>
      <div
        id={listId}
        className="afk-collapse"
        data-open={expanded ? 'true' : 'false'}
        aria-hidden={!expanded}
        inert={!expanded || undefined}
      >
        <div className="afk-collapse-inner">
          <ul className="afk-chat-connector-traces" aria-label="工具调用轨迹">
            {traces.map((trace, index) => {
              const duration = formatTraceDuration(trace.durationMs);
              const label = connectorTraceActionLabel(trace.displayName, trace.action);
              const target = extractTraceTargetPreview(trace);
              const hasDetail = Boolean(
                (trace.input !== undefined && trace.input !== '')
                || (trace.output !== undefined && trace.output !== '')
                || (trace.message && trace.status === 'error'),
              );
              const traceKey = traceIdentityKey(groupKey, trace, index);
              const selected = activeTraceKey === traceKey;
              const rowContent = (
                <>
                  <span className="afk-chat-trace-icon" aria-hidden="true">
                    <TraceTypeIcon trace={trace} />
                  </span>
                  <span className="afk-chat-trace-row-label">{label}</span>
                  {target && <span className="afk-chat-trace-row-target" title={target}>{target}</span>}
                  {trace.status === 'error' && <span className="afk-chat-trace-badge" data-status="error">失败</span>}
                  {duration && <span className="afk-chat-trace-duration">{duration}</span>}
                  {hasDetail && <ChevronRight size={13} className="afk-chat-trace-row-arrow" aria-hidden="true" />}
                </>
              );

              return (
                <li
                  key={traceKey}
                  data-status={trace.status}
                  data-selected={selected || undefined}
                >
                  {hasDetail && onInspectTrace ? (
                    <button
                      type="button"
                      className="afk-chat-trace-row"
                      data-selected={selected || undefined}
                      aria-current={selected ? 'true' : undefined}
                      aria-label={`查看 ${label} 详情`}
                      onClick={() => onInspectTrace({ groupKey, traceKey, trace, groupTraces: traces, index })}
                    >
                      {rowContent}
                    </button>
                  ) : (
                    <div className="afk-chat-trace-row" data-static="true">
                      {rowContent}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}

export function TraceInspector({
  selection,
  onSelect,
  onClose,
}: {
  selection?: InspectedTraceSelection;
  onSelect: (next: InspectedTraceSelection) => void;
  onClose: () => void;
}) {
  if (!selection) return null;
  const { groupKey, trace, groupTraces, index } = selection;
  const label = connectorTraceActionLabel(trace.displayName, trace.action);
  const duration = formatTraceDuration(trace.durationMs);
  const hasPrev = index > 0;
  const hasNext = index < groupTraces.length - 1;
  const statusText = trace.status === 'running' ? '执行中' : trace.status === 'error' ? '失败' : '已完成';
  const hasInput = trace.input !== undefined && trace.input !== '';
  const hasOutput = trace.output !== undefined && trace.output !== '';

  function jumpTo(targetIndex: number) {
    const nextTrace = groupTraces[targetIndex];
    if (!nextTrace) return;
    onSelect({
      groupKey,
      traceKey: traceIdentityKey(groupKey, nextTrace, targetIndex),
      trace: nextTrace,
      groupTraces,
      index: targetIndex,
    });
  }

  return (
    <>
      <div className="afk-chat-inspector-backdrop" aria-hidden="true" onClick={onClose} />
      <aside className="afk-chat-inspector" aria-label="工具执行详情">
        <header className="afk-chat-inspector-head">
          <div className="afk-chat-inspector-title-wrap">
            <span className="afk-chat-trace-icon" aria-hidden="true">
              <TraceTypeIcon trace={trace} size={15} />
            </span>
            <div className="afk-chat-inspector-title-text">
              <strong title={label}>{label}</strong>
              <div className="afk-chat-inspector-meta">
                <span className="afk-chat-inspector-status" data-status={trace.status}>{statusText}</span>
                {trace.displayName && <span>{trace.displayName}</span>}
                {duration && <span className="afk-chat-trace-duration">{duration}</span>}
              </div>
            </div>
          </div>
          <div className="afk-chat-inspector-actions">
            {groupTraces.length > 1 && (
              <div className="afk-chat-inspector-nav" aria-label="切换工具步骤">
                <button
                  type="button"
                  className="afk-chat-inspector-icon-btn"
                  aria-label="上一步"
                  title="上一步"
                  disabled={!hasPrev}
                  onClick={() => jumpTo(index - 1)}
                >
                  <ChevronLeft size={15} aria-hidden="true" />
                </button>
                <span className="afk-chat-inspector-counter">{index + 1}/{groupTraces.length}</span>
                <button
                  type="button"
                  className="afk-chat-inspector-icon-btn"
                  aria-label="下一步"
                  title="下一步"
                  disabled={!hasNext}
                  onClick={() => jumpTo(index + 1)}
                >
                  <ChevronRight size={15} aria-hidden="true" />
                </button>
              </div>
            )}
            <button
              type="button"
              className="afk-chat-inspector-icon-btn"
              aria-label="关闭详情面板"
              title="关闭 (Esc)"
              onClick={onClose}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </header>
        <div className="afk-chat-inspector-body">
          {hasInput && <TracePayloadBlock label="输入 / 参数" value={trace.input!} />}
          {hasOutput && (
            <TracePayloadBlock
              label="输出结果"
              value={trace.output!}
              isError={trace.status === 'error'}
            />
          )}
          {!hasOutput && trace.message && (
            <TracePayloadBlock
              label={trace.status === 'error' ? '错误信息' : '摘要信息'}
              value={trace.message}
              isError={trace.status === 'error'}
            />
          )}
          {!hasInput && !hasOutput && !trace.message && (
            <p className="afk-chat-inspector-empty">
              {trace.status === 'running' ? '正在等待工具返回结果…' : '该步骤未记录详细输入或输出。'}
            </p>
          )}
        </div>
      </aside>
    </>
  );
}
