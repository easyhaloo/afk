import { useEffect, useRef, useState } from 'react';
import { oauthByPlugin, type OAuthConnectorId } from '../../builtinOAuthSpecs.js';
import { connectorPluginId, isAddedConnector } from '../../model.js';
import type { Connector, Snapshot } from '../../model.js';
import {
  createConnector,
  fetchConnectors,
  fetchNotionStatus,
  fetchOAuthStatus,
  googleAccount,
  loginConnectorSso,
  updateConnector,
} from '../api.js';
import type { GoogleAccountStatus, NotionStatus } from '../api.js';
import type { CustomMcpMode } from '../CustomMcpModal.js';
import type { ConnectorCatalogEntry } from '../connectorCatalog.js';
import { initialFields } from '../pluginDeclarations.js';
import {
  buildConnectorWritePayload,
  connectorCleanTitle,
  MCP_PLUGINS,
  PROVIDER_PLUGINS,
  resolveProviderPlugin,
  SOURCE_PLUGINS,
  validateConnectorEditor,
  type ConnectorFilterTab,
} from './connectorHelpers.js';
import type { ConnectorEditorState, ConnectorTestResult } from './ConnectorDetailPanels.js';
import type { Page, SetConnectors } from './shared.js';

export interface UseConnectorsControllerOptions {
  snapshot: Snapshot;
  page: Page;
  initialPage: Page;
  initialConnector?: Connector;
  onConnectors?: SetConnectors;
  onAfterSave: () => void;
}

export function useConnectorsController({
  snapshot,
  page,
  initialPage,
  initialConnector,
  onConnectors,
  onAfterSave,
}: UseConnectorsControllerOptions) {
  const [localConnectors, setLocalConnectors] = useState(snapshot.connectors ?? []);
  const allConnectors = onConnectors ? snapshot.connectors ?? [] : localConnectors;
  const setConnectors = onConnectors ?? setLocalConnectors;

  const [accounts, setAccounts] = useState<Record<string, GoogleAccountStatus>>({});
  const saveAccount = (pluginId: string, status: GoogleAccountStatus) =>
    setAccounts(prev => ({ ...prev, [pluginId]: status }));
  const [googleSsoBusy, setGoogleSsoBusy] = useState(false);
  const [googleAccountMenuOpen, setGoogleAccountMenuOpen] = useState(false);
  const [notionStatus, setNotionStatus] = useState<NotionStatus | null>(null);
  const [oauthBusy, setOAuthBusy] = useState<OAuthConnectorId | 'notion'>();
  const [oauthConnected, setOAuthConnected] = useState<Partial<Record<OAuthConnectorId, boolean>>>({});
  const [oauthMenuOpen, setOAuthMenuOpen] = useState(false);
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [customMcpModal, setCustomMcpModal] = useState<CustomMcpMode | null>(null);
  const [selectedCatalogEntry, setSelectedCatalogEntry] = useState<ConnectorCatalogEntry | null>(null);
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
  const loginWindow = useRef<Window | null>(null);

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
    const popup = isGenericSso ? window.open('about:blank', '_blank') : null;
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
      onAfterSave();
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

  function resetEditor() {
    setConnectorEditor(null);
    setConnectorError(undefined);
  }

  function resetNavigation() {
    setConnectorEditor(null);
    setConnectorError(undefined);
    setConnectorTab('all');
    setConnectorSearch('');
  }

  function closeMenus() {
    setGoogleAccountMenuOpen(false);
    setOAuthMenuOpen(false);
    setCreateMenuOpen(false);
  }

  return {
    allConnectors,
    setConnectors,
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
    customMcpModal,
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
    resetEditor,
    resetNavigation,
    closeMenus,
  };
}

export type ConnectorsController = ReturnType<typeof useConnectorsController>;
