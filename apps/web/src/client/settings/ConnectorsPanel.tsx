import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Code2, Globe, KeyRound, Plus, Server } from 'lucide-react';
import { oauthByPlugin, oauthProviders, type OAuthConnectorId } from '../../builtinOAuthSpecs.js';
import { connectorPluginId, isAddedConnector } from '../../model.js';
import type { Connector } from '../../model.js';
import {
  createConnector,
  fetchGithubMcpDeviceStatus,
  fetchGithubMcpLoginStatus,
  fetchGithubMcpStatus,
  fetchGitlabMcpLoginStatus,
  fetchGitlabMcpStatus,
  fetchNotionLoginStatus,
  fetchOAuthLoginStatus,
  googleAccount,
  logoutGithubMcp,
  logoutGitlabMcp,
  startGithubMcpDeviceFlow,
  startGithubMcpLogin,
  startGitlabMcpLogin,
  startNotionLogin,
  startOAuthLogin,
  updateConnector,
} from '../api.js';
import type { GoogleAccountStatus, NotionStatus, RemoteMcpAuthStatus } from '../api.js';
import { ConnectorsMarket } from '../ConnectorsMarket.js';
import type { CustomMcpMode } from '../CustomMcpModal.js';
import { MANUS_CONNECTOR_CATALOG, type ManusConnectorEntry } from '../manusConnectors.js';
import { initialFields } from '../pluginDeclarations.js';
import type { FieldValues, PluginDeclaration } from '../pluginDeclarations.js';
import { ToggleSwitch } from '../ui/index.js';
import {
  connectorCategoryLabel,
  connectorCleanSubtitle,
  connectorCleanTitle,
  createInstanceId,
  filterConnectors,
  filterConnectorsByTab,
  MCP_OPTIONS,
  MCP_PLUGINS,
  PROVIDER_PLUGINS,
  SOURCE_FILTER_TABS,
  SOURCE_OPTIONS,
  SOURCE_PLUGINS,
  type ConnectorFilterTab,
  type HealthTone,
} from './connectorHelpers.js';
import {
  BuiltinOAuthDetail,
  CatalogEntryDetail,
  ConnectorEditorView,
  GoogleConnectorDetail,
  type ConnectorEditorState,
  type ConnectorTestResult,
} from './ConnectorDetailPanels.js';
import { ConnectorGlyph, ConnectorToggle, SettingsSearch, StatusBadge, type SetConnectors } from './shared.js';

export function ConnectorsPanel({
  isSourcePage,
  allConnectors,
  setConnectors,
  market,
  marketTitleRef,
  onBrowseMarket,
  onManageConnectors,
  onTryConnector,
  dirty,
  setConfirm,
  close,
  accounts,
  setAccounts,
  saveAccount,
  googleSsoBusy,
  setGoogleSsoBusy,
  googleAccountMenuOpen,
  setGoogleAccountMenuOpen,
  notionStatus,
  oauthBusy,
  setOAuthBusy,
  oauthConnected,
  setOAuthConnected,
  oauthMenuOpen,
  setOAuthMenuOpen,
  createMenuOpen,
  setCreateMenuOpen,
  setCustomMcpModal,
  selectedCatalogEntry,
  setSelectedCatalogEntry,
  catalogCategory,
  setCatalogCategory,
  catalogLimit,
  setCatalogLimit,
  connectorSaving,
  setConnectorSaving,
  connectorSearch,
  setConnectorSearch,
  connectorTab,
  setConnectorTab,
  connectorEditor,
  setConnectorEditor,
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
  openEditBackendConnector,
  saveConnectorToBackend,
  refreshRemoteConnectors,
  refreshNotionStatus,
}: {
  isSourcePage: boolean;
  allConnectors: Connector[];
  setConnectors: SetConnectors;
  market: boolean;
  marketTitleRef?: React.Ref<HTMLHeadingElement>;
  onBrowseMarket?: () => void;
  onManageConnectors?: () => void;
  onTryConnector?: (connectorId: string, prompt?: string) => void;
  dirty: boolean;
  setConfirm: (value: 'close' | 'market' | false) => void;
  close: () => void;
  accounts: Record<string, GoogleAccountStatus>;
  setAccounts: React.Dispatch<React.SetStateAction<Record<string, GoogleAccountStatus>>>;
  saveAccount: (pluginId: string, status: GoogleAccountStatus) => void;
  googleSsoBusy: boolean;
  setGoogleSsoBusy: (busy: boolean) => void;
  googleAccountMenuOpen: boolean;
  setGoogleAccountMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  notionStatus: NotionStatus | null;
  oauthBusy?: OAuthConnectorId | 'notion';
  setOAuthBusy: (busy?: OAuthConnectorId | 'notion') => void;
  oauthConnected: Partial<Record<OAuthConnectorId, boolean>>;
  setOAuthConnected: React.Dispatch<React.SetStateAction<Partial<Record<OAuthConnectorId, boolean>>>>;
  oauthMenuOpen: boolean;
  setOAuthMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  createMenuOpen: boolean;
  setCreateMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setCustomMcpModal: (mode: CustomMcpMode | null) => void;
  selectedCatalogEntry: ManusConnectorEntry | null;
  setSelectedCatalogEntry: (entry: ManusConnectorEntry | null) => void;
  catalogCategory: string;
  setCatalogCategory: (category: string) => void;
  catalogLimit: number;
  setCatalogLimit: React.Dispatch<React.SetStateAction<number>>;
  connectorSaving: boolean;
  setConnectorSaving: (saving: boolean) => void;
  connectorSearch: string;
  setConnectorSearch: (search: string) => void;
  connectorTab: ConnectorFilterTab;
  setConnectorTab: (tab: ConnectorFilterTab) => void;
  connectorEditor: ConnectorEditorState | null;
  setConnectorEditor: React.Dispatch<React.SetStateAction<ConnectorEditorState | null>>;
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
  openEditBackendConnector: (connector: Connector) => void;
  saveConnectorToBackend: (login?: boolean) => Promise<void>;
  refreshRemoteConnectors: () => Promise<void>;
  refreshNotionStatus: () => Promise<void>;
}) {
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
  const [remoteMcpBusy, setRemoteMcpBusy] = useState<'github' | 'gitlab' | undefined>();
  const connectedOAuth = (provider: (typeof oauthProviders)[number]) =>
    existingOAuth(provider.pluginId)?.authStatus === 'verified' && oauthConnected[provider.id] !== false;

  const startBuiltinLogin = async (provider?: (typeof oauthProviders)[number]) => {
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
      setConnectorEditor(prev => (prev?.pluginId === pluginId ? { ...prev, backendId: connector.id, isNew: false } : prev));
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
        pluginId: app.pluginId,
        name: app.name,
        enabled: true,
        accessLevel: 'readonly',
        authMode: 'sso',
      });
      saveAccount(app.pluginId, await app.login({ connectorId: current.id, accessLevel: current.accessLevel ?? 'readonly' }));
      setConnectorEditor(prev => (prev?.pluginId === app.pluginId ? { ...prev, backendId: current.id, isNew: false } : prev));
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
    const google = googleAccount(activePlugin.id);
    const isNotion = activePlugin.id === 'connector.notion';
    const isGithubMcp = activePlugin.id === 'connector.github';
    const isGitlabMcp = activePlugin.id === 'connector.gitlab';
    const oauth = isGitlabMcp ? undefined : oauthByPlugin(activePlugin.id);

    if (isNotion || oauth) {
      const connected = oauth
        ? connectedOAuth(oauth)
        : existingNotionConnector?.authStatus === 'verified' && notionStatus?.connected !== false;
      const canTry = connected && connectorEditor.enabled !== false;
      return (
        <BuiltinOAuthDetail
          activePlugin={activePlugin}
          oauth={oauth}
          isNotion={isNotion}
          connected={connected}
          canTry={canTry}
          notionStatus={notionStatus}
          connectorEditor={connectorEditor}
          setConnectorEditor={setConnectorEditor}
          connectorSaving={connectorSaving}
          setConnectorSaving={setConnectorSaving}
          connectorError={connectorError}
          setConnectorError={setConnectorError}
          oauthBusy={oauthBusy}
          oauthMenuOpen={oauthMenuOpen}
          setOAuthMenuOpen={setOAuthMenuOpen}
          setOAuthConnected={setOAuthConnected}
          startBuiltinLogin={startBuiltinLogin}
          refreshNotionStatus={refreshNotionStatus}
          refreshRemoteConnectors={refreshRemoteConnectors}
          onTryConnector={onTryConnector}
          close={close}
        />
      );
    }

    if (google) {
      return (
        <GoogleConnectorDetail
          google={google}
          accounts={accounts}
          setAccounts={setAccounts}
          saveAccount={saveAccount}
          connectorEditor={connectorEditor}
          setConnectorEditor={setConnectorEditor}
          connectorSaving={connectorSaving}
          setConnectorSaving={setConnectorSaving}
          connectorError={connectorError}
          setConnectorError={setConnectorError}
          googleSsoBusy={googleSsoBusy}
          googleAccountMenuOpen={googleAccountMenuOpen}
          setGoogleAccountMenuOpen={setGoogleAccountMenuOpen}
          startGoogleSso={startGoogleSso}
          refreshRemoteConnectors={refreshRemoteConnectors}
          onTryConnector={onTryConnector}
          close={close}
        />
      );
    }

    return (
      <>
        {(isGithubMcp || isGitlabMcp) && (
          <RemoteMcpAuthBar
            kind={isGithubMcp ? 'github' : 'gitlab'}
            connectorEditor={connectorEditor}
            setConnectorEditor={setConnectorEditor}
            setConnectorError={setConnectorError}
            refreshRemoteConnectors={refreshRemoteConnectors}
            existingConnector={existingOAuth(activePlugin.id)}
          />
        )}
        <ConnectorEditorView
          activePlugin={activePlugin}
          pagePlugins={pagePlugins}
          pageOptions={pageOptions}
          entityLabel={entityLabel}
          isSourcePage={isSourcePage}
          connectorEditor={connectorEditor}
          setConnectorEditor={setConnectorEditor}
          connectorSaving={connectorSaving}
          setConnectorSaving={setConnectorSaving}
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
          saveConnectorToBackend={saveConnectorToBackend}
          refreshRemoteConnectors={refreshRemoteConnectors}
        />
      </>
    );
  }

  if (selectedCatalogEntry && !isSourcePage) {
    return (
      <CatalogEntryDetail
        entry={selectedCatalogEntry}
        onClear={() => setSelectedCatalogEntry(null)}
        onOpenCustomMcp={setCustomMcpModal}
      />
    );
  }

  if (!isSourcePage) {
    const added = allConnectors.filter(c => isAddedConnector(c) && accounts[connectorPluginId(c)]?.connected !== false);
    const matches = filterConnectors(added, connectorSearch);
    const browse = () => {
      if (dirty) setConfirm('market');
      else onBrowseMarket?.();
    };
    const startDirectRemoteMcpLogin = async (kind: 'github' | 'gitlab', current?: Connector) => {
      const pluginId = kind === 'github' ? 'connector.github' : 'connector.gitlab';
      const label = kind === 'github' ? 'GitHub' : 'GitLab';
      setConnectorError(undefined);
      const popup = window.open('about:blank', '_blank', 'popup,width=560,height=740');
      if (!popup) return setConnectorError(`请允许浏览器打开 ${label} 授权窗口。`);
      popup.opener = null;
      setRemoteMcpBusy(kind);
      try {
        const connector = current ?? await createConnector({
          pluginId,
          name: label,
          enabled: true,
          accessLevel: 'readonly',
          authMode: 'sso',
        });
        const flow = kind === 'github'
          ? await startGithubMcpLogin({ connectorId: connector.id })
          : await startGitlabMcpLogin({
              connectorId: connector.id,
              host: connector.host,
              mcpUrl: connector.url,
            });
        popup.location.replace(flow.authorizationUrl);
        const deadline = Date.now() + 5 * 60_000;
        while (Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 900));
          const result = kind === 'github'
            ? await fetchGithubMcpLoginStatus(flow.flowId)
            : await fetchGitlabMcpLoginStatus(connector.id, flow.flowId);
          if (result.status === 'verified') return;
          if (result.status === 'failed') throw new Error(result.message);
          if (popup.closed) throw new Error(`${label} 授权窗口已关闭，请重试。`);
        }
        throw new Error(`${label} 授权已超时，请重试。`);
      } catch (err) {
        popup.close();
        setConnectorError(err instanceof Error ? err.message : `${label} 授权未完成，请重试。`);
        if (current) openEditBackendConnector(current);
        else openNewConnector(pagePlugins.find(plugin => plugin.id === pluginId));
      } finally {
        await refreshRemoteConnectors();
        setRemoteMcpBusy(undefined);
      }
    };

    const openEntry = (entry: ManusConnectorEntry) => {
      if (!entry.pluginId) return setSelectedCatalogEntry(entry);
      const current = existingOAuth(entry.pluginId);
      const app = googleAccount(entry.pluginId);
      if (app && (!current || !added.includes(current))) {
        if (!googleSsoBusy) void startGoogleSso(app);
        return;
      }
      if ((entry.pluginId === 'connector.github' || entry.pluginId === 'connector.gitlab') && (!current || !added.includes(current))) {
        if (!remoteMcpBusy) void startDirectRemoteMcpLogin(entry.pluginId === 'connector.github' ? 'github' : 'gitlab', current);
        return;
      }
      if (current) openEditBackendConnector(current);
      else openNewConnector(pagePlugins.find(plugin => plugin.id === entry.pluginId));
    };

    return (
      <>
        <div className="afk-settings-toolbar afk-connectors-actions">
          {market && <h1 tabIndex={-1} ref={marketTitleRef}>连接器</h1>}
          <SettingsSearch
            label="搜索连接器"
            placeholder="搜索连接器"
            value={connectorSearch}
            onChange={value => {
              setConnectorSearch(value);
              setCatalogLimit(40);
            }}
          />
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
        {market ? (
          <ConnectorsMarket
            added={added}
            query={connectorSearch}
            category={catalogCategory}
            limit={catalogLimit}
            onCategory={value => {
              setCatalogCategory(value);
              setCatalogLimit(40);
            }}
            onMore={() => setCatalogLimit(limit => limit + 60)}
            onOpen={openEntry}
          />
        ) : (
          <section aria-label="已添加连接器">
            <h3 className="afk-ms-section-label">已添加</h3>
            {matches.length ? (
              <div className="afk-added-connectors">
                {matches.map(connector => {
                  const entry = MANUS_CONNECTOR_CATALOG.find(item => item.pluginId === connectorPluginId(connector));
                  const name = connectorCleanTitle(connector);
                  return (
                    <article key={connector.id} className="afk-builtin-connector-card">
                      <button
                        type="button"
                        className="afk-oauth-card-details"
                        aria-label={`管理 ${name} 连接器`}
                        onClick={() => openEditBackendConnector(connector)}
                      >
                        <ConnectorGlyph connector={connector} />
                        <span className="afk-builtin-connector-text">
                          <strong>{name}</strong>
                          <small>{connector.description || entry?.shortDescription || connectorCleanSubtitle(connector)}</small>
                        </span>
                      </button>
                      <ConnectorToggle connector={connector} setConnectors={setConnectors} onError={setConnectorError} />
                    </article>
                  );
                })}
              </div>
            ) : added.length ? (
              <p role="status">没有匹配的连接器。</p>
            ) : (
              <div className="afk-connectors-empty">
                <p role="status">还没有添加连接器</p>
                <button type="button" className="afk-connector-manage-btn" onClick={browse}>
                  浏览连接器市场
                </button>
              </div>
            )}
          </section>
        )}
      </>
    );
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

  return (
    <>
      <div className="afk-connector-toolbar">
        <div className="afk-connector-filters-row">
          <div className="afk-connector-filters" role="tablist" aria-label="数据源分类筛选">
            {SOURCE_FILTER_TABS.map(item => (
              <button
                key={item.id}
                type="button"
                role="tab"
                className="afk-connector-filter"
                aria-selected={connectorTab === item.id}
                aria-pressed={connectorTab === item.id}
                onClick={() => setConnectorTab(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          {pagePlugins[0] && (
            <button
              type="button"
              className="afk-icon afk-connector-add"
              aria-label="新建数据源"
              title="新建数据源"
              onClick={() => openNewConnector(pagePlugins[0])}
            >
              <Plus size={15} aria-hidden="true" />
            </button>
          )}
        </div>
        <SettingsSearch label="搜索数据源" placeholder="搜索名称、地址或分类" value={connectorSearch} onChange={setConnectorSearch} />
      </div>
      {connectorError && <p role="alert">{connectorError}</p>}
      {matches.length ? (
        <div className="afk-connector-list" aria-label={`${entityLabel}列表`}>
          {matches.map(connector => {
            const title = connectorCleanTitle(connector);
            const subtitle = connectorCleanSubtitle(connector);
            const tone = statusDotTone(connector);
            const label = statusDotLabel(connector);
            return (
              <article className="afk-connector-row" key={connector.id} data-disabled={connector.enabled === false || undefined}>
                <div className="afk-connector-row-shell">
                  <button type="button" className="afk-connector-row-trigger" onClick={() => openEditBackendConnector(connector)}>
                    <ConnectorGlyph connector={connector} />
                    <div className="afk-connector-body">
                      <div className="afk-connector-title-line">
                        <h4>{title}</h4>
                        {connector.authMode === 'sso' && connector.authStatus === 'verified' && (
                          <StatusBadge tone="good">已认证</StatusBadge>
                        )}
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
              </article>
            );
          })}
        </div>
      ) : (
        <p role="status">
          {connectors.length ? '没有匹配的数据源。' : '当前没有已配置数据源，点击右上角 + 添加 GitHub、GitLab、Linear 或 Jira。'}
        </p>
      )}
    </>
  );
}

function RemoteMcpAuthBar({
  kind,
  connectorEditor,
  setConnectorEditor,
  setConnectorError,
  refreshRemoteConnectors,
  existingConnector,
}: {
  kind: 'github' | 'gitlab';
  connectorEditor: ConnectorEditorState;
  setConnectorEditor: (fn: (prev: ConnectorEditorState | null) => ConnectorEditorState | null) => void;
  setConnectorError: (error?: string) => void;
  refreshRemoteConnectors: () => Promise<void>;
  existingConnector?: Connector;
}) {
  const [status, setStatus] = useState<RemoteMcpAuthStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [deviceHint, setDeviceHint] = useState<{ userCode: string; verificationUri: string } | null>(null);
  const pluginId = kind === 'github' ? 'connector.github' : 'connector.gitlab';
  const label = kind === 'github' ? 'GitHub MCP' : 'GitLab MCP';
  const connectorId = connectorEditor.backendId ?? existingConnector?.id ?? `${kind}-mcp`;
  const rawValues = connectorEditor.instance.values;
  const hostValue = typeof rawValues.host === 'string' && rawValues.host.trim() ? rawValues.host.trim() : undefined;
  const urlValue = typeof rawValues.url === 'string' && rawValues.url.trim() ? rawValues.url.trim() : undefined;
  const clientIdValue = typeof rawValues.clientId === 'string' && rawValues.clientId.trim() ? rawValues.clientId.trim() : undefined;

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

  const ensureConnector = async () => {
    if (existingConnector) return existingConnector;
    const name = typeof rawValues.name === 'string' && rawValues.name.trim() ? rawValues.name.trim() : label;
    const created = await createConnector({
      pluginId,
      name,
      enabled: true,
      accessLevel: connectorEditor.accessLevel ?? 'readonly',
      authMode: 'sso',
      ...(hostValue ? { host: hostValue } : {}),
      ...(urlValue ? { url: urlValue } : {}),
    });
    setConnectorEditor(prev => (prev?.pluginId === pluginId ? { ...prev, backendId: created.id, isNew: false } : prev));
    return created;
  };

  const handleOAuthLogin = async () => {
    setConnectorError(undefined);
    setDeviceHint(null);
    const popup = window.open('about:blank', '_blank', 'popup,width=560,height=740');
    if (!popup) return setConnectorError(`请允许浏览器打开 ${label} 授权窗口。`);
    popup.opener = null;
    setBusy(true);
    try {
      const connector = await ensureConnector();
      const flow = kind === 'github'
        ? await startGithubMcpLogin({ connectorId: connector.id, clientId: clientIdValue })
        : await startGitlabMcpLogin({ connectorId: connector.id, host: hostValue, mcpUrl: urlValue, clientId: clientIdValue });
      popup.location.replace(flow.authorizationUrl);
      const deadline = Date.now() + 5 * 60_000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 900));
        const res = kind === 'github'
          ? await fetchGithubMcpLoginStatus(flow.flowId)
          : await fetchGitlabMcpLoginStatus(connector.id, flow.flowId);
        if (res.status === 'verified') return;
        if (res.status === 'failed') throw new Error(res.message);
        if (popup.closed) throw new Error(`${label} 授权窗口已关闭，请重试。`);
      }
      throw new Error(`${label} 授权已超时，请重试。`);
    } catch (err) {
      setConnectorError(err instanceof Error ? err.message : `${label} 授权失败，请重试。`);
    } finally {
      popup.close();
      await refreshStatus();
      await refreshRemoteConnectors();
      setBusy(false);
    }
  };

  const handleDeviceFlow = async () => {
    setConnectorError(undefined);
    setBusy(true);
    try {
      const connector = await ensureConnector();
      const flow = await startGithubMcpDeviceFlow({ connectorId: connector.id, clientId: clientIdValue });
      setDeviceHint({ userCode: flow.userCode, verificationUri: flow.verificationUri });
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
      setConnectorError(err instanceof Error ? err.message : 'GitHub Device Flow 授权失败。');
    } finally {
      await refreshStatus();
      await refreshRemoteConnectors();
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    setConnectorError(undefined);
    setBusy(true);
    try {
      if (kind === 'github') await logoutGithubMcp();
      else await logoutGitlabMcp(connectorId);
      setDeviceHint(null);
    } catch (err) {
      setConnectorError(err instanceof Error ? err.message : `断开 ${label} 授权失败。`);
    } finally {
      await refreshStatus();
      await refreshRemoteConnectors();
      setBusy(false);
    }
  };

  return (
    <div className="afk-ms-card">
      <div className="afk-ms-row">
        <span className="afk-ms-row-text">
          <strong>{label} 授权</strong>
          <small>
            {status?.connected
              ? `已授权${status.authMode ? `（${status.authMode === 'pat' ? 'PAT' : 'OAuth'}）` : ''}`
              : '未完成 OAuth 授权，可直接使用下方凭据引用（PAT）或填写 Client ID 后授权'}
          </small>
        </span>
        <div className="afk-connector-editor-actions">
          {status?.connected ? (
            <button type="button" className="afk-button" disabled={busy} onClick={() => void handleLogout()}>
              断开授权
            </button>
          ) : (
            <>
              <button type="button" className="afk-button" disabled={busy} onClick={() => void handleOAuthLogin()}>
                OAuth 授权
              </button>
              {kind === 'github' && (
                <button type="button" className="afk-button" disabled={busy} onClick={() => void handleDeviceFlow()}>
                  Device Flow
                </button>
              )}
            </>
          )}
        </div>
      </div>
      {deviceHint && (
        <div className="afk-ms-row">
          <span className="afk-ms-row-text">
            <strong>一次性授权码：{deviceHint.userCode}</strong>
            <small>
              请打开{' '}
              <a href={deviceHint.verificationUri} target="_blank" rel="noopener noreferrer">
                {deviceHint.verificationUri}
              </a>{' '}
              输入以上代码完成授权
            </small>
          </span>
        </div>
      )}
    </div>
  );
}
