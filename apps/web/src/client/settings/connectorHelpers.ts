import { oauthByPlugin, type OAuthConnectorId } from '../../builtinOAuthSpecs.js';
import { googleAccount } from '../api.js';
import { connectorPluginId } from '../../model.js';
import type { Connector, ConnectorAccessLevel, ConnectorWritePayload } from '../../model.js';
import { PLUGINS, pluginKindLabel, validateFields } from '../pluginDeclarations.js';
import type { FieldValues, PluginDeclaration } from '../pluginDeclarations.js';
import type { PluginInstance, pluginConfig } from '../pluginSettings.js';
import type { SelectOption } from '../SearchSelect.js';

export type HealthTone = 'good' | 'warn' | 'bad' | 'off';

export interface PluginHealth {
  tone: HealthTone;
  label: string;
  detail: string;
}

export function filterConnectors(connectors: readonly Connector[] | undefined, query: string) {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...(connectors ?? [])];
  return (connectors ?? []).filter(connector =>
    [
      connector.label,
      connector.displayName,
      connector.description,
      connector.subtitle,
      connector.id,
      connector.namespace,
      connector.provider,
      connector.providerPluginId,
      connector.host,
      ...connector.sources.flatMap(source => [source.provider, source.providerPluginId, source.host]),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(normalized),
  );
}

export type ConnectorFilterTab = 'all' | 'ready' | 'code' | 'tracker' | 'mcp';

export const SOURCE_FILTER_TABS: readonly { id: ConnectorFilterTab; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'ready', label: '已连接' },
  { id: 'code', label: '代码托管' },
  { id: 'tracker', label: '需求同步' },
];

export const CONNECTOR_FILTER_TABS: readonly { id: ConnectorFilterTab; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'ready', label: '已连接' },
  { id: 'code', label: '代码托管' },
  { id: 'tracker', label: '需求同步' },
  { id: 'mcp', label: '连接器' },
];

export function connectorCategoryLabel(
  connector: Pick<Connector, 'category' | 'connectorKind' | 'provider' | 'providerPluginId'>,
): '代码托管' | '需求同步' | '连接器' {
  if (connector.category === '代码托管' || connector.category === '需求同步' || connector.category === '连接器') {
    return connector.category;
  }
  const hint = [connector.provider, connector.providerPluginId].filter(Boolean).join(' ').toLowerCase();
  if (connector.connectorKind === 'mcp' || hint.includes('mcp') || connectorPluginId(connector).startsWith('connector.')) return '连接器';
  if (hint.includes('linear') || hint.includes('jira') || hint.includes('geelib')) return '需求同步';
  return '代码托管';
}

export function connectorCleanTitle(
  connector: Pick<Connector, 'displayName' | 'label' | 'provider' | 'providerPluginId' | 'host'>,
): string {
  const explicit = connector.displayName?.trim();
  if (explicit && !/\b(?:tracker|mcp)\.[a-z0-9._-]+/i.test(explicit)) return explicit;
  const host = connector.host?.trim();
  const label = connector.label.trim();
  if (host && label.toLowerCase() === `${connector.provider} · ${host}`.toLowerCase()) {
    return connectorProviderLabel(connector.provider, connector.providerPluginId);
  }
  const localMatch = label.match(/^(.+?)\s*·\s*本地数据源$/);
  if (localMatch) return localMatch[1];
  const cleaned = label.replace(/\b(?:tracker|mcp)\.[a-z0-9._-]+/gi, '').trim();
  if (cleaned) return cleaned;
  return connectorProviderLabel(connector.provider, connector.providerPluginId);
}

export function connectorCleanSubtitle(
  connector: Pick<Connector, 'subtitle' | 'host' | 'url' | 'toolCount' | 'category' | 'connectorKind' | 'provider' | 'providerPluginId'>,
): string {
  const sub = connector.subtitle?.trim();
  if (sub && !/\b(?:tracker|mcp)\.[a-z0-9._-]+/i.test(sub)) return sub;
  const category = connectorCategoryLabel(connector);
  if (category === '连接器') {
    if (typeof connector.toolCount === 'number' && connector.toolCount > 0) return `${connector.toolCount} 个工具`;
    if (connector.url?.trim()) return connector.url.trim();
    return '连接器';
  }
  if (connector.host?.trim()) return connector.host.trim();
  return category;
}

export function filterConnectorsByTab(
  connectors: readonly Connector[] | undefined,
  tab: ConnectorFilterTab,
  query: string,
): Connector[] {
  const searched = filterConnectors(connectors, query);
  if (tab === 'all') return searched;
  if (tab === 'ready') return searched.filter(connector => connector.status === 'ready' && connector.enabled !== false);
  const targetCategory = tab === 'code' ? '代码托管' : tab === 'tracker' ? '需求同步' : '连接器';
  return searched.filter(connector => connectorCategoryLabel(connector) === targetCategory);
}

export function validateConnectorEditor(plugin: PluginDeclaration, values: FieldValues): string | undefined {
  if (plugin.id === 'mcp.custom') {
    const name = typeof values.name === 'string' ? values.name.trim() : '';
    if (!name || name.length > 200) return '请填写有效的连接器名称（最多 200 字）。';
    const transport = values.transport === 'stdio' ? 'stdio' : 'http';
    if (transport === 'http') {
      const url = typeof values.url === 'string' ? values.url.trim() : '';
      if (!url) return '请填写连接器服务地址。';
    } else {
      const command = typeof values.command === 'string' ? values.command.trim() : '';
      if (!command) return '请填写连接器启动命令。';
    }
    const credential = typeof values.credential === 'string' ? values.credential.trim() : '';
    if (credential && !/^[A-Z][A-Z0-9_]{0,63}$/.test(credential)) {
      return '凭据引用须为合法的环境变量名（大写字母、数字和下划线，如 MCP_API_KEY）。';
    }
    return undefined;
  }
  return validateFields(plugin, values);
}

export function connectorIconKind(
  connector: Pick<Connector, 'provider' | 'providerPluginId' | 'host' | 'connectorKind'>,
): 'github' | 'gitlab' | 'gmail' | 'google-calendar' | 'google-drive' | 'notion' | 'mcp' | 'other' | OAuthConnectorId {
  const plugin = connector.providerPluginId ?? connector.provider;
  const oauth = googleAccount(plugin) ?? oauthByPlugin(plugin);
  if (oauth) return oauth.id;
  const hint = [connector.provider, connector.providerPluginId, connector.host].filter(Boolean).join(' ').toLowerCase();
  if (hint.includes('gmail')) return 'gmail';
  if (hint.includes('notion')) return 'notion';
  if (connector.connectorKind === 'mcp' || hint.includes('mcp')) return 'mcp';
  if (hint.includes('gitlab')) return 'gitlab';
  if (hint.includes('github')) return 'github';
  return 'other';
}

export function connectorProviderLabel(provider: string, providerPluginId?: string): string {
  const oauth = googleAccount(providerPluginId ?? provider) ?? oauthByPlugin(providerPluginId ?? provider);
  if (oauth) return oauth.name;
  const hint = [providerPluginId, provider].filter(Boolean).join(' ').toLowerCase();
  if (hint.includes('gmail')) return 'Gmail';
  if (hint.includes('notion')) return 'Notion';
  if (hint.includes('mcp')) return '自定义连接器';
  if (hint.includes('github')) return 'GitHub';
  if (hint.includes('gitlab')) return 'GitLab';
  if (hint.includes('linear')) return 'Linear';
  if (hint.includes('jira')) return 'Jira';
  if (hint.includes('geelib')) return 'Geelib';
  return provider;
}

export function connectorDisplayTitle(connector: Pick<Connector, 'label' | 'provider' | 'host'>): string {
  const host = connector.host?.trim();
  const label = connector.label.trim();
  if (host && label.toLowerCase() === `${connector.provider} · ${host}`.toLowerCase()) return host;
  return label || host || connector.provider;
}

export function formatConnectorSyncTime(value: string | undefined): string {
  if (!value) return '暂无同步';
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value)) return value;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

export const PROVIDER_PLUGINS = PLUGINS.filter(plugin => plugin.kind === 'provider');
export const SOURCE_PLUGINS = PROVIDER_PLUGINS.filter(plugin => plugin.id.startsWith('tracker.'));
export const MCP_PLUGINS = PROVIDER_PLUGINS.filter(plugin => plugin.id === 'mcp.custom' || plugin.id.startsWith('connector.'));
export const PROVIDER_OPTIONS: SelectOption[] = PROVIDER_PLUGINS.map(plugin => ({ value: plugin.id, label: plugin.title }));
export const SOURCE_OPTIONS: SelectOption[] = SOURCE_PLUGINS.map(plugin => ({ value: plugin.id, label: plugin.title }));
export const MCP_OPTIONS: SelectOption[] = MCP_PLUGINS.map(plugin => ({ value: plugin.id, label: plugin.title }));

export function resolveProviderPlugin(
  connector: Pick<Connector, 'provider' | 'providerPluginId' | 'host'>,
): PluginDeclaration | undefined {
  const byId = PROVIDER_PLUGINS.find(plugin => plugin.id === connectorPluginId(connector));
  if (byId) return byId;
  const kind = connectorIconKind(connector);
  if (kind === 'github') return PROVIDER_PLUGINS.find(plugin => plugin.id === 'tracker.github');
  if (kind === 'gitlab') return PROVIDER_PLUGINS.find(plugin => plugin.id === 'tracker.gitlab');
  const hint = connector.provider.trim().toLowerCase();
  return PROVIDER_PLUGINS.find(plugin => plugin.id.endsWith(`.${hint}`) || plugin.title.toLowerCase() === hint);
}

export function createInstanceId() {
  return crypto.getRandomValues(new Uint32Array(4)).join('-');
}

export function buildConnectorWritePayload(
  activePlugin: PluginDeclaration,
  values: FieldValues,
  enabled = true,
  existingId?: string,
  accessLevel: ConnectorAccessLevel = 'readonly',
): ConnectorWritePayload {
  const isMcp = activePlugin.id === 'mcp.custom';
  const name = typeof values.name === 'string' && values.name.trim() ? values.name.trim() : activePlugin.title;
  const credentialRef = typeof values.credential === 'string' && values.credential.trim() ? values.credential.trim() : undefined;
  const host = typeof values.host === 'string' && values.host.trim() ? values.host.trim() : undefined;
  if (isMcp) {
    const transport: 'http' | 'stdio' = values.transport === 'stdio' ? 'stdio' : 'http';
    const url = transport === 'http' && typeof values.url === 'string' && values.url.trim() ? values.url.trim() : undefined;
    const command = transport === 'stdio' && typeof values.command === 'string' && values.command.trim() ? values.command.trim() : undefined;
    const rawArgs = transport === 'stdio' && typeof values.args === 'string' ? values.args.trim() : '';
    const args = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : undefined;
    return {
      ...(existingId ? { id: existingId } : {}),
      pluginId: activePlugin.id,
      name,
      enabled,
      accessLevel,
      transport,
      ...(url ? { url } : {}),
      ...(command ? { command } : {}),
      ...(args?.length ? { args } : {}),
      ...(credentialRef ? { credentialRef } : {}),
    };
  }
  return {
    ...(existingId ? { id: existingId } : {}),
    pluginId: activePlugin.id,
    name,
    enabled,
    accessLevel,
    ...(host ? { host } : {}),
    ...(credentialRef ? { credentialRef } : {}),
  };
}

export function instanceLabel(plugin: PluginDeclaration, item: PluginInstance) {
  return typeof item.values.name === 'string' && item.values.name ? item.values.name : plugin.unit;
}

export function instanceDetail(item: PluginInstance) {
  const host = typeof item.values.host === 'string' ? item.values.host : undefined;
  const user = typeof item.values.user === 'string' ? item.values.user : undefined;
  return [user, host].filter(Boolean).join(' · ');
}

export function pluginHealth(plugin: PluginDeclaration, record: ReturnType<typeof pluginConfig>): PluginHealth {
  if (record.version !== plugin.uiVersion) return { tone: 'bad', label: '配置不兼容', detail: `需要配置版本 v${plugin.uiVersion}` };
  if (!record.enabled) return { tone: 'off', label: '已停用', detail: '绑定会保留，启用后才能使用' };
  if (!record.instances.length) return { tone: 'warn', label: '待配置', detail: `添加${plugin.unit}后才能绑定` };
  const invalid = record.instances.filter(instance => validateFields(plugin, instance.values)).length;
  if (invalid) return { tone: 'bad', label: '需修复', detail: `${invalid} 个配置需要检查` };
  return { tone: 'good', label: '已启用', detail: `${record.instances.length} 个${plugin.unit}` };
}

export type PluginKind = 'all' | PluginDeclaration['kind'];

export function filterPlugins(query: string, kind: PluginKind) {
  const normalized = query.trim().toLowerCase();
  return PLUGINS.filter(item =>
    (kind === 'all' || item.kind === kind) &&
    `${item.title} ${item.id} ${item.category} ${pluginKindLabel(item.kind)}`.toLowerCase().includes(normalized),
  );
}
