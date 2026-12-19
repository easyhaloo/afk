import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Activity, ArrowLeft, Bell, Bot, CheckCircle2, ChevronRight, CircleAlert, Database, Eye, EyeOff, GitBranch, Monitor, Plug, Plus, Search, Server, Settings2, UserRound, X } from 'lucide-react';
import type { Connector, Snapshot } from '../model.js';
import { initialFields, PLUGINS, pluginKindLabel, pluginScopeLabels, SLOT_LABELS, validateFields } from './pluginDeclarations.js';
import type { Field, FieldValue, PluginDeclaration, Slot } from './pluginDeclarations.js';
import {
  availableInstances, bindingFor, bindInstance, deleteInstance, instanceReferences, parseSettings,
  pluginConfig, saveSettings, updateInstance, useSettingsRaw,
} from './pluginSettings.js';
import type { Agent, AgentConfig, BrowserSettings, PluginInstance, Theme } from './pluginSettings.js';
import { SearchSelect } from './SearchSelect.js';
import type { SelectOption } from './SearchSelect.js';
import { ConsoleIcon } from './ConsoleIcon.js';
import './settings.css';

const NAV = [
  { group: '个人设置', items: [{ id: 'profile', label: '个人资料', icon: UserRound }, { id: 'appearance', label: '界面偏好', icon: Monitor }, { id: 'notifications', label: '通知设置', icon: Bell }] },
  { group: '智能体', items: [{ id: 'agents', label: 'Agent 配置', icon: Bot }] },
  { group: '系统设置', items: [{ id: 'execution', label: '执行与规划', icon: Settings2 }, { id: 'connectors', label: '连接器', icon: GitBranch }, { id: 'service', label: 'Web 服务', icon: Server }, { id: 'plugins', label: '插件管理', icon: Plug }] },
] as const;
type NavItem = (typeof NAV)[number]['items'][number];
type Page = NavItem['id'];
const PAGE_ITEMS = NAV.flatMap<NavItem>(group => group.items);
const EVENTS = { review_requested: '待我评审', run_failed: '运行失败', run_completed: '执行完成' } as const;
const AGENT_OPTIONS = [{ value: 'claude', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }] as const;
interface LocalAgentDef {
  id: string;
  label: string;
  command: string;
  defaultModel?: string;
  detected: boolean;
  tone: 'codex' | 'claude' | 'opencode' | 'cursor' | 'pi' | 'copilot';
}
export const LOCAL_AGENTS: readonly LocalAgentDef[] = [
  { id: 'codex', label: 'Codex', command: 'codex', defaultModel: 'gpt-5-codex', detected: true, tone: 'codex' },
  { id: 'claude', label: 'Claude Code', command: 'claude', defaultModel: 'claude-sonnet-4-5', detected: true, tone: 'claude' },
  { id: 'opencode', label: 'OpenCode', command: 'opencode', defaultModel: 'open-code-default', detected: true, tone: 'opencode' },
  { id: 'cursor', label: 'Cursor', command: 'cursor-agent', detected: false, tone: 'cursor' },
  { id: 'pi', label: 'Pi', command: 'pi', detected: false, tone: 'pi' },
  { id: 'copilot', label: 'Copilot', command: 'copilot', detected: false, tone: 'copilot' },
] as const;

export function AgentGlyph({ id }: { id: string }) {
  switch (id) {
    case 'codex':
      return <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4z" />
        <path d="m9.2 9.4 2.6 2.6-2.6 2.6" />
        <path d="M13 14.6h2.6" />
      </svg>;
    case 'claude':
      return <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m12 3 2.1 6.3L20.5 11.4l-6.4 2.1L12 20l-2.1-6.5L3.5 11.4l6.4-2.1z" />
      </svg>;
    case 'opencode':
      return <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m8.5 8-4 4 4 4" />
        <path d="m15.5 8 4 4-4 4" />
        <path d="m13.5 5.5-3 13" />
      </svg>;
    case 'cursor':
      return <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m12 3 7.5 4.3v9.4L12 21l-7.5-4.3V7.3z" />
        <path d="m12 12 7.5-4.7M12 12v9M12 12 4.5 7.3" />
      </svg>;
    case 'pi':
      return <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5 7h14" />
        <path d="M9 7v11" />
        <path d="M15 7v8.5a2.5 2.5 0 0 0 2.5 2.5" />
      </svg>;
    case 'copilot':
      return <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M7.5 10.5A4.5 4.5 0 0 1 12 6a4.5 4.5 0 0 1 4.5 4.5v1a3.5 3.5 0 0 1 3 3.5 2.5 2.5 0 0 1-2.5 2.5H7A2.5 2.5 0 0 1 4.5 15a3.5 3.5 0 0 1 3-3.5z" />
        <circle cx="9.8" cy="13.5" r="1" fill="currentColor" stroke="none" />
        <circle cx="14.2" cy="13.5" r="1" fill="currentColor" stroke="none" />
      </svg>;
    default:
      return null;
  }
}

function getAgentConfig(settings: BrowserSettings, agent: LocalAgentDef): AgentConfig {
  const existing = settings.agentConfigs?.[agent.id];
  return {
    model: existing?.model ?? '',
    baseUrl: existing?.baseUrl ?? '',
    apiKey: existing?.apiKey ?? '',
    command: existing?.command ?? '',
    args: existing?.args ?? '',
    enabled: existing?.enabled ?? agent.detected,
  };
}
const THEME_OPTIONS = [
  { value: 'system', label: '跟随系统' }, { value: 'light', label: '浅色' }, { value: 'dark', label: '深色' },
] as const;
const LOCAL_NOTICE = '配置仅保存在当前浏览器。插件连接、测试和通知投递均未接入。';
const PERSONAL_SCOPE = 'self';

/** Planning preference for a new conversation. Existing conversation and manual choices belong to Chat. */
export function useDefaultPlannerAgent(_snapshot: Snapshot): Agent {
  return parseSettings(useSettingsRaw()).planner;
}

interface SlotProps { slot: Slot; scope: string }
interface SlotControlsProps extends SlotProps {
  settings: BrowserSettings;
  update: (settings: BrowserSettings) => void;
}
export function filterConnectors(connectors: readonly Connector[] | undefined, query: string) {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...(connectors ?? [])];
  return (connectors ?? []).filter(connector => [connector.label, connector.id, connector.namespace, connector.provider, connector.providerPluginId, connector.host, ...connector.sources.flatMap(source => [source.provider, source.providerPluginId, source.host])].filter(Boolean).join(' ').toLowerCase().includes(normalized));
}

export function connectorIconKind(connector: Pick<Connector, 'provider' | 'providerPluginId' | 'host'>): 'github' | 'gitlab' | 'other' {
  const hint = [connector.provider, connector.providerPluginId, connector.host].filter(Boolean).join(' ').toLowerCase();
  if (hint.includes('gitlab')) return 'gitlab';
  if (hint.includes('github')) return 'github';
  return 'other';
}

export function connectorDisplayTitle(connector: Pick<Connector, 'label' | 'provider' | 'host'>): string {
  const host = connector.host?.trim();
  const label = connector.label.trim();
  if (host && label.toLowerCase() === `${connector.provider} · ${host}`.toLowerCase()) return host;
  return label || host || connector.provider;
}

export function formatConnectorSyncTime(value: string | undefined): string {
  if (!value) return '暂无同步';
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value)) return value;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

function ConnectorGlyph({ connector }: { connector: Pick<Connector, 'provider' | 'providerPluginId' | 'host'> }) {
  const kind = connectorIconKind(connector);
  return <span className="afk-connector-icon" data-kind={kind} aria-hidden="true">
    {kind === 'github' || kind === 'gitlab' ? <ConsoleIcon name={kind} size={17} /> : <GitBranch size={15} />}
  </span>;
}

function instanceLabel(plugin: PluginDeclaration, item: PluginInstance) {
  return typeof item.values.name === 'string' && item.values.name ? item.values.name : plugin.unit;
}

function instanceDetail(item: PluginInstance) {
  const host = typeof item.values.host === 'string' ? item.values.host : undefined;
  const user = typeof item.values.user === 'string' ? item.values.user : undefined;
  return [user, host].filter(Boolean).join(' · ');
}

type HealthTone = 'good' | 'warn' | 'bad' | 'off';
interface PluginHealth { tone: HealthTone; label: string; detail: string }
function pluginHealth(plugin: PluginDeclaration, record: ReturnType<typeof pluginConfig>): PluginHealth {
  if (record.version !== plugin.uiVersion) return { tone: 'bad', label: '配置不兼容', detail: `需要配置版本 v${plugin.uiVersion}` };
  if (!record.enabled) return { tone: 'off', label: '已停用', detail: '绑定会保留，启用后才能使用' };
  if (!record.instances.length) return { tone: 'warn', label: '待配置', detail: `添加${plugin.unit}后才能绑定` };
  const invalid = record.instances.filter(instance => validateFields(plugin, instance.values)).length;
  if (invalid) return { tone: 'bad', label: '需修复', detail: `${invalid} 个配置需要检查` };
  return { tone: 'good', label: '已启用', detail: `${record.instances.length} 个${plugin.unit}` };
}
function StatusBadge({ tone, children }: { tone: HealthTone; children: ReactNode }) {
  return <span className="afk-status-badge" data-tone={tone}>{tone === 'good' ? <CheckCircle2 size={13} /> : tone === 'bad' ? <CircleAlert size={13} /> : tone === 'warn' ? <Activity size={13} /> : <span className="afk-status-dot" />}{children}</span>;
}
function SlotControls({ slot, scope, settings, update }: SlotControlsProps) {
  const plugins = PLUGINS.filter(plugin => plugin.slots.includes(slot));
  return plugins.map(plugin => {
    const record = pluginConfig(settings, plugin);
    const binding = bindingFor(settings, plugin.id, slot, scope);
    if (!record.enabled && !binding) return null;
    const choices = availableInstances(record, plugin);
    const current = binding?.version === record.version && choices.some(item => item.id === binding?.instanceId);
    const unavailable = binding && !current;
    const boundInstance = record.instances.find(item => item.id === binding?.instanceId);
    const value = unavailable ? '__unavailable' : binding?.instanceId ?? '';
    const health = pluginHealth(plugin, record);
    let hint: string | undefined;
    if (unavailable) hint = '已保留不可用的绑定，可解除或重新选择。';
    else if (record.version !== plugin.uiVersion) hint = '配置版本不兼容。';
    else if (!choices.length) hint = `待配置。请在设置的插件管理中添加${plugin.unit}。`;
    const options: SelectOption[] = [{ value: '', label: binding ? '解除绑定' : '未绑定' }];
    if (unavailable) options.push({
      value: '__unavailable',
      label: `不可用 · ${boundInstance ? instanceLabel(plugin, boundInstance) : plugin.unit}`,
      disabled: true,
    });
    options.push(...choices.map(item => ({ value: item.id, label: instanceLabel(plugin, item) })));
    return <div className="afk-settings-slot-row" key={plugin.id}>
      <div className="afk-settings-slot-heading"><div><strong>{plugin.title}</strong><small>{pluginKindLabel(plugin.kind)} · {SLOT_LABELS[slot]}</small></div><StatusBadge tone={unavailable ? 'bad' : health.tone}>{unavailable ? '绑定不可用' : health.label}</StatusBadge></div>
      <SettingsPicker label={`${plugin.title}实例`} value={value} options={options} disabled={!scope || (!choices.length && !binding)}
        onChange={next => update(bindInstance(settings, plugin, slot, scope, next))} />
      {hint && <small>{hint}</small>}
    </div>;
  });
}

export function PluginSlot({ slot, scope }: SlotProps) {
  const raw = useSettingsRaw();
  const settings = parseSettings(raw);
  const [error, setError] = useState<string>();
  const visible = PLUGINS.some(plugin => plugin.slots.includes(slot) &&
    (pluginConfig(settings, plugin).enabled || bindingFor(settings, plugin.id, slot, scope)));
  if (!visible) return null;
  return <section className="afk-settings-slots" aria-label={`${SLOT_LABELS[slot]}插件`}>
    <small>插件绑定仅保存在当前浏览器</small>
    <SlotControls slot={slot} scope={scope} settings={settings} update={next => setError(saveSettings(next, raw))} />
    {error && <p role="alert">{error}</p>}
  </section>;
}

function FieldControl({ field, value, change }: { field: Field; value: FieldValue | undefined; change: (value: FieldValue) => void }) {
  if (field.type === 'boolean') return <label className="afk-settings-check"><input type="checkbox" checked={value === true} onChange={event => change(event.target.checked)} />{field.label}</label>;
  if (field.type === 'credentialRef' || field.type === 'enum') {
    const options = field.options.map(option => ({ value: option, label: option }));
    if (field.type === 'credentialRef') options.unshift({ value: '', label: '选择凭据引用' });
    return <SettingsPicker label={field.label} value={String(value ?? '')} options={options} onChange={change} />;
  }
  let control: ReactNode;
  if (field.type === 'number') {
    control = <input type="number" min={field.min} max={field.max} value={value === '' ? '' : Number(value)}
      onChange={event => change(event.target.value === '' ? '' : event.target.valueAsNumber)} />;
  } else {
    control = <input type="text" value={String(value ?? '')} maxLength={200} onChange={event => change(event.target.value)} />;
  }
  return <label>{field.label}{control}</label>;
}

function SettingsSearch({ label, placeholder, value, onChange }: {
  label: string; placeholder: string; value: string; onChange: (value: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return <div className="afk-search">
    <Search size={16} aria-hidden="true" />
    <input ref={input} type="search" aria-label={label} placeholder={placeholder} value={value} onChange={event => onChange(event.target.value)} />
    {value && <button type="button" className="afk-icon" aria-label={`清空${label}`} onClick={() => { onChange(''); input.current?.focus(); }}><X size={14} /></button>}
  </div>;
}

type PluginKind = 'all' | PluginDeclaration['kind'];
export function filterPlugins(query: string, kind: PluginKind) {
  const normalized = query.trim().toLowerCase();
  return PLUGINS.filter(item => (kind === 'all' || item.kind === kind) &&
    `${item.title} ${item.id} ${item.category} ${pluginKindLabel(item.kind)}`.toLowerCase().includes(normalized));
}

function PluginCatalog({ draft, selected, select }: {
  draft: BrowserSettings; selected?: PluginDeclaration; select: (plugin: PluginDeclaration) => void;
}) {
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState<PluginKind>('all');
  const opener = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!selected) opener.current?.focus();
  }, [selected]);
  const matches = filterPlugins(search, kind);
  return <div hidden={!!selected}>
    <div className="afk-settings-toolbar">
      <SettingsSearch label="搜索插件" placeholder="搜索名称、标识或类型" value={search} onChange={setSearch} />
      <div className="afk-settings-filter" role="group" aria-label="插件类型筛选">
        {([['all', '全部'], ['provider', 'Provider'], ['capability', '能力']] as const).map(([value, label]) =>
          <button type="button" key={value} aria-pressed={kind === value} onClick={() => setKind(value)}>{label}</button>)}
      </div>
    </div>
    <ul className="afk-list afk-settings-catalog" aria-label="内置插件">
      {matches.map(item => {
        const health = pluginHealth(item, pluginConfig(draft, item));
        return <li key={item.id}><button type="button" onClick={event => { opener.current = event.currentTarget; select(item); }}>
          <span><strong>{item.title}</strong><small>{pluginKindLabel(item.kind)} · {item.category}</small></span>
          <StatusBadge tone={health.tone}>{health.label}</StatusBadge>
          <ChevronRight size={16} aria-hidden="true" />
        </button></li>;
      })}
    </ul>
    {!matches.length && <p role="status">没有匹配的插件。</p>}
  </div>;
}

export function PluginDetails({ plugin, back, draft, update, editor, setEditor }: {
  plugin: PluginDeclaration; back: () => void;
  draft: BrowserSettings; update: (settings: BrowserSettings) => void;
  editor: PluginInstance | null; setEditor: (editor: PluginInstance | null) => void;
}) {
  const [error, setError] = useState<string>();
  const backButton = useRef<HTMLButtonElement>(null);
  const editorTitle = useRef<HTMLHeadingElement>(null);
  const editing = !!editor;
  useLayoutEffect(() => {
    (editing ? editorTitle : backButton).current?.focus();
  }, [editing]);
  const record = pluginConfig(draft, plugin);
  const refs = draft.bindings.filter(binding => binding.pluginId === plugin.id);
  const compatible = record.version === plugin.uiVersion;
  const health = pluginHealth(plugin, record);
  function openEditor(instance: PluginInstance) {
    setError(undefined);
    setEditor(instance);
  }
  function finish() {
    if (!editor) return;
    const problem = validateFields(plugin, editor.values);
    if (problem) { setError(problem); return; }
    update(updateInstance(draft, plugin, editor));
    setEditor(null);
  }
  return <section className="afk-settings-stack" aria-label={plugin.title}>
    <button type="button" className="afk-settings-back" ref={backButton} disabled={editing} onClick={back}>
      <ArrowLeft size={15} aria-hidden="true" />返回插件列表
    </button>
    <div className="afk-settings-card-heading">
      <div><h4>{plugin.title}</h4><small>控制台内置 · {pluginKindLabel(plugin.kind)} · {plugin.category} · {plugin.id}</small></div>
      <StatusBadge tone={health.tone}>{health.label}</StatusBadge>
      <label className="afk-settings-check"><input type="checkbox" checked={record.enabled} disabled={!compatible || editing}
        onChange={event => update({ ...draft, plugins: { ...draft.plugins, [plugin.id]: { ...record, enabled: event.target.checked } } })} />启用插件</label>
    </div>
    <p>{plugin.kind === 'provider' ? '连接器类型 · 支持多个独立实例和数据源并存' : '能力插件 · 可绑定到任务、工作流步骤或仓库'}</p>
    <div className="afk-settings-plugin-meta"><span><Database size={14} />作用域</span>{pluginScopeLabels(plugin).join(' · ')}</div>
    <p className="afk-settings-diagnostic"><CircleAlert size={14} />{health.detail}{compatible && record.enabled ? ' · 运行状态由连接器接入后检测' : ''}</p>
    {refs.length > 0 && <details><summary>{refs.length} 处绑定</summary><ul>{refs.map(binding => <li key={JSON.stringify([binding.slot, binding.scope])}>
      {SLOT_LABELS[binding.slot]} · {binding.slot === 'personal' ? '当前个人配置' : binding.scope}
    </li>)}</ul></details>}
    {compatible && (editor ? <div className="afk-settings-instance afk-settings-stack">
      <h4 ref={editorTitle} tabIndex={-1}>编辑{plugin.unit}</h4>
      {plugin.fields.map(field => <FieldControl key={field.key} field={field} value={editor.values[field.key]}
        change={value => setEditor({ ...editor, values: { ...editor.values, [field.key]: value } })} />)}
      {plugin.fields.some(field => field.type === 'credentialRef') && <small>凭据字段仅接受预定义引用。实际凭据状态未检测。</small>}
      {error && <p role="alert">{error}</p>}
      <div className="afk-settings-actions"><button type="button" onClick={() => setEditor(null)}>取消编辑</button><button type="button" onClick={finish}>完成</button></div>
    </div> : <>
      {record.instances.map(instance => {
        const count = instanceReferences(draft, plugin.id, instance.id).length;
        return <div className="afk-settings-instance afk-settings-card-heading" key={instance.id}>
          <div><strong>{instanceLabel(plugin, instance)}</strong><small>{instanceDetail(instance) ? ` · ${instanceDetail(instance)}` : ''} · {count} 处绑定</small></div>
          <div className="afk-settings-actions">
            <button type="button" onClick={() => openEditor(instance)}>编辑</button>
            <button type="button" onClick={() => update(deleteInstance(draft, plugin, instance.id))} disabled={count > 0}
              title={count ? '请先解除全部绑定' : undefined}>删除</button>
          </div>
        </div>;
      })}
      {(plugin.view === 'collection' || !record.instances.length) && <button type="button" className="afk-settings-inline"
        onClick={() => openEditor({ id: plugin.view === 'settings' ? 'settings' : crypto.getRandomValues(new Uint32Array(4)).join('-'), values: initialFields(plugin) })}><Plus size={15} />
        {plugin.view === 'collection' ? `新增${plugin.unit}` : `配置${plugin.unit}`}
      </button>}
    </>)}
    {plugin.testLabel && <div className="afk-settings-actions"><button type="button" disabled>{plugin.testLabel}</button><small>测试服务未接入</small></div>}
  </section>;
}

function SettingsPicker(props: Parameters<typeof SearchSelect>[0]) {
  return <div className="afk-settings-picker"><span>{props.label}</span><SearchSelect {...props} /></div>;
}

function AgentPicker({ label, value, onChange }: { label: string; value: Agent; onChange: (agent: Agent) => void }) {
  return <SettingsPicker label={label} options={AGENT_OPTIONS} value={value} onChange={next => {
    const agent = AGENT_OPTIONS.find(option => option.value === next);
    if (agent) onChange(agent.value);
  }} />;
}

export function Settings({ snapshot, theme, onTheme, close }: {
  snapshot: Snapshot; theme: Theme; onTheme: (theme: Theme) => void; close: () => void;
}) {
  const raw = useSettingsRaw();
  const [editing, setEditing] = useState<{ base: string | null; draft: BrowserSettings }>();
  const [draftTheme, setDraftTheme] = useState<Theme>();
  const [editor, setEditor] = useState<PluginInstance | null>(null);
  const [selectedPlugin, setSelectedPlugin] = useState<PluginDeclaration>();
  const [page, setPage] = useState<Page>('profile');
  const [editingAgentId, setEditingAgentId] = useState<string>();
  const [showApiKey, setShowApiKey] = useState(false);
  const [connectorSearch, setConnectorSearch] = useState('');
  const [connectorStatus, setConnectorStatus] = useState<'all' | Connector['status']>('all');
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string>();
  const root = useRef<HTMLDivElement>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const draft = editing?.draft ?? parseSettings(raw);
  const dirty = !!editing || draftTheme !== undefined || !!editor;
  const conflict = editing !== undefined && editing.base !== raw;
  const base = editing ? editing.base : raw;
  const before = parseSettings(base);
  const incoming = parseSettings(raw);
  const changedSections = [
    (before.planner !== incoming.planner || before.executor !== incoming.executor || JSON.stringify(before.agentConfigs ?? {}) !== JSON.stringify(incoming.agentConfigs ?? {})) && 'Agent 配置',
    before.displayName !== incoming.displayName && '个人资料',
    before.reviewBeforeRun !== incoming.reviewBeforeRun && '执行与规划',
    JSON.stringify(before.events) !== JSON.stringify(incoming.events) && '通知订阅',
    JSON.stringify(before.plugins) !== JSON.stringify(incoming.plugins) && '插件配置',
    JSON.stringify(before.bindings) !== JSON.stringify(incoming.bindings) && '插件绑定',
  ].filter(Boolean).join('、');
  const update = (next: BrowserSettings) => { setEditing({ base, draft: next }); setError(undefined); };
  function reset() {
    setEditing(undefined); setDraftTheme(undefined); setEditor(null); setConfirm(false); setError(undefined);
  }
  function closeRequested() { if (dirty) setConfirm(true); else close(); }
  useEffect(() => {
    const dialog = root.current?.closest('dialog');
    if (!dialog) return;
    const cancel = (event: Event) => {
      event.preventDefault();
      if (confirm) setConfirm(false);
      else if (page === 'plugins' && selectedPlugin && !editor) setSelectedPlugin(undefined);
      else if (page === 'agents' && editingAgentId) { setEditingAgentId(undefined); setShowApiKey(false); }
      else closeRequested();
    };
    const backdrop = (event: MouseEvent) => {
      if (event.target === dialog) { event.stopPropagation(); closeRequested(); }
    };
    const closed = () => { reset(); setSelectedPlugin(undefined); setEditingAgentId(undefined); setPage('profile'); };
    dialog.addEventListener('cancel', cancel);
    dialog.addEventListener('click', backdrop, true);
    dialog.addEventListener('close', closed);
    return () => {
      dialog.removeEventListener('cancel', cancel);
      dialog.removeEventListener('click', backdrop, true);
      dialog.removeEventListener('close', closed);
    };
  });
  useEffect(() => { if (confirm) keepEditing.current?.focus(); }, [confirm]);
  function save() {
    if (editor || conflict) return;
    if (editing) {
      const problem = saveSettings(draft, base);
      if (problem) { setError(problem); return; }
    }
    if (draftTheme !== undefined) onTheme(draftTheme);
    reset();
    close();
  }
  function renderPage(): ReactNode {
    switch (page) {
      case 'profile': return <div className="afk-settings-profile">
        <div className="afk-profile-row afk-profile-identity"><div><strong>Shenggang Shu</strong><small>@shenggangshu · 当前用户</small></div><span className="afk-profile-avatar">SS</span></div>
        <label className="afk-profile-row"><span><strong>显示名称</strong><small>用于任务、通知和运行记录中的署名。</small></span><input maxLength={80} value={draft.displayName} placeholder="输入显示名称" onChange={event => update({ ...draft, displayName: event.target.value })} /></label>
        <div className="afk-profile-row"><span><strong>显示时区</strong><small>用于查看运行记录和通知时间。</small></span><select aria-label="显示时区" defaultValue="Asia/Shanghai"><option>Asia/Shanghai</option><option>UTC</option><option>America/New_York</option></select></div>
        <div className="afk-profile-row"><span><strong>当前设备</strong><small>Desktop · 此设备</small></span></div>
        <label className="afk-profile-row afk-profile-device"><span><strong>移动端</strong><small>示例配对设备 · 手机</small></span><input type="checkbox" defaultChecked aria-label="移动端配对" /></label>
      </div>;
      case 'appearance': return <SettingsPicker label="主题" value={draftTheme ?? theme} options={THEME_OPTIONS} onChange={value => {
        const selected = THEME_OPTIONS.find(option => option.value === value);
        if (selected) setDraftTheme(selected.value === theme ? undefined : selected.value);
      }} />;
      case 'notifications': return <>
        <SlotControls slot="personal" scope={PERSONAL_SCOPE} settings={draft} update={update} />
        {PLUGINS.filter(plugin => plugin.slots.includes('personal')).every(plugin => !pluginConfig(draft, plugin).enabled) &&
          <p>可在<button className="afk-settings-link" type="button" onClick={() => setPage('plugins')}>插件管理</button>启用通知渠道。</p>}
        <fieldset className="afk-settings-card"><legend>订阅事件</legend>{Object.entries(EVENTS).map(([event, label]) =>
          <label className="afk-settings-check" key={event}><input type="checkbox" checked={draft.events.includes(event)}
            onChange={change => update({ ...draft, events: change.target.checked ? [...draft.events, event] : draft.events.filter(item => item !== event) })} />{label}</label>)}</fieldset>
      </>;
      case 'agents': {
        const availableCount = LOCAL_AGENTS.filter(item => item.detected).length;
        const selectedAgent = editingAgentId ? LOCAL_AGENTS.find(item => item.id === editingAgentId) : undefined;
        const updateAgentConfig = (agent: LocalAgentDef, patch: Partial<AgentConfig>) => {
          const current = getAgentConfig(draft, agent);
          update({
            ...draft,
            agentConfigs: {
              ...(draft.agentConfigs ?? {}),
              [agent.id]: { ...current, ...patch },
            },
          });
        };
        const resetAgentConfig = (agent: LocalAgentDef) => {
          const nextConfigs = { ...(draft.agentConfigs ?? {}) };
          delete nextConfigs[agent.id];
          update({ ...draft, agentConfigs: nextConfigs });
        };
        if (selectedAgent) {
          const cfg = getAgentConfig(draft, selectedAgent);
          return <section className="afk-agent-detail" aria-label={`${selectedAgent.label} 配置`}>
            <button type="button" className="afk-settings-back" onClick={() => { setEditingAgentId(undefined); setShowApiKey(false); }}>
              <ArrowLeft size={15} aria-hidden="true" />返回 Agent 列表
            </button>
            <div className="afk-agent-detail-head">
              <span className="afk-agent-icon afk-agent-icon-lg" data-tone={selectedAgent.tone} aria-hidden="true">
                <AgentGlyph id={selectedAgent.id} />
              </span>
              <div className="afk-agent-detail-title">
                <h4>{selectedAgent.label}</h4>
                <small><code>{cfg.command.trim() || selectedAgent.command}</code> · {cfg.model.trim() || selectedAgent.defaultModel || '使用默认模型'}</small>
              </div>
              <span className="afk-agent-status" data-available={selectedAgent.detected || undefined}>
                <i aria-hidden="true" />
                {selectedAgent.detected ? '可用' : '未发现'}
              </span>
            </div>
            <div className="afk-agent-detail-card">
              <div className="afk-agent-config-grid">
                <label>默认模型
                  <input
                    type="text"
                    maxLength={120}
                    placeholder={selectedAgent.defaultModel ?? '使用默认模型'}
                    value={cfg.model}
                    onChange={event => updateAgentConfig(selectedAgent, { model: event.target.value })}
                  />
                </label>
                <label>CLI 命令路径
                  <input
                    type="text"
                    maxLength={200}
                    placeholder={selectedAgent.command}
                    value={cfg.command}
                    onChange={event => updateAgentConfig(selectedAgent, { command: event.target.value })}
                  />
                </label>
                <label className="afk-agent-config-wide">Base URL
                  <input
                    type="url"
                    maxLength={300}
                    placeholder="https://api.example.com/v1（留空使用默认端点）"
                    value={cfg.baseUrl}
                    onChange={event => updateAgentConfig(selectedAgent, { baseUrl: event.target.value })}
                  />
                </label>
                <label className="afk-agent-config-wide">API Key
                  <div className="afk-agent-secret-input">
                    <input
                      type={showApiKey ? 'text' : 'password'}
                      autoComplete="off"
                      maxLength={256}
                      placeholder="填写 API Key 或环境变量引用（仅保存在当前浏览器）"
                      value={cfg.apiKey}
                      onChange={event => updateAgentConfig(selectedAgent, { apiKey: event.target.value })}
                    />
                    <button
                      type="button"
                      className="afk-icon"
                      aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                      onClick={() => setShowApiKey(value => !value)}
                    >
                      {showApiKey ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                    </button>
                  </div>
                </label>
                <label className="afk-agent-config-wide">额外启动参数
                  <input
                    type="text"
                    maxLength={400}
                    placeholder="例如：--model gpt-5-codex"
                    value={cfg.args}
                    onChange={event => updateAgentConfig(selectedAgent, { args: event.target.value })}
                  />
                </label>
              </div>
              <div className="afk-agent-config-foot">
                <label className="afk-settings-check">
                  <input
                    type="checkbox"
                    checked={cfg.enabled}
                    onChange={event => updateAgentConfig(selectedAgent, { enabled: event.target.checked })}
                  />
                  启用此 Agent
                </label>
                <div className="afk-settings-actions">
                  <button type="button" onClick={() => resetAgentConfig(selectedAgent)}>恢复默认</button>
                  <button type="button" className="afk-settings-save" onClick={() => { setEditingAgentId(undefined); setShowApiKey(false); }}>完成</button>
                </div>
              </div>
            </div>
            <small className="afk-agents-note">安全提示：当前配置保存在浏览器本地存储中，生产环境建议通过服务端环境变量注入凭据。修改后请点击底部“保存更改”生效。</small>
          </section>;
        }
        return <div className="afk-agents-view">
          <div className="afk-agents-defaults">
            <AgentPicker label="任务规划 Agent" value={draft.planner} onChange={planner => update({ ...draft, planner })} />
            <AgentPicker label="默认执行 Agent" value={draft.executor} onChange={executor => update({ ...draft, executor })} />
          </div>
          <div className="afk-agents-section-head">
            <div className="afk-agents-section-title">
              <h4>本机 Agent</h4>
              <small>{availableCount} / {LOCAL_AGENTS.length} 可用</small>
            </div>
            <button type="button" className="afk-agents-text-action" onClick={() => setPage('plugins')}>插件管理</button>
          </div>
          <ul className="afk-list afk-agents-list" aria-label="本机 Agent 列表">
            {LOCAL_AGENTS.map(agent => {
              const cfg = getAgentConfig(draft, agent);
              const displayedCommand = cfg.command.trim() || agent.command;
              const displayedModel = cfg.model.trim() || agent.defaultModel || '使用默认模型';
              return <li key={agent.id} className="afk-agent-item">
                <div className="afk-agent-row">
                  <span className="afk-agent-icon" data-tone={agent.tone} aria-hidden="true">
                    <AgentGlyph id={agent.id} />
                  </span>
                  <div className="afk-agent-info">
                    <strong>{agent.label}</strong>
                    <span className="afk-agent-meta"><code>{displayedCommand}</code> · {displayedModel}</span>
                  </div>
                  <span className="afk-agent-status" data-available={agent.detected || undefined}>
                    <i aria-hidden="true" />
                    {agent.detected ? '可用' : '未发现'}
                  </span>
                  <button
                    type="button"
                    className="afk-agents-text-action afk-agent-action"
                    onClick={() => { setShowApiKey(false); setEditingAgentId(agent.id); }}
                  >
                    {agent.detected ? '配置' : '详情'}
                  </button>
                </div>
              </li>;
            })}
          </ul>
          <small className="afk-agents-note">浏览器本地偏好，修改后点击“保存更改”生效。</small>
        </div>;
      }
      case 'execution': return <>
        <label className="afk-settings-check"><input type="checkbox" checked={draft.reviewBeforeRun}
          onChange={event => update({ ...draft, reviewBeforeRun: event.target.checked })} />执行前需要人工确认</label>
        <p>此偏好保存在浏览器，执行服务尚未读取该设置。新对话的默认值在<button type="button" className="afk-settings-link" onClick={() => setPage('agents')}>Agent 配置</button>中设置。</p>
      </>;
      case 'connectors': {
        const connectors = snapshot.connectors ?? [];
        const searched = filterConnectors(connectors, connectorSearch);
        const matches = connectorStatus === 'all' ? searched : searched.filter(connector => connector.status === connectorStatus);
        const ready = connectors.filter(connector => connector.status === 'ready').length;
        const partial = connectors.filter(connector => connector.status === 'partial').length;
        const errors = connectors.filter(connector => connector.status === 'error').length;
        const statusLabel = (status: Connector['status']) => status === 'ready' ? '已连接' : status === 'partial' ? '部分同步' : '连接异常';
        const filters: { id: 'all' | Connector['status']; label: string; count: number; tone?: HealthTone }[] = [
          { id: 'all', label: '全部', count: connectors.length },
          { id: 'ready', label: '已连接', count: ready, tone: ready > 0 ? 'good' : undefined },
          { id: 'partial', label: '部分同步', count: partial, tone: partial > 0 ? 'warn' : undefined },
          { id: 'error', label: '异常', count: errors, tone: errors > 0 ? 'bad' : undefined },
        ];
        return <>
          <p>数据源边界，支持同一 Provider 配置多个独立实例。</p>
          {snapshot.warning && <p className="afk-settings-warning" role="status"><CircleAlert size={14} />{snapshot.warning}</p>}
          <div className="afk-connector-toolbar">
            <div className="afk-connector-filters" role="group" aria-label="连接器状态筛选">
              {filters.map(item => <button
                key={item.id}
                type="button"
                className="afk-connector-filter"
                data-tone={item.tone}
                aria-pressed={connectorStatus === item.id}
                onClick={() => setConnectorStatus(item.id)}
              >
                {item.tone && <span className="afk-status-dot" aria-hidden="true" />}
                <span>{item.label}</span>
                <strong>{item.count}</strong>
              </button>)}
            </div>
            <SettingsSearch label="搜索连接器" placeholder="搜索名称、Provider 或地址" value={connectorSearch} onChange={setConnectorSearch} />
          </div>
          {matches.length ? <div className="afk-connector-list">{matches.map(connector => {
            const title = connectorDisplayTitle(connector);
            const providerText = connector.providerPluginId ?? connector.provider;
            const syncLabel = formatConnectorSyncTime(connector.lastSyncAt);
            return <article className="afk-connector-row" key={connector.id}>
              <div className="afk-connector-row-main">
                <ConnectorGlyph connector={connector} />
                <div className="afk-connector-body">
                  <h4>{title}</h4>
                  <p className="afk-connector-meta" title={connector.lastSyncAt ? `最近同步 ${connector.lastSyncAt}` : undefined}>
                    <span>{providerText}</span>
                    <span aria-hidden="true">·</span>
                    <span>{connector.projectCount} 仓库</span>
                    <span aria-hidden="true">·</span>
                    <span>{connector.taskCount} 任务</span>
                    <span aria-hidden="true">·</span>
                    <span>{syncLabel}</span>
                  </p>
                </div>
                <StatusBadge tone={connector.status === 'ready' ? 'good' : connector.status === 'partial' ? 'warn' : 'bad'}>{statusLabel(connector.status)}</StatusBadge>
              </div>
              {connector.sources.length > 1 && <details className="afk-connector-sources">
                <summary><ChevronRight size={13} aria-hidden="true" />{connector.sources.length} 个来源分片</summary>
                <ul className="afk-settings-source-list">{connector.sources.map((source, index) => <li key={`${source.provider}:${source.host ?? ''}:${index}`}><span>{source.providerPluginId ?? source.provider} · {source.host ?? '本地'}</span><small>{source.projectCount} 仓库 · {source.taskCount} 任务</small></li>)}</ul>
              </details>}
            </article>;
          })}</div> : <p role="status">{connectors.length ? '没有匹配的连接器。' : '当前没有可用连接器。'}</p>}
          {snapshot.providers?.length ? <section className="afk-settings-card afk-settings-provider-panel"><div className="afk-settings-card-heading"><h4>Provider 能力</h4><small>{snapshot.providers.length} 个已发现 Provider</small></div><div className="afk-settings-provider-list">{snapshot.providers.map(provider => <div key={`${provider.id}:${provider.connectorId ?? ''}`}><span>{provider.label}</span><StatusBadge tone={provider.configured ? 'good' : 'warn'}>{provider.configured ? '已配置' : '待配置'}</StatusBadge><small>{provider.capabilities.join(' · ') || '暂无能力声明'}</small></div>)}</div></section> : null}
          <p className="afk-connector-footnote">如需新增或编辑数据源，请在“插件管理”中配置对应 Provider 插件。</p>
        </>;
      }
      case 'service': return <>
        <div className="afk-settings-card"><h4>服务状态</h4><p>启动方式、监听地址及认证状态未检测。</p></div>
        <p>浏览器配置不会更改 Web 服务。远程访问配置尚未接入。</p>
      </>;
      case 'plugins': return null;
    }
  }
  return <div className="afk-settings" ref={root}>
    <header className="afk-settings-header">
      <div><h2 id="afk-settings-title">设置</h2><p>{LOCAL_NOTICE}</p></div>
      <button type="button" className="afk-settings-close" aria-label="关闭设置" onClick={closeRequested}><X size={19} /></button>
    </header>
    <div className="afk-settings-main">
      <nav aria-label="设置分类" className="afk-settings-nav">{NAV.map(group => <div key={group.group}>
        <h3>{group.group}</h3>{group.items.map(({ id, label, icon: Icon }) => <button type="button" key={id} aria-current={page === id ? 'page' : undefined}
          onClick={() => setPage(id)}><Icon size={16} />{label}</button>)}
      </div>)}</nav>
      <label className="afk-settings-mobile-nav">设置分类<select aria-label="设置分类" value={page} onChange={event => setPage(event.target.value as Page)}>
        {NAV.map(group => <optgroup key={group.group} label={group.group}>{group.items.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}</optgroup>)}
      </select></label>
      <section className="afk-settings-page afk-settings-stack" aria-labelledby="afk-settings-page-title">
        <div className="afk-settings-page-head">
          <h3 id="afk-settings-page-title">{PAGE_ITEMS.find(item => item.id === page)?.label}</h3>
          {page === 'agents' && <span className="afk-settings-instance-tag">当前 AFK 实例</span>}
        </div>
        {renderPage()}
        <div hidden={page !== 'plugins'}>
          <PluginCatalog draft={draft} selected={selectedPlugin} select={setSelectedPlugin} />
          {selectedPlugin && <PluginDetails plugin={selectedPlugin} back={() => setSelectedPlugin(undefined)}
            draft={draft} update={update} editor={editor} setEditor={setEditor} />}
        </div>
      </section>
    </div>
    <footer className="afk-settings-footer">
      {confirm ? <div className="afk-settings-confirm" role="group" aria-label="确认放弃设置更改">
        <p>放弃尚未保存的更改？</p><div className="afk-settings-actions"><button type="button" ref={keepEditing} onClick={() => setConfirm(false)}>继续编辑</button>
          <button type="button" onClick={() => { reset(); close(); }}>放弃更改</button></div>
      </div> : <>
        {conflict && <div className="afk-settings-confirm"><p role="alert">其他页面已更新{changedSections ? `「${changedSections}」` : '配置'}。载入新配置会丢弃此处的草稿。</p>
          <button type="button" onClick={reset}>载入新配置</button></div>}
        {error && <p role="alert">{error}</p>}
        <div className="afk-settings-actions">
          {editor && <small>请先在插件管理中完成或取消实例编辑。</small>}
          <button type="button" onClick={closeRequested}>取消</button>
          <button type="button" className="afk-settings-save" disabled={!dirty || !!editor || conflict} onClick={save}>保存更改</button>
        </div>
      </>}
    </footer>
  </div>;
}
