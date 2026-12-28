export interface ToolViewFields {
  title?: string;
  subtitle?: string;
  date?: string;
  url?: string;
  summary?: string;
  body?: string;
  tags?: string;
}

export interface ToolViewSchema {
  /** Action name substring tokens separated by "|" (matched case-insensitively, ReDoS-safe). */
  match: string;
  view: 'list' | 'detail' | 'kv';
  /** Optional dot-path to the payload root (e.g. "message", "results"). */
  root?: string;
  fields?: ToolViewFields;
  /** Optional inline row summary template (supports {{count}}, {{title}}, {{subtitle}}, {{date}}). */
  summaryTemplate?: string;
  /** Optional parameter label overrides for input key-value tables. */
  paramLabels?: Record<string, string>;
}

export interface ToolViewCardItem {
  id?: string;
  title?: string;
  subtitle?: string;
  date?: string;
  url?: string;
  summary?: string;
  body?: string;
  tags?: string[];
}

export interface ToolViewKvEntry {
  key: string;
  label: string;
  value: string;
  mono: boolean;
}

export type ToolViewModel =
  | { kind: 'list'; items: ToolViewCardItem[]; totalCount?: number; truncated?: boolean; rawFormatted: string }
  | { kind: 'detail'; item: ToolViewCardItem; rawFormatted: string }
  | { kind: 'kv'; entries: ToolViewKvEntry[]; rawFormatted: string }
  | { kind: 'raw'; text: string };

/**
 * Declarative field-mapping overrides for connectors with custom shapes.
 * Add a few lines here (no JSX) to customize any new connector action.
 */
export const TOOL_VIEW_SCHEMAS: readonly ToolViewSchema[] = [
  {
    match: 'gmail_get_message|read_message',
    view: 'detail',
    root: 'message',
    fields: { title: 'subject', subtitle: 'from', date: 'date', tags: 'labelIds', body: 'body' },
    summaryTemplate: '{{title}}',
  },
  {
    match: 'gmail_list_messages|search_messages',
    view: 'list',
    root: 'messages',
    fields: { title: 'subject', subtitle: 'from', date: 'date', summary: 'snippet' },
    summaryTemplate: '找到 {{count}} 封邮件',
  },
  {
    match: 'notion-search',
    view: 'list',
    root: 'results',
    fields: { title: 'title', url: 'url', subtitle: 'path', date: 'timestamp', summary: 'highlight' },
    summaryTemplate: '找到 {{count}} 篇文档',
  },
];

const ARRAY_CANDIDATE_KEYS = [
  'results',
  'items',
  'messages',
  'issues',
  'events',
  'files',
  'repos',
  'pages',
  'rows',
  'data',
  'records',
  'entries',
] as const;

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

const MONO_KEYS = new Set([
  'id',
  'messageId',
  'message_id',
  'pageId',
  'page_id',
  'command',
  'cmd',
  'file_path',
  'path',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function tryParseJson(value: string): unknown | undefined {
  const trimmed = value.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Recovers complete inner JSON from previously hard-truncated MCP envelopes where
 * `content[0].text` is intact but trailing `structuredContent` was sliced mid-JSON.
 */
function tryExtractTruncatedMcpText(raw: string): unknown | undefined {
  const marker = /"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"/;
  const match = marker.exec(raw);
  if (!match) return undefined;
  const start = match.index + match[0].length;
  let escaped = false;
  let end = -1;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      end = i;
      break;
    }
  }
  if (end === -1) return undefined;
  try {
    const decoded = JSON.parse(`"${raw.slice(start, end)}"`) as unknown;
    if (typeof decoded !== 'string') return undefined;
    const inner = tryParseJson(decoded);
    return inner !== undefined ? unwrapToolPayload(inner) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Layer 1: Standard MCP envelope unwrapping.
 * Prefers `structuredContent`, otherwise recursively unwraps JSON stored in `content[].text`.
 */
export function unwrapToolPayload(parsed: unknown, depth = 0): unknown {
  if (depth >= 3 || !isRecord(parsed)) return parsed;
  if ('structuredContent' in parsed && parsed.structuredContent !== undefined) {
    return unwrapToolPayload(parsed.structuredContent, depth + 1);
  }
  if (Array.isArray(parsed.content)) {
    const texts = parsed.content
      .filter((item): item is { type: string; text: string } => isRecord(item) && item.type === 'text' && typeof item.text === 'string')
      .map(item => item.text.trim())
      .filter(Boolean);
    if (texts.length === 1) {
      const inner = tryParseJson(texts[0]);
      if (inner !== undefined) return unwrapToolPayload(inner, depth + 1);
    }
  }
  return parsed;
}

function getByPath(root: unknown, path?: string): unknown {
  if (!path) return root;
  let current: unknown = root;
  for (const part of path.split('.')) {
    if (!isRecord(current) || !(part in current)) return undefined;
    current = current[part];
  }
  return current;
}

function cleanSenderName(raw: string): string {
  const match = raw.match(/^\s*"?([^"<]+?)"?\s*<[^>]+>\s*$/);
  return (match?.[1] ?? raw).trim();
}

function cleanSummaryText(raw: string): string {
  return raw
    .replace(/\*\*/g, '')
    .replace(/\s*---+\s*/g, ' · ')
    .replace(/\s+/g, ' ')
    .trim();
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

function pickString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function pickTags(record: Record<string, unknown>, key?: string): string[] | undefined {
  const candidates = key ? [key] : ['labelIds', 'labels', 'tags'];
  for (const candidate of candidates) {
    const raw = record[candidate];
    if (!Array.isArray(raw)) continue;
    const tags = raw
      .map(item => (typeof item === 'string' ? item : isRecord(item) && typeof item.name === 'string' ? item.name : ''))
      .map(s => s.trim())
      .filter(Boolean)
      .slice(0, 4);
    if (tags.length) return tags;
  }
  return undefined;
}

function pickUrl(record: Record<string, unknown>, key?: string): string | undefined {
  const candidates = key ? [key] : ['url', 'html_url', 'webUrl', 'link'];
  for (const candidate of candidates) {
    const raw = record[candidate];
    if (typeof raw === 'string' && /^https?:\/\//i.test(raw.trim())) return raw.trim();
  }
  return undefined;
}

function mapRecordToCard(record: Record<string, unknown>, fields?: ToolViewFields): ToolViewCardItem {
  const title = fields?.title ? pickString(record, [fields.title]) : pickString(record, ['title', 'subject', 'name', 'summary']);
  const rawSubtitle = fields?.subtitle
    ? pickString(record, [fields.subtitle])
    : pickString(record, ['from', 'author', 'path', 'owner', 'channel', 'location']);
  const subtitle = rawSubtitle ? cleanSenderName(rawSubtitle) : undefined;
  const dateRaw = fields?.date
    ? record[fields.date]
    : record.timestamp ?? record.date ?? record.updatedAt ?? record.updated_at ?? record.createdAt ?? record.created_at ?? record.start;
  const date = formatShortDate(dateRaw);
  const url = pickUrl(record, fields?.url);
  const rawSummary = fields?.summary
    ? pickString(record, [fields.summary])
    : pickString(record, ['snippet', 'highlight', 'summary', 'description']);
  const summary = rawSummary ? cleanSummaryText(rawSummary) : undefined;
  const rawBody = fields?.body ? pickString(record, [fields.body]) : pickString(record, ['body', 'content', 'markdown']);
  const body = rawBody ? rawBody.replace(/\r\n/g, '\n').trim() : undefined;
  const tags = pickTags(record, fields?.tags);
  const id = typeof record.id === 'string' || typeof record.id === 'number' ? String(record.id) : undefined;
  return {
    ...(id ? { id } : {}),
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    ...(date ? { date } : {}),
    ...(url ? { url } : {}),
    ...(summary ? { summary } : {}),
    ...(body ? { body } : {}),
    ...(tags?.length ? { tags } : {}),
  };
}

function findPrimaryArray(parsed: unknown): { items: Record<string, unknown>[]; totalCount?: number; truncated?: boolean } | undefined {
  if (Array.isArray(parsed)) {
    const records = parsed.filter(isRecord);
    return records.length ? { items: records } : undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const totalCount = typeof parsed._totalCount === 'number' ? parsed._totalCount : undefined;
  const truncated = parsed._truncated === true ? true : undefined;
  for (const key of ARRAY_CANDIDATE_KEYS) {
    const val = parsed[key];
    if (Array.isArray(val)) {
      const records = val.filter(isRecord);
      if (records.length) return { items: records, totalCount, truncated };
    }
  }
  return undefined;
}

function looksLikeDetailObject(record: Record<string, unknown>): boolean {
  const hasTitle = Boolean(pickString(record, ['subject', 'title', 'name']));
  const hasContent = Boolean(pickString(record, ['body', 'snippet', 'description', 'content', 'summary']));
  const hasMeta = Boolean(pickString(record, ['from', 'author', 'date', 'timestamp', 'url', 'html_url']));
  return hasTitle && (hasContent || hasMeta);
}

function formatValueCell(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function toKvEntries(record: Record<string, unknown>, customLabels?: Record<string, string>): ToolViewKvEntry[] {
  return Object.entries(record)
    .filter(([key]) => !key.startsWith('_'))
    .map(([key, value]) => ({
      key,
      label: customLabels?.[key] ?? PARAM_LABELS[key] ?? key,
      value: formatValueCell(value),
      mono: MONO_KEYS.has(key),
    }));
}

function matchSchema(action: string, extraSchemas?: readonly ToolViewSchema[]): ToolViewSchema | undefined {
  const normalized = action.trim().toLowerCase();
  const candidates = extraSchemas?.length ? [...extraSchemas, ...TOOL_VIEW_SCHEMAS] : TOOL_VIEW_SCHEMAS;
  return candidates.find(schema =>
    schema.match
      .split('|')
      .map(token => token.trim().toLowerCase())
      .filter(Boolean)
      .some(token => normalized.includes(token)),
  );
}

function formatSummaryTemplate(template: string, vars: Record<string, string | number | undefined>): string | undefined {
  let hasValue = false;
  const rendered = template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => {
    const val = vars[key];
    if (val === undefined || val === '') return '';
    hasValue = true;
    return String(val);
  }).trim();
  return hasValue && rendered ? rendered.slice(0, 60) : undefined;
}

/**
 * Layer 2 + Layer 3: Schema-driven (connector config -> built-in default) or shape-inferred view model resolution.
 */
export function resolveToolView(
  action: string,
  rawValue: string,
  kind: 'input' | 'output' | 'message',
  extraSchemas?: readonly ToolViewSchema[],
): ToolViewModel {
  if (kind === 'message') return { kind: 'raw', text: rawValue };
  const rawParsed = tryParseJson(rawValue);
  const parsed = rawParsed !== undefined
    ? (kind === 'output' ? unwrapToolPayload(rawParsed) : rawParsed)
    : (kind === 'output' ? tryExtractTruncatedMcpText(rawValue) : undefined);
  if (parsed === undefined) return { kind: 'raw', text: rawValue };
  const rawFormatted = JSON.stringify(parsed, null, 2);
  const schema = matchSchema(action, extraSchemas);

  if (kind === 'input') {
    if (isRecord(parsed)) {
      return { kind: 'kv', entries: toKvEntries(parsed, schema?.paramLabels), rawFormatted };
    }
    return { kind: 'raw', text: rawFormatted };
  }

  // Output: try declarative schema first (external connector config overrides built-ins).
  if (schema) {
    const target = getByPath(parsed, schema.root) ?? parsed;
    if (schema.view === 'detail' && isRecord(target)) {
      return { kind: 'detail', item: mapRecordToCard(target, schema.fields), rawFormatted };
    }
    if (schema.view === 'list' && Array.isArray(target)) {
      const items = target.filter(isRecord).map(rec => mapRecordToCard(rec, schema.fields));
      if (items.length) {
        const meta = isRecord(parsed) ? parsed : undefined;
        return {
          kind: 'list',
          items,
          ...(typeof meta?._totalCount === 'number' ? { totalCount: meta._totalCount } : {}),
          ...(meta?._truncated === true ? { truncated: true } : {}),
          rawFormatted,
        };
      }
    }
    if (schema.view === 'kv' && isRecord(target)) {
      return { kind: 'kv', entries: toKvEntries(target, schema.paramLabels), rawFormatted };
    }
  }

  // Output: zero-config generic shape inference.
  const listMatch = findPrimaryArray(parsed);
  if (listMatch) {
    const items = listMatch.items.map(rec => mapRecordToCard(rec));
    return {
      kind: 'list',
      items,
      ...(listMatch.totalCount !== undefined ? { totalCount: listMatch.totalCount } : {}),
      ...(listMatch.truncated ? { truncated: true } : {}),
      rawFormatted,
    };
  }

  if (isRecord(parsed)) {
    const innerMsg = isRecord(parsed.message) ? parsed.message : parsed;
    if (looksLikeDetailObject(innerMsg)) {
      return { kind: 'detail', item: mapRecordToCard(innerMsg), rawFormatted };
    }
    return { kind: 'kv', entries: toKvEntries(parsed), rawFormatted };
  }

  return { kind: 'raw', text: rawFormatted };
}

/**
 * Produces a concise, human-readable outcome summary for an inline tool row.
 * Never falls back to raw input parameters, query strings, IDs, or `{}`.
 */
export function summarizeToolOutcome(
  action: string,
  trace: { status: 'running' | 'done' | 'error'; summary?: string; output?: string },
  extraSchemas?: readonly ToolViewSchema[],
): string | undefined {
  if (trace.summary?.trim()) return trace.summary.trim().replace(/\s+/g, ' ').slice(0, 60);
  if (trace.status === 'running' || !trace.output?.trim()) return undefined;
  if (trace.status === 'error') return undefined;
  const schema = matchSchema(action, extraSchemas);
  const view = resolveToolView(action, trace.output, 'output', extraSchemas);
  if (view.kind === 'list') {
    const count = view.totalCount ?? view.items.length;
    if (count <= 0) return undefined;
    if (schema?.summaryTemplate) {
      return formatSummaryTemplate(schema.summaryTemplate, { count }) ?? `找到 ${count} 条`;
    }
    return `找到 ${count} 条`;
  }
  if (view.kind === 'detail') {
    if (schema?.summaryTemplate) {
      return formatSummaryTemplate(schema.summaryTemplate, {
        title: view.item.title,
        subtitle: view.item.subtitle,
        date: view.item.date,
      }) ?? view.item.title?.trim().slice(0, 60);
    }
    return view.item.title?.trim().slice(0, 60);
  }
  return undefined;
}

function truncateStringsInside(value: unknown, maxStringLen: number): unknown {
  if (typeof value === 'string') {
    return value.length > maxStringLen ? `${value.slice(0, maxStringLen)}…` : value;
  }
  if (Array.isArray(value)) return value.map(item => truncateStringsInside(item, maxStringLen));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = truncateStringsInside(v, maxStringLen);
    return out;
  }
  return value;
}

/**
 * Safely bounds tool JSON payloads by trimming array entries instead of slicing mid-JSON.
 * Unwraps MCP text envelopes so downstream consumers always receive valid JSON.
 */
export function truncateToolJson(value: string, maxChars = 8_000): string {
  const rawParsed = tryParseJson(value);
  const unwrapped = rawParsed !== undefined ? unwrapToolPayload(rawParsed) : tryExtractTruncatedMcpText(value);
  if (unwrapped === undefined) {
    return value.length > maxChars ? `${value.slice(0, maxChars)}…[truncated]` : value;
  }
  const direct = JSON.stringify(unwrapped);
  if (direct.length <= maxChars) return direct;

  // Trim primary array field inside an object while keeping valid JSON.
  if (isRecord(unwrapped)) {
    for (const key of ARRAY_CANDIDATE_KEYS) {
      const arr = unwrapped[key];
      if (!Array.isArray(arr) || arr.length === 0) continue;
      const total = arr.length;
      const trimmedArr: unknown[] = [];
      for (const item of arr) {
        const candidateItem = truncateStringsInside(item, 600);
        const nextArr = [...trimmedArr, candidateItem];
        const candidateObj = { ...unwrapped, [key]: nextArr, _truncated: true, _totalCount: total };
        if (JSON.stringify(candidateObj).length > maxChars) break;
        trimmedArr.push(candidateItem);
      }
      if (trimmedArr.length > 0) {
        return JSON.stringify({ ...unwrapped, [key]: trimmedArr, _truncated: true, _totalCount: total });
      }
    }
  }

  // Trim top-level array while keeping valid JSON.
  if (Array.isArray(unwrapped)) {
    const kept: unknown[] = [];
    for (const item of unwrapped) {
      const candidateItem = truncateStringsInside(item, 600);
      const candidate = [...kept, candidateItem];
      if (JSON.stringify(candidate).length > maxChars) break;
      kept.push(candidateItem);
    }
    if (kept.length > 0) return JSON.stringify(kept);
  }

  // Fallback: shorten individual long strings inside the object so JSON stays valid.
  const shrunk = truncateStringsInside(unwrapped, 1_500);
  const shrunkStr = JSON.stringify(shrunk);
  if (shrunkStr.length <= maxChars) return shrunkStr;
  return direct.length > maxChars ? `${direct.slice(0, maxChars)}…[truncated]` : direct;
}
