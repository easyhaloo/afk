import { Eye, EyeOff } from 'lucide-react';
import type { ConnectorAccessLevel, ConnectorAuthStatus } from '../../model.js';
import type { GmailStatus } from '../api.js';
import type { FieldValue, FieldValues, PluginDeclaration } from '../pluginDeclarations.js';
import { SearchSelect, type SelectOption } from '../SearchSelect.js';
import {
  formatConnectorSyncTime,
  PROVIDER_OPTIONS,
  type HealthTone,
} from './connectorHelpers.js';
import { StatusBadge } from './shared.js';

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

  return (
    <div className="afk-ms-card afk-connector-editor-card">
      <div className="afk-ms-row">
        <span className="afk-ms-row-text">
          <strong>类型</strong>
          <small>{isGmail ? '内置 Google 邮箱连接器' : isMcp ? '选择连接器接入方式' : '选择数据源同步平台'}</small>
        </span>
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
          return (
            <div className="afk-ms-row" key={field.key}>
              <span className="afk-ms-row-text">
                <strong>{field.label}</strong>
                <small>{transport === 'http' ? '通过 HTTP / SSE 连接远端服务' : '通过标准输入输出启动本地进程'}</small>
              </span>
              <div className="afk-connector-auth-switch" role="group" aria-label="传输方式">
                <button type="button" aria-pressed={transport === 'http'} onClick={() => onFieldChange('transport', 'http')}>HTTP</button>
                <button type="button" aria-pressed={transport === 'stdio'} onClick={() => onFieldChange('transport', 'stdio')}>stdio</button>
              </div>
            </div>
          );
        }
        if (field.type === 'credentialRef') {
          const placeholder = credSuggestions[0] ? `如 ${credSuggestions[0]}` : '如 API_TOKEN';
          const showTokenMode = !isMcp || transport === 'http';
          return (
            <div className="afk-ms-row afk-connector-cred-row" key={field.key}>
              <span className="afk-ms-row-text">
                <strong>{authMode === 'sso' ? 'SSO 登录' : showTokenMode && authMode === 'token' ? '访问令牌' : field.label}</strong>
                <small>
                  {authMode === 'sso'
                    ? '登录时保存配置，授权仅在本次服务运行期间有效'
                    : showTokenMode && authMode === 'token'
                      ? '仅用于内存测试连接，不写入磁盘或浏览器存储'
                      : '引用本机环境变量名，不保存明文密钥'}
                </small>
              </span>
              <div className="afk-connector-cred-control">
                {showTokenMode && (
                  <div className="afk-connector-auth-switch" role="group" aria-label="凭据方式">
                    <button type="button" aria-pressed={authMode === 'token'} onClick={() => onAuthModeChange('token')}>访问令牌</button>
                    <button type="button" aria-pressed={authMode === 'env'} onClick={() => onAuthModeChange('env')}>环境变量</button>
                    {isMcp && <button type="button" aria-pressed={authMode === 'sso'} onClick={() => onAuthModeChange('sso')}>SSO 登录</button>}
                  </div>
                )}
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
                    {credSuggestions.length > 0 && (
                      <datalist id={`afk-cred-${plugin.id}`}>
                        {credSuggestions.map(option => <option key={option} value={option} />)}
                      </datalist>
                    )}
                  </>
                )}
              </div>
            </div>
          );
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
        return (
          <label className="afk-ms-row" key={field.key}>
            <span className="afk-ms-row-text">
              <strong>{field.label}</strong>
              {hint && <small>{hint}</small>}
            </span>
            <input
              type="text"
              value={String(values[field.key] ?? '')}
              maxLength={200}
              placeholder={placeholder}
              onChange={event => onFieldChange(field.key, event.target.value)}
            />
          </label>
        );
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
    </div>
  );
}
