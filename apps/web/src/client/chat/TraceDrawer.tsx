import { useEffect, useState } from 'react';
import { Check, ChevronRight, Copy, Wrench } from 'lucide-react';
import { ConsoleIcon } from '../ConsoleIcon.js';
import {
  connectorTraceActionLabel,
  connectorTraceSummary,
  formatTraceDuration,
  type ConnectorTrace,
} from './helpers.js';

export function ThinkingBlock({
  text,
  running,
  defaultOpen,
}: {
  text: string;
  running?: boolean;
  defaultOpen?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultOpen ?? false);
  const trimmed = text.trim();
  if (!trimmed) return null;
  return (
    <details
      className="afk-chat-thinking-block"
      data-running={running || undefined}
      open={expanded}
      onToggle={event => setExpanded(event.currentTarget.open)}
      aria-label="思考过程"
    >
      <summary className="afk-chat-thinking-summary">
        <span className="afk-chat-trace-icon" aria-hidden="true">
          {running ? <span className="afk-chat-thinking-dot" /> : <ConsoleIcon name="workflow" size={12} />}
        </span>
        <span>{running ? '思考中…' : '思考过程'}</span>
        <ChevronRight size={14} className="afk-chat-trace-chevron" aria-hidden="true" />
      </summary>
      <div className="afk-chat-thinking-body">{trimmed}</div>
    </details>
  );
}

function TracePayloadBlock({ label, value, isError }: { label: string; value: string; isError?: boolean }) {
  const [copied, setCopied] = useState(false);
  async function handleCopy() {
    try {
      await navigator.clipboard?.writeText(value);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }
  return (
    <div className="afk-chat-trace-io-block" data-error={isError || undefined}>
      <div className="afk-chat-trace-io-head">
        <span>{label}</span>
        <button
          type="button"
          className="afk-chat-trace-io-copy"
          aria-label={`复制${label}`}
          title={copied ? '已复制' : `复制${label}`}
          onClick={event => {
            event.preventDefault();
            event.stopPropagation();
            void handleCopy();
          }}
        >
          {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="afk-chat-trace-io-pre"><code>{value}</code></pre>
    </div>
  );
}

export function ConnectorTraces({ traces, defaultOpen }: { traces: readonly ConnectorTrace[]; defaultOpen?: boolean }) {
  const hasRunning = traces.some(trace => trace.status === 'running');
  const [expanded, setExpanded] = useState(defaultOpen ?? false);
  useEffect(() => {
    if (defaultOpen !== undefined) return;
    if (!hasRunning && traces.length > 0) setExpanded(false);
  }, [hasRunning, traces.length, defaultOpen]);

  if (!traces.length) return null;
  const summary = connectorTraceSummary(traces);
  const failed = traces.some(trace => trace.status === 'error');
  return (
    <details
      className="afk-chat-trace-group"
      data-running={hasRunning || undefined}
      data-error={failed || undefined}
      open={expanded}
      onToggle={event => setExpanded(event.currentTarget.open)}
      aria-label="连接器调用过程"
    >
      <summary className="afk-chat-trace-summary">
        <span className="afk-chat-trace-icon" aria-hidden="true">
          {hasRunning ? <span className="afk-chat-thinking-dot" /> : <Wrench size={12} />}
        </span>
        <span className="afk-chat-trace-summary-text">{summary}</span>
        <ChevronRight size={14} className="afk-chat-trace-chevron" aria-hidden="true" />
      </summary>
      <ul className="afk-chat-connector-traces" aria-label="连接器调用轨迹">
        {traces.map(trace => {
          const duration = formatTraceDuration(trace.durationMs);
          const hasInput = trace.input !== undefined && trace.input !== '';
          const hasOutput = trace.output !== undefined && trace.output !== '';
          const hasDetail = hasInput || hasOutput;
          const label = connectorTraceActionLabel(trace.displayName, trace.action);
          return (
            <li key={trace.callId ?? `${trace.connectorId}:${trace.action}`} data-status={trace.status}>
              <span className="afk-chat-trace-icon" aria-hidden="true">
                <Wrench size={11} />
              </span>
              <div className="afk-chat-trace-item-body">
                {hasDetail ? (
                  <details className="afk-chat-trace-step">
                    <summary className="afk-chat-trace-step-head">
                      <span className="afk-chat-trace-item-title">{label}</span>
                      {duration && <span className="afk-chat-trace-duration">{duration}</span>}
                      {trace.status === 'error' && <span className="afk-chat-trace-badge" data-status="error">失败</span>}
                      <ChevronRight size={13} className="afk-chat-trace-step-chevron" aria-hidden="true" />
                    </summary>
                    <div className="afk-chat-trace-io">
                      {hasInput && <TracePayloadBlock label="输入" value={trace.input!} />}
                      {hasOutput && (
                        <TracePayloadBlock
                          label="输出"
                          value={trace.output!}
                          isError={trace.status === 'error'}
                        />
                      )}
                    </div>
                  </details>
                ) : (
                  <span className="afk-chat-trace-item-line">
                    <span className="afk-chat-trace-item-title">{label}</span>
                    {duration && <span className="afk-chat-trace-duration">{duration}</span>}
                    {trace.status === 'error' && <span className="afk-chat-trace-badge" data-status="error">失败</span>}
                  </span>
                )}
                {trace.status === 'error' && trace.message && !hasOutput && (
                  <small className="afk-chat-trace-item-msg">{trace.message}</small>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
