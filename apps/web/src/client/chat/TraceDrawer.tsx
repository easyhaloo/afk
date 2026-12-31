import { useEffect, useId, useRef, useState } from 'react';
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
import { resolveToolView, summarizeToolOutcome, type ToolViewCardItem, type ToolViewKvEntry, type ToolViewSchema } from '../../toolView.js';
import { RepoMetaBar, formatRelativeTime, visibilityLabel } from '../RepoMetaBar.js';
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

function useLiveElapsedMs(active: boolean, baseMs = 0): number {
  const startRef = useRef<number | null>(null);
  const [elapsed, setElapsed] = useState<number>(baseMs);

  useEffect(() => {
    if (!active) {
      startRef.current = null;
      setElapsed(baseMs);
      return;
    }
    if (startRef.current === null) {
      startRef.current = Date.now() - Math.max(0, baseMs);
    }
    const tick = () => {
      if (startRef.current !== null) {
        setElapsed(Math.max(0, Date.now() - startRef.current));
      }
    };
    tick();
    const timer = window.setInterval(tick, 100);
    return () => window.clearInterval(timer);
  }, [active, baseMs]);

  return elapsed;
}

function LiveTraceDuration({
  active,
  durationMs,
}: {
  active: boolean;
  durationMs?: number;
}) {
  const liveMs = useLiveElapsedMs(active, durationMs ?? 0);
  const label = formatTraceDuration(active ? liveMs : durationMs);
  if (!label) return null;
  return (
    <span className="afk-chat-trace-duration" data-live={active || undefined}>
      {label}
    </span>
  );
}

function sumFinishedDuration(traces: readonly ConnectorTrace[]): number {
  let total = 0;
  for (const trace of traces) {
    if (trace.status !== 'running' && trace.durationMs !== undefined && Number.isFinite(trace.durationMs)) {
      total += trace.durationMs;
    }
  }
  return total;
}

function resolveGroupConnectorIcon(traces: readonly ConnectorTrace[]): ConsoleIconName | undefined {
  let shared: ConsoleIconName | undefined;
  for (const trace of traces) {
    const icon = resolveConnectorIconName(trace);
    if (!icon) return undefined;
    if (!shared) shared = icon;
    else if (shared !== icon) return undefined;
  }
  return shared;
}

function TraceBrandIcon({ trace, size = 14 }: { trace: ConnectorTrace; size?: number }) {
  if (trace.status === 'error') return <AlertCircle size={size} className="afk-chat-trace-glyph" data-kind="error" aria-hidden="true" />;
  const connectorIcon = resolveConnectorIconName(trace);
  if (connectorIcon) {
    return <ConsoleIcon name={connectorIcon} size={size} />;
  }
  if (trace.status === 'running') return <span className="afk-chat-thinking-dot" aria-hidden="true" />;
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

function KvTableView({ entries }: { entries: readonly ToolViewKvEntry[] }) {
  if (!entries.length) return <p className="afk-chat-inspector-muted">无参数</p>;
  return (
    <dl className="afk-chat-kv-list">
      {entries.map(entry => (
        <div key={entry.key} className="afk-chat-kv-row">
          <dt title={entry.key}>{entry.label}</dt>
          <dd className={entry.mono ? 'afk-code' : undefined}>{entry.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function buildSafeHtmlDocument(html: string): string {
  const isFullDoc = /^\s*(?:<!doctype\s+html\b|<html\b)/i.test(html);
  const baseHead = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><base target="_blank" rel="noopener noreferrer"><style>html,body{margin:0;padding:0;background:#fff;color:#111827;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;overflow-wrap:break-word;}img{max-width:100%;height:auto;}table{max-width:100%;}</style>`;
  if (isFullDoc) {
    if (/<head\b[^>]*>/i.test(html)) {
      return html.replace(/<head\b[^>]*>/i, match => `${match}${baseHead}`);
    }
    return html.replace(/<html\b[^>]*>/i, match => `${match}<head>${baseHead}</head>`);
  }
  return `<!doctype html><html lang="zh-CN"><head>${baseHead}</head><body>${html}</body></html>`;
}

function DetailCardView({ item }: { item: ToolViewCardItem }) {
  const title = item.title ?? '（无标题）';
  const body = item.body ?? item.summary;
  const isHtml = Boolean(body && item.bodyFormat === 'html');
  const [bodyMode, setBodyMode] = useState<'html' | 'text'>(isHtml ? 'html' : 'text');

  useEffect(() => {
    setBodyMode(isHtml ? 'html' : 'text');
  }, [body, isHtml]);

  return (
    <article className="afk-chat-result-card afk-chat-email-detail" aria-label="详情卡片">
      <div className="afk-chat-result-card-top">
        {item.url ? (
          <a href={item.url} target="_blank" rel="noopener noreferrer" className="afk-chat-result-card-link">
            {title}
          </a>
        ) : (
          <strong className="afk-chat-result-card-title">{title}</strong>
        )}
        {item.date && <span className="afk-chat-result-card-meta">{item.date}</span>}
      </div>
      {item.subtitle && <div className="afk-chat-result-card-sub">{item.subtitle}</div>}
      {item.tags && item.tags.length > 0 && (
        <div className="afk-chat-result-tags">
          {item.tags.map(tag => <span key={tag} className="afk-chat-result-tag">{tag}</span>)}
        </div>
      )}
      {body && (
        isHtml ? (
          <div className="afk-chat-email-body-wrap">
            <div className="afk-chat-email-body-head">
              <div className="afk-chat-view-switch" role="tablist" aria-label="正文显示方式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={bodyMode === 'html'}
                  data-active={bodyMode === 'html' || undefined}
                  onClick={() => setBodyMode('html')}
                >
                  HTML
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={bodyMode === 'text'}
                  data-active={bodyMode === 'text' || undefined}
                  onClick={() => setBodyMode('text')}
                >
                  原文
                </button>
              </div>
            </div>
            {bodyMode === 'html' ? (
              <iframe
                className="afk-chat-email-frame"
                title="内容 HTML 沙箱预览"
                srcDoc={buildSafeHtmlDocument(body)}
                sandbox=""
                referrerPolicy="no-referrer"
              />
            ) : (
              <div className="afk-chat-email-body">{body}</div>
            )}
          </div>
        ) : (
          <div className="afk-chat-email-body">{body}</div>
        )
      )}
    </article>
  );
}

function CardListView({
  items,
  totalCount,
  truncated,
}: {
  items: readonly ToolViewCardItem[];
  totalCount?: number;
  truncated?: boolean;
}) {
  const repositories = items.length > 0 && items.every(item => item.repository);
  const count = totalCount ?? items.length;
  const list = (
    <ul className="afk-chat-result-cards" aria-label="结果列表">
      {items.map((item, idx) => {
        const title = item.title ?? `结果 ${idx + 1}`;
        const repo = item.repository;
        const slash = repo ? title.indexOf('/') : -1;
        const name = slash < 0 ? title : <>
          <span className="afk-repo-owner">{title.slice(0, slash + 1)}</span><strong>{title.slice(slash + 1)}</strong>
        </>;
        return (
          <li key={item.id ?? idx} className="afk-chat-result-card">
            <div className="afk-chat-result-card-top">
              {item.url ? (
                <a href={item.url} target="_blank" rel="noopener noreferrer" className="afk-chat-result-card-link">
                  {name}
                </a>
              ) : (
                <strong className="afk-chat-result-card-title">{title}</strong>
              )}
              {repo?.visibility && <span className="afk-repo-visibility">{visibilityLabel(repo.visibility)}</span>}
              {repo?.archived && <span className="afk-repo-visibility">已归档</span>}
              {repo?.fork && <span className="afk-repo-visibility">Fork</span>}
              {item.date && <span className="afk-chat-result-card-meta">{item.date}</span>}
            </div>
            {item.subtitle && <div className="afk-chat-result-card-sub">{item.subtitle}</div>}
            {item.tags && item.tags.length > 0 && (
              <div className="afk-chat-result-tags">
                {item.tags.map(tag => <span key={tag} className="afk-chat-result-tag">{tag}</span>)}
              </div>
            )}
            {item.summary && <p className="afk-chat-result-card-snippet">{item.summary}</p>}
            {repo && <RepoMetaBar project={repo} issueCount={repo.issueCount} pullCount={repo.pullCount}
              combinedCount={repo.combinedCount} branchLabel={repo.defaultBranch} updated={formatRelativeTime(repo.updatedAt)}
              pullsUrl={item.url && `${item.url.replace(/\/$/, '')}/pulls`} />}
          </li>
        );
      })}
    </ul>
  );
  if (repositories) {
    return <div className="afk-chat-repo-results">
      <div className="afk-chat-repo-count">
        <strong>{count} 个仓库</strong>
        {count > items.length && <span>已显示 {items.length} 个</span>}
      </div>
      {list}
    </div>;
  }
  return (
    <>
      {list}
      {truncated && (
        <p className="afk-chat-result-truncated">
          {totalCount ? `已展示前 ${items.length} / ${totalCount} 条结果` : `已展示前 ${items.length} 条结果`}
        </p>
      )}
    </>
  );
}

function TracePayloadBlock({
  action,
  label,
  value,
  isError,
  kind,
  schemas,
}: {
  action: string;
  label: string;
  value: string;
  isError?: boolean;
  kind: 'input' | 'output' | 'message';
  schemas?: readonly ToolViewSchema[];
}) {
  const [copied, setCopied] = useState(false);
  const viewModel = resolveToolView(action, value, kind, schemas);
  const hasStructured = viewModel.kind !== 'raw';
  const [viewMode, setViewMode] = useState<'formatted' | 'raw'>(hasStructured ? 'formatted' : 'raw');

  useEffect(() => {
    setViewMode(hasStructured ? 'formatted' : 'raw');
  }, [value, hasStructured]);

  const rawText = viewModel.kind === 'raw' ? viewModel.text : viewModel.rawFormatted;

  async function handleCopy() {
    try {
      await navigator.clipboard?.writeText(rawText);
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
      {viewMode === 'formatted' && viewModel.kind !== 'raw' ? (
        viewModel.kind === 'kv' ? (
          <KvTableView entries={viewModel.entries} />
        ) : viewModel.kind === 'detail' ? (
          <DetailCardView item={viewModel.item} />
        ) : (
          <CardListView
            items={viewModel.items}
            totalCount={viewModel.totalCount}
            truncated={viewModel.truncated}
          />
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
          <pre className="afk-chat-inspector-pre"><code>{rawText}</code></pre>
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
  schemas,
  onInspectTrace,
}: {
  traces: readonly ConnectorTrace[];
  defaultOpen?: boolean;
  groupKey?: string;
  activeTraceKey?: string;
  schemas?: readonly ToolViewSchema[];
  onInspectTrace?: (selection: InspectedTraceSelection) => void;
}) {
  const hasRunning = traces.some(trace => trace.status === 'running');
  const [expanded, setExpanded] = useState(defaultOpen ?? hasRunning);
  const listId = useId();
  useEffect(() => {
    if (defaultOpen !== undefined) return;
    if (hasRunning) {
      setExpanded(true);
      return;
    }
    if (traces.length > 0) {
      const timer = window.setTimeout(() => setExpanded(false), 420);
      return () => window.clearTimeout(timer);
    }
  }, [hasRunning, traces.length, defaultOpen]);

  if (!traces.length) return null;
  const summary = connectorTraceSummary(traces);
  const groupDuration = formatGroupDuration(traces);
  const finishedGroupMs = sumFinishedDuration(traces);
  const activeRunBaseMs = traces.find(trace => trace.status === 'running')?.durationMs ?? 0;
  const liveGroupMs = useLiveElapsedMs(hasRunning, activeRunBaseMs);
  const groupDurationLabel = hasRunning
    ? formatTraceDuration(finishedGroupMs + liveGroupMs)
    : groupDuration;
  const failed = traces.some(trace => trace.status === 'error');
  const groupIcon = resolveGroupConnectorIcon(traces);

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
        {groupIcon
          ? <ConsoleIcon name={groupIcon} size={14} />
          : hasRunning && <span className="afk-chat-thinking-dot" aria-hidden="true" />}
        <span className={`afk-chat-trace-summary-text${hasRunning ? ' afk-chat-shimmer' : ''}`}>{summary}</span>
        {groupDurationLabel && (
          <span className="afk-chat-trace-duration" data-live={hasRunning || undefined}>
            {groupDurationLabel}
          </span>
        )}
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
              const outcomeSummary = summarizeToolOutcome(trace.action, trace, schemas);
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
                  {outcomeSummary ? (
                    <span className="afk-chat-trace-row-summary" title={outcomeSummary}>{outcomeSummary}</span>
                  ) : (
                    <span className="afk-chat-trace-row-spacer" />
                  )}
                  {trace.status === 'error' && <span className="afk-chat-trace-badge" data-status="error">失败</span>}
                  {(duration || trace.status === 'running') && (
                    <LiveTraceDuration active={trace.status === 'running'} durationMs={trace.durationMs} />
                  )}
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
  schemas,
  onSelect,
  onClose,
}: {
  selection?: InspectedTraceSelection;
  schemas?: readonly ToolViewSchema[];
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
          {hasInput && <TracePayloadBlock action={trace.action} kind="input" label="参数" value={trace.input!} schemas={schemas} />}
          {hasOutput && (
            <TracePayloadBlock
              action={trace.action}
              kind="output"
              label="结果"
              value={trace.output!}
              isError={trace.status === 'error'}
              schemas={schemas}
            />
          )}
          {!hasOutput && trace.message && (
            <TracePayloadBlock
              action={trace.action}
              kind="message"
              label={trace.status === 'error' ? '错误信息' : '摘要信息'}
              value={trace.message}
              isError={trace.status === 'error'}
              schemas={schemas}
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
