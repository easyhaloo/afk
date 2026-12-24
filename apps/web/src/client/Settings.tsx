import { oauthByPlugin, oauthProviders, type OAuthConnectorId } from '../builtinOAuthSpecs.js';
import { fetchOAuthLoginStatus, fetchOAuthStatus, logoutOAuth, startOAuthLogin } from './api.js';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { Activity, ArrowLeft, Bell, Bot, CheckCircle2, ChevronDown, ChevronRight, CircleAlert, Code2, Database, ExternalLink, Eye, EyeOff, GitBranch, Globe, KeyRound, Loader2, MessageCircle, Monitor, MoreHorizontal, Plus, Search, Send, Server, Settings2, UserRound, Wrench, X } from 'lucide-react';
import { CustomMcpModal, type CustomMcpMode } from './CustomMcpModal.js';
import { MANUS_CONNECTOR_CATALOG, type ManusConnectorEntry } from './manusConnectors.js';
import { connectorPluginId, isAddedConnector } from '../model.js';
import { ConnectorsMarket } from './ConnectorsMarket.js';
import type { Connector, ConnectorAccessLevel, ConnectorAuthStatus, ConnectorWritePayload, Snapshot } from '../model.js';
import { createConnector, deleteConnector, fetchConnectors, googleAccount, fetchNotionLoginStatus, fetchNotionStatus, logoutNotion, loginConnectorSso, startNotionLogin, testConnector, updateConnector } from './api.js';
import type { GmailStatus, GoogleAccountStatus, NotionStatus } from './api.js';
import { initialFields, PLUGINS, pluginKindLabel, pluginScopeLabels, SLOT_LABELS, validateFields } from './pluginDeclarations.js';
import type { Field, FieldValue, FieldValues, PluginDeclaration, Slot } from './pluginDeclarations.js';
import {
  availableInstances, bindingFor, bindInstance, deleteInstance, instanceReferences, parseSettings,
  pluginConfig, saveSettings, updateInstance, useSettingsRaw,
} from './pluginSettings.js';
import type { Agent, AgentConfig, BrowserSettings, PluginInstance, Theme } from './pluginSettings.js';
import { SearchSelect } from './SearchSelect.js';
import type { SelectOption } from './SearchSelect.js';
import { ConsoleIcon } from './ConsoleIcon.js';
import './settings.css';

const NAV = [
  { group: '个人设置', items: [{ id: 'profile', label: '个人资料', icon: UserRound }, { id: 'appearance', label: '界面偏好', icon: Monitor }, { id: 'notifications', label: '通知设置', icon: Bell }] },
  { group: '智能体', items: [{ id: 'agents', label: 'Agent 配置', icon: Bot }] },
  { group: '系统设置', items: [{ id: 'execution', label: '执行与规划', icon: Settings2 }, { id: 'sources', label: '数据源', icon: Database }, { id: 'connectors', label: '连接器', icon: () => <ConsoleIcon name="connectors" /> }, { id: 'service', label: 'Web 服务', icon: Server }, { id: 'plugins', label: '插件管理', icon: Wrench }] },
] as const;
type NavItem = (typeof NAV)[number]['items'][number];
type Page = NavItem['id'];
const PAGE_ITEMS = NAV.flatMap<NavItem>(group => group.items);
const EVENTS = [
  { key: 'review_requested', label: '待我评审', detail: '任务等待人工确认或 PR 评审时通知' },
  { key: 'run_failed', label: '运行失败', detail: '执行异常中断或超时时通知' },
  { key: 'run_completed', label: '执行完成', detail: '任务执行完毕并产出结果时通知' },
] as const;
const AGENT_OPTIONS = [{ value: 'claude', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }] as const;
interface LocalAgentDef {
  id: string;
  label: string;
  command: string;
  defaultModel?: string;
  detected: boolean;
  tone: 'codex' | 'claude' | 'opencode' | 'cursor' | 'pi' | 'copilot';
}
export const LOCAL_AGENTS: readonly LocalAgentDef[] = [
  { id: 'codex', label: 'Codex', command: 'codex', defaultModel: 'gpt-5-codex', detected: true, tone: 'codex' },
  { id: 'claude', label: 'Claude Code', command: 'claude', defaultModel: 'claude-sonnet-4-5', detected: true, tone: 'claude' },
  { id: 'opencode', label: 'OpenCode', command: 'opencode', defaultModel: 'open-code-default', detected: true, tone: 'opencode' },
  { id: 'cursor', label: 'Cursor', command: 'cursor-agent', detected: false, tone: 'cursor' },
  { id: 'pi', label: 'Pi', command: 'pi', detected: false, tone: 'pi' },
  { id: 'copilot', label: 'Copilot', command: 'copilot', detected: false, tone: 'copilot' },
] as const;

export function AgentGlyph({ id }: { id: string }) {
  switch (id) {
    case 'codex':
      return <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4z" />
        <path d="m9.2 9.4 2.6 2.6-2.6 2.6" />
        <path d="M13 14.6h2.6" />
      </svg>;
    case 'claude':
      return <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m12 3 2.1 6.3L20.5 11.4l-6.4 2.1L12 20l-2.1-6.5L3.5 11.4l6.4-2.1z" />
      </svg>;
    case 'opencode':
      return <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m8.5 8-4 4 4 4" />
        <path d="m15.5 8 4 4-4 4" />
        <path d="m13.5 5.5-3 13" />
      </svg>;
    case 'cursor':
      return <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m12 3 7.5 4.3v9.4L12 21l-7.5-4.3V7.3z" />
        <path d="m12 12 7.5-4.7M12 12v9M12 12 4.5 7.3" />
      </svg>;
    case 'pi':
      return <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5 7h14" />
        <path d="M9 7v11" />
        <path d="M15 7v8.5a2.5 2.5 0 0 0 2.5 2.5" />
      </svg>;
    case 'copilot':
      return <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M7.5 10.5A4.5 4.5 0 0 1 12 6a4.5 4.5 0 0 1 4.5 4.5v1a3.5 3.5 0 0 1 3 3.5 2.5 2.5 0 0 1-2.5 2.5H7A2.5 2.5 0 0 1 4.5 15a3.5 3.5 0 0 1 3-3.5z" />
        <circle cx="9.8" cy="13.5" r="1" fill="currentColor" stroke="none" />
        <circle cx="14.2" cy="13.5" r="1" fill="currentColor" stroke="none" />
      </svg>;
    default:
      return null;
  }
}

function getAgentConfig(settings: BrowserSettings, agent: LocalAgentDef): AgentConfig {
  const existing = settings.agentConfigs?.[agent.id];
  return {
    model: existing?.model ?? '',
    baseUrl: existing?.baseUrl ?? '',
    apiKey: existing?.apiKey ?? '',
    command: existing?.command ?? '',
    args: existing?.args ?? '',
    enabled: existing?.enabled ?? agent.detected,
  };
}
const THEME_OPTIONS = [
  { value: 'system', label: '跟随系统' }, { value: 'light', label: '浅色' }, { value: 'dark', label: '深色' },
] as const;
const PERSONAL_SCOPE = 'self';

/** Planning preference for a new conversation. Existing conversation and manual choices belong to Chat. */
export function useDefaultPlannerAgent(_snapshot: Snapshot): Agent {
  return parseSettings(useSettingsRaw()).planner;
}

interface SlotProps { slot: Slot; scope: string }
interface SlotControlsProps extends SlotProps {
  settings: BrowserSettings;
  update: (settings: BrowserSettings) => void;
}
export function filterConnectors(connectors: readonly Connector[] | undefined, query: string) {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...(connectors ?? [])];
  return (connectors ?? []).filter(connector => [connector.label, connector.displayName, connector.description, connector.subtitle, connector.id, connector.namespace, connector.provider, connector.providerPluginId, connector.host, ...connector.sources.flatMap(source => [source.provider, source.providerPluginId, source.host])].filter(Boolean).join(' ').toLowerCase().includes(normalized));
}

export type SettingsPage = Page;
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

export function connectorCategoryLabel(connector: Pick<Connector, 'category' | 'connectorKind' | 'provider' | 'providerPluginId'>): '代码托管' | '需求同步' | '连接器' {
  if (connector.category === '代码托管' || connector.category === '需求同步' || connector.category === '连接器') {
    return connector.category;
  }
  const hint = [connector.provider, connector.providerPluginId].filter(Boolean).join(' ').toLowerCase();
  if (connector.connectorKind === 'mcp' || hint.includes('mcp') || connectorPluginId(connector).startsWith('connector.')) return '连接器';
  if (hint.includes('linear') || hint.includes('jira') || hint.includes('geelib')) return '需求同步';
  return '代码托管';
}

export function connectorCleanTitle(connector: Pick<Connector, 'displayName' | 'label' | 'provider' | 'providerPluginId' | 'host'>): string {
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

export function connectorCleanSubtitle(connector: Pick<Connector, 'subtitle' | 'host' | 'url' | 'toolCount' | 'category' | 'connectorKind' | 'provider' | 'providerPluginId'>): string {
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

export function filterConnectorsByTab(connectors: readonly Connector[] | undefined, tab: ConnectorFilterTab, query: string): Connector[] {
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

export function connectorIconKind(connector: Pick<Connector, 'provider' | 'providerPluginId' | 'host' | 'connectorKind'>): 'github' | 'gitlab' | 'gmail' | 'google-calendar' | 'google-drive' | 'notion' | 'mcp' | 'other' | OAuthConnectorId {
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

const DEFAULT_PROVIDER_HOSTS = new Set(['github.com', 'gitlab.com']);

function connectorSummary(connector: Connector) {
  const providerLabel = connectorProviderLabel(connector.provider, connector.providerPluginId);
  const rawLabel = connector.label.trim();
  const host = connector.host?.trim();
  const isDefaultHost = Boolean(host && DEFAULT_PROVIDER_HOSTS.has(host.toLowerCase()));
  const isAutoHostLabel = Boolean(host && rawLabel.toLowerCase() === `${connector.provider} · ${host}`.toLowerCase());
  const localMatch = rawLabel.match(/^(.+?)\s*·\s*本地数据源$/);
  const title = localMatch ? localMatch[1]
    : isAutoHostLabel ? providerLabel
    : (isDefaultHost && rawLabel.toLowerCase() === host!.toLowerCase()) ? providerLabel
    : (rawLabel || providerLabel);
  const metaParts: string[] = [];
  if (localMatch) metaParts.push('本地数据源');
  else if (host && !isDefaultHost) metaParts.push(host);
  metaParts.push(`${connector.projectCount} 仓库`, `${connector.taskCount} 任务`, formatConnectorSyncTime(connector.lastSyncAt));
  return { title, metaParts };
}

export function formatConnectorSyncTime(value: string | undefined): string {
  if (!value) return '暂无同步';
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value)) return value;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

const PROVIDER_PLUGINS = PLUGINS.filter(plugin => plugin.kind === 'provider');
const SOURCE_PLUGINS = PROVIDER_PLUGINS.filter(plugin => plugin.id.startsWith('tracker.'));
const MCP_PLUGINS = PROVIDER_PLUGINS.filter(plugin => plugin.id === 'mcp.custom' || plugin.id.startsWith('connector.'));
const PROVIDER_OPTIONS: SelectOption[] = PROVIDER_PLUGINS.map(plugin => ({ value: plugin.id, label: plugin.title }));
const SOURCE_OPTIONS: SelectOption[] = SOURCE_PLUGINS.map(plugin => ({ value: plugin.id, label: plugin.title }));
const MCP_OPTIONS: SelectOption[] = MCP_PLUGINS.map(plugin => ({ value: plugin.id, label: plugin.title }));

function resolveProviderPlugin(connector: Pick<Connector, 'provider' | 'providerPluginId' | 'host'>): PluginDeclaration | undefined {
  const byId = PROVIDER_PLUGINS.find(plugin => plugin.id === connectorPluginId(connector));
  if (byId) return byId;
  const kind = connectorIconKind(connector);
  if (kind === 'github') return PROVIDER_PLUGINS.find(plugin => plugin.id === 'tracker.github');
  if (kind === 'gitlab') return PROVIDER_PLUGINS.find(plugin => plugin.id === 'tracker.gitlab');
  const hint = connector.provider.trim().toLowerCase();
  return PROVIDER_PLUGINS.find(plugin => plugin.id.endsWith(`.${hint}`) || plugin.title.toLowerCase() === hint);
}

function createInstanceId() {
  return crypto.getRandomValues(new Uint32Array(4)).join('-');
}

function ConnectorGlyph({ connector }: { connector: Pick<Connector, 'provider' | 'providerPluginId' | 'host' | 'connectorKind'> }) {
  const kind = connectorIconKind(connector);
  return <span className="afk-connector-icon" data-kind={kind} aria-hidden="true">
    {kind !== 'other' && kind !== 'mcp' ? <ConsoleIcon name={kind} size={18} /> : kind === 'mcp' ? <Wrench size={15} /> : <ConsoleIcon name="connectors" size={15} />}
  </span>;
}

export interface ConnectorEditorFieldsProps {
  plugin: PluginDeclaration;
  values: FieldValues;
  isNew: boolean;
  authMode: 'token' | 'env' | 'sso';
  token: string;
  showToken: boolean;
  accessLevel?: ConnectorAccessLevel;
  authStatus?: ConnectorAuthStatus;
  lastVerifiedAt?: string;
  gmailStatus?: GmailStatus | null;
  providerOptions?: SelectOption[];
  onSwitchProvider?: (pluginId: string) => void;
  onFieldChange: (key: string, value: FieldValue) => void;
  onAuthModeChange: (mode: 'token' | 'env' | 'sso') => void;
  onTokenChange: (token: string) => void;
  onToggleShowToken: () => void;
  onAccessLevelChange?: (level: ConnectorAccessLevel) => void;
}

const AUTH_STATUS_META: Readonly<Record<ConnectorAuthStatus, { tone: HealthTone; label: string }>> = {
  verified: { tone: 'good', label: '已认证' },
  unverified: { tone: 'off', label: '未验证' },
  failed: { tone: 'bad', label: '认证失败' },
};

export function ConnectorEditorFields({
  plugin,
  values,
  isNew,
  authMode,
  token,
  showToken,
  accessLevel = 'readonly',
  authStatus,
  lastVerifiedAt,
  gmailStatus,
  providerOptions = PROVIDER_OPTIONS,
  onSwitchProvider,
  onFieldChange,
  onAuthModeChange,
  onTokenChange,
  onToggleShowToken,
  onAccessLevelChange,
}: ConnectorEditorFieldsProps) {
  const isMcp = plugin.id === 'mcp.custom';
  const isGmail = plugin.id === 'connector.gmail';
  const transport = values.transport === 'stdio' ? 'stdio' : 'http';
  const credField = plugin.fields.find(f => f.type === 'credentialRef');
  const credSuggestions = credField && 'options' in credField ? credField.options : [];
  const visibleFields = plugin.fields.filter(field => {
    if (isGmail) return field.key === 'name';
    if (!isMcp) return true;
    if (field.key === 'url') return transport === 'http';
    if (field.key === 'command' || field.key === 'args') return transport === 'stdio';
    return true;
  });
  const effectiveAccessLevel: ConnectorAccessLevel = accessLevel === 'readwrite' ? 'readwrite' : 'readonly';
  const authMeta = !isNew && authStatus ? AUTH_STATUS_META[authStatus] : undefined;
  const gmailScopesText = gmailStatus?.connected
    ? [gmailStatus.hasReadonly && '读取邮件', gmailStatus.hasSend && '发送邮件'].filter(Boolean).join('、') || '基础信息'
    : undefined;
  return <div className="afk-ms-card afk-connector-editor-card">
    <div className="afk-ms-row">
      <span className="afk-ms-row-text"><strong>类型</strong><small>{isGmail ? '内置 Google 邮箱连接器' : isMcp ? '选择连接器接入方式' : '选择数据源同步平台'}</small></span>
      {isNew && onSwitchProvider && providerOptions.length > 1 ? (
        <SearchSelect label="Provider" align="end" value={plugin.id} options={providerOptions} onChange={onSwitchProvider} />
      ) : (
        <span className="afk-ms-row-value">{plugin.title}</span>
      )}
    </div>
    {isGmail && (
      <div className="afk-ms-row">
        <span className="afk-ms-row-text">
          <strong>Google 账号</strong>
          <small>
            {gmailStatus?.connected
              ? `${gmailStatus.email || '已连接'}${gmailScopesText ? ` · 已授权：${gmailScopesText}` : ''}`
              : '通过 Google SSO 在浏览器中完成授权，令牌仅保存在系统钥匙串'}
          </small>
        </span>
        <StatusBadge tone={gmailStatus?.connected ? 'good' : 'off'}>
          {gmailStatus?.connected ? '已授权' : '未授权'}
        </StatusBadge>
      </div>
    )}
    {!isGmail && authMeta && (
      <div className="afk-ms-row">
        <span className="afk-ms-row-text">
          <strong>认证状态</strong>
          {lastVerifiedAt && <small>最近验证：{formatConnectorSyncTime(lastVerifiedAt)}</small>}
        </span>
        <StatusBadge tone={authMeta.tone}>{authMeta.label}</StatusBadge>
      </div>
    )}
    {visibleFields.map(field => {
      if (field.type === 'enum' && field.key === 'transport') {
        return <div className="afk-ms-row" key={field.key}>
          <span className="afk-ms-row-text"><strong>{field.label}</strong><small>{transport === 'http' ? '通过 HTTP / SSE 连接远端服务' : '通过标准输入输出启动本地进程'}</small></span>
          <div className="afk-connector-auth-switch" role="group" aria-label="传输方式">
            <button type="button" aria-pressed={transport === 'http'} onClick={() => onFieldChange('transport', 'http')}>HTTP</button>
            <button type="button" aria-pressed={transport === 'stdio'} onClick={() => onFieldChange('transport', 'stdio')}>stdio</button>
          </div>
        </div>;
      }
      if (field.type === 'credentialRef') {
        const placeholder = credSuggestions[0] ? `如 ${credSuggestions[0]}` : '如 API_TOKEN';
        const showTokenMode = !isMcp || transport === 'http';
        return <div className="afk-ms-row afk-connector-cred-row" key={field.key}>
          <span className="afk-ms-row-text">
            <strong>{authMode === 'sso' ? 'SSO 登录' : showTokenMode && authMode === 'token' ? '访问令牌' : field.label}</strong>
            <small>{authMode === 'sso' ? '登录时保存配置，授权仅在本次服务运行期间有效' : showTokenMode && authMode === 'token' ? '仅用于内存测试连接，不写入磁盘或浏览器存储' : '引用本机环境变量名，不保存明文密钥'}</small>
          </span>
          <div className="afk-connector-cred-control">
            {showTokenMode && <div className="afk-connector-auth-switch" role="group" aria-label="凭据方式">
              <button type="button" aria-pressed={authMode === 'token'} onClick={() => onAuthModeChange('token')}>访问令牌</button>
              <button type="button" aria-pressed={authMode === 'env'} onClick={() => onAuthModeChange('env')}>环境变量</button>
              {isMcp && <button type="button" aria-pressed={authMode === 'sso'} onClick={() => onAuthModeChange('sso')}>SSO 登录</button>}
            </div>}
            {authMode === 'sso' ? null : showTokenMode && authMode === 'token' ? (
              <div className="afk-connector-token-wrap">
                <input
                  type={showToken ? 'text' : 'password'}
                  className="afk-env-input"
                  aria-label="访问令牌"
                  value={token}
                  maxLength={512}
                  placeholder={`输入 ${plugin.title} 访问令牌`}
                  autoComplete="new-password"
                  spellCheck={false}
                  onChange={event => onTokenChange(event.target.value)}
                />
                <button
                  type="button"
                  className="afk-connector-eye"
                  aria-label={showToken ? '隐藏令牌' : '显示令牌'}
                  onClick={onToggleShowToken}
                >
                  {showToken ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                </button>
              </div>
            ) : (
              <>
                <input
                  type="text"
                  className="afk-env-input"
                  aria-label={field.label}
                  list={`afk-cred-${plugin.id}`}
                  value={String(values[field.key] ?? '')}
                  maxLength={64}
                  placeholder={placeholder}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={event => onFieldChange(field.key, event.target.value)}
                />
                {credSuggestions.length > 0 && <datalist id={`afk-cred-${plugin.id}`}>{credSuggestions.map(option => <option key={option} value={option} />)}</datalist>}
              </>
            )}
          </div>
        </div>;
      }
      const hint = field.key === 'host'
        ? (plugin.id === 'tracker.gitlab' ? '如 gitlab.com 或自建私有化域名' : plugin.id === 'tracker.jira' ? '如 your-domain.atlassian.net 或自建域名' : '填写服务域名或地址')
        : field.key === 'url'
          ? '如 https://mcp.example.com/sse'
          : field.key === 'command'
            ? '如 npx 或 /usr/local/bin/mcp-server'
            : field.key === 'args'
              ? '多个参数用空格分隔'
              : field.key === 'name'
                ? '在连接器列表中展示的名称'
                : undefined;
      const placeholder = field.key === 'name'
        ? plugin.title
        : field.key === 'host'
          ? (plugin.id === 'tracker.gitlab' ? 'gitlab.com' : plugin.id === 'tracker.jira' ? 'your-domain.atlassian.net' : '')
          : field.key === 'url'
            ? 'https://mcp.example.com/mcp'
            : field.key === 'command'
              ? 'npx'
              : field.key === 'args'
                ? '-y @modelcontextprotocol/server-filesystem .'
                : undefined;
      return <label className="afk-ms-row" key={field.key}>
        <span className="afk-ms-row-text"><strong>{field.label}</strong>{hint && <small>{hint}</small>}</span>
        <input
          type="text"
          value={String(values[field.key] ?? '')}
          maxLength={200}
          placeholder={placeholder}
          onChange={event => onFieldChange(field.key, event.target.value)}
        />
      </label>;
    })}
    <div className="afk-ms-row">
      <span className="afk-ms-row-text">
        <strong>访问权限</strong>
        <small>配置完成后对话中按此权限静默执行，不再重复弹窗</small>
      </span>
      <div className="afk-connector-auth-switch" role="group" aria-label="访问权限">
        <button type="button" aria-pressed={effectiveAccessLevel === 'readonly'} onClick={() => onAccessLevelChange?.('readonly')}>只读</button>
        <button type="button" aria-pressed={effectiveAccessLevel === 'readwrite'} onClick={() => onAccessLevelChange?.('readwrite')}>读写</button>
      </div>
    </div>
  </div>;
}

function instanceLabel(plugin: PluginDeclaration, item: PluginInstance) {
  return typeof item.values.name === 'string' && item.values.name ? item.values.name : plugin.unit;
}

function instanceDetail(item: PluginInstance) {
  const host = typeof item.values.host === 'string' ? item.values.host : undefined;
  const user = typeof item.values.user === 'string' ? item.values.user : undefined;
  return [user, host].filter(Boolean).join(' · ');
}

type HealthTone = 'good' | 'warn' | 'bad' | 'off';
interface PluginHealth { tone: HealthTone; label: string; detail: string }
function pluginHealth(plugin: PluginDeclaration, record: ReturnType<typeof pluginConfig>): PluginHealth {
  if (record.version !== plugin.uiVersion) return { tone: 'bad', label: '配置不兼容', detail: `需要配置版本 v${plugin.uiVersion}` };
  if (!record.enabled) return { tone: 'off', label: '已停用', detail: '绑定会保留，启用后才能使用' };
  if (!record.instances.length) return { tone: 'warn', label: '待配置', detail: `添加${plugin.unit}后才能绑定` };
  const invalid = record.instances.filter(instance => validateFields(plugin, instance.values)).length;
  if (invalid) return { tone: 'bad', label: '需修复', detail: `${invalid} 个配置需要检查` };
  return { tone: 'good', label: '已启用', detail: `${record.instances.length} 个${plugin.unit}` };
}
function StatusBadge({ tone, children }: { tone: HealthTone; children: ReactNode }) {
  return <span className="afk-status-badge" data-tone={tone}>{tone === 'good' ? <CheckCircle2 size={13} /> : tone === 'bad' ? <CircleAlert size={13} /> : tone === 'warn' ? <Activity size={13} /> : <span className="afk-status-dot" />}{children}</span>;
}
function SlotControls({ slot, scope, settings, update }: SlotControlsProps) {
  const plugins = PLUGINS.filter(plugin => plugin.slots.includes(slot));
  return plugins.map(plugin => {
    const record = pluginConfig(settings, plugin);
    const binding = bindingFor(settings, plugin.id, slot, scope);
    if (!binding && (!record.enabled || (plugin.kind === 'provider' && !record.instances.length))) return null;
    const choices = availableInstances(record, plugin);
    const current = binding?.version === record.version && choices.some(item => item.id === binding?.instanceId);
    const unavailable = binding && !current;
    const boundInstance = record.instances.find(item => item.id === binding?.instanceId);
    const value = unavailable ? '__unavailable' : binding?.instanceId ?? '';
    const health = pluginHealth(plugin, record);
    let hint: string | undefined;
    if (unavailable) hint = '已保留不可用的绑定，可解除或重新选择。';
    else if (record.version !== plugin.uiVersion) hint = '配置版本不兼容。';
    else if (!choices.length) hint = plugin.kind === 'provider'
      ? `待配置。请在设置的连接器中添加${plugin.unit}。`
      : `待配置。请在设置的插件管理中添加${plugin.unit}。`;
    const options: SelectOption[] = [{ value: '', label: binding ? '解除绑定' : '未绑定' }];
    if (unavailable) options.push({
      value: '__unavailable',
      label: `不可用 · ${boundInstance ? instanceLabel(plugin, boundInstance) : plugin.unit}`,
      disabled: true,
    });
    options.push(...choices.map(item => ({ value: item.id, label: instanceLabel(plugin, item) })));
    return <div className="afk-settings-slot-row" key={plugin.id}>
      <div className="afk-settings-slot-heading"><div><strong>{plugin.title}</strong><small>{pluginKindLabel(plugin.kind)} · {SLOT_LABELS[slot]}</small></div><StatusBadge tone={unavailable ? 'bad' : health.tone}>{unavailable ? '绑定不可用' : health.label}</StatusBadge></div>
      <SettingsPicker label={`${plugin.title}实例`} value={value} options={options} disabled={!scope || (!choices.length && !binding)}
        onChange={next => update(bindInstance(settings, plugin, slot, scope, next))} />
      {hint && <small>{hint}</small>}
    </div>;
  });
}

export function PluginSlot({ slot, scope }: SlotProps) {
  const raw = useSettingsRaw();
  const settings = parseSettings(raw);
  const [error, setError] = useState<string>();
  const visible = PLUGINS.some(plugin => {
    if (!plugin.slots.includes(slot)) return false;
    if (bindingFor(settings, plugin.id, slot, scope)) return true;
    const record = pluginConfig(settings, plugin);
    if (!record.enabled) return false;
    return plugin.kind !== 'provider' || record.instances.length > 0;
  });
  if (!visible) return null;
  return <section className="afk-settings-slots" aria-label={`${SLOT_LABELS[slot]}插件`}>
    <SlotControls slot={slot} scope={scope} settings={settings} update={next => setError(saveSettings(next, raw))} />
    {error && <p role="alert">{error}</p>}
  </section>;
}

const FIELD_HINTS: Record<string, { placeholder?: string; hint?: string }> = {
  host: { placeholder: '如 build.example.com', hint: '填写服务器域名或 IP 地址' },
  user: { placeholder: '如 runner', hint: 'SSH 登录用户名' },
  port: { hint: '默认 22' },
  timeout: { hint: '单位为秒' },
};

function fieldPlaceholder(plugin: PluginDeclaration, field: Field): string | undefined {
  if (field.type === 'credentialRef') return field.options[0] ? `如 ${field.options[0]}` : '如 API_TOKEN';
  if (field.key === 'name') return `如 常用${plugin.unit}`;
  return FIELD_HINTS[field.key]?.placeholder;
}

function fieldHint(field: Field): string | undefined {
  if (field.type === 'credentialRef') return '仅填写本机环境变量名，不保存明文密钥';
  if (field.type === 'number') return FIELD_HINTS[field.key]?.hint ?? `范围 ${field.min}–${field.max}`;
  return FIELD_HINTS[field.key]?.hint;
}

function PluginFieldRow({ plugin, field, value, change }: {
  plugin: PluginDeclaration; field: Field; value: FieldValue | undefined; change: (value: FieldValue) => void;
}) {
  const datalistId = useId();
  const hint = fieldHint(field);
  const placeholder = fieldPlaceholder(plugin, field);
  if (field.type === 'boolean') {
    return <div className="afk-ms-row">
      <span className="afk-ms-row-text"><strong>{field.label}</strong></span>
      <ToggleSwitch checked={value === true} ariaLabel={field.label} onChange={change} />
    </div>;
  }
  if (field.type === 'enum') {
    const options = field.options.map(option => ({ value: option, label: option }));
    return <div className="afk-ms-row">
      <span className="afk-ms-row-text"><strong>{field.label}</strong></span>
      <SearchSelect label={field.label} align="end" value={String(value ?? '')} options={options} onChange={change} />
    </div>;
  }
  if (field.type === 'credentialRef') {
    return <label className="afk-ms-row">
      <span className="afk-ms-row-text"><strong>{field.label}</strong>{hint && <small>{hint}</small>}</span>
      <input
        type="text"
        className="afk-env-input"
        list={field.options.length ? datalistId : undefined}
        value={String(value ?? '')}
        maxLength={64}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        onChange={event => change(event.target.value)}
      />
      {field.options.length > 0 && <datalist id={datalistId}>{field.options.map(option => <option key={option} value={option} />)}</datalist>}
    </label>;
  }
  if (field.type === 'number') {
    return <label className="afk-ms-row">
      <span className="afk-ms-row-text"><strong>{field.label}</strong>{hint && <small>{hint}</small>}</span>
      <input
        type="number"
        className="afk-ms-num-input"
        min={field.min}
        max={field.max}
        value={value === '' ? '' : Number(value)}
        onChange={event => change(event.target.value === '' ? '' : event.target.valueAsNumber)}
      />
    </label>;
  }
  return <label className="afk-ms-row">
    <span className="afk-ms-row-text"><strong>{field.label}</strong>{hint && <small>{hint}</small>}</span>
    <input
      type="text"
      value={String(value ?? '')}
      maxLength={200}
      placeholder={placeholder}
      onChange={event => change(event.target.value)}
    />
  </label>;
}

function SettingsSearch({ label, placeholder, value, onChange }: {
  label: string; placeholder: string; value: string; onChange: (value: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return <div className="afk-search">
    <Search size={16} aria-hidden="true" />
    <input ref={input} type="search" aria-label={label} placeholder={placeholder} value={value} onChange={event => onChange(event.target.value)} />
    {value && <button type="button" className="afk-icon" aria-label={`清空${label}`} onClick={() => { onChange(''); input.current?.focus(); }}><X size={14} /></button>}
  </div>;
}

type PluginKind = 'all' | PluginDeclaration['kind'];
export function filterPlugins(query: string, kind: PluginKind) {
  const normalized = query.trim().toLowerCase();
  return PLUGINS.filter(item => (kind === 'all' || item.kind === kind) &&
    `${item.title} ${item.id} ${item.category} ${pluginKindLabel(item.kind)}`.toLowerCase().includes(normalized));
}

function PluginCatalog({ draft, selected, select }: {
  draft: BrowserSettings; selected?: PluginDeclaration; select: (plugin: PluginDeclaration) => void;
}) {
  const [search, setSearch] = useState('');
  const opener = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!selected) opener.current?.focus();
  }, [selected]);
  const matches = filterPlugins(search, 'capability');
  return <div hidden={!!selected}>
    <div className="afk-settings-toolbar">
      <SettingsSearch label="搜索插件" placeholder="搜索名称、标识或类型" value={search} onChange={setSearch} />
    </div>
    <ul className="afk-list afk-settings-catalog" aria-label="内置插件">
      {matches.map(item => {
        const health = pluginHealth(item, pluginConfig(draft, item));
        return <li key={item.id}><button type="button" onClick={event => { opener.current = event.currentTarget; select(item); }}>
          <span><strong>{item.title}</strong><small>{item.category}</small></span>
          <StatusBadge tone={health.tone}>{health.label}</StatusBadge>
          <ChevronRight size={16} aria-hidden="true" />
        </button></li>;
      })}
    </ul>
    {!matches.length && <p role="status">没有匹配的插件。</p>}
  </div>;
}

export function PluginDetails({ plugin, back, draft, update, editor, setEditor, hideActions = false, externalError }: {
  plugin: PluginDeclaration; back: () => void;
  draft: BrowserSettings; update: (settings: BrowserSettings) => void;
  editor: PluginInstance | null; setEditor: (editor: PluginInstance | null) => void;
  hideActions?: boolean; externalError?: string;
}) {
  const [error, setError] = useState<string>();
  const backButton = useRef<HTMLButtonElement>(null);
  const editorTitle = useRef<HTMLParagraphElement>(null);
  const editing = !!editor;
  const shownError = externalError ?? error;
  useLayoutEffect(() => {
    (editing ? editorTitle : backButton).current?.focus();
  }, [editing]);
  const record = pluginConfig(draft, plugin);
  const refs = draft.bindings.filter(binding => binding.pluginId === plugin.id);
  const compatible = record.version === plugin.uiVersion;
  const health = pluginHealth(plugin, record);
  function openEditor(instance: PluginInstance) {
    setError(undefined);
    setEditor(instance);
  }
  function finish() {
    if (!editor) return;
    const problem = validateFields(plugin, editor.values);
    if (problem) { setError(problem); return; }
    update(updateInstance(draft, plugin, editor));
    setEditor(null);
  }
  return <section className="afk-settings-stack" aria-label={plugin.title}>
    <div className="afk-settings-page-head afk-settings-subhead">
      <button type="button" className="afk-settings-head-back" ref={backButton} disabled={editing} onClick={back}>
        <ArrowLeft size={15} aria-hidden="true" /><span>返回插件列表</span>
      </button>
      <span className="afk-settings-subhead-sep" aria-hidden="true">/</span>
      <span className="afk-settings-subhead-title">{editing ? `编辑${plugin.unit}` : plugin.title}</span>
    </div>
    <div className="afk-ms-card">
      <div className="afk-ms-row">
        <span className="afk-ms-row-text">
          <strong>启用插件</strong>
          <small>{pluginScopeLabels(plugin).join(' · ')} · {health.detail}</small>
        </span>
        <div className="afk-ms-row-trailing">
          <StatusBadge tone={health.tone}>{health.label}</StatusBadge>
          <ToggleSwitch
            checked={record.enabled}
            disabled={!compatible || editing}
            ariaLabel="启用插件"
            onChange={enabled => update({ ...draft, plugins: { ...draft.plugins, [plugin.id]: { ...record, enabled } } })}
          />
        </div>
      </div>
    </div>
    {refs.length > 0 && <details className="afk-settings-plugin-bindings"><summary>{refs.length} 处绑定</summary><ul>{refs.map(binding => <li key={JSON.stringify([binding.slot, binding.scope])}>
      {SLOT_LABELS[binding.slot]} · {binding.slot === 'personal' ? '当前个人配置' : binding.scope}
    </li>)}</ul></details>}
    {compatible && (editor ? <div className="afk-ms-section">
      <p className="afk-ms-section-label" ref={editorTitle} tabIndex={-1}>编辑{plugin.unit}</p>
      <div className="afk-ms-card">
        {plugin.fields.map(field => <PluginFieldRow key={field.key} plugin={plugin} field={field} value={editor.values[field.key]}
          change={value => { setError(undefined); setEditor({ ...editor, values: { ...editor.values, [field.key]: value } }); }} />)}
      </div>
      {shownError && <p role="alert">{shownError}</p>}
      {!hideActions && <div className="afk-settings-actions"><button type="button" onClick={() => setEditor(null)}>取消编辑</button><button type="button" onClick={finish}>完成</button></div>}
    </div> : <div className="afk-ms-section">
      <div className="afk-ms-section-head">
        <p className="afk-ms-section-label">{plugin.view === 'collection' ? `${plugin.unit}列表` : `${plugin.unit}配置`}</p>
        {(plugin.view === 'collection' || !record.instances.length) && <button type="button" className="afk-agents-text-action afk-settings-inline"
          onClick={() => openEditor({ id: plugin.view === 'settings' ? 'settings' : crypto.getRandomValues(new Uint32Array(4)).join('-'), values: initialFields(plugin) })}><Plus size={14} />
          {plugin.view === 'collection' ? `新增${plugin.unit}` : `配置${plugin.unit}`}
        </button>}
      </div>
      {record.instances.length > 0 ? <div className="afk-ms-card">
        {record.instances.map(instance => {
          const count = instanceReferences(draft, plugin.id, instance.id).length;
          const detail = instanceDetail(instance);
          return <div className="afk-ms-row" key={instance.id}>
            <span className="afk-ms-row-text">
              <strong>{instanceLabel(plugin, instance)}</strong>
              <small>{detail ? `${detail} · ` : ''}{count} 处绑定</small>
            </span>
            <div className="afk-settings-actions">
              <button type="button" className="afk-agents-text-action" onClick={() => openEditor(instance)}>编辑</button>
              <button type="button" className="afk-agents-text-action afk-connector-delete" onClick={() => update(deleteInstance(draft, plugin, instance.id))} disabled={count > 0}
                title={count ? '请先解除全部绑定' : undefined}>删除</button>
            </div>
          </div>;
        })}
      </div> : <div className="afk-ms-card"><div className="afk-ms-row"><span className="afk-ms-row-text"><small>暂无{plugin.unit}，点击右上角「{plugin.view === 'collection' ? `新增${plugin.unit}` : `配置${plugin.unit}`}」开始添加。</small></span></div></div>}
    </div>)}
  </section>;
}

function ToggleSwitch({ checked, onChange, disabled, label, ariaLabel }: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: string;
  ariaLabel?: string;
}) {
  return <label className="afk-switch" onClick={event => event.stopPropagation()}>
    <input
      type="checkbox"
      role="switch"
      className="afk-switch-input"
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={event => onChange(event.target.checked)}
    />
    <span className="afk-switch-track" aria-hidden="true"><span className="afk-switch-thumb" /></span>
    {label && <span className="afk-switch-label">{label}</span>}
  </label>;
}

export type SetConnectors = Dispatch<SetStateAction<Connector[]>>;

export function ConnectorToggle({ connector, setConnectors, onError, onEnabled }: {
  connector: Connector;
  setConnectors: SetConnectors;
  onError: (error?: string) => void;
  onEnabled?: () => void;
}) {
  const [saving, setSaving] = useState(false);
  async function toggle(enabled: boolean) {
    setSaving(true);
    onError();
    const replace = (next: Connector) => setConnectors(list => list.map(item => item.id === next.id ? next : item));
    if (!enabled) replace({ ...connector, enabled });
    try {
      const updated = await updateConnector(connector.id, { enabled });
      replace(updated);
      if (enabled && updated.enabled) onEnabled?.();
    } catch {
      if (!enabled) replace(connector);
      onError('更新连接器状态失败，请重试。');
    } finally {
      setSaving(false);
    }
  }
  return <ToggleSwitch checked={connector.enabled !== false} disabled={saving}
    ariaLabel={`启用 ${connectorCleanTitle(connector)}`} onChange={toggle} />;
}

function SettingsPicker(props: Parameters<typeof SearchSelect>[0]) {
  return <div className="afk-settings-picker"><span>{props.label}</span><SearchSelect {...props} /></div>;
}

function AgentPicker({ label, value, onChange }: { label: string; value: Agent; onChange: (agent: Agent) => void }) {
  return <SettingsPicker label={label} options={AGENT_OPTIONS} value={value} onChange={next => {
    const agent = AGENT_OPTIONS.find(option => option.value === next);
    if (agent) onChange(agent.value);
  }} />;
}

export function Settings({ snapshot, theme, onTheme, close, onConnectors, onTryConnector, onBrowseMarket, onManageConnectors, marketTitleRef, initialConnector, initialPage = 'profile' }: {
  onConnectors?: SetConnectors;
  onBrowseMarket?: () => void;
  onManageConnectors?: () => void;
  marketTitleRef?: React.Ref<HTMLHeadingElement>;
  initialConnector?: Connector;
  onTryConnector?: (connectorId: string, prompt?: string) => void;
  snapshot: Snapshot; theme: Theme; onTheme: (theme: Theme) => void; close: () => void; initialPage?: Page;
}) {
  const raw = useSettingsRaw();
  const [editing, setEditing] = useState<{ base: string | null; draft: BrowserSettings }>();
  const [draftTheme, setDraftTheme] = useState<Theme>();
  const [editor, setEditor] = useState<PluginInstance | null>(null);
  const [pluginEditorError, setPluginEditorError] = useState<string>();
  const [selectedPlugin, setSelectedPlugin] = useState<PluginDeclaration>();
  const [page, setPage] = useState<Page>(initialPage);
  const [editingAgentId, setEditingAgentId] = useState<string>();
  const [showApiKey, setShowApiKey] = useState(false);
  const [localConnectors, setLocalConnectors] = useState(snapshot.connectors ?? []);
  const allConnectors = onConnectors ? snapshot.connectors ?? [] : localConnectors;
  const setConnectors = onConnectors ?? setLocalConnectors;
  const market = Boolean(onManageConnectors);
  const [accounts, setAccounts] = useState<Record<string, GoogleAccountStatus>>({});
  const saveAccount = (pluginId: string, status: GoogleAccountStatus) => setAccounts(prev => ({ ...prev, [pluginId]: status }));
  const [googleSsoBusy, setGoogleSsoBusy] = useState(false);
  const [googleAccountMenuOpen, setGoogleAccountMenuOpen] = useState(false);
  const [notionStatus, setNotionStatus] = useState<NotionStatus | null>(null);
  const [oauthBusy, setOAuthBusy] = useState<OAuthConnectorId | 'notion'>();
  const [oauthConnected, setOAuthConnected] = useState<Partial<Record<OAuthConnectorId, boolean>>>({});
  const [oauthMenuOpen, setOAuthMenuOpen] = useState(false);
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [customMcpModal, setCustomMcpModal] = useState<CustomMcpMode | null>(null);
  const [selectedCatalogEntry, setSelectedCatalogEntry] = useState<ManusConnectorEntry | null>(null);
  const [catalogCategory, setCatalogCategory] = useState('全部');
  const [catalogLimit, setCatalogLimit] = useState<number>(40);
  const [connectorSaving, setConnectorSaving] = useState(false);
  const [connectorSearch, setConnectorSearch] = useState('');
  const [connectorTab, setConnectorTab] = useState<ConnectorFilterTab>('all');
  const [connectorEditor, setConnectorEditor] = useState<{ pluginId: string; instance: PluginInstance; isNew: boolean; backendId?: string; enabled?: boolean; accessLevel?: ConnectorAccessLevel; authStatus?: ConnectorAuthStatus; lastVerifiedAt?: string } | null>(null);
  const [connectorError, setConnectorError] = useState<string>();
  const [connectorAuthMode, setConnectorAuthMode] = useState<'token' | 'env' | 'sso'>('token');
  const [connectorToken, setConnectorToken] = useState('');
  const [showConnectorToken, setShowConnectorToken] = useState(false);
  const [connectorTesting, setConnectorTesting] = useState(false);
  const [connectorTestResult, setConnectorTestResult] = useState<{ ok: boolean; message: string; latencyMs?: number; toolCount?: number }>();
  const [confirm, setConfirm] = useState<'close' | 'market' | false>(false);
  const [mobilePaired, setMobilePaired] = useState(true);
  const [timezone, setTimezone] = useState('Asia/Shanghai');
  const [error, setError] = useState<string>();
  const root = useRef<HTMLDivElement>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const draft = editing?.draft ?? parseSettings(raw);
  const dirty = !!editing || draftTheme !== undefined || !!editor || !!connectorEditor;
  const conflict = editing !== undefined && editing.base !== raw;
  const base = editing ? editing.base : raw;
  const before = parseSettings(base);
  const incoming = parseSettings(raw);
  const changedSections = [
    (before.planner !== incoming.planner || before.executor !== incoming.executor || JSON.stringify(before.agentConfigs ?? {}) !== JSON.stringify(incoming.agentConfigs ?? {})) && 'Agent 配置',
    before.displayName !== incoming.displayName && '个人资料',
    before.reviewBeforeRun !== incoming.reviewBeforeRun && '执行与规划',
    JSON.stringify(before.events) !== JSON.stringify(incoming.events) && '通知订阅',
    JSON.stringify(before.plugins) !== JSON.stringify(incoming.plugins) && '插件配置',
    JSON.stringify(before.bindings) !== JSON.stringify(incoming.bindings) && '插件绑定',
  ].filter(Boolean).join('、');
  const update = (next: BrowserSettings) => { setEditing({ base, draft: next }); setError(undefined); };
  function reset() {
    setEditing(undefined); setDraftTheme(undefined); setEditor(null); setPluginEditorError(undefined); setConnectorEditor(null); setConnectorError(undefined); setConfirm(false); setError(undefined);
  }
  function closeRequested() { if (dirty) setConfirm('close'); else close(); }
  useEffect(() => {
    const dialog = root.current?.closest('dialog');
    const cancel = (event: Event) => {
      event.preventDefault();
      if (customMcpModal) setCustomMcpModal(null);
      else if (googleAccountMenuOpen || oauthMenuOpen || createMenuOpen) {
        setGoogleAccountMenuOpen(false);
        setOAuthMenuOpen(false);
        setCreateMenuOpen(false);
      }
      else if (confirm) setConfirm(false);
      else if (page === 'plugins' && editor) { setEditor(null); setPluginEditorError(undefined); }
      else if (page === 'plugins' && selectedPlugin) setSelectedPlugin(undefined);
      else if ((page === 'sources' || page === 'connectors') && selectedCatalogEntry) setSelectedCatalogEntry(null);
      else if ((page === 'sources' || page === 'connectors') && connectorEditor) { setConnectorEditor(null); setConnectorError(undefined); }
      else if (page === 'agents' && editingAgentId) { setEditingAgentId(undefined); setShowApiKey(false); }
      else closeRequested();
    };
    const backdrop = (event: MouseEvent) => {
      if (event.target === dialog) { event.stopPropagation(); closeRequested(); }
    };
    const closed = () => { reset(); setSelectedPlugin(undefined); setEditingAgentId(undefined); setPage('profile'); };
    if (!dialog) {
      const escape = (event: KeyboardEvent) => {
        if (event.key === 'Escape' && !document.querySelector('dialog[open]')) cancel(event);
      };
      document.addEventListener('keydown', escape);
      return () => document.removeEventListener('keydown', escape);
    }
    dialog.addEventListener('cancel', cancel);
    dialog.addEventListener('click', backdrop, true);
    dialog.addEventListener('close', closed);
    return () => {
      dialog.removeEventListener('cancel', cancel);
      dialog.removeEventListener('click', backdrop, true);
      dialog.removeEventListener('close', closed);
    };
  });
  const openEditBackendConnector = (connector: Connector) => {
    const target = resolveProviderPlugin(connector) ?? (isAddedConnector(connector) ? MCP_PLUGINS : SOURCE_PLUGINS)[0];
    if (!target) return;
    setConnectorError(undefined);
    setConnectorTestResult(undefined);
    setConnectorToken('');
    setShowConnectorToken(false);
    setConnectorAuthMode(connector.authMode ?? 'env');
    setConnectorEditor({
      pluginId: target.id,
      backendId: connector.id,
      enabled: connector.enabled !== false,
      accessLevel: connector.accessLevel === 'readwrite' ? 'readwrite' : 'readonly',
      authStatus: connector.authStatus,
      lastVerifiedAt: connector.lastVerifiedAt,
      instance: {
        id: connector.id,
        values: {
          ...initialFields(target),
          name: connectorCleanTitle(connector),
          ...(connector.host ? { host: connector.host } : {}),
          ...(connector.transport ? { transport: connector.transport } : {}),
          ...(connector.url ? { url: connector.url } : {}),
          ...(connector.command ? { command: connector.command } : {}),
          ...(connector.args?.length ? { args: connector.args.join(' ') } : {}),
          ...(connector.credentialRef ? { credential: connector.credentialRef } : {}),
        },
      },
      isNew: false,
    });
  };
  useEffect(() => {
    setPage(initialPage);
    setConnectorSearch('');
    setConnectorEditor(null);
    setConnectorError(undefined);
    setConnectorTab('all');
    setGoogleAccountMenuOpen(false);
    setOAuthMenuOpen(false);
    setCreateMenuOpen(false);
    setSelectedCatalogEntry(null);
    if (initialConnector && initialPage === 'connectors') openEditBackendConnector(initialConnector);
  }, [initialPage, initialConnector]);
  useEffect(() => {
    if (!googleAccountMenuOpen && !oauthMenuOpen && !createMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target?.closest('.afk-gmail-account-menu-wrap')) return;
      setGoogleAccountMenuOpen(false);
      setOAuthMenuOpen(false);
      setCreateMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setGoogleAccountMenuOpen(false);
      setOAuthMenuOpen(false);
      setCreateMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [googleAccountMenuOpen, oauthMenuOpen, createMenuOpen]);
  const refreshRemoteConnectors = async () => {
    try {
      const list = await fetchConnectors();
      setConnectors(list);
    } catch {
      // Gracefully fall back to snapshot.connectors when API is unavailable.
    }
  };
  const refreshNotionStatus = async () => {
    try {
      const status = await fetchNotionStatus();
      setNotionStatus(status);
    } catch {
      // Ignore status probe error when offline.
    }
  };
  useEffect(() => {
    if (page !== 'sources' && page !== 'connectors') return;
    let alive = true;
    fetchConnectors().then(list => {
      if (!alive) return;
      // A switch may have been saved while this initial request was in flight.
      setConnectors(current => current === allConnectors ? list : current);
      if (page === 'connectors') for (const connector of list) {
        const google = googleAccount(connectorPluginId(connector));
        if (google && isAddedConnector(connector)) {
          google.status().then(status => {
            if (alive) setAccounts(prev => prev[google.pluginId] !== accounts[google.pluginId] ? prev : { ...prev, [google.pluginId]: status });
          }).catch(() => { /* Retain the persisted status when offline. */ });
        }
        const provider = oauthByPlugin(connector.providerPluginId);
        if (provider && connector.authStatus === 'verified') {
          fetchOAuthStatus(provider.id).then(({ connected }) => {
            if (alive) setOAuthConnected(prev => ({ ...prev, [provider.id]: connected }));
          }).catch(() => { /* Retain the persisted status when offline. */ });
        }
      }
    }).catch(() => {
      // Keep fallback snapshot.connectors.
    });
    if (page === 'connectors') {
      fetchNotionStatus().then(status => {
        if (alive) setNotionStatus(status);
      }).catch(() => {
        // Ignore status probe error when offline.
      });
    }
    return () => { alive = false; };
  }, [page]);
  useEffect(() => { if (confirm) keepEditing.current?.focus(); }, [confirm]);
  function buildConnectorWritePayload(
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
  const loginWindow = useRef<Window | null>(null);
  const editingConnector = Boolean(connectorEditor);
  useEffect(() => () => {
    loginWindow.current?.close();
    loginWindow.current = null;
  }, [editingConnector]);
  async function saveConnectorToBackend(login = false) {
    if (!connectorEditor) return;
    const activePlugin = PROVIDER_PLUGINS.find(item => item.id === connectorEditor.pluginId) ?? PROVIDER_PLUGINS[0];
    if (!activePlugin) return;
    const values = connectorAuthMode === 'sso' ? { ...connectorEditor.instance.values, credential: '' } : connectorEditor.instance.values;
    const problem = validateConnectorEditor(activePlugin, values);
    if (problem) { setConnectorError(problem); return; }
    const payload = buildConnectorWritePayload(
      activePlugin,
      values,
      connectorEditor.enabled ?? true,
      connectorEditor.backendId,
      connectorEditor.accessLevel ?? 'readonly',
    );
    const google = googleAccount(payload.pluginId);
    if (google) {
      payload.authMode = 'sso';
      delete payload.credentialRef;
    } else if (payload.transport) {
      payload.authMode = connectorAuthMode === 'sso' ? 'sso' : 'env';
      payload.credentialRef ??= '';
    }
    const isGenericSso = login && !google;
    const popup = isGenericSso ? window.open('about:blank', '_blank', 'popup,width=540,height=700') : null;
    if (isGenericSso && !popup) { setConnectorError('请允许打开 SSO 登录窗口。'); return; }
    if (popup) popup.opener = null;
    loginWindow.current = popup;
    setConnectorSaving(true);
    setConnectorError(undefined);
    try {
      const saved = connectorEditor.backendId
        ? await updateConnector(connectorEditor.backendId, payload)
        : await createConnector(payload);
      if (login && google) {
        saveAccount(google.pluginId, await google.login({ connectorId: saved.id, accessLevel: payload.accessLevel ?? 'readonly' }));
      } else if (popup) {
        if (loginWindow.current !== popup) return;
        setConnectorEditor({ ...connectorEditor, isNew: false, backendId: saved.id, authStatus: undefined });
        await loginConnectorSso(saved.id, popup);
        if (loginWindow.current !== popup) return;
      }
      await refreshRemoteConnectors();
      setEditing(undefined);
      setDraftTheme(undefined);
      setError(undefined);
      setConnectorEditor(null);
      setConnectorToken('');
      setConnectorTestResult(undefined);
    } catch (err) {
      if (popup) await refreshRemoteConnectors();
      setConnectorError(err instanceof Error ? err.message : '保存连接器失败，请稍后重试。');
    } finally {
      popup?.close();
      loginWindow.current = null;
      setConnectorSaving(false);
    }
  }
  function save() {
    if (conflict) return;
    if (page === 'plugins' && selectedPlugin && editor) {
      const problem = validateFields(selectedPlugin, editor.values);
      if (problem) { setPluginEditorError(problem); return; }
      const nextDraft = updateInstance(draft, selectedPlugin, editor);
      const saveProblem = saveSettings(nextDraft, base);
      if (saveProblem) { setPluginEditorError(saveProblem); return; }
      if (draftTheme !== undefined) onTheme(draftTheme);
      setEditing(undefined);
      setDraftTheme(undefined);
      setError(undefined);
      setEditor(null);
      setPluginEditorError(undefined);
      return;
    }
    if ((page === 'sources' || page === 'connectors') && connectorEditor) {
      void saveConnectorToBackend();
      return;
    }
    if (page === 'agents' && editingAgentId) {
      if (editing) {
        const problem = saveSettings(draft, base);
        if (problem) { setError(problem); return; }
      }
      if (draftTheme !== undefined) onTheme(draftTheme);
      setEditing(undefined);
      setDraftTheme(undefined);
      setError(undefined);
      setEditingAgentId(undefined);
      setShowApiKey(false);
      return;
    }
    if (editor) return;
    if (editing) {
      const problem = saveSettings(draft, base);
      if (problem) { setError(problem); return; }
    }
    if (draftTheme !== undefined) onTheme(draftTheme);
    reset();
    close();
  }
  function renderPage(): ReactNode {
    switch (page) {
      case 'profile': return <div className="afk-settings-stack">
        <div className="afk-ms-identity">
          <div className="afk-ms-identity-main">
            <span className="afk-ms-avatar" aria-hidden="true">SS</span>
            <div className="afk-ms-row-text"><strong>Shenggang Shu</strong><small>@shenggangshu · 当前用户</small></div>
          </div>
          <span className="afk-ms-identity-badge">当前账户</span>
        </div>
        <div className="afk-ms-section">
          <p className="afk-ms-section-label">基本偏好</p>
          <div className="afk-ms-card">
            <label className="afk-ms-row">
              <span className="afk-ms-row-text"><strong>显示名称</strong><small>用于任务、通知和运行记录中的署名</small></span>
              <input maxLength={80} value={draft.displayName} placeholder="输入显示名称" onChange={event => update({ ...draft, displayName: event.target.value })} />
            </label>
            <div className="afk-ms-row">
              <span className="afk-ms-row-text"><strong>显示时区</strong><small>用于查看运行记录和通知时间</small></span>
              <SearchSelect
                label="显示时区"
                align="end"
                value={timezone}
                onChange={setTimezone}
                options={[
                  { value: 'Asia/Shanghai', label: 'Asia/Shanghai' },
                  { value: 'UTC', label: 'UTC' },
                  { value: 'America/New_York', label: 'America/New_York' },
                ]}
              />
            </div>
          </div>
        </div>
        <div className="afk-ms-section">
          <p className="afk-ms-section-label">设备</p>
          <div className="afk-ms-card">
            <div className="afk-ms-row">
              <span className="afk-ms-row-text"><strong>当前设备</strong><small>Desktop · 此设备</small></span>
              <span className="afk-ms-row-value">在线</span>
            </div>
            <div className="afk-ms-row">
              <span className="afk-ms-row-text"><strong>移动端配对</strong><small>示例配对设备 · 手机</small></span>
              <ToggleSwitch checked={mobilePaired} onChange={setMobilePaired} ariaLabel="移动端配对" />
            </div>
          </div>
        </div>
      </div>;
      case 'appearance': {
        const activeTheme = draftTheme ?? theme;
        return <div className="afk-ms-section">
          <p className="afk-ms-section-label">主题外观</p>
          <div className="afk-theme-grid" role="radiogroup" aria-label="主题">
            {THEME_OPTIONS.map(option => {
              const selected = activeTheme === option.value;
              return <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                className="afk-theme-card"
                onClick={() => setDraftTheme(option.value === theme ? undefined : option.value)}
              >
                <div className="afk-theme-preview" data-mode={option.value} aria-hidden="true">
                  <div className="afk-theme-preview-side"><span /><span /><span /></div>
                  <div className="afk-theme-preview-body"><span /><span /><span /></div>
                </div>
                <div className="afk-theme-card-foot">
                  <strong>{option.label}</strong>
                  {selected && <CheckCircle2 size={14} aria-hidden="true" />}
                </div>
              </button>;
            })}
          </div>
        </div>;
      }
      case 'notifications': {
        const hasPersonalChannel = PLUGINS.some(plugin => plugin.slots.includes('personal') && pluginConfig(draft, plugin).enabled);
        return <div className="afk-settings-stack">
          <div className="afk-ms-section">
            <p className="afk-ms-section-label">订阅事件</p>
            <div className="afk-ms-card">
              {EVENTS.map(item => <div className="afk-ms-row" key={item.key}>
                <span className="afk-ms-row-text"><strong>{item.label}</strong><small>{item.detail}</small></span>
                <ToggleSwitch
                  checked={draft.events.includes(item.key)}
                  ariaLabel={item.label}
                  onChange={checked => update({
                    ...draft,
                    events: checked ? [...draft.events, item.key] : draft.events.filter(existing => existing !== item.key),
                  })}
                />
              </div>)}
            </div>
          </div>
          <div className="afk-ms-section">
            <p className="afk-ms-section-label">通知渠道</p>
            {hasPersonalChannel ? (
              <div className="afk-ms-card" style={{ padding: '12px 15px' }}>
                <SlotControls slot="personal" scope={PERSONAL_SCOPE} settings={draft} update={update} />
              </div>
            ) : (
              <div className="afk-ms-card">
                <div className="afk-ms-row">
                  <span className="afk-ms-row-text"><strong>暂未启用通知渠道</strong><small>可在插件管理中启用飞书等通知渠道</small></span>
                  <button type="button" className="afk-agents-text-action" onClick={() => setPage('plugins')}>插件管理</button>
                </div>
              </div>
            )}
          </div>
        </div>;
      }
      case 'agents': {
        const availableCount = LOCAL_AGENTS.filter(item => item.detected).length;
        const selectedAgent = editingAgentId ? LOCAL_AGENTS.find(item => item.id === editingAgentId) : undefined;
        const updateAgentConfig = (agent: LocalAgentDef, patch: Partial<AgentConfig>) => {
          const current = getAgentConfig(draft, agent);
          update({
            ...draft,
            agentConfigs: {
              ...(draft.agentConfigs ?? {}),
              [agent.id]: { ...current, ...patch },
            },
          });
        };
        const resetAgentConfig = (agent: LocalAgentDef) => {
          const nextConfigs = { ...(draft.agentConfigs ?? {}) };
          delete nextConfigs[agent.id];
          update({ ...draft, agentConfigs: nextConfigs });
        };
        if (selectedAgent) {
          const cfg = getAgentConfig(draft, selectedAgent);
          return <section className="afk-agent-detail" aria-label={`${selectedAgent.label} 配置`}>
            <div className="afk-settings-page-head afk-settings-subhead">
              <button type="button" className="afk-settings-head-back" onClick={() => { setEditingAgentId(undefined); setShowApiKey(false); }}>
                <ArrowLeft size={15} aria-hidden="true" /><span>Agent 配置</span>
              </button>
              <span className="afk-settings-subhead-sep" aria-hidden="true">/</span>
              <span className="afk-settings-subhead-title">{selectedAgent.label}</span>
            </div>
            <div className="afk-agent-detail-head">
              <span className="afk-agent-icon afk-agent-icon-lg" data-tone={selectedAgent.tone} aria-hidden="true">
                <AgentGlyph id={selectedAgent.id} />
              </span>
              <div className="afk-agent-detail-title">
                <h4>{selectedAgent.label}</h4>
                <small><code>{cfg.command.trim() || selectedAgent.command}</code> · {cfg.model.trim() || selectedAgent.defaultModel || '使用默认模型'}</small>
              </div>
              <span className="afk-agent-status" data-available={selectedAgent.detected || undefined}>
                <i aria-hidden="true" />
                {selectedAgent.detected ? '可用' : '未发现'}
              </span>
            </div>
            <div className="afk-agent-detail-card">
              <div className="afk-agent-config-grid">
                <label>默认模型
                  <input
                    type="text"
                    maxLength={120}
                    placeholder={selectedAgent.defaultModel ?? '使用默认模型'}
                    value={cfg.model}
                    onChange={event => updateAgentConfig(selectedAgent, { model: event.target.value })}
                  />
                </label>
                <label>CLI 命令路径
                  <input
                    type="text"
                    maxLength={200}
                    placeholder={selectedAgent.command}
                    value={cfg.command}
                    onChange={event => updateAgentConfig(selectedAgent, { command: event.target.value })}
                  />
                </label>
                <label className="afk-agent-config-wide">Base URL
                  <input
                    type="url"
                    maxLength={300}
                    placeholder="https://api.example.com/v1（留空使用默认端点）"
                    value={cfg.baseUrl}
                    onChange={event => updateAgentConfig(selectedAgent, { baseUrl: event.target.value })}
                  />
                </label>
                <label className="afk-agent-config-wide">API Key
                  <div className="afk-agent-secret-input">
                    <input
                      type={showApiKey ? 'text' : 'password'}
                      autoComplete="off"
                      maxLength={256}
                      placeholder="填写 API Key 或环境变量引用"
                      value={cfg.apiKey}
                      onChange={event => updateAgentConfig(selectedAgent, { apiKey: event.target.value })}
                    />
                    <button
                      type="button"
                      className="afk-icon"
                      aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                      onClick={() => setShowApiKey(value => !value)}
                    >
                      {showApiKey ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                    </button>
                  </div>
                </label>
                <label className="afk-agent-config-wide">额外启动参数
                  <input
                    type="text"
                    maxLength={400}
                    placeholder="例如：--model gpt-5-codex"
                    value={cfg.args}
                    onChange={event => updateAgentConfig(selectedAgent, { args: event.target.value })}
                  />
                </label>
              </div>
              <div className="afk-agent-config-foot">
                <ToggleSwitch
                  checked={cfg.enabled}
                  label="启用此 Agent"
                  onChange={enabled => updateAgentConfig(selectedAgent, { enabled })}
                />
                <button type="button" className="afk-agents-text-action" onClick={() => resetAgentConfig(selectedAgent)}>恢复默认</button>
              </div>
            </div>
          </section>;
        }
        return <div className="afk-agents-view">
          <div className="afk-agents-defaults">
            <AgentPicker label="任务规划 Agent" value={draft.planner} onChange={planner => update({ ...draft, planner })} />
            <AgentPicker label="默认执行 Agent" value={draft.executor} onChange={executor => update({ ...draft, executor })} />
          </div>
          <div className="afk-agents-section-head">
            <div className="afk-agents-section-title">
              <h4>本机 Agent</h4>
              <small>{availableCount} / {LOCAL_AGENTS.length} 可用</small>
            </div>
            <button type="button" className="afk-agents-text-action" onClick={() => setPage('plugins')}>插件管理</button>
          </div>
          <ul className="afk-list afk-agents-list" aria-label="本机 Agent 列表">
            {LOCAL_AGENTS.map(agent => {
              const cfg = getAgentConfig(draft, agent);
              const displayedCommand = cfg.command.trim() || agent.command;
              const displayedModel = cfg.model.trim() || agent.defaultModel || '使用默认模型';
              return <li key={agent.id} className="afk-agent-item">
                <div className="afk-agent-row">
                  <span className="afk-agent-icon" data-tone={agent.tone} aria-hidden="true">
                    <AgentGlyph id={agent.id} />
                  </span>
                  <div className="afk-agent-info">
                    <strong>{agent.label}</strong>
                    <span className="afk-agent-meta"><code>{displayedCommand}</code> · {displayedModel}</span>
                  </div>
                  <span className="afk-agent-status" data-available={agent.detected || undefined}>
                    <i aria-hidden="true" />
                    {agent.detected ? '可用' : '未发现'}
                  </span>
                  <button
                    type="button"
                    className="afk-agents-text-action afk-agent-action"
                    onClick={() => { setShowApiKey(false); setEditingAgentId(agent.id); }}
                  >
                    {agent.detected ? '配置' : '详情'}
                  </button>
                </div>
              </li>;
            })}
          </ul>
        </div>;
      }
      case 'execution': return <div className="afk-ms-section">
        <p className="afk-ms-section-label">执行策略</p>
        <div className="afk-ms-card">
          <div className="afk-ms-row">
            <span className="afk-ms-row-text"><strong>执行前需要人工确认</strong><small>启动 Agent 执行任务前暂停并等待确认</small></span>
            <ToggleSwitch
              checked={draft.reviewBeforeRun}
              ariaLabel="执行前需要人工确认"
              onChange={reviewBeforeRun => update({ ...draft, reviewBeforeRun })}
            />
          </div>
          <div className="afk-ms-row">
            <span className="afk-ms-row-text"><strong>默认规划与执行 Agent</strong><small>新对话的默认值可在 Agent 配置中调整</small></span>
            <button type="button" className="afk-agents-text-action" onClick={() => setPage('agents')}>前往配置</button>
          </div>
        </div>
      </div>;
      case 'sources':
      case 'connectors': {
        const isSourcePage = page === 'sources';
        const entityLabel = isSourcePage ? '数据源' : '连接器';
        const pagePlugins = isSourcePage ? SOURCE_PLUGINS : MCP_PLUGINS;
        const pageOptions = isSourcePage ? SOURCE_OPTIONS : MCP_OPTIONS;
        const openNewConnector = (plugin?: PluginDeclaration, preset?: FieldValues) => {
          const target = plugin ?? pagePlugins[0];
          if (!target) return;
          setConnectorError(undefined);
          setConnectorTestResult(undefined);
          setConnectorToken('');
          setShowConnectorToken(false);
          setConnectorAuthMode(target.id.startsWith('connector.') ? 'sso' : 'token');
          setConnectorEditor({
            pluginId: target.id,
            instance: { id: createInstanceId(), values: { ...initialFields(target), ...preset } },
            isNew: true,
            enabled: true,
            accessLevel: 'readonly',
          });
        };
        const existingOAuth = (pluginId: string) => allConnectors.find(c => connectorPluginId(c) === pluginId);
        const existingNotionConnector = existingOAuth('connector.notion');
        const connectedOAuth = (provider: typeof oauthProviders[number]) =>
          existingOAuth(provider.pluginId)?.authStatus === 'verified' && oauthConnected[provider.id] !== false;
        const startBuiltinLogin = async (provider?: typeof oauthProviders[number]) => {
          const id = provider?.id ?? 'notion';
          const name = provider?.name ?? 'Notion';
          const pluginId = provider?.pluginId ?? 'connector.notion';
          setConnectorError(undefined);
          const popup = window.open('about:blank', '_blank', 'popup,width=560,height=740');
          if (!popup) return setConnectorError(`请允许浏览器打开 ${name} 登录窗口。`);
          popup.opener = null;
          setOAuthBusy(id);
          try {
            const existing = provider ? existingOAuth(pluginId) : existingNotionConnector;
            const connector = existing ?? await createConnector({ pluginId, name, enabled: true, accessLevel: 'readonly', authMode: 'sso' });
            setConnectorEditor(prev => prev?.pluginId === pluginId ? { ...prev, backendId: connector.id, isNew: false } : prev);
            const flow = provider ? await startOAuthLogin(provider.id, connector.id) : await startNotionLogin(connector.id);
            popup.location.replace(flow.authorizationUrl);
            const deadline = Date.now() + 5 * 60_000;
            while (Date.now() < deadline) {
              await new Promise(resolve => setTimeout(resolve, 900));
              const result = provider ? await fetchOAuthLoginStatus(provider.id, flow.flowId) : await fetchNotionLoginStatus(flow.flowId);
              if (result.status === 'verified') {
                if (provider) setOAuthConnected(prev => ({ ...prev, [provider.id]: true }));
                return;
              }
              if (result.status === 'failed') throw new Error(result.message);
              if (popup.closed) throw new Error(`${name} 授权窗口已关闭，请重试。`);
            }
            throw new Error(`${name} 授权已超时，请重试。`);
          } catch (err) {
            setConnectorError(err instanceof Error ? err.message : `${name} 授权未完成，请重试。`);
          } finally {
            popup.close();
            if (!provider) await refreshNotionStatus();
            await refreshRemoteConnectors();
            setOAuthBusy(undefined);
          }
        };
        const startGoogleSso = async (app: NonNullable<ReturnType<typeof googleAccount>>) => {
          setConnectorError(undefined);
          setGoogleSsoBusy(true);
          try {
            const current = existingOAuth(app.pluginId) ?? await createConnector({
              pluginId: app.pluginId, name: app.name, enabled: true, accessLevel: 'readonly', authMode: 'sso',
            });
            saveAccount(app.pluginId, await app.login({ connectorId: current.id, accessLevel: current.accessLevel ?? 'readonly' }));
            setConnectorEditor(prev => prev?.pluginId === app.pluginId ? { ...prev, backendId: current.id, isNew: false } : prev);
          } catch (err) {
            setConnectorError(err instanceof Error ? err.message : 'Google SSO 授权未完成，请重试。');
          } finally {
            await refreshRemoteConnectors();
            setGoogleSsoBusy(false);
          }
        };
        if (connectorEditor) {
          const activePlugin = pagePlugins.find(item => item.id === connectorEditor.pluginId)
            ?? PROVIDER_PLUGINS.find(item => item.id === connectorEditor.pluginId)
            ?? pagePlugins[0];
          const isMcp = activePlugin.id === 'mcp.custom';
          const google = googleAccount(activePlugin.id);
          const isNotion = activePlugin.id === 'connector.notion';
          const oauth = oauthByPlugin(activePlugin.id);
          if (isNotion || oauth) {
            const name = activePlugin.title;
            const connected = oauth ? connectedOAuth(oauth) : existingNotionConnector?.authStatus === 'verified' && notionStatus?.connected !== false;
            const canTry = connected && connectorEditor.enabled !== false;
            const samplePrompts = oauth?.samplePrompts ?? [
              '在我的 Notion 工作区中搜索关于兴趣爱好的笔记或清单，并总结主要内容和下一步…',
              '在 Notion 中更新我的每日日志页，记录今天的亮点、挑战和计划。',
              '找出我的 Notion 中过时或重复的页面，并建议整理或归档的方法。',
              '为学习会议创建一个新的 Notion 页面，包含主题、重点和后续任务。',
            ];
            const persistBuiltinPatch = async (patchData: Partial<ConnectorWritePayload>) => {
              if (!connectorEditor.backendId) return;
              setConnectorSaving(true);
              setConnectorError(undefined);
              try {
                const updated = await updateConnector(connectorEditor.backendId, patchData);
                setConnectorEditor(prev => prev ? {
                  ...prev,
                  enabled: updated.enabled !== false,
                  accessLevel: updated.accessLevel === 'readwrite' ? 'readwrite' : 'readonly',
                } : null);
                await refreshRemoteConnectors();
              } catch (err) {
                setConnectorError(err instanceof Error ? err.message : `更新 ${name} 设置失败。`);
              } finally {
                setConnectorSaving(false);
              }
            };
            const tryBuiltin = (prompt?: string) => {
              const targetId = connectorEditor.backendId;
              if (!targetId || !canTry) return;
              if (onTryConnector) onTryConnector(targetId, prompt);
              else close();
            };
            return <section inert={connectorSaving} className="afk-gmail-detail" aria-label={`${name} 连接器详情`}>
              <div className="afk-gmail-hero">
                <div className="afk-gmail-hero-icon" aria-hidden="true">
                  <ConsoleIcon name={oauth?.id ?? 'notion'} size={32} />
                </div>
                <h4>{name}</h4>
                <p>{oauth ? `${oauth.shortDescription}。${oauth.authorizationNote}` : '连接到你的 Notion 工作区，以创建、编辑、搜索和整理页面、数据库及内容。'}</p>
                <div className="afk-gmail-hero-actions">
                  <button type="button" className="afk-gmail-try-btn" disabled={connected ? !canTry : !!oauthBusy} onClick={() => connected ? tryBuiltin() : void startBuiltinLogin(oauth)}>
                    <Send size={14} aria-hidden="true" />
                    <span>{connected ? '试一下' : oauthBusy === (oauth?.id ?? 'notion') ? '等待授权…' : `连接 ${name}`}</span>
                  </button>
                  <div className="afk-gmail-account-menu-wrap">
                    <button
                      type="button"
                      className="afk-connector-manage-btn"
                      aria-expanded={oauthMenuOpen}
                      disabled={!!oauthBusy || !connectorEditor.backendId}
                      onClick={() => setOAuthMenuOpen(open => !open)}
                    >
                      {oauthBusy && <Loader2 size={13} className="afk-spin" aria-hidden="true" />}
                      <span>管理</span>
                      <ChevronDown size={14} aria-hidden="true" />
                    </button>
                    {oauthMenuOpen && (
                      <div className="afk-gmail-account-menu afk-connector-manage-menu" role="menu">
                        <button type="button" role="menuitem" onClick={() => {
                          setOAuthMenuOpen(false);
                          void startBuiltinLogin(oauth);
                        }}>重新授权</button>
                        <button type="button" role="menuitem" onClick={() => {
                          setOAuthMenuOpen(false);
                          void persistBuiltinPatch({ enabled: connectorEditor.enabled === false });
                        }}>{connectorEditor.enabled !== false ? '停用连接器' : '启用连接器'}</button>
                        <button type="button" role="menuitem" data-danger="true" onClick={() => {
                          setOAuthMenuOpen(false);
                          void (async () => {
                            setConnectorSaving(true);
                            setConnectorError(undefined);
                            try {
                              if (oauth) {
                                await logoutOAuth(oauth.id, connectorEditor.backendId);
                                setOAuthConnected(prev => ({ ...prev, [oauth.id]: false }));
                              } else {
                                await logoutNotion(connectorEditor.backendId);
                                await refreshNotionStatus();
                              }
                              await refreshRemoteConnectors();
                              setConnectorEditor(null);
                            } catch (err) {
                              setConnectorError(err instanceof Error ? err.message : `退出 ${name} 登录失败。`);
                            } finally {
                              setConnectorSaving(false);
                            }
                          })();
                        }}>断开连接</button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <div className="afk-ms-section">
                <p className="afk-ms-section-label">示例提示词</p>
                <div className="afk-gmail-prompts-grid">
                  {samplePrompts.map(prompt => (
                    <button key={prompt} type="button" className="afk-gmail-prompt-card" disabled={!canTry} onClick={() => tryBuiltin(prompt)}>
                      <MessageCircle size={15} aria-hidden="true" />
                      <span>{prompt}</span>
                    </button>
                  ))}
                </div>
              </div>
              <div className="afk-ms-section">
                <p className="afk-ms-section-label">详情</p>
                <div className="afk-ms-card afk-connector-meta-card">
                  <div className="afk-connector-meta-grid">
                    <div className="afk-connector-meta-item">
                      <span className="afk-connector-meta-label">分类</span>
                      <span className="afk-connector-meta-value">{oauth?.category ?? '效率'}</span>
                    </div>
                    <div className="afk-connector-meta-item">
                      <span className="afk-connector-meta-label">作者</span>
                      <span className="afk-connector-meta-value">{oauth?.author ?? name}</span>
                    </div>
                    <div className="afk-connector-meta-item">
                      <span className="afk-connector-meta-label">认证方式</span>
                      <span className="afk-connector-meta-value">{name} OAuth 2.0 (PKCE)</span>
                    </div>
                    <div className="afk-connector-meta-item">
                      <span className="afk-connector-meta-label">访问权限</span>
                      <div className="afk-connector-auth-switch" role="group" aria-label="访问权限">
                        <button
                          type="button"
                          disabled={!connectorEditor.backendId}
                          aria-pressed={(connectorEditor.accessLevel ?? 'readonly') === 'readonly'}
                          onClick={() => void persistBuiltinPatch({ accessLevel: 'readonly' })}
                        >只读</button>
                        <button
                          type="button"
                          disabled={!connectorEditor.backendId}
                          aria-pressed={connectorEditor.accessLevel === 'readwrite'}
                          onClick={() => void persistBuiltinPatch({ accessLevel: 'readwrite' })}
                        >读写</button>
                      </div>
                    </div>
                    <div className="afk-connector-meta-item">
                      <span className="afk-connector-meta-label">更多信息</span>
                      <div className="afk-connector-meta-links">
                        <a href={oauth?.websiteUrl ?? 'https://www.notion.so'} target="_blank" rel="noreferrer">网站 <ExternalLink size={12} aria-hidden="true" /></a>
                        <a href={oauth?.docsUrl ?? 'https://developers.notion.com/docs/mcp'} target="_blank" rel="noreferrer">文档 <ExternalLink size={12} aria-hidden="true" /></a>
                        <a href={oauth?.privacyUrl ?? 'https://www.notion.so/Privacy-Policy-3468d120cf614d4c9014c09f6adc9091'} target="_blank" rel="noreferrer">隐私政策 <ExternalLink size={12} aria-hidden="true" /></a>
                      </div>
                    </div>
                    {oauth && <div className="afk-connector-meta-item">
                      <span className="afk-connector-meta-label">授权状态</span>
                      <span className="afk-connector-meta-value">{oauthBusy === oauth.id ? '等待授权' : connected ? (connectorEditor.enabled ? '已授权' : '已授权 · 已停用') : '未授权'}</span>
                    </div>}
                    {isNotion && notionStatus?.workspaceName && (
                      <div className="afk-connector-meta-item">
                        <span className="afk-connector-meta-label">工作区</span>
                        <span className="afk-connector-meta-value">{notionStatus.workspaceName}</span>
                      </div>
                    )}
                  </div>
                </div>
              </div>
              {connectorError && <p role="alert">{connectorError}</p>}
            </section>;
          }
          if (google) {
            const entry = MANUS_CONNECTOR_CATALOG.find(item => item.pluginId === google.pluginId)!;
            const account = accounts[google.pluginId];
            const email = account?.email || '已连接账户';
            const initial = (account?.email?.trim()[0] || 'G').toUpperCase();
            const canWrite = account && ('hasSend' in account ? account.hasSend : account.hasWrite);
            const scopesText = account?.connected
              ? [account.hasReadonly && google.read, canWrite && google.write].filter(Boolean).join('、') || '基础信息'
              : '未授权';
            const canTry = account?.connected && account.hasReadonly && connectorEditor.enabled !== false;
            const persistGooglePatch = async (patchData: Partial<ConnectorWritePayload>) => {
              if (!connectorEditor.backendId) return;
              setConnectorSaving(true);
              setConnectorError(undefined);
              try {
                if (patchData.accessLevel === 'readwrite' && !canWrite) {
                  const status = await google.login({ connectorId: connectorEditor.backendId, accessLevel: 'readwrite' });
                  saveAccount(google.pluginId, status);
                }
                const updated = await updateConnector(connectorEditor.backendId, patchData);
                setConnectorEditor(prev => prev && prev.backendId === updated.id ? {
                  ...prev,
                  enabled: updated.enabled !== false,
                  accessLevel: updated.accessLevel === 'readwrite' ? 'readwrite' : 'readonly',
                } : prev);
                await refreshRemoteConnectors();
              } catch (err) {
                setConnectorError(err instanceof Error ? err.message : `更新 ${google.name} 设置失败。`);
              } finally {
                setConnectorSaving(false);
              }
            };
            const handleTryGoogle = (prompt?: string) => {
              const targetId = connectorEditor.backendId;
              if (!targetId || !canTry) return;
              if (onTryConnector) onTryConnector(targetId, prompt);
              else close();
            };
            return <section inert={connectorSaving || googleSsoBusy} className="afk-gmail-detail" aria-label={`${google.name} 连接器详情`}>
              <div className="afk-gmail-hero">
                <div className="afk-gmail-hero-icon" aria-hidden="true">
                  <ConsoleIcon name={google.id} size={34} />
                </div>
                <h4>{google.name}</h4>
                <p>{entry.detailDescription}</p>
                <button type="button" className="afk-gmail-try-btn" disabled={!canTry} onClick={() => handleTryGoogle()}>
                  <Send size={14} aria-hidden="true" />
                  <span>试一下</span>
                </button>
              </div>
              <div className="afk-ms-section">
                <p className="afk-ms-section-label">账户</p>
                <div className="afk-ms-card afk-gmail-accounts-card">
                  {account?.connected && (
                    <div className="afk-gmail-account-row">
                      <span className="afk-gmail-avatar" aria-hidden="true">{initial}</span>
                      <span className="afk-gmail-account-email">{email}</span>
                      <div className="afk-gmail-account-menu-wrap">
                        <button
                          type="button"
                          className="afk-builtin-connector-action"
                          aria-label="账户操作"
                          aria-expanded={googleAccountMenuOpen}
                          onClick={() => setGoogleAccountMenuOpen(open => !open)}
                        >
                          <MoreHorizontal size={16} aria-hidden="true" />
                        </button>
                        {googleAccountMenuOpen && (
                          <div className="afk-gmail-account-menu" role="menu">
                            <button type="button" role="menuitem" onClick={() => {
                              setGoogleAccountMenuOpen(false);
                              void startGoogleSso(google);
                            }}>重新授权</button>
                            <button type="button" role="menuitem" data-danger="true" onClick={() => {
                              setGoogleAccountMenuOpen(false);
                              void (async () => {
                                setConnectorSaving(true);
                                setConnectorError(undefined);
                                try {
                                  await google.logout(connectorEditor.backendId);
                                  setAccounts(prev => {
                                    const next = { ...prev };
                                    delete next[google.pluginId];
                                    return next;
                                  });
                                  await refreshRemoteConnectors();
                                  setConnectorEditor(null);
                                } catch (err) {
                                  setConnectorError(err instanceof Error ? err.message : '退出 Google 登录失败。');
                                } finally {
                                  setConnectorSaving(false);
                                }
                              })();
                            }}>断开连接</button>
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                  <button
                    type="button"
                    className="afk-gmail-add-account"
                    title={`重新授权将替换当前 ${google.name} 账户`}
                    disabled={googleSsoBusy}
                    onClick={() => void startGoogleSso(google)}
                  >
                    {googleSsoBusy ? <Loader2 size={15} className="afk-spin" aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}
                    <span>{googleSsoBusy ? '正在打开浏览器完成 Google SSO 授权…' : '连接另一个账户'}</span>
                  </button>
                </div>
              </div>
              <div className="afk-ms-section">
                <p className="afk-ms-section-label">示例提示词</p>
                <div className="afk-gmail-prompts-grid">
                  {entry.samplePrompts?.map(prompt => (
                    <button key={prompt} type="button" className="afk-gmail-prompt-card" disabled={!canTry} onClick={() => handleTryGoogle(prompt)}>
                      <MessageCircle size={15} aria-hidden="true" />
                      <span>{prompt}</span>
                    </button>
                  ))}
                </div>
              </div>
              <div className="afk-ms-section">
                <p className="afk-ms-section-label">详情</p>
                <div className="afk-ms-card afk-connector-meta-grid afk-connector-meta-card">
                  <div className="afk-connector-meta-item">
                    <span className="afk-ms-row-text"><strong>分类</strong></span>
                    <span className="afk-connector-meta-value">{entry.category}</span>
                  </div>
                  <div className="afk-connector-meta-item">
                    <span className="afk-ms-row-text"><strong>已授权权限</strong></span>
                    <span className="afk-connector-meta-value">{scopesText}</span>
                  </div>
                  <div className="afk-connector-meta-item">
                    <span className="afk-ms-row-text"><strong>访问权限</strong><small>控制对话中是否允许{google.write}</small></span>
                    <div className="afk-connector-auth-switch" role="group" aria-label="访问权限">
                      <button
                        type="button"
                        aria-pressed={(connectorEditor.accessLevel ?? 'readonly') === 'readonly'}
                        onClick={() => void persistGooglePatch({ accessLevel: 'readonly' })}
                      >只读</button>
                      <button
                        type="button"
                        aria-pressed={connectorEditor.accessLevel === 'readwrite'}
                        onClick={() => void persistGooglePatch({ accessLevel: 'readwrite' })}
                      >读写</button>
                    </div>
                  </div>
                  <div className="afk-connector-meta-item">
                    <span className="afk-ms-row-text"><strong>启用 {google.name}</strong><small>停用后无法在对话中使用</small></span>
                    <ToggleSwitch
                      checked={connectorEditor.enabled !== false}
                      ariaLabel={`启用 ${google.name}`}
                      onChange={enabled => void persistGooglePatch({ enabled })}
                    />
                  </div>
                </div>
              </div>
              {connectorError && <p role="alert">{connectorError}</p>}
            </section>;
          }
          const switchProvider = (nextPluginId: string) => {
            const nextPlugin = pagePlugins.find(item => item.id === nextPluginId);
            if (!nextPlugin || !connectorEditor.isNew) return;
            const prevName = typeof connectorEditor.instance.values.name === 'string' ? connectorEditor.instance.values.name : '';
            setConnectorError(undefined);
            setConnectorTestResult(undefined);
            setConnectorEditor({
              ...connectorEditor,
              pluginId: nextPlugin.id,
              instance: {
                ...connectorEditor.instance,
                values: {
                  ...initialFields(nextPlugin),
                  ...(prevName ? { name: prevName } : {}),
                },
              },
            });
          };
          const updateEditorField = (key: string, value: FieldValue) => {
            if (key === 'transport' && value === 'stdio') setConnectorAuthMode('env');
            setConnectorError(undefined);
            setConnectorTestResult(undefined);
            setConnectorEditor({
              ...connectorEditor,
              instance: { ...connectorEditor.instance, values: { ...connectorEditor.instance.values, [key]: value } },
            });
          };
          const runConnectorTest = async () => {
            const values = connectorEditor.instance.values;
            const host = typeof values.host === 'string' ? values.host : undefined;
            const credentialRef = typeof values.credential === 'string' ? values.credential.trim() : '';
            const transport = isMcp ? (values.transport === 'stdio' ? 'stdio' : 'http') : undefined;
            const url = isMcp && transport === 'http' && typeof values.url === 'string' ? values.url.trim() : undefined;
            const command = isMcp && transport === 'stdio' && typeof values.command === 'string' ? values.command.trim() : undefined;
            const rawArgs = isMcp && transport === 'stdio' && typeof values.args === 'string' ? values.args.trim() : '';
            const args = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : undefined;
            const useToken = (!isMcp || transport === 'http') && connectorAuthMode === 'token';
            if (useToken && !connectorToken.trim()) {
              setConnectorTestResult({ ok: false, message: '请先输入访问令牌。' });
              return;
            }
            setConnectorTesting(true);
            setConnectorTestResult(undefined);
            try {
              const result = await testConnector({
                provider: activePlugin.id,
                ...(host ? { host } : {}),
                ...(transport ? { transport } : {}),
                ...(url ? { url } : {}),
                ...(command ? { command } : {}),
                ...(args?.length ? { args } : {}),
                ...(useToken ? { token: connectorToken } : credentialRef ? { credentialRef } : {}),
              });
              const message = result.ok && typeof result.toolCount === 'number'
                ? `${result.message || '连接成功'} · 发现 ${result.toolCount} 个工具`
                : result.message;
              setConnectorTestResult({ ...result, message });
            } catch (err) {
              setConnectorTestResult({ ok: false, message: err instanceof Error ? err.message : '测试请求失败，请稍后重试。' });
            } finally {
              setConnectorTesting(false);
            }
          };
          const handleDelete = async () => {
            if (!connectorEditor.backendId) return;
            setConnectorSaving(true);
            setConnectorError(undefined);
            try {
              await deleteConnector(connectorEditor.backendId);
              await refreshRemoteConnectors();
              setConnectorEditor(null);
              setConnectorTestResult(undefined);
            } catch (err) {
              setConnectorError(err instanceof Error ? err.message : '删除连接器失败，请稍后重试。');
            } finally {
              setConnectorSaving(false);
            }
          };
          return <section inert={connectorSaving} className="afk-settings-stack afk-connector-editor" aria-label={connectorEditor.isNew ? `新建${entityLabel}` : `编辑${entityLabel}`}>
            <ConnectorEditorFields
              plugin={activePlugin}
              values={connectorEditor.instance.values}
              isNew={connectorEditor.isNew}
              authMode={connectorAuthMode}
              token={connectorToken}
              showToken={showConnectorToken}
              accessLevel={connectorEditor.accessLevel ?? 'readonly'}
              authStatus={connectorEditor.authStatus}
              lastVerifiedAt={connectorEditor.lastVerifiedAt}
              providerOptions={pageOptions}
              onSwitchProvider={switchProvider}
              onFieldChange={updateEditorField}
              onAuthModeChange={mode => {
                if (mode !== 'token') { setConnectorToken(''); setShowConnectorToken(false); }
                setConnectorAuthMode(mode);
                setConnectorTestResult(undefined);
              }}
              onTokenChange={value => { setConnectorToken(value); setConnectorTestResult(undefined); }}
              onToggleShowToken={() => setShowConnectorToken(prev => !prev)}
              onAccessLevelChange={level => setConnectorEditor({ ...connectorEditor, accessLevel: level })}
            />
            {!connectorEditor.isNew && (
              <div className="afk-ms-card">
                <div className="afk-ms-row">
                  <span className="afk-ms-row-text"><strong>启用此{entityLabel}</strong><small>{isSourcePage ? '停用后不会在对话筛选或同步中展示' : '停用后不会在对话菜单中展示'}</small></span>
                  <ToggleSwitch
                    checked={connectorEditor.enabled !== false}
                    ariaLabel={`启用此${entityLabel}`}
                    onChange={enabled => setConnectorEditor({ ...connectorEditor, enabled })}
                  />
                </div>
              </div>
            )}
            <div className="afk-connector-editor-actions">
              <button
                type="button"
                className="afk-button afk-connector-test-btn"
                disabled={connectorTesting || connectorSaving}
                onClick={() => void (connectorAuthMode === 'sso' ? saveConnectorToBackend(true) : runConnectorTest())}
              >
                {connectorTesting ? <Loader2 size={14} className="afk-spin" aria-hidden="true" /> : <Activity size={14} aria-hidden="true" />}
                <span>{connectorAuthMode === 'sso' ? (connectorSaving ? '等待 SSO 授权…' : '使用 SSO 登录') : connectorTesting ? '测试中…' : '测试连接'}</span>
              </button>
              {!connectorEditor.isNew && connectorEditor.backendId && (
                <button
                  type="button"
                  className="afk-agents-text-action afk-connector-delete"
                  disabled={connectorSaving}
                  onClick={() => void handleDelete()}
                >
                  删除此{entityLabel}
                </button>
              )}
            </div>
            {connectorTestResult && (
              <div className="afk-connector-test-result" data-ok={connectorTestResult.ok ? 'true' : 'false'} role="status">
                {connectorTestResult.ok ? <CheckCircle2 size={15} aria-hidden="true" /> : <CircleAlert size={15} aria-hidden="true" />}
                <span>{connectorTestResult.message}</span>
                {connectorTestResult.latencyMs !== undefined && <small>{connectorTestResult.latencyMs} ms</small>}
              </div>
            )}
            {connectorError && <p role="alert">{connectorError}</p>}
          </section>;
        }
        if (selectedCatalogEntry && !isSourcePage) {
          const entry = selectedCatalogEntry;
          return <section className="afk-gmail-detail" aria-label={`${entry.name} 连接器详情`}>
            <div className="afk-gmail-hero">
              <div className="afk-gmail-hero-icon afk-catalog-monogram" style={{ background: entry.brandColor, color: '#fff', borderColor: 'transparent' }} aria-hidden="true">
                {entry.monogram}
              </div>
              <h4>{entry.name}</h4>
              <p>{entry.detailDescription || entry.shortDescription}</p>
              <div className="afk-gmail-hero-actions">
                <span className="afk-catalog-pending-pill">待接入 · 仅目录预览</span>
                <button type="button" className="afk-connector-manage-btn" onClick={() => { setSelectedCatalogEntry(null); setCustomMcpModal('url'); }}>
                  通过 URL 接入 MCP
                </button>
              </div>
            </div>
            {entry.samplePrompts && entry.samplePrompts.length > 0 && (
              <div className="afk-ms-section">
                <p className="afk-ms-section-label">示例提示词</p>
                <div className="afk-gmail-prompts-grid">
                  {entry.samplePrompts.map(prompt => (
                    <div key={prompt} className="afk-gmail-prompt-card afk-catalog-prompt-readonly">
                      <MessageCircle size={15} aria-hidden="true" />
                      <span>{prompt}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div className="afk-ms-section">
              <p className="afk-ms-section-label">详情</p>
              <div className="afk-ms-card afk-connector-meta-card">
                <div className="afk-connector-meta-grid">
                  <div className="afk-connector-meta-item">
                    <span className="afk-connector-meta-label">分类</span>
                    <span className="afk-connector-meta-value">{entry.category}</span>
                  </div>
                  <div className="afk-connector-meta-item">
                    <span className="afk-connector-meta-label">连接器类型</span>
                    <span className="afk-connector-meta-value">{entry.kind}</span>
                  </div>
                  <div className="afk-connector-meta-item">
                    <span className="afk-connector-meta-label">作者</span>
                    <span className="afk-connector-meta-value">{entry.author}</span>
                  </div>
                  {(entry.websiteUrl || entry.docsUrl || entry.privacyUrl) && (
                    <div className="afk-connector-meta-item">
                      <span className="afk-connector-meta-label">更多信息</span>
                      <div className="afk-connector-meta-links">
                        {entry.websiteUrl && <a href={entry.websiteUrl} target="_blank" rel="noreferrer">网站 <ExternalLink size={12} aria-hidden="true" /></a>}
                        {entry.docsUrl && <a href={entry.docsUrl} target="_blank" rel="noreferrer">文档 <ExternalLink size={12} aria-hidden="true" /></a>}
                        {entry.privacyUrl && <a href={entry.privacyUrl} target="_blank" rel="noreferrer">隐私政策 <ExternalLink size={12} aria-hidden="true" /></a>}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </section>;
        }
        if (!isSourcePage) {
          const added = allConnectors.filter(c => isAddedConnector(c) && accounts[connectorPluginId(c)]?.connected !== false);
          const matches = filterConnectors(added, connectorSearch);
          const browse = () => { if (dirty) setConfirm('market'); else onBrowseMarket?.(); };
          const openEntry = (entry: ManusConnectorEntry) => {
            if (!entry.pluginId) return setSelectedCatalogEntry(entry);
            const current = existingOAuth(entry.pluginId);
            const app = googleAccount(entry.pluginId);
            if (app && (!current || !added.includes(current))) {
              if (!googleSsoBusy) void startGoogleSso(app);
              return;
            }
            if (current) openEditBackendConnector(current);
            else openNewConnector(pagePlugins.find(plugin => plugin.id === entry.pluginId));
          };
          return <>
            <div className="afk-settings-toolbar afk-connectors-actions">
              {market && <h1 tabIndex={-1} ref={marketTitleRef}>连接器</h1>}
              <SettingsSearch label="搜索连接器" placeholder="搜索连接器" value={connectorSearch}
                onChange={value => { setConnectorSearch(value); setCatalogLimit(40); }} />
              <button type="button" className="afk-connector-manage-btn" onClick={onManageConnectors ?? browse}>
                {market ? '我的连接器' : '更多连接器'}
              </button>
              <div className="afk-gmail-account-menu-wrap">
                <button
                  type="button"
                  className="afk-connector-create-btn"
                  aria-expanded={createMenuOpen}
                  aria-haspopup="menu"
                  onClick={() => setCreateMenuOpen(open => !open)}
                >
                  <span>创建</span>
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
                {createMenuOpen && (
                  <div className="afk-gmail-account-menu afk-connector-create-menu" role="menu" aria-label="创建连接器">
                    <p className="afk-connector-create-menu-label">连接器</p>
                    <button type="button" role="menuitem" onClick={() => { setCreateMenuOpen(false); setCustomMcpModal('api'); }}>
                      <KeyRound size={15} aria-hidden="true" />
                      <span>自定义 API</span>
                    </button>
                    <button type="button" role="menuitem" onClick={() => { setCreateMenuOpen(false); setCustomMcpModal('mcp'); }}>
                      <Server size={15} aria-hidden="true" />
                      <span>自定义 MCP</span>
                    </button>
                    <button type="button" role="menuitem" onClick={() => { setCreateMenuOpen(false); setCustomMcpModal('json'); }}>
                      <Code2 size={15} aria-hidden="true" />
                      <span>通过 JSON 导入 MCP</span>
                    </button>
                    <button type="button" role="menuitem" onClick={() => { setCreateMenuOpen(false); setCustomMcpModal('url'); }}>
                      <Globe size={15} aria-hidden="true" />
                      <span>通过 URL 添加 MCP</span>
                      <span className="afk-mcp-beta-badge">Beta</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
            {connectorError && <p role="alert">{connectorError}</p>}
            {googleSsoBusy && <p role="status">正在等待 Google 授权…</p>}
            {market ? <ConnectorsMarket added={added} query={connectorSearch} category={catalogCategory} limit={catalogLimit}
              onCategory={value => { setCatalogCategory(value); setCatalogLimit(40); }}
              onMore={() => setCatalogLimit(limit => limit + 60)} onOpen={openEntry} /> : <section aria-label="已添加连接器">
              <h3 className="afk-ms-section-label">已添加</h3>
              {matches.length ? <div className="afk-added-connectors">{matches.map(connector => {
                const entry = MANUS_CONNECTOR_CATALOG.find(item => item.pluginId === connectorPluginId(connector));
                const name = connectorCleanTitle(connector);
                return <article key={connector.id} className="afk-builtin-connector-card">
                  <button type="button" className="afk-oauth-card-details" aria-label={`管理 ${name} 连接器`}
                    onClick={() => openEditBackendConnector(connector)}>
                    <ConnectorGlyph connector={connector} />
                    <span className="afk-builtin-connector-text">
                      <strong>{name}</strong>
                      <small>{connector.description || entry?.shortDescription || connectorCleanSubtitle(connector)}</small>
                    </span>
                  </button>
                  <ConnectorToggle connector={connector} setConnectors={setConnectors} onError={setConnectorError} />
                </article>;
              })}</div> : added.length ? <p role="status">没有匹配的连接器。</p> : <div className="afk-connectors-empty">
                <p role="status">还没有添加连接器</p>
                <button type="button" className="afk-connector-manage-btn" onClick={browse}>浏览连接器市场</button>
              </div>}
            </section>}
          </>;
        }
        const connectors = allConnectors.filter(connector => connectorCategoryLabel(connector) !== '连接器');
        const matches = filterConnectorsByTab(connectors, connectorTab, connectorSearch);
        const toggleConnectorEnabled = async (connector: Connector, enabled: boolean) => {
          setConnectorError(undefined);
          try {
            await updateConnector(connector.id, { enabled });
            await refreshRemoteConnectors();
          } catch (err) {
            setConnectorError(err instanceof Error ? err.message : `更新${entityLabel}状态失败。`);
          }
        };
        const statusDotTone = (connector: Connector): HealthTone => {
          if (connector.enabled === false) return 'off';
          if (connector.status === 'ready') return 'good';
          if (connector.status === 'partial') return 'warn';
          return 'bad';
        };
        const statusDotLabel = (connector: Connector) => {
          if (connector.enabled === false) return '已停用';
          if (connector.status === 'ready') return '已连接';
          if (connector.status === 'partial') return '待同步';
          return '未连接';
        };
        return <>
          <div className="afk-connector-toolbar">
            <div className="afk-connector-filters-row">
              <div className="afk-connector-filters" role="tablist" aria-label="数据源分类筛选">
                {SOURCE_FILTER_TABS.map(item => <button key={item.id} type="button" role="tab" className="afk-connector-filter"
                  aria-selected={connectorTab === item.id} aria-pressed={connectorTab === item.id}
                  onClick={() => setConnectorTab(item.id)}>{item.label}</button>)}
              </div>
              {pagePlugins[0] && <button type="button" className="afk-icon afk-connector-add" aria-label="新建数据源"
                title="新建数据源" onClick={() => openNewConnector(pagePlugins[0])}><Plus size={15} aria-hidden="true" /></button>}
            </div>
            <SettingsSearch label="搜索数据源" placeholder="搜索名称、地址或分类" value={connectorSearch} onChange={setConnectorSearch} />
          </div>
          {connectorError && <p role="alert">{connectorError}</p>}
          {matches.length ? <div className="afk-connector-list" aria-label={`${entityLabel}列表`}>{matches.map(connector => {
            const title = connectorCleanTitle(connector);
            const subtitle = connectorCleanSubtitle(connector);
            const tone = statusDotTone(connector);
            const label = statusDotLabel(connector);
            return <article className="afk-connector-row" key={connector.id} data-disabled={connector.enabled === false || undefined}>
              <div className="afk-connector-row-shell">
                <button type="button" className="afk-connector-row-trigger" onClick={() => openEditBackendConnector(connector)}>
                  <ConnectorGlyph connector={connector} />
                  <div className="afk-connector-body">
                    <div className="afk-connector-title-line">
                      <h4>{title}</h4>
                      {connector.authMode === 'sso' && connector.authStatus === 'verified' && <StatusBadge tone="good">已认证</StatusBadge>}
                    </div>
                    <p className="afk-connector-meta"><span>{subtitle}</span></p>
                  </div>
                  <div className="afk-connector-row-trailing">
                    <span className="afk-connector-dot-status" data-tone={tone} title={label}>
                      <span className="afk-status-dot" aria-hidden="true" />
                      <span className="afk-visually-hidden">{label}</span>
                    </span>
                    <ChevronRight size={15} className="afk-connector-chevron" aria-hidden="true" />
                  </div>
                </button>
                <div className="afk-connector-row-toggle">
                  <ToggleSwitch
                    checked={connector.enabled !== false}
                    ariaLabel={`启用 ${title}`}
                    onChange={enabled => void toggleConnectorEnabled(connector, enabled)}
                  />
                </div>
              </div>
            </article>;
          })}</div> : <p role="status">{connectors.length ? '没有匹配的数据源。' : '当前没有已配置数据源，点击右上角 + 添加 GitHub、GitLab、Linear 或 Jira。'}</p>}
        </>;
      }
      case 'service': return <div className="afk-ms-section">
        <p className="afk-ms-section-label">服务状态</p>
        <div className="afk-ms-card">
          <div className="afk-ms-row">
            <span className="afk-ms-row-text"><strong>运行模式</strong><small>启动方式、监听地址及认证状态</small></span>
            <StatusBadge tone="off">未检测</StatusBadge>
          </div>
          <div className="afk-ms-row">
            <span className="afk-ms-row-text"><strong>远程访问</strong><small>Web 服务远程访问配置</small></span>
            <span className="afk-ms-row-value">未启用</span>
          </div>
        </div>
      </div>;
      case 'plugins': return null;
    }
  }
  const customModal = customMcpModal && <CustomMcpModal mode={customMcpModal}
    onClose={() => setCustomMcpModal(null)} onSaved={refreshRemoteConnectors} />;
  if (market) return <div className="afk-settings afk-connectors-market" ref={root}>
    {(connectorEditor || selectedCatalogEntry) && <button type="button" className="afk-settings-back"
      onClick={() => { setConnectorEditor(null); setSelectedCatalogEntry(null); setConnectorError(undefined); }}>
      <ArrowLeft size={16} /> 返回连接器市场
    </button>}
    {renderPage()}
    {customModal}
  </div>;
  return <div className="afk-settings" ref={root}>
    <header className="afk-settings-header">
      <h2 id="afk-settings-title">设置</h2>
      <button type="button" className="afk-settings-close" aria-label="关闭设置" onClick={closeRequested}><X size={19} /></button>
    </header>
    <div className="afk-settings-main">
      <nav aria-label="设置分类" className="afk-settings-nav">{NAV.map(group => <div key={group.group}>
        <h3>{group.group}</h3>{group.items.map(({ id, label, icon: Icon }) => <button type="button" key={id} aria-current={page === id ? 'page' : undefined}
          onClick={() => { setPage(id); setConnectorEditor(null); setConnectorError(undefined); setConnectorTab('all'); setConnectorSearch(''); }}><Icon size={16} />{label}</button>)}
      </div>)}</nav>
      <label className="afk-settings-mobile-nav">设置分类<select aria-label="设置分类" value={page} onChange={event => setPage(event.target.value as Page)}>
        {NAV.map(group => <optgroup key={group.group} label={group.group}>{group.items.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}</optgroup>)}
      </select></label>
      <section className="afk-settings-page afk-settings-stack" aria-labelledby="afk-settings-page-title">
        {(page === 'sources' || page === 'connectors') && (connectorEditor || selectedCatalogEntry) ? (
          <div className="afk-settings-page-head afk-settings-subhead">
            <button
              type="button"
              className="afk-settings-head-back"
              aria-label={page === 'sources' ? '返回数据源列表' : '返回连接器列表'}
              onClick={() => { setConnectorEditor(null); setSelectedCatalogEntry(null); setConnectorError(undefined); }}
            >
              <ArrowLeft size={15} aria-hidden="true" />
              <span>{page === 'sources' ? '数据源' : '连接器'}</span>
            </button>
            <span className="afk-settings-subhead-sep" aria-hidden="true">/</span>
            <h3 id="afk-settings-page-title">{selectedCatalogEntry ? selectedCatalogEntry.name : MANUS_CONNECTOR_CATALOG.find(entry => entry.pluginId && entry.pluginId === connectorEditor?.pluginId)?.name ?? (connectorEditor?.isNew ? (page === 'sources' ? '新建数据源' : '新建连接器') : (page === 'sources' ? '编辑数据源' : '编辑连接器'))}</h3>
          </div>
        ) : (
          <>
            <h3 id="afk-settings-page-title" className="afk-visually-hidden">{PAGE_ITEMS.find(item => item.id === page)?.label}</h3>
            {page === 'agents' && (
              <div className="afk-settings-page-head" data-actions-only="true">
                <span className="afk-settings-instance-tag">当前 AFK 实例</span>
              </div>
            )}
          </>
        )}
        {renderPage()}
        <div hidden={page !== 'plugins'}>
          <PluginCatalog draft={draft} selected={selectedPlugin} select={setSelectedPlugin} />
          {selectedPlugin && <PluginDetails plugin={selectedPlugin} back={() => { setSelectedPlugin(undefined); setPluginEditorError(undefined); }}
            draft={draft} update={update} editor={editor} setEditor={next => { setPluginEditorError(undefined); setEditor(next); }}
            hideActions externalError={pluginEditorError} />}
        </div>
      </section>
    </div>
    {customModal}
    {(page !== 'connectors' || confirm || (dirty && !connectorEditor?.pluginId.startsWith('connector.'))) && (
    <footer className="afk-settings-footer">
      {confirm ? <div className="afk-settings-confirm" role="group" aria-label="确认放弃设置更改">
        <p>放弃尚未保存的更改？</p><div className="afk-settings-actions"><button type="button" ref={keepEditing} onClick={() => setConfirm(false)}>继续编辑</button>
          <button type="button" onClick={() => { reset(); if (confirm === 'market') onBrowseMarket?.(); else close(); }}>放弃更改</button></div>
      </div> : <>
        {conflict && <div className="afk-settings-confirm"><p role="alert">其他页面已更新{changedSections ? `「${changedSections}」` : '配置'}。载入新配置会丢弃此处的草稿。</p>
          <button type="button" onClick={reset}>载入新配置</button></div>}
        {error && <p role="alert">{error}</p>}
        <div className="afk-settings-actions">
          <button type="button" onClick={() => {
            if ((page === 'sources' || page === 'connectors') && connectorEditor) {
              setConnectorEditor(null);
              setConnectorError(undefined);
            } else if (page === 'plugins' && editor) {
              setEditor(null);
              setPluginEditorError(undefined);
            } else if (page === 'agents' && editingAgentId) {
              setEditingAgentId(undefined);
              setShowApiKey(false);
            } else {
              closeRequested();
            }
          }}>取消</button>
          <button
            type="button"
            className="afk-settings-save"
            disabled={
              ((page === 'sources' || page === 'connectors') && connectorEditor)
                ? conflict || connectorSaving || (connectorAuthMode === 'sso' && connectorEditor.authStatus !== 'verified')
                : (page === 'plugins' && editor)
                  ? conflict
                  : page === 'agents' && editingAgentId
                    ? !dirty || conflict
                    : !dirty || !!editor || conflict
            }
            onClick={save}
          >
            {(page === 'sources' || page === 'connectors') && connectorEditor
              ? (connectorSaving ? '保存中…' : connectorEditor.isNew ? '添加' : '保存')
              : (page === 'plugins' && editor) || (page === 'agents' && editingAgentId)
                ? '保存'
                : '保存更改'}
          </button>
        </div>
      </>}
    </footer>
    )}
  </div>;
}
