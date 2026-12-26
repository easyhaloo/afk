import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowLeft, X } from 'lucide-react';
import { oauthByPlugin, type OAuthConnectorId } from '../builtinOAuthSpecs.js';
import { fetchOAuthStatus } from './api.js';
import { CustomMcpModal, type CustomMcpMode } from './CustomMcpModal.js';
import { MANUS_CONNECTOR_CATALOG, type ManusConnectorEntry } from './manusConnectors.js';
import { connectorPluginId, isAddedConnector } from '../model.js';
import type { Connector, Snapshot } from '../model.js';
import {
  createConnector,
  fetchConnectors,
  fetchNotionStatus,
  googleAccount,
  loginConnectorSso,
  updateConnector,
} from './api.js';
import type { GoogleAccountStatus, NotionStatus } from './api.js';
import { initialFields, validateFields } from './pluginDeclarations.js';
import type { PluginDeclaration } from './pluginDeclarations.js';
import { parseSettings, saveSettings, updateInstance, useSettingsRaw } from './pluginSettings.js';
import type { BrowserSettings, PluginInstance, Theme } from './pluginSettings.js';
import {
  buildConnectorWritePayload,
  connectorCleanTitle,
  MCP_PLUGINS,
  PROVIDER_PLUGINS,
  resolveProviderPlugin,
  SOURCE_PLUGINS,
  validateConnectorEditor,
  type ConnectorFilterTab,
} from './settings/connectorHelpers.js';
import type { ConnectorEditorState, ConnectorTestResult } from './settings/ConnectorDetailPanels.js';
import { ConnectorsPanel } from './settings/ConnectorsPanel.js';
import { AppearancePanel, ExecutionPanel, NotificationsPanel, ProfilePanel } from './settings/GeneralPanels.js';
import { AgentsPanel, ServicePanel } from './settings/AgentsPanel.js';
import { PluginCatalog, PluginDetails } from './settings/PluginPanel.js';
import { NAV, PAGE_ITEMS, type Page, type SetConnectors } from './settings/shared.js';
import './settings.css';

// Re-export all public symbols so existing imports remain 100% compatible.
export {
  CONNECTOR_FILTER_TABS,
  SOURCE_FILTER_TABS,
  connectorCategoryLabel,
  connectorCleanSubtitle,
  connectorCleanTitle,
  connectorDisplayTitle,
  connectorIconKind,
  connectorProviderLabel,
  filterConnectors,
  filterConnectorsByTab,
  filterPlugins,
  formatConnectorSyncTime,
  validateConnectorEditor,
  type ConnectorFilterTab,
} from './settings/connectorHelpers.js';
export { ConnectorEditorFields, type ConnectorEditorFieldsProps } from './settings/ConnectorEditorFields.js';
export { PluginDetails, PluginSlot } from './settings/PluginPanel.js';
export {
  AgentGlyph,
  ConnectorToggle,
  LOCAL_AGENTS,
  useDefaultPlannerAgent,
  type SetConnectors,
  type SettingsPage,
} from './settings/shared.js';

export function Settings({
  snapshot,
  theme,
  onTheme,
  close,
  onConnectors,
  onTryConnector,
  onBrowseMarket,
  onManageConnectors,
  marketTitleRef,
  initialConnector,
  initialPage = 'profile',
}: {
  onConnectors?: SetConnectors;
  onBrowseMarket?: () => void;
  onManageConnectors?: () => void;
  marketTitleRef?: React.Ref<HTMLHeadingElement>;
  initialConnector?: Connector;
  onTryConnector?: (connectorId: string, prompt?: string) => void;
  snapshot: Snapshot;
  theme: Theme;
  onTheme: (theme: Theme) => void;
  close: () => void;
  initialPage?: Page;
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
  const [connectorEditor, setConnectorEditor] = useState<ConnectorEditorState | null>(null);
  const [connectorError, setConnectorError] = useState<string>();
  const [connectorAuthMode, setConnectorAuthMode] = useState<'token' | 'env' | 'sso'>('token');
  const [connectorToken, setConnectorToken] = useState('');
  const [showConnectorToken, setShowConnectorToken] = useState(false);
  const [connectorTesting, setConnectorTesting] = useState(false);
  const [connectorTestResult, setConnectorTestResult] = useState<ConnectorTestResult>();
  const [confirm, setConfirm] = useState<'close' | 'market' | false>(false);
  const [mobilePaired, setMobilePaired] = useState(true);
  const [timezone, setTimezone] = useState('Asia/Shanghai');
  const [error, setError] = useState<string>();
  const root = useRef<HTMLDivElement>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const loginWindow = useRef<Window | null>(null);

  const draft = editing?.draft ?? parseSettings(raw);
  const dirty = !!editing || draftTheme !== undefined || !!editor || !!connectorEditor;
  const conflict = editing !== undefined && editing.base !== raw;
  const base = editing ? editing.base : raw;
  const before = parseSettings(base);
  const incoming = parseSettings(raw);
  const changedSections = [
    (before.planner !== incoming.planner ||
      before.executor !== incoming.executor ||
      JSON.stringify(before.agentConfigs ?? {}) !== JSON.stringify(incoming.agentConfigs ?? {})) &&
      'Agent 配置',
    before.displayName !== incoming.displayName && '个人资料',
    before.reviewBeforeRun !== incoming.reviewBeforeRun && '执行与规划',
    JSON.stringify(before.events) !== JSON.stringify(incoming.events) && '通知订阅',
    JSON.stringify(before.plugins) !== JSON.stringify(incoming.plugins) && '插件配置',
    JSON.stringify(before.bindings) !== JSON.stringify(incoming.bindings) && '插件绑定',
  ]
    .filter(Boolean)
    .join('、');

  const update = (next: BrowserSettings) => {
    setEditing({ base, draft: next });
    setError(undefined);
  };

  function reset() {
    setEditing(undefined);
    setDraftTheme(undefined);
    setEditor(null);
    setPluginEditorError(undefined);
    setConnectorEditor(null);
    setConnectorError(undefined);
    setConfirm(false);
    setError(undefined);
  }

  function closeRequested() {
    if (dirty) setConfirm('close');
    else close();
  }

  useEffect(() => {
    const dialog = root.current?.closest('dialog');
    const cancel = (event: Event) => {
      event.preventDefault();
      if (customMcpModal) setCustomMcpModal(null);
      else if (googleAccountMenuOpen || oauthMenuOpen || createMenuOpen) {
        setGoogleAccountMenuOpen(false);
        setOAuthMenuOpen(false);
        setCreateMenuOpen(false);
      } else if (confirm) setConfirm(false);
      else if (page === 'plugins' && editor) {
        setEditor(null);
        setPluginEditorError(undefined);
      } else if (page === 'plugins' && selectedPlugin) setSelectedPlugin(undefined);
      else if ((page === 'sources' || page === 'connectors') && selectedCatalogEntry) setSelectedCatalogEntry(null);
      else if ((page === 'sources' || page === 'connectors') && connectorEditor) {
        setConnectorEditor(null);
        setConnectorError(undefined);
      } else if (page === 'agents' && editingAgentId) {
        setEditingAgentId(undefined);
        setShowApiKey(false);
      } else closeRequested();
    };
    const backdrop = (event: MouseEvent) => {
      if (event.target === dialog) {
        event.stopPropagation();
        closeRequested();
      }
    };
    const closed = () => {
      reset();
      setSelectedPlugin(undefined);
      setEditingAgentId(undefined);
      setPage('profile');
    };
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
    fetchConnectors()
      .then(list => {
        if (!alive) return;
        // A switch may have been saved while this initial request was in flight.
        setConnectors(current => (current === allConnectors ? list : current));
        if (page === 'connectors') {
          for (const connector of list) {
            const google = googleAccount(connectorPluginId(connector));
            if (google && isAddedConnector(connector)) {
              google
                .status()
                .then(status => {
                  if (alive) {
                    setAccounts(prev => (prev[google.pluginId] !== accounts[google.pluginId] ? prev : { ...prev, [google.pluginId]: status }));
                  }
                })
                .catch(() => { /* Retain the persisted status when offline. */ });
            }
            const provider = oauthByPlugin(connector.providerPluginId);
            if (provider && connector.authStatus === 'verified') {
              fetchOAuthStatus(provider.id)
                .then(({ connected }) => {
                  if (alive) setOAuthConnected(prev => ({ ...prev, [provider.id]: connected }));
                })
                .catch(() => { /* Retain the persisted status when offline. */ });
            }
          }
        }
      })
      .catch(() => { /* Keep fallback snapshot.connectors. */ });
    if (page === 'connectors') {
      fetchNotionStatus()
        .then(status => {
          if (alive) setNotionStatus(status);
        })
        .catch(() => { /* Ignore status probe error when offline. */ });
    }
    return () => { alive = false; };
  }, [page]);

  useEffect(() => {
    if (confirm) keepEditing.current?.focus();
  }, [confirm]);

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
    if (problem) {
      setConnectorError(problem);
      return;
    }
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
    if (isGenericSso && !popup) {
      setConnectorError('请允许打开 SSO 登录窗口。');
      return;
    }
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
      if (problem) {
        setPluginEditorError(problem);
        return;
      }
      const nextDraft = updateInstance(draft, selectedPlugin, editor);
      const saveProblem = saveSettings(nextDraft, base);
      if (saveProblem) {
        setPluginEditorError(saveProblem);
        return;
      }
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
        if (problem) {
          setError(problem);
          return;
        }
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
      if (problem) {
        setError(problem);
        return;
      }
    }
    if (draftTheme !== undefined) onTheme(draftTheme);
    reset();
    close();
  }

  function renderPage(): ReactNode {
    switch (page) {
      case 'profile':
        return (
          <ProfilePanel
            draft={draft}
            update={update}
            timezone={timezone}
            setTimezone={setTimezone}
            mobilePaired={mobilePaired}
            setMobilePaired={setMobilePaired}
          />
        );
      case 'appearance':
        return <AppearancePanel theme={theme} draftTheme={draftTheme} setDraftTheme={setDraftTheme} />;
      case 'notifications':
        return <NotificationsPanel draft={draft} update={update} onNavigate={setPage} />;
      case 'agents':
        return (
          <AgentsPanel
            draft={draft}
            update={update}
            editingAgentId={editingAgentId}
            setEditingAgentId={setEditingAgentId}
            showApiKey={showApiKey}
            setShowApiKey={setShowApiKey}
            onNavigate={setPage}
          />
        );
      case 'execution':
        return <ExecutionPanel draft={draft} update={update} onNavigate={setPage} />;
      case 'sources':
      case 'connectors':
        return (
          <ConnectorsPanel
            isSourcePage={page === 'sources'}
            allConnectors={allConnectors}
            setConnectors={setConnectors}
            market={market}
            marketTitleRef={marketTitleRef}
            onBrowseMarket={onBrowseMarket}
            onManageConnectors={onManageConnectors}
            onTryConnector={onTryConnector}
            dirty={dirty}
            setConfirm={setConfirm}
            close={close}
            accounts={accounts}
            setAccounts={setAccounts}
            saveAccount={saveAccount}
            googleSsoBusy={googleSsoBusy}
            setGoogleSsoBusy={setGoogleSsoBusy}
            googleAccountMenuOpen={googleAccountMenuOpen}
            setGoogleAccountMenuOpen={setGoogleAccountMenuOpen}
            notionStatus={notionStatus}
            oauthBusy={oauthBusy}
            setOAuthBusy={setOAuthBusy}
            oauthConnected={oauthConnected}
            setOAuthConnected={setOAuthConnected}
            oauthMenuOpen={oauthMenuOpen}
            setOAuthMenuOpen={setOAuthMenuOpen}
            createMenuOpen={createMenuOpen}
            setCreateMenuOpen={setCreateMenuOpen}
            setCustomMcpModal={setCustomMcpModal}
            selectedCatalogEntry={selectedCatalogEntry}
            setSelectedCatalogEntry={setSelectedCatalogEntry}
            catalogCategory={catalogCategory}
            setCatalogCategory={setCatalogCategory}
            catalogLimit={catalogLimit}
            setCatalogLimit={setCatalogLimit}
            connectorSaving={connectorSaving}
            setConnectorSaving={setConnectorSaving}
            connectorSearch={connectorSearch}
            setConnectorSearch={setConnectorSearch}
            connectorTab={connectorTab}
            setConnectorTab={setConnectorTab}
            connectorEditor={connectorEditor}
            setConnectorEditor={setConnectorEditor}
            connectorError={connectorError}
            setConnectorError={setConnectorError}
            connectorAuthMode={connectorAuthMode}
            setConnectorAuthMode={setConnectorAuthMode}
            connectorToken={connectorToken}
            setConnectorToken={setConnectorToken}
            showConnectorToken={showConnectorToken}
            setShowConnectorToken={setShowConnectorToken}
            connectorTesting={connectorTesting}
            setConnectorTesting={setConnectorTesting}
            connectorTestResult={connectorTestResult}
            setConnectorTestResult={setConnectorTestResult}
            openEditBackendConnector={openEditBackendConnector}
            saveConnectorToBackend={saveConnectorToBackend}
            refreshRemoteConnectors={refreshRemoteConnectors}
            refreshNotionStatus={refreshNotionStatus}
          />
        );
      case 'service':
        return <ServicePanel />;
      case 'plugins':
        return null;
    }
  }

  const customModal = customMcpModal && (
    <CustomMcpModal mode={customMcpModal} onClose={() => setCustomMcpModal(null)} onSaved={refreshRemoteConnectors} />
  );

  if (market) {
    return (
      <div className="afk-settings afk-connectors-market" ref={root}>
        {(connectorEditor || selectedCatalogEntry) && (
          <button
            type="button"
            className="afk-settings-back"
            onClick={() => {
              setConnectorEditor(null);
              setSelectedCatalogEntry(null);
              setConnectorError(undefined);
            }}
          >
            <ArrowLeft size={16} /> 返回连接器市场
          </button>
        )}
        {renderPage()}
        {customModal}
      </div>
    );
  }

  return (
    <div className="afk-settings" ref={root}>
      <header className="afk-settings-header">
        <h2 id="afk-settings-title">设置</h2>
        <button type="button" className="afk-settings-close" aria-label="关闭设置" onClick={closeRequested}>
          <X size={19} />
        </button>
      </header>
      <div className="afk-settings-main">
        <nav aria-label="设置分类" className="afk-settings-nav">
          {NAV.map(group => (
            <div key={group.group}>
              <h3>{group.group}</h3>
              {group.items.map(({ id, label, icon: Icon }) => (
                <button
                  type="button"
                  key={id}
                  aria-current={page === id ? 'page' : undefined}
                  onClick={() => {
                    setPage(id);
                    setConnectorEditor(null);
                    setConnectorError(undefined);
                    setConnectorTab('all');
                    setConnectorSearch('');
                  }}
                >
                  <Icon size={16} />
                  {label}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <label className="afk-settings-mobile-nav">
          设置分类
          <select aria-label="设置分类" value={page} onChange={event => setPage(event.target.value as Page)}>
            {NAV.map(group => (
              <optgroup key={group.group} label={group.group}>
                {group.items.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
              </optgroup>
            ))}
          </select>
        </label>
        <section className="afk-settings-page afk-settings-stack" aria-labelledby="afk-settings-page-title">
          {(page === 'sources' || page === 'connectors') && (connectorEditor || selectedCatalogEntry) ? (
            <div className="afk-settings-page-head afk-settings-subhead">
              <button
                type="button"
                className="afk-settings-head-back"
                aria-label={page === 'sources' ? '返回数据源列表' : '返回连接器列表'}
                onClick={() => {
                  setConnectorEditor(null);
                  setSelectedCatalogEntry(null);
                  setConnectorError(undefined);
                }}
              >
                <ArrowLeft size={15} aria-hidden="true" />
                <span>{page === 'sources' ? '数据源' : '连接器'}</span>
              </button>
              <span className="afk-settings-subhead-sep" aria-hidden="true">/</span>
              <h3 id="afk-settings-page-title">
                {selectedCatalogEntry
                  ? selectedCatalogEntry.name
                  : MANUS_CONNECTOR_CATALOG.find(entry => entry.pluginId && entry.pluginId === connectorEditor?.pluginId)?.name ??
                    (connectorEditor?.isNew
                      ? page === 'sources' ? '新建数据源' : '新建连接器'
                      : page === 'sources' ? '编辑数据源' : '编辑连接器')}
              </h3>
            </div>
          ) : (
            <>
              <h3 id="afk-settings-page-title" className="afk-visually-hidden">
                {PAGE_ITEMS.find(item => item.id === page)?.label}
              </h3>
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
            {selectedPlugin && (
              <PluginDetails
                plugin={selectedPlugin}
                back={() => {
                  setSelectedPlugin(undefined);
                  setPluginEditorError(undefined);
                }}
                draft={draft}
                update={update}
                editor={editor}
                setEditor={next => {
                  setPluginEditorError(undefined);
                  setEditor(next);
                }}
                hideActions
                externalError={pluginEditorError}
              />
            )}
          </div>
        </section>
      </div>
      {customModal}
      {(page !== 'connectors' || confirm || (dirty && !connectorEditor?.pluginId.startsWith('connector.'))) && (
        <footer className="afk-settings-footer">
          {confirm ? (
            <div className="afk-settings-confirm" role="group" aria-label="确认放弃设置更改">
              <p>放弃尚未保存的更改？</p>
              <div className="afk-settings-actions">
                <button type="button" ref={keepEditing} onClick={() => setConfirm(false)}>继续编辑</button>
                <button
                  type="button"
                  onClick={() => {
                    reset();
                    if (confirm === 'market') onBrowseMarket?.();
                    else close();
                  }}
                >
                  放弃更改
                </button>
              </div>
            </div>
          ) : (
            <>
              {conflict && (
                <div className="afk-settings-confirm">
                  <p role="alert">其他页面已更新{changedSections ? `「${changedSections}」` : '配置'}。载入新配置会丢弃此处的草稿。</p>
                  <button type="button" onClick={reset}>载入新配置</button>
                </div>
              )}
              {error && <p role="alert">{error}</p>}
              <div className="afk-settings-actions">
                <button
                  type="button"
                  onClick={() => {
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
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="afk-settings-save"
                  disabled={
                    (page === 'sources' || page === 'connectors') && connectorEditor
                      ? conflict || connectorSaving || (connectorAuthMode === 'sso' && connectorEditor.authStatus !== 'verified')
                      : page === 'plugins' && editor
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
            </>
          )}
        </footer>
      )}
    </div>
  );
}
