import { Check, Loader2, Plus } from 'lucide-react';
import { googleAppByPlugin, oauthByPlugin } from '../builtinOAuthSpecs.js';
import { connectorPluginId, type Connector } from '../model.js';
import { ConsoleIcon } from './ConsoleIcon.js';
import { MANUS_CONNECTOR_CATALOG, type ManusConnectorEntry } from './manusConnectors.js';

const categories = ['全部', '效率', '商业', '开发', '创作', '财经', '出行', '健康'];
const POPULAR_ORDER = [
  'gmail',
  'notion',
  'google-calendar',
  'google-drive',
  'github',
  'gitlab',
  'linear',
  'figma',
  'vercel',
  'cloudflare',
  'stripe',
  'sentry',
] as const;

const implementedEntries = MANUS_CONNECTOR_CATALOG.filter(entry => entry.implemented);
const popular = [
  ...POPULAR_ORDER.map(id => implementedEntries.find(entry => entry.id === id)).filter((entry): entry is ManusConnectorEntry => Boolean(entry)),
  ...implementedEntries.filter(entry => !(POPULAR_ORDER as readonly string[]).includes(entry.id)),
].slice(0, 12);

function marketIconName(entry: ManusConnectorEntry): Parameters<typeof ConsoleIcon>[0]['name'] {
  if (!entry.pluginId) return 'notion';
  const google = googleAppByPlugin(entry.pluginId)?.id;
  if (google) return google;
  const oauth = oauthByPlugin(entry.pluginId)?.id;
  if (oauth) return oauth;
  if (entry.id === 'gmail') return 'gmail';
  if (entry.id === 'github' || entry.pluginId === 'connector.github') return 'github';
  if (entry.id === 'gitlab' || entry.pluginId === 'connector.gitlab') return 'gitlab';
  return 'notion';
}

export function ConnectorsMarket({ added, query, category, limit, busyPluginId, onCategory, onMore, onOpen, onPreview, onConnect }: {
  added: Connector[];
  query: string;
  category: string;
  limit: number;
  busyPluginId?: string;
  onCategory: (category: string) => void;
  onMore: () => void;
  onOpen: (entry: ManusConnectorEntry) => void;
  onPreview?: (entry: ManusConnectorEntry) => void;
  onConnect?: (entry: ManusConnectorEntry) => void;
}) {
  const configured = new Set(added.map(connectorPluginId));
  const search = query.trim().toLowerCase();
  const matches = MANUS_CONNECTOR_CATALOG.filter(entry => (category === '全部' || category === entry.category)
    && `${entry.name} ${entry.shortDescription} ${entry.category} ${entry.author}`.toLowerCase().includes(search));
  const handlePreview = onPreview ?? onOpen;
  const handleConnect = onConnect ?? onOpen;
  function card(entry: ManusConnectorEntry) {
    const connected = entry.pluginId && configured.has(entry.pluginId);
    const busy = Boolean(entry.pluginId && busyPluginId === entry.pluginId);
    return <div key={entry.id} className="afk-builtin-connector-card">
      <button
        type="button"
        className="afk-oauth-card-details"
        aria-label={`查看 ${entry.name} 详情`}
        onClick={() => handlePreview(entry)}
      >
        {entry.pluginId ? <span className="afk-connector-icon"><ConsoleIcon name={marketIconName(entry)} size={22} /></span>
          : <span className="afk-connector-icon afk-catalog-monogram" style={{ background: entry.brandColor, color: '#fff' }} aria-hidden="true">{entry.monogram}</span>}
        <span className="afk-builtin-connector-text"><strong>{entry.name}</strong><small>{entry.shortDescription || entry.category}</small></span>
      </button>
      <button
        type="button"
        className="afk-builtin-connector-action"
        aria-label={busy ? `正在等待 ${entry.name} 授权` : `${connected ? '管理' : entry.implemented ? '添加' : '查看'} ${entry.name} 连接器`}
        aria-busy={busy || undefined}
        disabled={busy}
        title={busy ? `正在等待 ${entry.name} 授权…` : connected ? `管理 ${entry.name}` : entry.implemented ? `授权连接 ${entry.name}` : `查看 ${entry.name} 详情`}
        onClick={() => handleConnect(entry)}
      >
        {busy
          ? <Loader2 size={16} className="afk-connector-spin" aria-hidden="true" />
          : connected
            ? <Check size={17} aria-hidden="true" />
            : <Plus size={17} aria-hidden="true" />}
      </button>
    </div>;
  }
  return <>
    {!search && <section aria-label="热门连接器">
      <h2>热门</h2>
      <div className="afk-builtin-connectors-grid">{popular.map(card)}</div>
    </section>}
    <section aria-label="连接器目录">
      <div className="afk-connector-filters" role="group" aria-label="连接器分类筛选">
        {categories.map(item => <button type="button" className="afk-connector-filter" key={item}
          aria-pressed={item === category} onClick={() => onCategory(item)}>{item}</button>)}
      </div>
      <div className="afk-builtin-connectors-grid">{matches.slice(0, limit).map(card)}</div>
      {!matches.length && <p role="status">没有匹配的连接器。</p>}
      {matches.length > limit && <button type="button" className="afk-catalog-more-btn" onClick={onMore}>
        显示更多连接器（还有 {matches.length - limit} 个）
      </button>}
    </section>
  </>;
}
