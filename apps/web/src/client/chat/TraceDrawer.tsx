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
import { ConsoleIcon } from '../ConsoleIcon.js';
import {
  connectorTraceActionLabel,
  connectorTraceSummary,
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

type ConsoleIconName = Parameters<typeof ConsoleIcon>[0]['name'];

const CONNECTOR_ICON_ALIASES: Array<[RegExp, ConsoleIconName]> = [
  [/gmail|google[_-]?mail/, 'gmail'],
  [/notion/, 'notion'],
  [/github/, 'github'],
  [/gitlab/, 'gitlab'],
  [/calendar/, 'google-calendar'],
  [/drive/, 'google-drive'],
  [/linear/, 'linear'],
  [/vercel/, 'vercel'],
  [/cloudflare/, 'cloudflare'],
  [/figma/, 'figma'],
  [/stripe/, 'stripe'],
  [/sentry/, 'sentry'],
  [/atlassian|jira|confluence/, 'atlassian'],
  [/datadog/, 'datadog'],
  [/grafana/, 'grafana'],
  [/airtable/, 'airtable'],
  [/clickup/, 'clickup'],
  [/sanity/, 'sanity'],
  [/amplitude/, 'amplitude'],
  [/canva/, 'canva'],
  [/intercom/, 'intercom'],
  [/paypal/, 'paypal'],
  [/webflow/, 'webflow'],
  [/postman/, 'postman'],
  [/netlify/, 'netlify'],
  [/neon/, 'neon'],
  [/prisma/, 'prisma'],
  [/zapier/, 'zapier'],
  [/miro/, 'miro'],
  [/context7/, 'context7'],
  [/granola/, 'granola'],
  [/fireflies/, 'fireflies'],
  [/railway/, 'railway'],
];

function resolveConnectorIconName(trace: Pick<ConnectorTrace, 'connectorId' | 'displayName' | 'action'>): ConsoleIconName | undefined {
  const haystack = `${trace.connectorId} ${trace.displayName} ${trace.action}`.toLowerCase();
  for (const [pattern, iconName] of CONNECTOR_ICON_ALIASES) {
    if (pattern.test(haystack)) return iconName;
  }
  return undefined;
}

function TraceBrandIcon({ trace, size = 14 }: { trace: ConnectorTrace; size?: number }) {
  if (trace.status === 'running') return <span className="afk-chat-thinking-dot" aria-hidden="true" />;
  if (trace.status === 'error') return <AlertCircle size={size} className="afk-chat-trace-glyph" data-kind="error" aria-hidden="true" />;
  const connectorIcon = resolveConnectorIconName(trace);
  if (connectorIcon) {
    return <ConsoleIcon name={connectorIcon} size={size} />;
  }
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

function tryParseJson(value: string): unknown | undefined {
  const trimmed = value.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function unwrapMcpEnvelope(parsed: unknown, depth = 0): unknown {
  if (depth >= 3 || !isRecord(parsed)) return parsed;
  if (Array.isArray(parsed.content)) {
    const texts = parsed.content
      .filter((item): item is { type: string; text: string } => isRecord(item) && item.type === 'text' && typeof item.text === 'string')
      .map(item => item.text.trim())
      .filter(Boolean);
    if (texts.length === 1) {
      const inner = tryParseJson(texts[0]);
      if (inner !== undefined) return unwrapMcpEnvelope(inner, depth + 1);
    }
  }
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function formatShortDate(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw.trim();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${month}月${day}日 ${hh}:${mm}`;
}

function cleanSenderName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const match = raw.match(/^\s*"?([^"<]+?)"?\s*<[^>]+>\s*$/);
  return (match?.[1] ?? raw).trim();
}

function cleanHighlightText(raw: string): string {
  return raw
    .replace(/\*\*/g, '')
    .replace(/\s*---+\s*/g, ' · ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractSingleEmail(parsed: unknown): Record<string, unknown> | undefined {
  if (!isRecord(parsed)) return undefined;
  const candidate = isRecord(parsed.message) ? parsed.message : parsed;
  if (('subject' in candidate || 'from' in candidate) && ('body' in candidate || 'snippet' in candidate)) {
    return candidate;
  }
  return undefined;
}

const PARAM_LABELS: Record<string, string> = {
  query: '检索词',
  q: '检索词',
  maxResults: '返回上限',
  page_size: '返回上限',
  id: '目标 ID',
  messageId: '邮件 ID',
  message_id: '邮件 ID',
  pageId: '页面 ID',
  page_id: '页面 ID',
  command: '执行命令',
  cmd: '执行命令',
  file_path: '文件路径',
  path: '路径',
  url: '链接',
  title: '标题',
  pattern: '匹配模式',
};

function renderValueCell(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function StructuredParameters({ data }: { data: Record<string, unknown> }) {
  const entries = Object.entries(data);
  if (!entries.length) return <p className="afk-chat-inspector-muted">无参数</p>;
  return (
    <dl className="afk-chat-kv-list">
      {entries.map(([key, value]) => {
        const display = renderValueCell(value);
        const isMono = key === 'id' || key === 'messageId' || key === 'message_id' || key === 'pageId' || key === 'page_id' || key === 'command' || key === 'cmd' || key === 'file_path' || key === 'path';
        return (
          <div key={key} className="afk-chat-kv-row">
            <dt title={key}>{PARAM_LABELS[key] ?? key}</dt>
            <dd className={isMono ? 'afk-code' : undefined}>{display}</dd>
          </div>
        );
      })}
    </dl>
  );
}

function extractEmailList(parsed: unknown): Array<Record<string, unknown>> | undefined {
  if (!isRecord(parsed) || !Array.isArray(parsed.messages)) return undefined;
  const items = parsed.messages.filter(isRecord);
  if (!items.length) return undefined;
  const looksLikeEmail = items.some(item => 'subject' in item || 'from' in item || 'snippet' in item);
  return looksLikeEmail ? items : undefined;
}

function extractGenericItems(parsed: unknown): Array<Record<string, unknown>> | undefined {
  const list = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.results)
      ? parsed.results
      : isRecord(parsed) && Array.isArray(parsed.items)
        ? parsed.items
        : undefined;
  if (!list?.length) return undefined;
  const records = list.filter(isRecord);
  return records.length ? records : undefined;
}

function pickTitle(item: Record<string, unknown>): string | undefined {
  for (const key of ['title', 'subject', 'name']) {
    const val = item[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

function pickSummary(item: Record<string, unknown>): string | undefined {
  for (const key of ['snippet', 'summary', 'description', 'highlight', 'text']) {
    const val = item[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

function StructuredResult({ parsed }: { parsed: unknown }) {
  const singleEmail = extractSingleEmail(parsed);
  if (singleEmail) {
    const subject = typeof singleEmail.subject === 'string' && singleEmail.subject.trim()
      ? singleEmail.subject.trim()
      : '（无主题）';
    const sender = cleanSenderName(singleEmail.from);
    const date = formatShortDate(singleEmail.date);
    const labels = Array.isArray(singleEmail.labelIds)
      ? singleEmail.labelIds.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).slice(0, 4)
      : [];
    const body = typeof singleEmail.body === 'string' && singleEmail.body.trim()
      ? singleEmail.body.replace(/\r\n/g, '\n').trim()
      : typeof singleEmail.snippet === 'string'
        ? singleEmail.snippet.trim()
        : '';
    return (
      <article className="afk-chat-result-card afk-chat-email-detail" aria-label="邮件详情">
        <div className="afk-chat-result-card-top">
          <strong className="afk-chat-result-card-title">{subject}</strong>
          {date && <span className="afk-chat-result-card-meta">{date}</span>}
        </div>
        {sender && <div className="afk-chat-result-card-sub">{sender}</div>}
        {labels.length > 0 && (
          <div className="afk-chat-result-tags">
            {labels.map(label => <span key={label} className="afk-chat-result-tag">{label}</span>)}
          </div>
        )}
        {body && <div className="afk-chat-email-body">{body}</div>}
      </article>
    );
  }

  const emails = extractEmailList(parsed);
  if (emails) {
    return (
      <ul className="afk-chat-result-cards" aria-label="邮件结果列表">
        {emails.map((mail, idx) => {
          const subject = typeof mail.subject === 'string' && mail.subject.trim() ? mail.subject.trim() : '（无主题）';
          const sender = cleanSenderName(mail.from);
          const date = formatShortDate(mail.date);
          const snippet = typeof mail.snippet === 'string' ? mail.snippet.trim() : '';
          return (
            <li key={String(mail.id ?? idx)} className="afk-chat-result-card">
              <div className="afk-chat-result-card-top">
                <strong className="afk-chat-result-card-title">{subject}</strong>
                {date && <span className="afk-chat-result-card-meta">{date}</span>}
              </div>
              {sender && <div className="afk-chat-result-card-sub">{sender}</div>}
              {snippet && <p className="afk-chat-result-card-snippet">{snippet}</p>}
            </li>
          );
        })}
      </ul>
    );
  }

  const items = extractGenericItems(parsed);
  if (items) {
    return (
      <ul className="afk-chat-result-cards" aria-label="结果列表">
        {items.map((item, idx) => {
          const title = pickTitle(item) ?? `结果 ${idx + 1}`;
          const rawSummary = pickSummary(item);
          const summary = rawSummary ? cleanHighlightText(rawSummary) : undefined;
          const url = typeof item.url === 'string' && /^https?:\/\//i.test(item.url) ? item.url : undefined;
          const path = typeof item.path === 'string' && item.path.trim() ? item.path.trim() : undefined;
          const date = formatShortDate(item.timestamp ?? item.date ?? item.updatedAt);
          return (
            <li key={String(item.id ?? idx)} className="afk-chat-result-card">
              <div className="afk-chat-result-card-top">
                {url ? (
                  <a href={url} target="_blank" rel="noopener noreferrer" className="afk-chat-result-card-link">
                    {title}
                  </a>
                ) : (
                  <strong className="afk-chat-result-card-title">{title}</strong>
                )}
                {date && <span className="afk-chat-result-card-meta">{date}</span>}
              </div>
              {path && <div className="afk-chat-result-card-sub">{path}</div>}
              {summary && <p className="afk-chat-result-card-snippet">{summary}</p>}
            </li>
          );
        })}
      </ul>
    );
  }

  if (isRecord(parsed)) {
    return <StructuredParameters data={parsed} />;
  }

  return null;
}

function TracePayloadBlock({
  label,
  value,
  isError,
  kind,
}: {
  label: string;
  value: string;
  isError?: boolean;
  kind: 'input' | 'output' | 'message';
}) {
  const [copied, setCopied] = useState(false);
  const rawParsed = kind !== 'message' ? tryParseJson(value) : undefined;
  const parsed = kind === 'output' && rawParsed !== undefined ? unwrapMcpEnvelope(rawParsed) : rawParsed;
  const hasStructured = kind === 'input'
    ? isRecord(parsed)
    : kind === 'output'
      ? Boolean(extractSingleEmail(parsed) || extractEmailList(parsed) || extractGenericItems(parsed) || isRecord(parsed))
      : false;
  const [viewMode, setViewMode] = useState<'formatted' | 'raw'>(hasStructured ? 'formatted' : 'raw');

  useEffect(() => {
    setViewMode(hasStructured ? 'formatted' : 'raw');
  }, [value, hasStructured]);

  const rawFormatted = parsed !== undefined ? JSON.stringify(parsed, null, 2) : value;

  async function handleCopy() {
    try {
      await navigator.clipboard?.writeText(rawFormatted);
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
        {hasStructured && (
          <div className="afk-chat-view-switch" role="tablist" aria-label={`${label}显示方式`}>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'formatted'}
              data-active={viewMode === 'formatted' || undefined}
              onClick={() => setViewMode('formatted')}
            >
              视图
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'raw'}
              data-active={viewMode === 'raw' || undefined}
              onClick={() => setViewMode('raw')}
            >
              JSON
            </button>
          </div>
        )}
      </header>
      {viewMode === 'formatted' && hasStructured ? (
        kind === 'input' && isRecord(parsed) ? (
          <StructuredParameters data={parsed} />
        ) : (
          <StructuredResult parsed={parsed} />
        )
      ) : (
        <div className="afk-chat-inspector-code-wrap">
          <button
            type="button"
            className="afk-chat-code-copy-btn"
            aria-label={`复制${label}`}
            title={copied ? '已复制' : `复制${label}`}
            data-copied={copied || undefined}
            onClick={() => void handleCopy()}
          >
            {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
          <pre className="afk-chat-inspector-pre"><code>{rawFormatted}</code></pre>
        </div>
      )}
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
                    <TraceBrandIcon trace={trace} size={14} />
                  </span>
                  <span className="afk-chat-trace-row-label">{label}</span>
                  <span className="afk-chat-trace-row-spacer" />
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
            <span className="afk-chat-inspector-brand-badge" aria-hidden="true">
              <TraceBrandIcon trace={trace} size={17} />
            </span>
            <div className="afk-chat-inspector-title-text">
              <strong title={label}>{label}</strong>
              <div className="afk-chat-inspector-meta">
                {trace.displayName && <span>{trace.displayName}</span>}
                <span className="afk-chat-inspector-dot" aria-hidden="true">·</span>
                <span className="afk-chat-inspector-status" data-status={trace.status}>{statusText}</span>
                {duration && (
                  <>
                    <span className="afk-chat-inspector-dot" aria-hidden="true">·</span>
                    <span className="afk-chat-trace-duration">{duration}</span>
                  </>
                )}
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
          {hasInput && <TracePayloadBlock kind="input" label="参数" value={trace.input!} />}
          {hasOutput && (
            <TracePayloadBlock
              kind="output"
              label="结果"
              value={trace.output!}
              isError={trace.status === 'error'}
            />
          )}
          {!hasOutput && trace.message && (
            <TracePayloadBlock
              kind="message"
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
