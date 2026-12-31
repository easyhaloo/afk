import { defaultListViews } from './toolViewPresets.js';

type FieldPath = string | readonly string[];
type MetadataIcon = 'scale' | 'git-fork' | 'star' | 'git-branch' | 'circle-dot' | 'git-pull-request';

export type MetadataField = {
  /** Dot path, or ordered fallback paths. */
  field: FieldPath;
  icon?: MetadataIcon;
  label?: string;
} & (
  | { type: 'text' | 'language' }
  | { type: 'relativeTime'; prefix?: string }
  | { type: 'number'; subtract?: string; combinedLabel?: string;
      missingLink?: { path: string; text: string; title: string } }
);

export interface MetadataItem {
  type: MetadataField['type'] | 'link';
  value: string | number;
  icon?: MetadataIcon;
  label?: string;
  prefix?: string;
  href?: string;
}

export interface ToolViewFields {
  title?: string;
  subtitle?: string;
  date?: string;
  url?: string;
  summary?: string;
  body?: string;
  /** Controls how detail body text is rendered: 'auto' detects HTML fragments safely. */
  bodyFormat?: 'auto' | 'html' | 'text';
  tags?: string;
}

export interface ToolViewSchema {
  /** Action name substring tokens separated by "|" (matched case-insensitively, ReDoS-safe). */
  match: string;
  view: 'list' | 'detail' | 'kv';
  /** Optional dot-path to the payload root (e.g. "message", "results"). */
  root?: string;
  fields?: ToolViewFields;
  listLabel?: string;
  totalField?: string;
  titleSeparator?: string;
  badges?: readonly { field: FieldPath; labels: Record<string, string> }[];
  metadata?: readonly MetadataField[];
  /** Optional inline row summary template (supports {{count}}, {{title}}, {{subtitle}}, {{date}}). */
  summaryTemplate?: string;
  /** Optional parameter label overrides for input key-value tables. */
  paramLabels?: Record<string, string>;
}

export interface ToolViewCardItem {
  titlePrefix?: string;
  badges?: string[];
  metadata?: MetadataItem[];
  id?: string;
  title?: string;
  subtitle?: string;
  date?: string;
  url?: string;
  summary?: string;
  body?: string;
  bodyFormat?: 'html' | 'text';
  tags?: string[];
}

export interface ToolViewKvEntry {
  key: string;
  label: string;
  value: string;
  mono: boolean;
}

export type ToolViewModel =
  | { kind: 'list'; items: ToolViewCardItem[]; listLabel?: string; totalCount?: number; truncated?: boolean; rawFormatted: string }
  | { kind: 'detail'; item: ToolViewCardItem; rawFormatted: string }
  | { kind: 'kv'; entries: ToolViewKvEntry[]; rawFormatted: string }
  | { kind: 'raw'; text: string };

type ToolViewProjection =
  | { kind: 'list'; items: ToolViewCardItem[]; listLabel?: string; totalCount?: number; truncated?: boolean }
  | { kind: 'detail'; item: ToolViewCardItem }
  | { kind: 'kv'; entries: ToolViewKvEntry[] }
  | { kind: 'raw' };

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
    if (!isRecord(current) || !Object.hasOwn(current, part)) return undefined;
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

const HTML_TAG_PATTERN = /<(?:!doctype\s+html|html|head|body|div|p|table|thead|tbody|tr|td|th|section|article|header|footer|h[1-6]|ul|ol|li|br|hr|img|a|style|span|blockquote)\b[^>]*>/i;

/**
 * Detects whether a detail body string looks like an HTML document or fragment.
 * Uses a flat, non-backtracking tag check so callers can safely choose sandboxed iframe rendering.
 */
export function looksLikeHtml(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.includes('<') || !trimmed.includes('>')) return false;
  return HTML_TAG_PATTERN.test(trimmed);
}

function fieldValue(record: unknown, field: FieldPath): unknown {
  for (const path of typeof field === 'string' ? [field] : field) {
    const value = getByPath(record, path);
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' || typeof value === 'boolean') return value;
  }
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function resolveMetadata(record: unknown, fields: readonly MetadataField[], url?: string): MetadataItem[] {
  const items: MetadataItem[] = [];
  for (const spec of fields) {
    const { type, icon, label } = spec;
    const raw = fieldValue(record, spec.field);
    if (type === 'number') {
      const value = count(raw);
      if (value === undefined) {
        const link = spec.missingLink;
        if (link && url && /^https?:\/\//i.test(url) && /^\/[a-z0-9_/-]+$/i.test(link.path)) {
          items.push({ type: 'link', icon, label: link.title, value: link.text, href: url.replace(/\/$/, '') + link.path });
        }
        continue;
      }
      const offset = spec.subtract ? count(getByPath(record, spec.subtract)) : 0;
      if (offset !== undefined && offset <= value) items.push({ type, icon, label, value: value - offset });
      else items.push({ type, icon, label: spec.combinedLabel ?? label, value });
    } else if (typeof raw === 'string') {
      items.push({ type, icon, label, value: raw, prefix: type === 'relativeTime' ? spec.prefix : undefined });
    }
  }
  return items;
}

function mapListItem(record: Record<string, unknown>, schema?: ToolViewSchema): ToolViewCardItem {
  const item = mapRecordToCard(record, schema?.fields);
  if (schema?.titleSeparator && item.title) {
    const split = item.title.lastIndexOf(schema.titleSeparator);
    if (split >= 0) item.titlePrefix = item.title.slice(0, split + schema.titleSeparator.length);
  }
  if (schema?.badges) {
    item.badges = schema.badges.flatMap(({ field, labels }) => {
      const value = fieldValue(record, field);
      if (value === undefined) return [];
      const key = String(value);
      return Object.hasOwn(labels, key) ? [labels[key]] : [];
    });
  }
  if (schema?.metadata) {
    item.metadata = resolveMetadata(record, schema.metadata, item.url);
    if (!schema.fields?.date) delete item.date;
  }
  return item;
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
  const bodyFormat: 'html' | 'text' | undefined = body
    ? fields?.bodyFormat === 'html'
      ? 'html'
      : fields?.bodyFormat === 'text'
        ? 'text'
        : looksLikeHtml(body)
          ? 'html'
          : 'text'
    : undefined;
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
    ...(bodyFormat ? { bodyFormat } : {}),
    ...(tags?.length ? { tags } : {}),
  };
}

function findPrimaryArray(parsed: unknown): Record<string, unknown>[] | undefined {
  if (Array.isArray(parsed)) return parsed.filter(isRecord);
  if (!isRecord(parsed)) return;
  for (const key of ARRAY_CANDIDATE_KEYS) {
    const val = parsed[key];
    if (Array.isArray(val)) {
      const records = val.filter(isRecord);
      if (records.length) return records;
    }
  }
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

function matchSchema(action: string, schemas?: readonly ToolViewSchema[]): ToolViewSchema | undefined {
  const normalized = action.trim().toLowerCase();
  let best: ToolViewSchema | undefined;
  let length = 0;
  // Specific actions win over broad aliases like "search". Configured views win ties.
  for (const schema of [...(schemas ?? []), ...defaultListViews]) {
    for (const part of schema.match.split('|')) {
      const token = part.trim().toLowerCase();
      if (token.length > length && normalized.includes(token)) {
        best = schema;
        length = token.length;
      }
    }
  }
  return best;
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

function projectParsed(
  parsed: unknown,
  kind: 'input' | 'output',
  schema?: ToolViewSchema,
): ToolViewProjection {
  if (kind === 'input') {
    return isRecord(parsed)
      ? { kind: 'kv', entries: toKvEntries(parsed, schema?.paramLabels) }
      : { kind: 'raw' };
  }

  const target = getByPath(parsed, schema?.root) ?? parsed;
  if (schema?.view === 'detail' && isRecord(target)) {
    return { kind: 'detail', item: mapRecordToCard(target, schema.fields) };
  }
  if (schema?.view === 'kv' && isRecord(target)) {
    return { kind: 'kv', entries: toKvEntries(target, schema.paramLabels) };
  }

  const listSchema = schema?.view === 'list' ? schema : undefined;
  const records = findPrimaryArray(listSchema ? target : parsed);
  if (records?.length) {
    const meta = isRecord(parsed) ? parsed : undefined;
    const items = records.map(rec => mapListItem(rec, listSchema));
    const totalCount = (schema?.totalField ? count(getByPath(meta, schema.totalField)) : undefined) ?? count(meta?._totalCount);
    return {
      kind: 'list',
      items,
      ...(schema?.listLabel ? { listLabel: schema.listLabel } : {}),
      ...(typeof totalCount === 'number' ? { totalCount } : {}),
      ...(meta?._truncated === true ? { truncated: true } : {}),
    };
  }

  if (isRecord(parsed)) {
    const innerMsg = isRecord(parsed.message) ? parsed.message : parsed;
    if (looksLikeDetailObject(innerMsg)) {
      return { kind: 'detail', item: mapRecordToCard(innerMsg) };
    }
    return { kind: 'kv', entries: toKvEntries(parsed) };
  }

  return { kind: 'raw' };
}

/**
 * Layer 2 + Layer 3: Connector-configured schema or zero-config shape inference.
 */
export function resolveToolView(
  action: string,
  rawValue: string,
  kind: 'input' | 'output' | 'message',
  schemas?: readonly ToolViewSchema[],
): ToolViewModel {
  if (kind === 'message') return { kind: 'raw', text: rawValue };
  const rawParsed = tryParseJson(rawValue);
  if (rawParsed === undefined) return { kind: 'raw', text: rawValue };
  const parsed = kind === 'output' ? unwrapToolPayload(rawParsed) : rawParsed;
  const rawFormatted = JSON.stringify(parsed, null, 2);
  const schema = matchSchema(action, schemas);
  const projection = projectParsed(parsed, kind, schema);
  if (projection.kind === 'raw') return { kind: 'raw', text: rawFormatted };
  return { ...projection, rawFormatted };
}

/**
 * Lightweight inline outcome summary.
 * Reuses `projectParsed` without running `JSON.stringify(parsed, null, 2)`.
 */
export function summarizeToolOutcome(
  action: string,
  trace: { status: 'running' | 'done' | 'error'; summary?: string; output?: string },
  schemas?: readonly ToolViewSchema[],
): string | undefined {
  if (trace.summary?.trim()) return trace.summary.trim().replace(/\s+/g, ' ').slice(0, 60);
  if (trace.status !== 'done' || !trace.output?.trim()) return undefined;
  const rawParsed = tryParseJson(trace.output);
  if (rawParsed === undefined) return undefined;
  const parsed = unwrapToolPayload(rawParsed);
  const schema = matchSchema(action, schemas);
  const projection = projectParsed(parsed, 'output', schema);
  if (projection.kind === 'list') {
    const count = projection.totalCount ?? projection.items.length;
    if (count <= 0) return undefined;
    if (schema?.summaryTemplate) {
      return formatSummaryTemplate(schema.summaryTemplate, { count }) ?? `找到 ${count} 条`;
    }
    return `找到 ${count} 条`;
  }
  if (projection.kind === 'detail') {
    if (schema?.summaryTemplate) {
      return formatSummaryTemplate(schema.summaryTemplate, {
        title: projection.item.title,
        subtitle: projection.item.subtitle,
        date: projection.item.date,
      }) ?? projection.item.title?.trim().slice(0, 60);
    }
    return projection.item.title?.trim().slice(0, 60);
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
  if (rawParsed === undefined) {
    return value.length > maxChars ? `${value.slice(0, maxChars)}…[truncated]` : value;
  }
  const unwrapped = unwrapToolPayload(rawParsed);
  const direct = JSON.stringify(unwrapped);
  if (direct.length <= maxChars) return direct;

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

  const shrunk = truncateStringsInside(unwrapped, 1_500);
  const shrunkStr = JSON.stringify(shrunk);
  if (shrunkStr.length <= maxChars) return shrunkStr;
  return direct.length > maxChars ? `${direct.slice(0, maxChars)}…[truncated]` : direct;
}
