import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Code2, Globe, KeyRound, Loader2, Plus, Server, X } from 'lucide-react';
import { oauthByPlugin, oauthProviders, type OAuthConnectorId } from '../../builtinOAuthSpecs.js';
import { connectorPluginId, isAddedConnector } from '../../model.js';
import type { Connector } from '../../model.js';
import {
  createConnector,
  fetchGithubMcpLoginStatus,
  fetchGitlabMcpLoginStatus,
  fetchNotionLoginStatus,
  fetchOAuthLoginStatus,
  googleAccount,
  startGithubMcpLogin,
  startGitlabMcpLogin,
  startNotionLogin,
  startOAuthLogin,
  updateConnector,
} from '../api.js';
import type { GoogleAccountStatus, NotionStatus } from '../api.js';
import { resolveConnectorAuth, shouldDirectConnect } from '../connectorAuthRegistry.js';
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
  RemoteMcpDetail,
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
  const [detailModalOpen, setDetailModalOpen] = useState(false);

  useEffect(() => {
    if (!detailModalOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDetailModalOpen(false);
        setConnectorEditor(null);
        setSelectedCatalogEntry(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [detailModalOpen]);

  const closeDetailModal = () => {
    setDetailModalOpen(false);
    setConnectorEditor(null);
    setSelectedCatalogEntry(null);
  };
  const connectedOAuth = (provider: (typeof oauthProviders)[number]) =>
    existingOAuth(provider.pluginId)?.authStatus === 'verified' && oauthConnected[provider.id] !== false;

  const startBuiltinLogin = async (provider?: (typeof oauthProviders)[number]) => {
    const id = provider?.id ?? 'notion';
    const name = provider?.name ?? 'Notion';
    const pluginId = provider?.pluginId ?? 'connector.notion';
    setConnectorError(undefined);
    const popup = window.open('about:blank', '_blank');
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

  const [googleBusyPluginId, setGoogleBusyPluginId] = useState<string>();
  const startGoogleSso = async (app: NonNullable<ReturnType<typeof googleAccount>>) => {
    setConnectorError(undefined);
    setGoogleSsoBusy(true);
    setGoogleBusyPluginId(app.pluginId);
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
      setGoogleBusyPluginId(undefined);
    }
  };

  let modalContent: React.ReactNode = null;
  const renderEditorNode = (): React.ReactNode => {
    if (!connectorEditor) return null;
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

    if (isGithubMcp || isGitlabMcp) {
      return (
        <RemoteMcpDetail
          kind={isGithubMcp ? 'github' : 'gitlab'}
          activePlugin={activePlugin}
          existingConnector={existingOAuth(activePlugin.id)}
          connectorEditor={connectorEditor}
          setConnectorEditor={setConnectorEditor}
          connectorSaving={connectorSaving}
          setConnectorSaving={setConnectorSaving}
          connectorError={connectorError}
          setConnectorError={setConnectorError}
          refreshRemoteConnectors={refreshRemoteConnectors}
          onTryConnector={onTryConnector}
          close={close}
        />
      );
    }

    return (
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
    );
  };

  if (connectorEditor) {
    const node = renderEditorNode();
    if (detailModalOpen && !isSourcePage) {
      modalContent = node;
    } else {
      return node;
    }
  } else if (selectedCatalogEntry && !isSourcePage) {
    const node = (
      <CatalogEntryDetail
        entry={selectedCatalogEntry}
        onClear={() => { setSelectedCatalogEntry(null); setDetailModalOpen(false); }}
        onOpenCustomMcp={setCustomMcpModal}
      />
    );
    if (detailModalOpen) {
      modalContent = node;
    } else {
      return node;
    }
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
      const popup = window.open('about:blank', '_blank');
      if (!popup) return setConnectorError(`请允许浏览器打开 ${label} 授权标签页。`);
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
          if (popup.closed) throw new Error(`${label} 授权标签页已关闭，请重试。`);
        }
        throw new Error(`${label} 授权已超时，请重试。`);
      } catch (err) {
        popup.close();
        setConnectorError(err instanceof Error ? err.message : `${label} 授权未完成，请重试。`);
        if (current) openEditBackendConnector(current);
        else openNewConnector(pagePlugins.find(plugin => plugin.id === pluginId));
        setDetailModalOpen(true);
      } finally {
        await refreshRemoteConnectors();
        setRemoteMcpBusy(undefined);
      }
    };

    const openEntryPreview = (entry: ManusConnectorEntry) => {
      if (!entry.pluginId) {
        setSelectedCatalogEntry(entry);
        setDetailModalOpen(true);
        return;
      }
      const current = existingOAuth(entry.pluginId);
      if (current) openEditBackendConnector(current);
      else openNewConnector(pagePlugins.find(plugin => plugin.id === entry.pluginId));
      setDetailModalOpen(true);
    };

    const openEntryConnect = (entry: ManusConnectorEntry) => {
      const descriptor = resolveConnectorAuth(entry.pluginId);
      if (!descriptor) return openEntryPreview(entry);
      const current = existingOAuth(descriptor.pluginId);
      const providerConnected = descriptor.kind === 'google'
        ? accounts[descriptor.pluginId]?.connected
        : descriptor.kind === 'notion'
          ? notionStatus?.connected
          : descriptor.oauthId
            ? oauthConnected[descriptor.oauthId]
            : undefined;
      if (!shouldDirectConnect(descriptor, {
        connector: current,
        isAdded: Boolean(current && added.includes(current)),
        providerConnected,
      })) {
        return openEntryPreview(entry);
      }
      if (descriptor.kind === 'google') {
        const app = googleAccount(descriptor.pluginId);
        if (app && !googleSsoBusy) void startGoogleSso(app);
        return;
      }
      if (descriptor.kind === 'github' || descriptor.kind === 'gitlab') {
        if (!remoteMcpBusy) void startDirectRemoteMcpLogin(descriptor.kind, current);
        return;
      }
      if (descriptor.kind === 'notion') {
        if (!oauthBusy) void startBuiltinLogin();
        return;
      }
      if (descriptor.kind === 'oauth_mcp' && descriptor.oauthId) {
        const provider = oauthProviders.find(item => item.id === descriptor.oauthId);
        if (provider && !oauthBusy) void startBuiltinLogin(provider);
        return;
      }
      openEntryPreview(entry);
    };
    const activeBusyPluginId = googleBusyPluginId
      ?? (remoteMcpBusy === 'github' ? 'connector.github' : remoteMcpBusy === 'gitlab' ? 'connector.gitlab' : undefined)
      ?? (oauthBusy === 'notion' ? 'connector.notion' : oauthBusy ? `connector.${oauthBusy}` : undefined);
    const activeBusyLabel = !activeBusyPluginId
      ? undefined
      : googleAccount(activeBusyPluginId)?.name
        ?? (activeBusyPluginId === 'connector.github' ? 'GitHub' : undefined)
        ?? (activeBusyPluginId === 'connector.gitlab' ? 'GitLab' : undefined)
        ?? (activeBusyPluginId === 'connector.notion' ? 'Notion' : undefined)
        ?? oauthByPlugin(activeBusyPluginId)?.name;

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
        {(connectorError || activeBusyLabel) && (
          <div
            className="afk-connector-toast"
            data-tone={connectorError ? 'bad' : 'pending'}
            role={connectorError ? 'alert' : 'status'}
          >
            {!connectorError && <Loader2 size={14} className="afk-connector-spin" aria-hidden="true" />}
            <span>
              {connectorError ?? `正在等待 ${activeBusyLabel} 授权，请在打开的浏览器中完成`}
            </span>
            {connectorError && (
              <button
                type="button"
                className="afk-connector-toast-close"
                aria-label="关闭提示"
                onClick={() => setConnectorError(undefined)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
        {market ? (
          <ConnectorsMarket
            added={added}
            query={connectorSearch}
            category={catalogCategory}
            limit={catalogLimit}
            busyPluginId={activeBusyPluginId}
            onCategory={value => {
              setCatalogCategory(value);
              setCatalogLimit(40);
            }}
            onMore={() => setCatalogLimit(limit => limit + 60)}
            onOpen={openEntryPreview}
            onPreview={openEntryPreview}
            onConnect={openEntryConnect}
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
        {modalContent && (
          <div
            className="afk-connector-detail-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="连接器详情"
            onClick={closeDetailModal}
          >
            <div className="afk-connector-detail-modal" onClick={event => event.stopPropagation()}>
              <button
                type="button"
                className="afk-connector-detail-close"
                aria-label="关闭详情弹框"
                onClick={closeDetailModal}
              >
                <X size={18} aria-hidden="true" />
              </button>
              {modalContent}
            </div>
          </div>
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
