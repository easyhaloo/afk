import {
  Activity,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  ExternalLink,
  Loader2,
  MessageCircle,
  MoreHorizontal,
  Plus,
  Send,
} from 'lucide-react';
import type { OAuthConnectorId, oauthProviders } from '../../builtinOAuthSpecs.js';
import type { ConnectorAccessLevel, ConnectorAuthStatus, ConnectorWritePayload } from '../../model.js';
import { deleteConnector, googleAccount, logoutNotion, logoutOAuth, testConnector, updateConnector } from '../api.js';
import type { GoogleAccountStatus, NotionStatus } from '../api.js';
import type { CustomMcpMode } from '../CustomMcpModal.js';
import { MANUS_CONNECTOR_CATALOG, type ManusConnectorEntry } from '../manusConnectors.js';
import { initialFields } from '../pluginDeclarations.js';
import type { FieldValue, PluginDeclaration } from '../pluginDeclarations.js';
import type { PluginInstance } from '../pluginSettings.js';
import type { SelectOption } from '../SearchSelect.js';
import { ConsoleIcon } from '../ConsoleIcon.js';
import { ToggleSwitch } from '../ui/index.js';
import { ConnectorEditorFields } from './ConnectorEditorFields.js';

export interface ConnectorEditorState {
  pluginId: string;
  instance: PluginInstance;
  isNew: boolean;
  backendId?: string;
  enabled?: boolean;
  accessLevel?: ConnectorAccessLevel;
  authStatus?: ConnectorAuthStatus;
  lastVerifiedAt?: string;
}

export interface ConnectorTestResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
  toolCount?: number;
}

export function BuiltinOAuthDetail({
  activePlugin,
  oauth,
  isNotion,
  connected,
  canTry,
  notionStatus,
  connectorEditor,
  setConnectorEditor,
  connectorSaving,
  setConnectorSaving,
  connectorError,
  setConnectorError,
  oauthBusy,
  oauthMenuOpen,
  setOAuthMenuOpen,
  setOAuthConnected,
  startBuiltinLogin,
  refreshNotionStatus,
  refreshRemoteConnectors,
  onTryConnector,
  close,
}: {
  activePlugin: PluginDeclaration;
  oauth?: (typeof oauthProviders)[number];
  isNotion: boolean;
  connected: boolean;
  canTry: boolean;
  notionStatus: NotionStatus | null;
  connectorEditor: ConnectorEditorState;
  setConnectorEditor: React.Dispatch<React.SetStateAction<ConnectorEditorState | null>>;
  connectorSaving: boolean;
  setConnectorSaving: (saving: boolean) => void;
  connectorError?: string;
  setConnectorError: (error?: string) => void;
  oauthBusy?: OAuthConnectorId | 'notion';
  oauthMenuOpen: boolean;
  setOAuthMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setOAuthConnected: React.Dispatch<React.SetStateAction<Partial<Record<OAuthConnectorId, boolean>>>>;
  startBuiltinLogin: (provider?: (typeof oauthProviders)[number]) => Promise<void>;
  refreshNotionStatus: () => Promise<void>;
  refreshRemoteConnectors: () => Promise<void>;
  onTryConnector?: (connectorId: string, prompt?: string) => void;
  close: () => void;
}) {
  const name = activePlugin.title;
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
      setConnectorEditor(prev =>
        prev
          ? {
              ...prev,
              enabled: updated.enabled !== false,
              accessLevel: updated.accessLevel === 'readwrite' ? 'readwrite' : 'readonly',
            }
          : null,
      );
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

  return (
    <section inert={connectorSaving} className="afk-gmail-detail" aria-label={`${name} 连接器详情`}>
      <div className="afk-gmail-hero">
        <div className="afk-gmail-hero-icon" aria-hidden="true">
          <ConsoleIcon name={oauth?.id ?? 'notion'} size={32} />
        </div>
        <h4>{name}</h4>
        <p>{oauth ? `${oauth.shortDescription}。${oauth.authorizationNote}` : '连接到你的 Notion 工作区，以创建、编辑、搜索和整理页面、数据库及内容。'}</p>
        <div className="afk-gmail-hero-actions">
          <button
            type="button"
            className="afk-gmail-try-btn"
            disabled={connected ? !canTry : !!oauthBusy}
            onClick={() => (connected ? tryBuiltin() : void startBuiltinLogin(oauth))}
          >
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
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOAuthMenuOpen(false);
                    void startBuiltinLogin(oauth);
                  }}
                >
                  重新授权
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOAuthMenuOpen(false);
                    void persistBuiltinPatch({ enabled: connectorEditor.enabled === false });
                  }}
                >
                  {connectorEditor.enabled !== false ? '停用连接器' : '启用连接器'}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-danger="true"
                  onClick={() => {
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
                  }}
                >
                  断开连接
                </button>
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
                >
                  只读
                </button>
                <button
                  type="button"
                  disabled={!connectorEditor.backendId}
                  aria-pressed={connectorEditor.accessLevel === 'readwrite'}
                  onClick={() => void persistBuiltinPatch({ accessLevel: 'readwrite' })}
                >
                  读写
                </button>
              </div>
            </div>
            <div className="afk-connector-meta-item">
              <span className="afk-connector-meta-label">更多信息</span>
              <div className="afk-connector-meta-links">
                <a href={oauth?.websiteUrl ?? 'https://www.notion.so'} target="_blank" rel="noreferrer">
                  网站 <ExternalLink size={12} aria-hidden="true" />
                </a>
                <a href={oauth?.docsUrl ?? 'https://developers.notion.com/docs/mcp'} target="_blank" rel="noreferrer">
                  文档 <ExternalLink size={12} aria-hidden="true" />
                </a>
                <a
                  href={oauth?.privacyUrl ?? 'https://www.notion.so/Privacy-Policy-3468d120cf614d4c9014c09f6adc9091'}
                  target="_blank"
                  rel="noreferrer"
                >
                  隐私政策 <ExternalLink size={12} aria-hidden="true" />
                </a>
              </div>
            </div>
            {oauth && (
              <div className="afk-connector-meta-item">
                <span className="afk-connector-meta-label">授权状态</span>
                <span className="afk-connector-meta-value">
                  {oauthBusy === oauth.id ? '等待授权' : connected ? (connectorEditor.enabled ? '已授权' : '已授权 · 已停用') : '未授权'}
                </span>
              </div>
            )}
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
    </section>
  );
}

export function GoogleConnectorDetail({
  google,
  accounts,
  setAccounts,
  saveAccount,
  connectorEditor,
  setConnectorEditor,
  connectorSaving,
  setConnectorSaving,
  connectorError,
  setConnectorError,
  googleSsoBusy,
  googleAccountMenuOpen,
  setGoogleAccountMenuOpen,
  startGoogleSso,
  refreshRemoteConnectors,
  onTryConnector,
  close,
}: {
  google: NonNullable<ReturnType<typeof googleAccount>>;
  accounts: Record<string, GoogleAccountStatus>;
  setAccounts: React.Dispatch<React.SetStateAction<Record<string, GoogleAccountStatus>>>;
  saveAccount: (pluginId: string, status: GoogleAccountStatus) => void;
  connectorEditor: ConnectorEditorState;
  setConnectorEditor: React.Dispatch<React.SetStateAction<ConnectorEditorState | null>>;
  connectorSaving: boolean;
  setConnectorSaving: (saving: boolean) => void;
  connectorError?: string;
  setConnectorError: (error?: string) => void;
  googleSsoBusy: boolean;
  googleAccountMenuOpen: boolean;
  setGoogleAccountMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  startGoogleSso: (app: NonNullable<ReturnType<typeof googleAccount>>) => Promise<void>;
  refreshRemoteConnectors: () => Promise<void>;
  onTryConnector?: (connectorId: string, prompt?: string) => void;
  close: () => void;
}) {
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
      setConnectorEditor(prev =>
        prev && prev.backendId === updated.id
          ? {
              ...prev,
              enabled: updated.enabled !== false,
              accessLevel: updated.accessLevel === 'readwrite' ? 'readwrite' : 'readonly',
            }
          : prev,
      );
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

  return (
    <section inert={connectorSaving || googleSsoBusy} className="afk-gmail-detail" aria-label={`${google.name} 连接器详情`}>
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
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setGoogleAccountMenuOpen(false);
                        void startGoogleSso(google);
                      }}
                    >
                      重新授权
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      data-danger="true"
                      onClick={() => {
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
                      }}
                    >
                      断开连接
                    </button>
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
            <span className="afk-ms-row-text">
              <strong>访问权限</strong>
              <small>控制对话中是否允许{google.write}</small>
            </span>
            <div className="afk-connector-auth-switch" role="group" aria-label="访问权限">
              <button
                type="button"
                aria-pressed={(connectorEditor.accessLevel ?? 'readonly') === 'readonly'}
                onClick={() => void persistGooglePatch({ accessLevel: 'readonly' })}
              >
                只读
              </button>
              <button
                type="button"
                aria-pressed={connectorEditor.accessLevel === 'readwrite'}
                onClick={() => void persistGooglePatch({ accessLevel: 'readwrite' })}
              >
                读写
              </button>
            </div>
          </div>
          <div className="afk-connector-meta-item">
            <span className="afk-ms-row-text">
              <strong>启用 {google.name}</strong>
              <small>停用后无法在对话中使用</small>
            </span>
            <ToggleSwitch
              checked={connectorEditor.enabled !== false}
              ariaLabel={`启用 ${google.name}`}
              onChange={enabled => void persistGooglePatch({ enabled })}
            />
          </div>
        </div>
      </div>
      {connectorError && <p role="alert">{connectorError}</p>}
    </section>
  );
}

export function CatalogEntryDetail({
  entry,
  onClear,
  onOpenCustomMcp,
}: {
  entry: ManusConnectorEntry;
  onClear: () => void;
  onOpenCustomMcp: (mode: CustomMcpMode) => void;
}) {
  return (
    <section className="afk-gmail-detail" aria-label={`${entry.name} 连接器详情`}>
      <div className="afk-gmail-hero">
        <div
          className="afk-gmail-hero-icon afk-catalog-monogram"
          style={{ background: entry.brandColor, color: '#fff', borderColor: 'transparent' }}
          aria-hidden="true"
        >
          {entry.monogram}
        </div>
        <h4>{entry.name}</h4>
        <p>{entry.detailDescription || entry.shortDescription}</p>
        <div className="afk-gmail-hero-actions">
          <span className="afk-catalog-pending-pill">待接入 · 仅目录预览</span>
          <button
            type="button"
            className="afk-connector-manage-btn"
            onClick={() => {
              onClear();
              onOpenCustomMcp('url');
            }}
          >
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
                  {entry.websiteUrl && (
                    <a href={entry.websiteUrl} target="_blank" rel="noreferrer">
                      网站 <ExternalLink size={12} aria-hidden="true" />
                    </a>
                  )}
                  {entry.docsUrl && (
                    <a href={entry.docsUrl} target="_blank" rel="noreferrer">
                      文档 <ExternalLink size={12} aria-hidden="true" />
                    </a>
                  )}
                  {entry.privacyUrl && (
                    <a href={entry.privacyUrl} target="_blank" rel="noreferrer">
                      隐私政策 <ExternalLink size={12} aria-hidden="true" />
                    </a>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

export function ConnectorEditorView({
  activePlugin,
  pagePlugins,
  pageOptions,
  entityLabel,
  isSourcePage,
  connectorEditor,
  setConnectorEditor,
  connectorSaving,
  setConnectorSaving,
  connectorError,
  setConnectorError,
  connectorAuthMode,
  setConnectorAuthMode,
  connectorToken,
  setConnectorToken,
  showConnectorToken,
  setShowConnectorToken,
  connectorTesting,
  setConnectorTesting,
  connectorTestResult,
  setConnectorTestResult,
  saveConnectorToBackend,
  refreshRemoteConnectors,
}: {
  activePlugin: PluginDeclaration;
  pagePlugins: PluginDeclaration[];
  pageOptions: SelectOption[];
  entityLabel: string;
  isSourcePage: boolean;
  connectorEditor: ConnectorEditorState;
  setConnectorEditor: React.Dispatch<React.SetStateAction<ConnectorEditorState | null>>;
  connectorSaving: boolean;
  setConnectorSaving: (saving: boolean) => void;
  connectorError?: string;
  setConnectorError: (error?: string) => void;
  connectorAuthMode: 'token' | 'env' | 'sso';
  setConnectorAuthMode: (mode: 'token' | 'env' | 'sso') => void;
  connectorToken: string;
  setConnectorToken: (token: string) => void;
  showConnectorToken: boolean;
  setShowConnectorToken: React.Dispatch<React.SetStateAction<boolean>>;
  connectorTesting: boolean;
  setConnectorTesting: (testing: boolean) => void;
  connectorTestResult?: ConnectorTestResult;
  setConnectorTestResult: (result?: ConnectorTestResult) => void;
  saveConnectorToBackend: (login?: boolean) => Promise<void>;
  refreshRemoteConnectors: () => Promise<void>;
}) {
  const isMcp = activePlugin.id === 'mcp.custom';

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

  return (
    <section
      inert={connectorSaving}
      className="afk-settings-stack afk-connector-editor"
      aria-label={connectorEditor.isNew ? `新建${entityLabel}` : `编辑${entityLabel}`}
    >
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
          if (mode !== 'token') {
            setConnectorToken('');
            setShowConnectorToken(false);
          }
          setConnectorAuthMode(mode);
          setConnectorTestResult(undefined);
        }}
        onTokenChange={value => {
          setConnectorToken(value);
          setConnectorTestResult(undefined);
        }}
        onToggleShowToken={() => setShowConnectorToken(prev => !prev)}
        onAccessLevelChange={level => setConnectorEditor({ ...connectorEditor, accessLevel: level })}
      />
      {!connectorEditor.isNew && (
        <div className="afk-ms-card">
          <div className="afk-ms-row">
            <span className="afk-ms-row-text">
              <strong>启用此{entityLabel}</strong>
              <small>{isSourcePage ? '停用后不会在对话筛选或同步中展示' : '停用后不会在对话菜单中展示'}</small>
            </span>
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
          <span>
            {connectorAuthMode === 'sso'
              ? (connectorSaving ? '等待 SSO 授权…' : '使用 SSO 登录')
              : connectorTesting
                ? '测试中…'
                : '测试连接'}
          </span>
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
    </section>
  );
}
