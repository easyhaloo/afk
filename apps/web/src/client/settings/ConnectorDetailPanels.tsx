import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowLeft,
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
import type { Connector, ConnectorAccessLevel, ConnectorAuthStatus, ConnectorWritePayload } from '../../model.js';
import {
  createConnector,
  deleteConnector,
  fetchGithubMcpDeviceStatus,
  fetchGithubMcpLoginStatus,
  fetchGithubMcpStatus,
  fetchGitlabMcpLoginStatus,
  fetchGitlabMcpStatus,
  googleAccount,
  logoutGithubMcp,
  logoutGitlabMcp,
  logoutNotion,
  logoutOAuth,
  startGithubMcpDeviceFlow,
  startGithubMcpLogin,
  startGitlabMcpLogin,
  testConnector,
  updateConnector,
} from '../api.js';
import type { GoogleAccountStatus, NotionStatus, RemoteMcpAuthStatus } from '../api.js';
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

const REMOTE_MCP_META = {
  github: {
    pluginId: 'connector.github' as const,
    name: 'GitHub',
    description: '直接访问、搜索并组织代码仓库，跟踪问题、审查拉取请求，并自动化工作流程。',
    category: '开发',
    typeLabel: '应用',
    author: 'GitHub',
    websiteUrl: 'https://github.com/',
    docsUrl: 'https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp-in-copilot-chat/about-github-mcp-server',
    privacyUrl: 'https://docs.github.com/site-policy/privacy-policies/github-privacy-statement',
    samplePrompts: [
      '总结该项目中打开的 pull request 的主要改动和评审状态，并通过 GitHub 完成。',
      '找出该仓库中长期未处理的问题，并建议标签、负责人和下一步行动，并通过 GitHub 完成。',
      '生成最近提交的简要总结，以跟踪进展和更新，并通过 GitHub 完成。',
      '为新贡献者创建清晰的入门说明，涵盖环境配置、项目结构和关键文件，并通过 GitHub 完成。',
    ],
  },
  gitlab: {
    pluginId: 'connector.gitlab' as const,
    name: 'GitLab',
    description: '查看 GitLab 项目、工作项、合并请求和流水线，支持 SaaS 与私有化部署实例。',
    category: '开发',
    typeLabel: 'MCP',
    author: 'GitLab',
    websiteUrl: 'https://gitlab.com/',
    docsUrl: 'https://docs.gitlab.com/user/model_context_protocol/mcp_server/',
    privacyUrl: 'https://about.gitlab.com/privacy/',
    samplePrompts: [
      '列出待我评审的合并请求，并汇总各 MR 的改动重点。',
      '总结最近一次失败流水线的可能原因与排查建议。',
      '整理当前里程碑尚未关闭的 Issue 与负责人。',
      '对比两个分支的近期提交，生成变更摘要。',
    ],
  },
} as const;

export function RemoteMcpDetail({
  kind,
  activePlugin,
  existingConnector,
  connectorEditor,
  setConnectorEditor,
  connectorSaving,
  setConnectorSaving,
  connectorError,
  setConnectorError,
  refreshRemoteConnectors,
  onTryConnector,
  close,
}: {
  kind: 'github' | 'gitlab';
  activePlugin: PluginDeclaration;
  existingConnector?: Connector;
  connectorEditor: ConnectorEditorState;
  setConnectorEditor: React.Dispatch<React.SetStateAction<ConnectorEditorState | null>>;
  connectorSaving: boolean;
  setConnectorSaving: (saving: boolean) => void;
  connectorError?: string;
  setConnectorError: (error?: string) => void;
  refreshRemoteConnectors: () => Promise<void>;
  onTryConnector?: (connectorId: string, prompt?: string) => void;
  close: () => void;
}) {
  const meta = REMOTE_MCP_META[kind];
  const [status, setStatus] = useState<RemoteMcpAuthStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuWrapRef = useRef<HTMLDivElement>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menuOpen]);
  const [deviceHint, setDeviceHint] = useState<{ userCode: string; verificationUri: string } | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | undefined>();

  const values = connectorEditor.instance.values;
  const hostValue = typeof values.host === 'string' && values.host.trim() ? values.host.trim() : undefined;
  const urlValue = typeof values.url === 'string' && values.url.trim() ? values.url.trim() : undefined;
  const clientIdValue = typeof values.clientId === 'string' && values.clientId.trim() ? values.clientId.trim() : undefined;
  const credentialValue = typeof values.credential === 'string' && values.credential.trim() ? values.credential.trim() : undefined;
  const connectorId = connectorEditor.backendId ?? existingConnector?.id ?? `${kind}-mcp`;

  const connected = Boolean(
    status?.connected
    || existingConnector?.authStatus === 'verified'
    || connectorEditor.authStatus === 'verified',
  );
  const canTry = connected && connectorEditor.enabled !== false && Boolean(connectorEditor.backendId ?? existingConnector?.id);

  const refreshStatus = async () => {
    try {
      const next = kind === 'github' ? await fetchGithubMcpStatus() : await fetchGitlabMcpStatus(connectorId);
      setStatus(next);
    } catch {
      setStatus(null);
    }
  };

  useEffect(() => {
    void refreshStatus();
  }, [kind, connectorId]);

  useEffect(() => {
    if (connectorError) setAdvancedOpen(true);
  }, [connectorError]);

  const ensureConnector = async (): Promise<Connector> => {
    if (existingConnector) return existingConnector;
    const name = typeof values.name === 'string' && values.name.trim() ? values.name.trim() : meta.name;
    const created = await createConnector({
      pluginId: meta.pluginId,
      name,
      enabled: true,
      accessLevel: connectorEditor.accessLevel ?? 'readonly',
      authMode: credentialValue ? 'env' : 'sso',
      ...(hostValue ? { host: hostValue } : {}),
      ...(urlValue ? { url: urlValue } : {}),
      ...(credentialValue ? { credentialRef: credentialValue } : {}),
    });
    setConnectorEditor(prev => (prev?.pluginId === meta.pluginId ? { ...prev, backendId: created.id, isNew: false } : prev));
    return created;
  };

  const persistPatch = async (patchData: Partial<ConnectorWritePayload>) => {
    const targetId = connectorEditor.backendId ?? existingConnector?.id;
    if (!targetId) return;
    setConnectorSaving(true);
    setConnectorError(undefined);
    setSavedNotice(undefined);
    try {
      const updated = await updateConnector(targetId, patchData);
      setConnectorEditor(prev => (prev ? {
        ...prev,
        enabled: updated.enabled !== false,
        accessLevel: updated.accessLevel === 'readwrite' ? 'readwrite' : 'readonly',
        authStatus: updated.authStatus,
      } : null));
      await refreshRemoteConnectors();
    } catch (err) {
      setConnectorError(err instanceof Error ? err.message : `更新 ${meta.name} 设置失败。`);
    } finally {
      setConnectorSaving(false);
    }
  };

  const handleSaveAdvanced = async () => {
    setConnectorSaving(true);
    setConnectorError(undefined);
    setSavedNotice(undefined);
    try {
      const targetId = connectorEditor.backendId ?? existingConnector?.id;
      const name = typeof values.name === 'string' && values.name.trim() ? values.name.trim() : meta.name;
      const payload: ConnectorWritePayload = {
        pluginId: meta.pluginId,
        name,
        enabled: connectorEditor.enabled !== false,
        accessLevel: connectorEditor.accessLevel ?? 'readonly',
        authMode: credentialValue ? 'env' : 'sso',
        ...(hostValue ? { host: hostValue } : {}),
        ...(urlValue ? { url: urlValue } : {}),
        ...(credentialValue ? { credentialRef: credentialValue } : {}),
      };
      if (targetId) {
        const updated = await updateConnector(targetId, payload);
        setConnectorEditor(prev => (prev ? { ...prev, backendId: updated.id, isNew: false, authStatus: updated.authStatus } : null));
      } else {
        const created = await createConnector(payload);
        setConnectorEditor(prev => (prev ? { ...prev, backendId: created.id, isNew: false, authStatus: created.authStatus } : null));
      }
      await refreshRemoteConnectors();
      setSavedNotice('配置已保存');
    } catch (err) {
      setConnectorError(err instanceof Error ? err.message : `保存 ${meta.name} 配置失败。`);
    } finally {
      setConnectorSaving(false);
    }
  };

  const handleOAuthLogin = async () => {
    setConnectorError(undefined);
    setDeviceHint(null);
    const tab = window.open('about:blank', '_blank');
    if (!tab) return setConnectorError(`请允许浏览器打开 ${meta.name} 授权标签页。`);
    tab.opener = null;
    setBusy(true);
    try {
      const connector = await ensureConnector();
      const flow = kind === 'github'
        ? await startGithubMcpLogin({ connectorId: connector.id, clientId: clientIdValue })
        : await startGitlabMcpLogin({ connectorId: connector.id, host: hostValue, mcpUrl: urlValue, clientId: clientIdValue });
      tab.location.replace(flow.authorizationUrl);
      const deadline = Date.now() + 5 * 60_000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 900));
        const res = kind === 'github'
          ? await fetchGithubMcpLoginStatus(flow.flowId)
          : await fetchGitlabMcpLoginStatus(connector.id, flow.flowId);
        if (res.status === 'verified') return;
        if (res.status === 'failed') throw new Error(res.message);
        if (tab.closed) throw new Error(`${meta.name} 授权标签页已关闭，请重试。`);
      }
      throw new Error(`${meta.name} 授权已超时，请重试。`);
    } catch (err) {
      tab.close();
      setConnectorError(err instanceof Error ? err.message : `${meta.name} 授权失败，请检查配置后重试。`);
    } finally {
      await refreshStatus();
      await refreshRemoteConnectors();
      setBusy(false);
    }
  };

  const handleDeviceFlow = async () => {
    setConnectorError(undefined);
    const tab = window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    setBusy(true);
    try {
      const connector = await ensureConnector();
      const flow = await startGithubMcpDeviceFlow({ connectorId: connector.id, clientId: clientIdValue });
      setDeviceHint({ userCode: flow.userCode, verificationUri: flow.verificationUri });
      try { await navigator.clipboard?.writeText(flow.userCode); } catch { /* Ignore clipboard failures. */ }
      if (tab && !tab.closed) tab.location.replace(flow.verificationUri);
      const deadline = Date.now() + Math.max(flow.expiresIn, 300) * 1000;
      let waitMs = Math.max((flow.interval || 5) * 1000, 2000);
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, waitMs));
        const res = await fetchGithubMcpDeviceStatus(flow.flowId);
        if (res.status === 'verified') {
          setDeviceHint(null);
          return;
        }
        if (res.status === 'failed') throw new Error(res.message);
        if (res.interval) waitMs = Math.max(res.interval * 1000, waitMs);
      }
      throw new Error('GitHub Device Flow 授权超时，请重试。');
    } catch (err) {
      if (tab && !tab.closed) tab.close();
      setConnectorError(err instanceof Error ? err.message : 'GitHub Device Flow 授权失败。');
    } finally {
      await refreshStatus();
      await refreshRemoteConnectors();
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setConnectorSaving(true);
    setConnectorError(undefined);
    try {
      if (kind === 'github') await logoutGithubMcp();
      else await logoutGitlabMcp(connectorId);
      setDeviceHint(null);
      await refreshStatus();
      await refreshRemoteConnectors();
    } catch (err) {
      setConnectorError(err instanceof Error ? err.message : `断开 ${meta.name} 授权失败。`);
    } finally {
      setConnectorSaving(false);
    }
  };

  const tryConnector = (prompt?: string) => {
    const targetId = connectorEditor.backendId ?? existingConnector?.id;
    if (!targetId || !canTry) return;
    if (onTryConnector) onTryConnector(targetId, prompt);
    else close();
  };

  const updateField = (key: string, value: FieldValue) => {
    setSavedNotice(undefined);
    setConnectorError(undefined);
    setConnectorEditor(prev => (prev ? {
      ...prev,
      instance: { ...prev.instance, values: { ...prev.instance.values, [key]: value } },
    } : null));
  };

  const statusLabel = busy
    ? '等待授权'
    : connected
      ? (connectorEditor.enabled === false ? '已授权 · 已停用' : '已授权')
      : '未授权';

  if (advancedOpen) {
    return (
      <section inert={connectorSaving} className="afk-gmail-detail" aria-label={`${meta.name} 高级配置`}>
        <div className="afk-ms-section">
          <button
            type="button"
            className="afk-settings-back"
            onClick={() => {
              setAdvancedOpen(false);
              setSavedNotice(undefined);
            }}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            <span>返回 {meta.name}</span>
          </button>
          <h4>{meta.name} 高级配置</h4>
          <p className="afk-ms-section-label">私有化端点 / Client ID / PAT</p>
          <div className="afk-ms-card">
            {activePlugin.fields.filter(f => f.key !== 'name').map(field => (
              <div key={field.key} className="afk-ms-row">
                <label className="afk-ms-row-text" htmlFor={`remote-mcp-${field.key}`}>
                  <strong>{field.label}</strong>
                </label>
                <input
                  id={`remote-mcp-${field.key}`}
                  className="afk-input"
                  type="text"
                  value={typeof values[field.key] === 'string' ? values[field.key] as string : ''}
                  placeholder={field.key === 'host' ? 'wisgit.qihoo.net' : field.key === 'credential' ? (kind === 'github' ? 'GITHUB_TOKEN' : 'GITLAB_TOKEN') : ''}
                  onChange={e => updateField(field.key, e.target.value)}
                />
              </div>
            ))}
            <div className="afk-ms-row">
              <span className="afk-ms-row-text">
                {savedNotice && <small>{savedNotice}</small>}
              </span>
              <div className="afk-connector-editor-actions">
                <button type="button" className="afk-button" disabled={connectorSaving} onClick={() => void handleSaveAdvanced()}>
                  保存配置
                </button>
              </div>
            </div>
          </div>
          {connectorError && <p role="alert">{connectorError}</p>}
        </div>
      </section>
    );
  }

  return (
    <section inert={connectorSaving} className="afk-gmail-detail" aria-label={`${meta.name} 连接器详情`}>
      <div className="afk-gmail-hero">
        <div className="afk-gmail-hero-icon" aria-hidden="true">
          <ConsoleIcon name={kind} size={32} />
        </div>
        <h4>{meta.name}</h4>
        <p>{meta.description}</p>
        <div className="afk-gmail-hero-actions">
          <button
            type="button"
            className="afk-gmail-try-btn"
            disabled={connected ? !canTry : busy}
            onClick={() => (connected ? tryConnector() : void handleOAuthLogin())}
          >
            {connected && <Send size={14} aria-hidden="true" />}
            <span>{connected ? '试一下' : busy ? '等待授权…' : '连接'}</span>
          </button>
          <div className="afk-gmail-account-menu-wrap" ref={menuWrapRef}>
            <button
              type="button"
              className="afk-connector-manage-btn"
              aria-expanded={menuOpen}
              disabled={busy}
              onClick={() => setMenuOpen(open => !open)}
            >
              {busy && <Loader2 size={13} className="afk-spin" aria-hidden="true" />}
              <span>管理</span>
              <ChevronDown size={14} aria-hidden="true" />
            </button>
            {menuOpen && (
              <div className="afk-gmail-account-menu afk-connector-manage-menu" role="menu">
                <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); void handleOAuthLogin(); }}>
                  {connected ? '重新授权' : 'OAuth 授权'}
                </button>
                {kind === 'github' && (
                  <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); void handleDeviceFlow(); }}>
                    Device Flow 登录
                  </button>
                )}
                <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); setAdvancedOpen(true); }}>
                  高级配置
                </button>
                {(connectorEditor.backendId ?? existingConnector?.id) && (
                  <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); void persistPatch({ enabled: connectorEditor.enabled === false }); }}>
                    {connectorEditor.enabled !== false ? '停用连接器' : '启用连接器'}
                  </button>
                )}
                {connected && (
                  <button type="button" role="menuitem" data-danger="true" onClick={() => { setMenuOpen(false); void handleDisconnect(); }}>
                    断开连接
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {deviceHint && (
        <div className="afk-ms-card">
          <div className="afk-ms-row">
            <span className="afk-ms-row-text">
              <strong>一次性授权码：<code className="afk-code">{deviceHint.userCode}</code></strong>
              <small>
                已尝试自动复制并打开验证页，请前往{' '}
                <a href={deviceHint.verificationUri} target="_blank" rel="noopener noreferrer">
                  {deviceHint.verificationUri}
                </a>{' '}
                输入以上代码完成授权
              </small>
            </span>
            <button
              type="button"
              className="afk-button"
              onClick={() => void navigator.clipboard?.writeText(deviceHint.userCode).catch(() => {})}
            >
              复制授权码
            </button>
          </div>
        </div>
      )}

      <div className="afk-ms-section">
        <p className="afk-ms-section-label">示例提示词</p>
        <div className="afk-gmail-prompts-grid">
          {meta.samplePrompts.map(prompt => (
            <button key={prompt} type="button" className="afk-gmail-prompt-card" disabled={!canTry} onClick={() => tryConnector(prompt)}>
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
              <span className="afk-connector-meta-value">{meta.category}</span>
            </div>
            <div className="afk-connector-meta-item">
              <span className="afk-connector-meta-label">连接器类型</span>
              <span className="afk-connector-meta-value">{meta.typeLabel}</span>
            </div>
            <div className="afk-connector-meta-item">
              <span className="afk-connector-meta-label">作者</span>
              <span className="afk-connector-meta-value">{meta.author}</span>
            </div>
            <div className="afk-connector-meta-item">
              <span className="afk-connector-meta-label">访问权限</span>
              <div className="afk-connector-auth-switch" role="group" aria-label="访问权限">
                <button
                  type="button"
                  disabled={!(connectorEditor.backendId ?? existingConnector?.id)}
                  aria-pressed={(connectorEditor.accessLevel ?? 'readonly') === 'readonly'}
                  onClick={() => void persistPatch({ accessLevel: 'readonly' })}
                >
                  只读
                </button>
                <button
                  type="button"
                  disabled={!(connectorEditor.backendId ?? existingConnector?.id)}
                  aria-pressed={connectorEditor.accessLevel === 'readwrite'}
                  onClick={() => void persistPatch({ accessLevel: 'readwrite' })}
                >
                  读写
                </button>
              </div>
            </div>
            <div className="afk-connector-meta-item">
              <span className="afk-connector-meta-label">更多信息</span>
              <div className="afk-connector-meta-links">
                <a href={meta.websiteUrl} target="_blank" rel="noreferrer">
                  网站 <ExternalLink size={12} aria-hidden="true" />
                </a>
                <a href={meta.docsUrl} target="_blank" rel="noreferrer">
                  文档 <ExternalLink size={12} aria-hidden="true" />
                </a>
                <a href={meta.privacyUrl} target="_blank" rel="noreferrer">
                  隐私政策 <ExternalLink size={12} aria-hidden="true" />
                </a>
              </div>
            </div>
            <div className="afk-connector-meta-item">
              <span className="afk-connector-meta-label">授权状态</span>
              <span className="afk-connector-meta-value">{statusLabel}</span>
            </div>
          </div>
        </div>
      </div>

      {connectorError && <p role="alert">{connectorError}</p>}
    </section>
  );
}
