import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronRight, GitBranch, Plus, Search, Settings2, SlidersHorizontal, Wrench } from 'lucide-react';
import { connectorPluginId, isAddedConnector, isChatConnector } from '../../model.js';
import type { Connector } from '../../model.js';
import { fetchConnectors, googleAccount, type GoogleAccountStatus } from '../api.js';
import { ConsoleIcon } from '../ConsoleIcon.js';
import { MANUS_CONNECTOR_CATALOG } from '../manusConnectors.js';
import { ConnectorToggle, connectorIconKind, filterConnectors, type SetConnectors } from '../Settings.js';
import { connectorDisplayName, connectorSubtitleText } from './helpers.js';

export function ConnectorIcon({
  connector,
}: {
  connector: Pick<Connector, 'provider' | 'connectorKind' | 'providerPluginId'>;
}) {
  const kind = connectorIconKind(connector);
  if (kind === 'mcp' || kind === 'other') return <Wrench size={15} aria-hidden="true" />;
  return <ConsoleIcon name={kind} size={16} />;
}

export function ProviderIcon({ platform }: { platform: string }) {
  return platform === 'github' || platform === 'gitlab'
    ? <ConsoleIcon name={platform} size={15} />
    : <GitBranch size={15} aria-hidden="true" />;
}

export function GoogleAccounts({
  connector,
  account,
  selected,
  onToggle,
  setConnectors,
  onManage,
  onLogin,
  busy,
  onClose,
}: {
  connector: Connector;
  account?: GoogleAccountStatus | null;
  selected: boolean;
  onToggle: () => void;
  setConnectors: SetConnectors;
  onManage: () => void;
  onLogin: () => void;
  busy: boolean;
  onClose: () => void;
}) {
  const card = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string>();
  useLayoutEffect(() => {
    const panel = card.current!;
    const row = panel.parentElement!;
    const menu = row.closest('.afk-chat-connectors')!;
    function position() {
      const { left, right } = menu.getBoundingClientRect();
      const { top, bottom } = row.getBoundingClientRect();
      const maxX = window.innerWidth - panel.offsetWidth - 8;
      const maxY = window.innerHeight - panel.offsetHeight - 8;
      const x = right <= maxX ? right : left - panel.offsetWidth;
      // When neither side fits, leave the row and its management button accessible.
      const y = x >= 8 ? top - 6 : bottom <= maxY ? bottom : top - panel.offsetHeight;
      panel.style.left = `${Math.max(8, Math.min(x < 8 ? left : x, maxX))}px`;
      panel.style.top = `${Math.max(8, Math.min(y, maxY))}px`;
    }
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !row.contains(event.target)) onClose();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.stopPropagation();
      row.querySelector<HTMLButtonElement>('[aria-haspopup]')?.focus({ preventScroll: true });
      onClose();
    }
    panel.showPopover();
    position();
    const observer = new ResizeObserver(position);
    observer.observe(panel);
    observer.observe(menu.closest('.afk-chat') ?? menu);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [onClose]);

  const name = connectorDisplayName(connector);
  const email = account?.email?.trim();
  return (
    <div ref={card} popover="manual" role="dialog" aria-label={`${name} 账户`} className="afk-chat-accounts">
      <header>
        <ConnectorIcon connector={connector} />
        <strong>{name}</strong>
        <ConnectorToggle
          connector={connector}
          setConnectors={setConnectors}
          onError={setError}
          onEnabled={selected ? undefined : onToggle}
        />
      </header>
      {account?.connected ? (
        <button
          type="button"
          className="afk-chat-popover-action"
          disabled={!isChatConnector(connector)}
          aria-pressed={selected}
          onClick={onToggle}
        >
          <span className="afk-gmail-avatar" aria-hidden="true">{email?.[0]?.toUpperCase() || 'G'}</span>
          <span className="afk-gmail-account-email">{email || '已授权账户'}</span>
          {selected && <Check size={16} aria-hidden="true" />}
        </button>
      ) : (
        <p className="afk-subtle">
          {account === null ? `无法读取 ${name} 账户，请重试。` : account ? `请重新授权 ${name}` : '正在读取账户…'}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      <footer>
        <button
          type="button"
          className="afk-chat-popover-action"
          disabled={busy}
          onClick={onLogin}
          title={`重新授权将替换当前 ${name} 账户`}
        >
          <Plus size={16} aria-hidden="true" />
          {busy ? '正在授权…' : '连接另一个账户'}
        </button>
        <button type="button" className="afk-chat-popover-action" onClick={onManage}>
          <Settings2 size={16} aria-hidden="true" />
          管理连接器
        </button>
      </footer>
    </div>
  );
}

export function ConnectorSubmenu({
  connectors,
  selectedIds,
  onToggle,
  setConnectors,
  onAdd,
  onManage,
}: {
  connectors: readonly Connector[];
  selectedIds: readonly string[];
  onToggle: (id: string) => void;
  setConnectors: SetConnectors;
  onAdd: () => void;
  onManage: (connector?: Connector) => void;
}) {
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string>();
  const added = connectors.filter(isAddedConnector);
  const configured = new Set(added.map(connectorPluginId));
  const remaining = MANUS_CONNECTOR_CATALOG.filter(entry => entry.pluginId && !configured.has(entry.pluginId));
  const [accounts, setAccounts] = useState<Record<string, GoogleAccountStatus | null>>({});
  const [busy, setBusy] = useState(false);
  const [openId, setOpenId] = useState<string>();
  const closeAccounts = useCallback(() => setOpenId(undefined), []);

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    for (const connector of connectors) {
      const app = googleAccount(connectorPluginId(connector));
      if (!app || !isChatConnector(connector)) continue;
      app.status(controller.signal).catch(() => null).then(account => {
        if (!controller.signal.aborted) setAccounts(prev => ({ ...prev, [connector.id]: account }));
      });
    }
    return () => controller.abort();
  }, [connectors, busy]);

  async function authorize(connector: Connector) {
    const app = googleAccount(connectorPluginId(connector));
    if (!app || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const account = await app.login({ connectorId: connector.id, accessLevel: connector.accessLevel ?? 'readonly' });
      setAccounts(prev => ({ ...prev, [connector.id]: account }));
      setConnectors(await fetchConnectors());
    } catch {
      setError('Google 授权未完成，请重试。');
    } finally {
      setBusy(false);
    }
  }

  const visible = added.filter(c => !googleAccount(connectorPluginId(c)) || isChatConnector(c));
  const matches = filterConnectors(visible, search);
  return (
    <div className="afk-chat-submenu-panel afk-chat-connectors" aria-label="连接器">
      <div className="afk-chat-connector-actions">
        <button type="button" className="afk-chat-popover-action" onClick={onAdd}>
          <Plus size={16} aria-hidden="true" />
          添加连接器
          <span className="afk-chat-connector-preview">
            {remaining.slice(0, 2).map(entry => <ConnectorIcon key={entry.id} connector={{ provider: entry.pluginId! }} />)}
            <small>+{remaining.length}</small>
          </span>
        </button>
        <button type="button" className="afk-chat-popover-action" onClick={() => onManage()}>
          <Settings2 size={16} aria-hidden="true" />
          管理连接器
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="afk-chat-submenu-scroll">
        {matches.length ? (
          <ul className="afk-list afk-chat-submenu-list">
            {matches.map(connector => {
              const available = isChatConnector(connector);
              const checked = available && selectedIds.includes(connector.id);
              const failed = connector.authStatus === 'failed';
              const hasAccounts = !!googleAccount(connectorPluginId(connector));
              const account = accounts[connector.id];
              const accountsOpen = openId === connector.id;
              return (
                <li key={connector.id} onMouseEnter={() => setOpenId(hasAccounts ? connector.id : undefined)}>
                  <button
                    type="button"
                    className="afk-chat-popover-row"
                    aria-pressed={checked}
                    data-checked={checked || undefined}
                    disabled={!available && !hasAccounts}
                    data-auth-failed={failed || undefined}
                    onClick={() => (hasAccounts ? setOpenId(connector.id) : onToggle(connector.id))}
                  >
                    <ConnectorIcon connector={connector} />
                    <span className="afk-chat-popover-row-text">
                      <strong>{connectorDisplayName(connector)}</strong>
                      {failed && <small>{connectorSubtitleText(connector)}</small>}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="afk-chat-connector-manage"
                    aria-label={`管理 ${connectorDisplayName(connector)}`}
                    onClick={() => onManage(connector)}
                  >
                    <SlidersHorizontal size={15} aria-hidden="true" />
                  </button>
                  {hasAccounts ? (
                    <>
                      <button
                        type="button"
                        className="afk-chat-account-count"
                        aria-haspopup="dialog"
                        aria-expanded={accountsOpen}
                        aria-label={`${connectorDisplayName(connector)} 账户`}
                        onClick={() => setOpenId(connector.id)}
                      >
                        {account === null ? '—' : account ? Number(account.connected) : '…'}
                        <ChevronRight size={14} aria-hidden="true" />
                      </button>
                      {accountsOpen && (
                        <GoogleAccounts
                          connector={connector}
                          account={account}
                          selected={checked}
                          busy={busy}
                          onToggle={() => onToggle(connector.id)}
                          setConnectors={setConnectors}
                          onClose={closeAccounts}
                          onLogin={() => authorize(connector)}
                          onManage={() => onManage()}
                        />
                      )}
                    </>
                  ) : (
                    <ConnectorToggle connector={connector} setConnectors={setConnectors} onError={setError} />
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="afk-subtle afk-chat-popover-empty">{visible.length ? '没有匹配的连接器' : '暂未添加连接器'}</p>
        )}
      </div>
      <div className="afk-chat-bottom-search">
        <Search size={14} aria-hidden="true" />
        <input
          type="search"
          aria-label="搜索连接器"
          placeholder="搜索连接器"
          value={search}
          onKeyDown={event => {
            if (event.key === 'Enter') event.preventDefault();
          }}
          onChange={event => setSearch(event.target.value)}
        />
      </div>
    </div>
  );
}
