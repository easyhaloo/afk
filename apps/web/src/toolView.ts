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
  /** Optional inline row summary template (supports {{count}}, {{title}}, {{subtitle}}, {{date}}). */
  summaryTemplate?: string;
  /** Optional parameter label overrides for input key-value tables. */
  paramLabels?: Record<string, string>;
}

interface RepositoryMetadata {
  visibility?: 'private' | 'public' | 'internal';
  language?: string;
  license?: string;
  stars?: number;
  forks?: number;
  defaultBranch?: string;
  updatedAt?: string;
  issueCount?: number;
  pullCount?: number;
  combinedCount?: number;
  archived: boolean;
  fork: boolean;
}

export interface ToolViewCardItem {
  repository?: RepositoryMetadata;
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
  | { kind: 'list'; items: ToolViewCardItem[]; totalCount?: number; truncated?: boolean; rawFormatted: string }
  | { kind: 'detail'; item: ToolViewCardItem; rawFormatted: string }
  | { kind: 'kv'; entries: ToolViewKvEntry[]; rawFormatted: string }
  | { kind: 'raw'; text: string };

type ToolViewProjection =
  | { kind: 'list'; items: ToolViewCardItem[]; totalCount?: number; truncated?: boolean }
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

function githubRepository(record: Record<string, unknown>): RepositoryMetadata {
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  // GitHub's open_issues_count includes open pull requests.
  const combined = count(record.open_issues_count);
  const pulls = count(record.open_pull_requests_count);
  const split = combined !== undefined && pulls !== undefined && pulls <= combined;
  const visibility = record.visibility;
  return {
    visibility: visibility === 'internal' || visibility === 'private' || visibility === 'public'
      ? visibility : record.private === true ? 'private' : record.private === false ? 'public' : undefined,
    language: pickString(record, ['language']),
    license: isRecord(record.license) ? pickString(record.license, ['name', 'spdx_id']) : pickString(record, ['license']),
    stars: count(record.stargazers_count),
    forks: count(record.forks_count),
    defaultBranch: pickString(record, ['default_branch']),
    updatedAt: pickString(record, ['updated_at']),
    issueCount: split ? combined - pulls : undefined,
    pullCount: pulls,
    combinedCount: split ? undefined : combined,
    archived: record.archived === true,
    fork: record.fork === true,
  };
}

function mapListItem(record: Record<string, unknown>, fields?: ToolViewFields): ToolViewCardItem {
  const fullName = pickString(record, ['full_name']);
  const hasStats = 'stargazers_count' in record || 'forks_count' in record || 'open_issues_count' in record;
  if (!fullName || (fields ? fields.title !== 'full_name' : !hasStats)) return mapRecordToCard(record, fields);
  return {
    repository: githubRepository(record),
    id: fullName,
    title: fullName,
    url: pickUrl(record, 'html_url'),
    summary: pickString(record, ['description']),
    tags: pickTags(record, 'topics'),
  };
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
  if (!schemas?.length) return undefined;
  const normalized = action.trim().toLowerCase();
  return schemas.find(schema =>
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

  const explicitList = schema?.view === 'list' && Array.isArray(target);
  const records = explicitList ? target.filter(isRecord) : findPrimaryArray(parsed);
  if (records?.length) {
    const meta = isRecord(parsed) ? parsed : undefined;
    const items = records.map(rec => mapListItem(rec, explicitList ? schema.fields : undefined));
    const totalCount = items[0].repository && typeof meta?.total_count === 'number' ? meta.total_count : meta?._totalCount;
    return {
      kind: 'list',
      items,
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
