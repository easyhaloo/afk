import { googleApps, googleAppByPlugin, oauthByPlugin, oauthProviders } from '../builtinOAuthSpecs.js';
import { randomUUID } from 'node:crypto';
import {
  readPluginConfiguration,
  writePluginConfiguration,
  type InstalledPluginEntry,
  type PluginConfigValue,
} from '@afk/runtime/plugin-sdk';
import type {
  Connector,
  ConnectorAccessLevel,
  ConnectorAuthStatus,
  ConnectorCapability,
  ConnectorCategory,
  ConnectorKind,
  ConnectorSource,
  ConnectorWritePayload,
  ToolViewSchema,
} from '../model.js';
import { ENV_VAR_PATTERN, validateMcpHttpUrl, validateStdioCommand } from './connectorTest.js';
import { forgetSso, ssoCredential } from './connectorSso.js';
import { InputError } from './inputError.js';

const CONNECTOR_PLUGIN_IDS = new Set([
  'tracker.github',
  'tracker.gitlab',
  'tracker.linear',
  'tracker.jira',
  'tracker.geelib',
  'connector.gmail',
  ...googleApps.map(app => app.pluginId),
  'connector.notion',
  'connector.github',
  'connector.gitlab',
  ...oauthProviders.map(p => p.pluginId),
  'mcp.custom',
]);

const DEFAULT_HOSTS: Readonly<Record<string, string>> = {
  'tracker.github': 'github.com',
  'tracker.gitlab': 'gitlab.com',
  'tracker.linear': 'linear.app',
  github: 'github.com',
  gitlab: 'gitlab.com',
  linear: 'linear.app',
};

interface ConnectorMeta {
  connectorKind: ConnectorKind;
  category: ConnectorCategory;
  displayName: string;
  capabilities: ConnectorCapability[];
  toolViews?: ToolViewSchema[];
}

const GMAIL_TOOL_VIEWS: ToolViewSchema[] = [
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
];

const NOTION_TOOL_VIEWS: ToolViewSchema[] = [
  {
    match: 'notion-search',
    view: 'list',
    root: 'results',
    fields: { title: 'title', url: 'url', subtitle: 'path', date: 'timestamp', summary: 'highlight' },
    summaryTemplate: '找到 {{count}} 篇文档',
  },
];

const GITHUB_TOOL_VIEWS: ToolViewSchema[] = [
  {
    match: 'get_issue|get_pull_request|pull_request_read',
    view: 'detail',
    fields: { title: 'title', subtitle: 'user', date: 'updated_at', url: 'html_url', body: 'body', tags: 'labels' },
    summaryTemplate: '{{title}}',
  },
  {
    match: 'list_issues|search_issues|list_pull_requests|search_pull_requests',
    view: 'list',
    fields: { title: 'title', subtitle: 'user', date: 'updated_at', url: 'html_url', summary: 'body', tags: 'labels' },
    summaryTemplate: '找到 {{count}} 条',
  },
  {
    match: 'search_repositories|list_repositories',
    view: 'list',
    root: 'items',
    fields: { title: 'full_name', date: 'updated_at', url: 'html_url', summary: 'description' },
    paramLabels: { perPage: '每页数量', sort: '排序字段' },
    summaryTemplate: '找到 {{count}} 个仓库',
  },
  {
    match: 'list_workflow_runs',
    view: 'list',
    fields: { title: 'name', subtitle: 'status', date: 'updated_at', url: 'html_url', summary: 'head_branch' },
    summaryTemplate: '找到 {{count}} 条运行记录',
  },
];

const GITLAB_TOOL_VIEWS: ToolViewSchema[] = [
  {
    match: 'get_issue|get_merge_request',
    view: 'detail',
    fields: { title: 'title', subtitle: 'author', date: 'updated_at', url: 'web_url', body: 'description', tags: 'labels' },
    summaryTemplate: '{{title}}',
  },
  {
    match: 'list_issues|list_merge_requests|search',
    view: 'list',
    fields: { title: 'title', subtitle: 'author', date: 'updated_at', url: 'web_url', summary: 'description', tags: 'labels' },
    summaryTemplate: '找到 {{count}} 条',
  },
  {
    match: 'list_projects|search_projects',
    view: 'list',
    fields: { title: 'name_with_namespace', subtitle: 'path_with_namespace', date: 'last_activity_at', url: 'web_url', summary: 'description' },
    summaryTemplate: '找到 {{count}} 个项目',
  },
  {
    match: 'list_pipelines|get_pipeline',
    view: 'list',
    fields: { title: 'ref', subtitle: 'status', date: 'updated_at', url: 'web_url', summary: 'sha' },
    summaryTemplate: '找到 {{count}} 条流水线',
  },
];

function isBuiltinSsoPluginId(pluginId: string): boolean {
  return pluginId === 'connector.gmail'
    || pluginId === 'connector.notion'
    || pluginId === 'connector.github'
    || !!googleAppByPlugin(pluginId)
    || !!oauthByPlugin(pluginId);
}

function normalizePluginId(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === 'github') return 'tracker.github';
  if (lower === 'gitlab') return 'tracker.gitlab';
  if (lower === 'linear') return 'tracker.linear';
  if (lower === 'jira') return 'tracker.jira';
  if (lower === 'geelib') return 'tracker.geelib';
  return lower;
}

export function classifyConnector(pluginIdOrProvider: string, customName?: string): ConnectorMeta {
  const key = normalizePluginId(pluginIdOrProvider);
  switch (key) {
    case 'tracker.github':
      return { connectorKind: 'tracker', category: '代码托管', displayName: 'GitHub', capabilities: ['sync'] };
    case 'tracker.gitlab':
      return { connectorKind: 'tracker', category: '代码托管', displayName: 'GitLab', capabilities: ['sync'] };
    case 'tracker.linear':
      return { connectorKind: 'tracker', category: '需求同步', displayName: 'Linear', capabilities: ['sync'] };
    case 'tracker.jira':
      return { connectorKind: 'tracker', category: '需求同步', displayName: 'Jira', capabilities: ['sync'] };
    case 'tracker.geelib':
      return { connectorKind: 'tracker', category: '需求同步', displayName: 'Geelib', capabilities: ['sync'] };
    case 'connector.gmail':
      return { connectorKind: 'mcp', category: '连接器', displayName: customName?.trim() || 'Gmail', capabilities: ['tools', 'notify'], toolViews: GMAIL_TOOL_VIEWS };
    case 'connector.notion':
      return { connectorKind: 'mcp', category: '连接器', displayName: customName?.trim() || 'Notion', capabilities: ['tools'], toolViews: NOTION_TOOL_VIEWS };
    case 'connector.github':
      return { connectorKind: 'mcp', category: '连接器', displayName: customName?.trim() || 'GitHub MCP', capabilities: ['tools'], toolViews: GITHUB_TOOL_VIEWS };
    case 'connector.gitlab':
      return { connectorKind: 'mcp', category: '连接器', displayName: customName?.trim() || 'GitLab MCP', capabilities: ['tools'], toolViews: GITLAB_TOOL_VIEWS };
    case 'mcp.custom':
      return { connectorKind: 'mcp', category: '连接器', displayName: customName?.trim() || '自定义连接器', capabilities: ['tools'] };
    default: {
      const oauth = googleAppByPlugin(key) ?? oauthByPlugin(key);
      if (oauth) return { connectorKind: 'mcp', category: '连接器', displayName: oauth.name, capabilities: ['tools'] };
      const cleaned = pluginIdOrProvider.replace(/^(?:tracker|mcp|action)\./i, '').trim();
      const label = customName?.trim() || (cleaned ? cleaned[0].toUpperCase() + cleaned.slice(1) : '数据源');
      return {
        connectorKind: key.startsWith('mcp.') ? 'mcp' : key.startsWith('action.') ? 'action' : 'tracker',
        category: key.startsWith('mcp.') ? '连接器' : key.startsWith('action.') ? '执行环境' : '需求同步',
        displayName: label,
        capabilities: key.startsWith('mcp.') ? ['tools'] : ['sync'],
      };
    }
  }
}

function sanitizeSubtitle(raw: string | undefined, fallback: string): string {
  const value = (raw ?? '').trim();
  if (!value) return fallback;
  return value.replace(/^tracker\.[a-z0-9._-]+\s*[·:/-]?\s*/i, '').trim() || fallback;
}

function isConnectorEntry(entry: InstalledPluginEntry): boolean {
  return CONNECTOR_PLUGIN_IDS.has(entry.id) || entry.id.startsWith('tracker.') || entry.id.startsWith('mcp.');
}

function readString(config: Readonly<Record<string, PluginConfigValue>> | undefined, key: string): string | undefined {
  const value = config?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readStringArray(config: Readonly<Record<string, PluginConfigValue>> | undefined, key: string): string[] | undefined {
  const value = config?.[key];
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === 'string');
  return items.length ? items : undefined;
}

function hostFromUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

function connectorIdFromEntry(entry: InstalledPluginEntry): string {
  if (typeof entry.connectorId === 'string' && entry.connectorId.trim()) return entry.connectorId.trim();
  const config = entry.config;
  const host = readString(config, 'host') ?? hostFromUrl(readString(config, 'url')) ?? DEFAULT_HOSTS[entry.id];
  return `${entry.id}:${host ?? 'local'}`;
}

function parseAccessLevel(raw: unknown): ConnectorAccessLevel {
  return raw === 'readwrite' ? 'readwrite' : 'readonly';
}

function parseAuthStatus(raw: unknown): ConnectorAuthStatus | undefined {
  return raw === 'verified' || raw === 'unverified' || raw === 'failed' ? raw : undefined;
}

function parseIsoString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !Number.isFinite(Date.parse(trimmed))) return undefined;
  return trimmed;
}

function deriveAuthStatus(
  saved: ConnectorAuthStatus | undefined,
  credentialConfigured: boolean | undefined,
  status: Connector['status'],
): ConnectorAuthStatus {
  if (saved) return saved;
  return credentialConfigured === true || status === 'ready' ? 'verified' : 'unverified';
}

function connectorFromConfigEntry(entry: InstalledPluginEntry, env: NodeJS.ProcessEnv): Connector {
  const config = entry.config;
  const name = readString(config, 'name');
  const description = readString(config, 'description');
  const url = readString(config, 'url');
  const host = readString(config, 'host') ?? hostFromUrl(url);
  const command = readString(config, 'command');
  const args = readStringArray(config, 'args');
  const headerNames = readStringArray(config, 'headerNames');
  const rawTransport = readString(config, 'transport');
  const transport = rawTransport === 'http' || rawTransport === 'stdio' ? rawTransport : undefined;
  const credentialRef = readString(config, 'credentialRef');
  const accessLevel = parseAccessLevel(config?.accessLevel);
  const lastVerifiedAt = parseIsoString(config?.lastVerifiedAt);
  const toolCount = typeof config?.toolCount === 'number' && Number.isFinite(config.toolCount) && config.toolCount >= 0
    ? Math.floor(config.toolCount)
    : undefined;
  const enabled = entry.enabled !== false;
  const meta = classifyConnector(entry.id, name);
  const id = connectorIdFromEntry(entry);
  const effectiveHost = host ?? DEFAULT_HOSTS[entry.id];
  const isGmail = entry.id === 'connector.gmail';
  const isNotion = entry.id === 'connector.notion';
  const oauth = googleAppByPlugin(entry.id) ?? oauthByPlugin(entry.id);
  const isBuiltinSso = isBuiltinSsoPluginId(entry.id);
  const defaultSub = isGmail ? '撰写邮件，搜索会话并快速生成摘要' : isNotion ? '搜索、读取并整理 Notion 页面与数据库' : oauth?.shortDescription ?? '本地数据源';
  const rawSubtitle = url || command || effectiveHost || defaultSub;
  const subtitle = sanitizeSubtitle(rawSubtitle, defaultSub);
  const displayName = name || meta.displayName;
  const provider = entry.id.replace(/^tracker\./, '');
  const sso = config?.authMode === 'sso' || isBuiltinSso;
  const savedAuth = parseAuthStatus(config?.authStatus);
  const credentialConfigured = isBuiltinSso
    ? savedAuth === 'verified'
    : sso
      ? Boolean(ssoCredential(id, url))
      : credentialRef
        ? Boolean(env[credentialRef]?.trim())
        : undefined;
  const status: Connector['status'] = !enabled
    ? 'disconnected'
    : isBuiltinSso
      ? (savedAuth === 'verified' ? 'ready' : savedAuth === 'failed' ? 'error' : 'partial')
      : (sso || credentialRef) && !credentialConfigured
        ? 'error'
        : 'ready';
  const authStatus = isBuiltinSso
    ? (savedAuth ?? 'unverified')
    : sso
      ? (credentialConfigured ? 'verified' : 'failed')
      : deriveAuthStatus(savedAuth, credentialConfigured, status);
  return {
    id,
    provider,
    providerPluginId: entry.id,
    ...(effectiveHost ? { providerHost: effectiveHost, host: effectiveHost } : {}),
    connectorKind: meta.connectorKind,
    category: meta.category,
    displayName,
    subtitle,
    label: `${displayName} · ${subtitle}`,
    namespace: id,
    ...(url ? { url } : {}),
    ...(description ? { description } : {}),
    ...(transport ? { transport } : {}),
    ...(command ? { command } : {}),
    ...(args ? { args } : {}),
    ...(headerNames ? { headerNames } : {}),
    ...(sso ? { authMode: 'sso' as const } : credentialRef ? { credentialRef } : {}),
    ...(credentialConfigured !== undefined ? { credentialConfigured } : {}),
    accessLevel,
    authStatus,
    ...(lastVerifiedAt ? { lastVerifiedAt } : {}),
    enabled,
    configurable: true,
    capabilities: meta.capabilities,
    ...(meta.toolViews?.length ? { toolViews: meta.toolViews } : {}),
    ...(toolCount !== undefined ? { toolCount } : {}),
    status,
    lastSyncAt: '',
    projectCount: 0,
    taskCount: 0,
    sources: [],
  };
}

export function readConfiguredConnectors(homeDir?: string, env: NodeJS.ProcessEnv = process.env): Connector[] {
  try {
    const config = readPluginConfiguration(homeDir);
    return config.plugins.filter(isConnectorEntry).map(entry => connectorFromConfigEntry(entry, env));
  } catch {
    return [];
  }
}

function canonicalMergeKey(connector: Connector): string {
  const isHexNamespace = /^[a-f\d]{64}$/.test(connector.id);
  const pluginKey = normalizePluginId(connector.providerPluginId ?? connector.provider);
  const host = (connector.host ?? connector.providerHost ?? DEFAULT_HOSTS[pluginKey] ?? '').trim().toLowerCase();
  if (!isHexNamespace && connector.id) {
    return connector.id;
  }
  return `${pluginKey}:${host || 'local'}`;
}

function mergeSources(existing: ConnectorSource[], incoming: ConnectorSource[]): ConnectorSource[] {
  const map = new Map<string, ConnectorSource>();
  for (const src of [...existing, ...incoming]) {
    const key = `${normalizePluginId(src.providerPluginId ?? src.provider)}:${(src.host ?? '').toLowerCase()}`;
    const current = map.get(key);
    if (current) {
      current.projectCount += src.projectCount;
      current.taskCount += src.taskCount;
    } else {
      map.set(key, { ...src });
    }
  }
  return [...map.values()];
}

function newerIso(current: string, candidate: string): string {
  if (!candidate) return current;
  if (!current) return candidate;
  const cMs = Date.parse(candidate);
  const curMs = Date.parse(current);
  if (!Number.isFinite(cMs)) return current;
  if (!Number.isFinite(curMs)) return candidate;
  return cMs > curMs ? candidate : current;
}

function combineStatus(a: Connector['status'], b: Connector['status']): Connector['status'] {
  const rank: Readonly<Record<Connector['status'], number>> = { error: 4, partial: 3, ready: 2, disconnected: 1 };
  return rank[a] >= rank[b] ? a : b;
}

function normalizeConnector(connector: Connector, env: NodeJS.ProcessEnv): Connector {
  const pluginId = connector.providerPluginId ?? normalizePluginId(connector.provider);
  const meta = classifyConnector(pluginId, connector.displayName);
  const host = connector.host ?? connector.providerHost ?? DEFAULT_HOSTS[pluginId];
  const displayName = connector.displayName?.trim() || meta.displayName;
  const subtitle = sanitizeSubtitle(connector.subtitle || connector.url || connector.command || host, '本地数据源');
  const credentialConfigured = connector.credentialRef
    ? Boolean(env[connector.credentialRef]?.trim())
    : connector.credentialConfigured;
  const accessLevel = parseAccessLevel(connector.accessLevel);
  const authStatus = deriveAuthStatus(parseAuthStatus(connector.authStatus), credentialConfigured, connector.status);
  const lastVerifiedAt = parseIsoString(connector.lastVerifiedAt);
  const sourceNamespaces = connector.sourceNamespaces?.length
    ? [...new Set(connector.sourceNamespaces)]
    : (connector.namespace ? [connector.namespace] : []);
  return {
    ...connector,
    providerPluginId: pluginId,
    ...(host ? { host, providerHost: host } : {}),
    connectorKind: connector.connectorKind ?? meta.connectorKind,
    category: connector.category ?? meta.category,
    displayName,
    subtitle,
    label: `${displayName} · ${subtitle}`,
    accessLevel,
    authStatus,
    ...(lastVerifiedAt ? { lastVerifiedAt } : {}),
    enabled: connector.enabled ?? true,
    configurable: connector.configurable ?? false,
    capabilities: connector.capabilities?.length ? [...connector.capabilities] : meta.capabilities,
    ...(credentialConfigured !== undefined ? { credentialConfigured } : {}),
    sourceNamespaces,
    sources: [...connector.sources],
  };
}

export function mergeConnectors(
  discovered: readonly Connector[],
  configured: readonly Connector[],
  env: NodeJS.ProcessEnv = process.env,
): Connector[] {
  const merged = new Map<string, Connector>();

  for (const raw of configured) {
    const normalized = normalizeConnector({ ...raw, configurable: true }, env);
    const key = canonicalMergeKey(normalized);
    merged.set(key, normalized);
  }

  for (const raw of discovered) {
    const normalized = normalizeConnector(raw, env);
    const key = canonicalMergeKey(normalized);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, normalized);
      continue;
    }
    const namespaces = [...new Set([...(existing.sourceNamespaces ?? []), ...(normalized.sourceNamespaces ?? [])])];
    const sources = mergeSources(existing.sources, normalized.sources);
    const lastSyncAt = newerIso(existing.lastSyncAt, normalized.lastSyncAt);
    const status = existing.enabled === false
      ? 'disconnected'
      : existing.configurable && existing.sources.length === 0
        ? (existing.credentialRef && existing.credentialConfigured === false ? 'error' : normalized.status)
        : combineStatus(existing.status, normalized.status);
    merged.set(key, {
      ...existing,
      status,
      lastSyncAt,
      projectCount: existing.projectCount + normalized.projectCount,
      taskCount: existing.taskCount + normalized.taskCount,
      sourceNamespaces: namespaces,
      sources,
    });
  }

  return [...merged.values()];
}

function validateConnectorWrite(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const obj = payload as Record<string, unknown>;
  if (obj.enabled !== undefined && typeof obj.enabled !== 'boolean') throw new InputError('启用状态必须为布尔值。');
  for (const forbidden of ['token', 'apiKey', 'api_key', 'secret', 'password', 'accessToken']) {
    if (forbidden in obj && obj[forbidden] !== undefined) {
      throw new InputError('出于安全考虑，不允许直接保存明文凭据；请改用环境变量名 credentialRef。');
    }
  }
}

function normalizeConnectorHost(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200 || /[\s\\?#@\0\r\n]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    return parsed.hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

const VALID_CONNECTOR_ID = /^[a-z][a-z0-9._:-]{0,127}$/i;

function buildConfigFromPayload(payload: ConnectorWritePayload, existingConfig?: Readonly<Record<string, PluginConfigValue>>): Record<string, PluginConfigValue> {
  const pluginId = normalizePluginId(payload.pluginId);
  const config: Record<string, PluginConfigValue> = existingConfig ? { ...existingConfig } : {};
  const name = payload.name.trim();
  if (!name || name.length > 80 || /[\0\r\n]/.test(name)) {
    throw new InputError('请填写有效的连接器名称（1-80 个字符）。');
  }
  config.name = name;

  if (payload.description !== undefined) {
    const desc = payload.description.trim();
    if (!desc) delete config.description;
    else if (desc.length > 500 || /\0/.test(desc)) throw new InputError('连接器备注不能超过 500 个字符。');
    else config.description = desc;
  }

  if (payload.headerNames !== undefined) {
    const cleaned = [...new Set(payload.headerNames.map(h => h.trim()).filter(Boolean))];
    if (cleaned.length > 20 || cleaned.some(h => !/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(h))) {
      throw new InputError('自定义 Header 名称格式无效（最多 20 项，仅允许字母、数字与连字符）。');
    }
    if (cleaned.length) config.headerNames = cleaned;
    else delete config.headerNames;
  }

  if (payload.accessLevel !== undefined) {
    if (payload.accessLevel !== 'readonly' && payload.accessLevel !== 'readwrite') {
      throw new InputError('访问权限仅支持 readonly 或 readwrite。');
    }
    config.accessLevel = payload.accessLevel;
  } else {
    config.accessLevel = parseAccessLevel(existingConfig?.accessLevel);
  }

  if (payload.credentialRef !== undefined) {
    const ref = payload.credentialRef.trim();
    if (!ref) {
      delete config.credentialRef;
    } else if (!ENV_VAR_PATTERN.test(ref)) {
      throw new InputError('凭据引用须为合法的环境变量名（如 GITHUB_TOKEN）。');
    } else {
      config.credentialRef = ref;
    }
  }

  if (pluginId === 'mcp.custom') {
    const transport = payload.transport ?? (payload.command ? 'stdio' : 'http');
    if (transport !== 'http' && transport !== 'stdio') {
      throw new InputError('MCP 传输方式仅支持 http 或 stdio。');
    }
    config.transport = transport;
    if (transport === 'http') {
      const url = validateMcpHttpUrl(payload.url ?? '');
      if (!url || new URL(url).search || new URL(url).hash) {
        throw new InputError('连接器 HTTP 地址无效：仅允许 HTTPS 或本机 HTTP，不可包含查询参数或片段。');
      }
      config.url = url;
      delete config.command;
      delete config.args;
    } else {
      const checked = validateStdioCommand(payload.command ?? '', payload.args);
      if ('error' in checked) throw new InputError(checked.error);
      config.command = checked.command;
      if (checked.args.length) config.args = checked.args;
      else delete config.args;
      delete config.url;
    }
  } else if (payload.host !== undefined) {
    const rawHost = payload.host.trim();
    if (!rawHost) {
      delete config.host;
    } else {
      const normalized = normalizeConnectorHost(rawHost);
      if (!normalized) throw new InputError('请输入有效的服务域名或地址。');
      config.host = normalized;
    }
  }

  const isBuiltinSsoPlugin = isBuiltinSsoPluginId(pluginId);
  if (payload.authMode === 'sso' || isBuiltinSsoPlugin) {
    if (!isBuiltinSsoPlugin && (config.transport !== 'http' || !config.url)) {
      throw new InputError('SSO 仅支持 HTTP 连接器。');
    }
    config.authMode = 'sso';
    delete config.credentialRef;
  } else if (payload.authMode === 'env') {
    delete config.authMode;
  }
  if (!isBuiltinSsoPlugin && (existingConfig?.authMode !== config.authMode || existingConfig?.url !== config.url)) {
    delete config.authStatus;
    delete config.lastVerifiedAt;
  }
  return config;
}

export function createConnectorConfig(
  payload: ConnectorWritePayload,
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): Connector {
  validateConnectorWrite(payload);
  if (!payload || typeof payload.pluginId !== 'string' || typeof payload.name !== 'string') {
    throw new InputError('连接器类型与名称为必填项。');
  }
  const pluginId = normalizePluginId(payload.pluginId);
  if (!CONNECTOR_PLUGIN_IDS.has(pluginId)) {
    throw new InputError('暂不支持创建该类型的连接器。');
  }

  const file = readPluginConfiguration(homeDir);
  if ((googleAppByPlugin(pluginId) || oauthByPlugin(pluginId)) && file.plugins.some(entry => entry.id === pluginId)) {
    throw new InputError('该内置连接器已存在，请直接重新授权。');
  }
  const rawId = payload.id?.trim() || `${pluginId.replace(/\./g, '-')}-${randomUUID().slice(0, 8)}`;
  if (!VALID_CONNECTOR_ID.test(rawId)) {
    throw new InputError('连接器 ID 格式无效。');
  }
  if (file.plugins.some(entry => isConnectorEntry(entry) && connectorIdFromEntry(entry) === rawId)) {
    throw new InputError('已存在相同 ID 的连接器。');
  }

  const config = buildConfigFromPayload({ ...payload, pluginId });
  const entry: InstalledPluginEntry = {
    id: pluginId,
    enabled: payload.enabled ?? true,
    connectorId: rawId,
    config,
  };
  writePluginConfiguration({ ...file, plugins: [...file.plugins, entry] }, homeDir);
  return connectorFromConfigEntry(entry, env);
}

export function updateConnectorConfig(
  id: string,
  patch: Partial<ConnectorWritePayload>,
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): Connector {
  validateConnectorWrite(patch);
  const targetId = id.trim();
  if (!targetId) throw new InputError('缺少连接器 ID。');
  const file = readPluginConfiguration(homeDir);
  const index = file.plugins.findIndex(entry => isConnectorEntry(entry) && connectorIdFromEntry(entry) === targetId);
  if (index === -1) throw new InputError('未找到可编辑的连接器配置。');

  const current = file.plugins[index];
  const nextName = patch.name !== undefined ? patch.name : (readString(current.config, 'name') ?? classifyConnector(current.id).displayName);
  const nextPayload: ConnectorWritePayload = {
    pluginId: current.id,
    name: nextName,
    authMode: patch.authMode ?? (current.config?.authMode === 'sso' ? 'sso' : 'env'),
    enabled: patch.enabled ?? (current.enabled !== false),
    host: patch.host !== undefined ? patch.host : readString(current.config, 'host'),
    description: patch.description !== undefined ? patch.description : readString(current.config, 'description'),
    url: patch.url !== undefined ? patch.url : readString(current.config, 'url'),
    transport: patch.transport ?? (readString(current.config, 'transport') as 'http' | 'stdio' | undefined),
    command: patch.command !== undefined ? patch.command : readString(current.config, 'command'),
    args: patch.args !== undefined ? patch.args : readStringArray(current.config, 'args'),
    headerNames: patch.headerNames !== undefined ? patch.headerNames : readStringArray(current.config, 'headerNames'),
    credentialRef: patch.credentialRef !== undefined ? patch.credentialRef : readString(current.config, 'credentialRef'),
    ...(patch.accessLevel !== undefined ? { accessLevel: patch.accessLevel } : {}),
  };
  const nextConfig = buildConfigFromPayload(nextPayload, current.config);
  const existingConnectorId = typeof current.connectorId === 'string' && VALID_CONNECTOR_ID.test(current.connectorId.trim())
    ? current.connectorId.trim()
    : undefined;
  const updated: InstalledPluginEntry = {
    ...current,
    enabled: nextPayload.enabled,
    ...(existingConnectorId ? { connectorId: existingConnectorId } : {}),
    config: nextConfig,
  };
  const plugins = [...file.plugins];
  plugins[index] = updated;
  writePluginConfiguration({ ...file, plugins }, homeDir);
  if (nextConfig.authMode !== 'sso' || nextConfig.url !== current.config?.url) forgetSso(targetId);
  return connectorFromConfigEntry(updated, env);
}

export function recordConnectorVerification(
  id: string,
  ok: boolean,
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): Connector | null {
  const targetId = id.trim();
  if (!targetId) return null;
  const file = readPluginConfiguration(homeDir);
  const index = file.plugins.findIndex(entry => isConnectorEntry(entry) && connectorIdFromEntry(entry) === targetId);
  if (index === -1) return null;
  const current = file.plugins[index];
  const updated: InstalledPluginEntry = {
    ...current,
    config: {
      ...(current.config ?? {}),
      authStatus: ok ? 'verified' : 'failed',
      lastVerifiedAt: new Date().toISOString(),
    },
  };
  const plugins = [...file.plugins];
  plugins[index] = updated;
  writePluginConfiguration({ ...file, plugins }, homeDir);
  return connectorFromConfigEntry(updated, env);
}

export function deleteConnectorConfig(id: string, homeDir?: string): boolean {
  const targetId = id.trim();
  if (!targetId) throw new InputError('缺少连接器 ID。');
  const file = readPluginConfiguration(homeDir);
  const index = file.plugins.findIndex(entry => isConnectorEntry(entry) && connectorIdFromEntry(entry) === targetId);
  if (index === -1) return false;
  const plugins = file.plugins.filter((_, i) => i !== index);
  writePluginConfiguration({ ...file, plugins }, homeDir);
  forgetSso(targetId);
  return true;
}
