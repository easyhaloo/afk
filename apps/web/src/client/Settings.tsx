import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowLeft, X } from 'lucide-react';
import { CustomMcpModal } from './CustomMcpModal.js';
import { MANUS_CONNECTOR_CATALOG } from './manusConnectors.js';
import type { Connector, Snapshot } from '../model.js';
import { validateFields } from './pluginDeclarations.js';
import type { PluginDeclaration } from './pluginDeclarations.js';
import { parseSettings, saveSettings, updateInstance, useSettingsRaw } from './pluginSettings.js';
import type { BrowserSettings, PluginInstance, Theme } from './pluginSettings.js';
import { ConnectorsPanel } from './settings/ConnectorsPanel.js';
import { useConnectorsController } from './settings/useConnectorsController.js';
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
  const market = Boolean(onManageConnectors);
  const [confirm, setConfirm] = useState<'close' | 'market' | false>(false);
  const [mobilePaired, setMobilePaired] = useState(true);
  const [timezone, setTimezone] = useState('Asia/Shanghai');
  const [error, setError] = useState<string>();
  const root = useRef<HTMLDivElement>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);

  const connectors = useConnectorsController({
    snapshot,
    page,
    initialPage,
    initialConnector,
    onConnectors,
    onAfterSave: () => {
      setEditing(undefined);
      setDraftTheme(undefined);
      setError(undefined);
    },
  });

  const draft = editing?.draft ?? parseSettings(raw);
  const dirty = !!editing || draftTheme !== undefined || !!editor || !!connectors.connectorEditor;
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
    connectors.resetEditor();
    setConfirm(false);
    setError(undefined);
  }

  function closeRequested() {
    if (dirty) setConfirm('close');
    else close();
  }

  useEffect(() => {
    setPage(initialPage);
  }, [initialPage, initialConnector]);

  useEffect(() => {
    const dialog = root.current?.closest('dialog');
    const cancel = (event: Event) => {
      event.preventDefault();
      if (connectors.customMcpModal) connectors.setCustomMcpModal(null);
      else if (connectors.googleAccountMenuOpen || connectors.oauthMenuOpen || connectors.createMenuOpen) {
        connectors.closeMenus();
      } else if (confirm) setConfirm(false);
      else if (page === 'plugins' && editor) {
        setEditor(null);
        setPluginEditorError(undefined);
      } else if (page === 'plugins' && selectedPlugin) setSelectedPlugin(undefined);
      else if ((page === 'sources' || page === 'connectors') && connectors.selectedCatalogEntry) {
        connectors.setSelectedCatalogEntry(null);
      } else if ((page === 'sources' || page === 'connectors') && connectors.connectorEditor) {
        connectors.resetEditor();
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

  useEffect(() => {
    if (confirm) keepEditing.current?.focus();
  }, [confirm]);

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
    if ((page === 'sources' || page === 'connectors') && connectors.connectorEditor) {
      void connectors.saveConnectorToBackend();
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
            controller={connectors}
            market={market}
            marketTitleRef={marketTitleRef}
            onBrowseMarket={onBrowseMarket}
            onManageConnectors={onManageConnectors}
            onTryConnector={onTryConnector}
            dirty={dirty}
            setConfirm={setConfirm}
            close={close}
          />
        );
      case 'service':
        return <ServicePanel />;
      case 'plugins':
        return null;
    }
  }

  const customModal = connectors.customMcpModal && (
    <CustomMcpModal
      mode={connectors.customMcpModal}
      onClose={() => connectors.setCustomMcpModal(null)}
      onSaved={connectors.refreshRemoteConnectors}
    />
  );

  if (market) {
    return (
      <div className="afk-settings afk-connectors-market" ref={root}>
        {(connectors.connectorEditor || connectors.selectedCatalogEntry) && (
          <button
            type="button"
            className="afk-settings-back"
            onClick={() => {
              connectors.resetEditor();
              connectors.setSelectedCatalogEntry(null);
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
                    connectors.resetNavigation();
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
          {(page === 'sources' || page === 'connectors') && (connectors.connectorEditor || connectors.selectedCatalogEntry) ? (
            <div className="afk-settings-page-head afk-settings-subhead">
              <button
                type="button"
                className="afk-settings-head-back"
                aria-label={page === 'sources' ? '返回数据源列表' : '返回连接器列表'}
                onClick={() => {
                  connectors.resetEditor();
                  connectors.setSelectedCatalogEntry(null);
                }}
              >
                <ArrowLeft size={15} aria-hidden="true" />
                <span>{page === 'sources' ? '数据源' : '连接器'}</span>
              </button>
              <span className="afk-settings-subhead-sep" aria-hidden="true">/</span>
              <h3 id="afk-settings-page-title">
                {connectors.selectedCatalogEntry
                  ? connectors.selectedCatalogEntry.name
                  : MANUS_CONNECTOR_CATALOG.find(entry => entry.pluginId && entry.pluginId === connectors.connectorEditor?.pluginId)?.name ??
                    (connectors.connectorEditor?.isNew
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
            <PluginCatalog draft={draft} update={update} selected={selectedPlugin} select={setSelectedPlugin} />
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
      {(page !== 'connectors' || confirm || (dirty && !connectors.connectorEditor?.pluginId.startsWith('connector.'))) && (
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
                    if ((page === 'sources' || page === 'connectors') && connectors.connectorEditor) {
                      connectors.resetEditor();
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
                    (page === 'sources' || page === 'connectors') && connectors.connectorEditor
                      ? conflict || connectors.connectorSaving || (connectors.connectorAuthMode === 'sso' && connectors.connectorEditor.authStatus !== 'verified')
                      : page === 'plugins' && editor
                        ? conflict
                        : page === 'agents' && editingAgentId
                          ? !dirty || conflict
                          : !dirty || !!editor || conflict
                  }
                  onClick={save}
                >
                  {(page === 'sources' || page === 'connectors') && connectors.connectorEditor
                    ? (connectors.connectorSaving ? '保存中…' : connectors.connectorEditor.isNew ? '添加' : '保存')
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
