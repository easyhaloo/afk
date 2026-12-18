import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Activity, ArrowLeft, Bell, Bot, CheckCircle2, ChevronRight, CircleAlert, Database, GitBranch, Monitor, Plug, Plus, Search, Server, Settings2, UserRound, X } from 'lucide-react';
import type { Connector, Snapshot } from '../model.js';
import { initialFields, PLUGINS, pluginKindLabel, pluginScopeLabels, SLOT_LABELS, validateFields } from './pluginDeclarations.js';
import type { Field, FieldValue, PluginDeclaration, Slot } from './pluginDeclarations.js';
import {
  availableInstances, bindingFor, bindInstance, deleteInstance, instanceReferences, parseSettings,
  pluginConfig, saveSettings, updateInstance, useSettingsRaw,
} from './pluginSettings.js';
import type { Agent, BrowserSettings, PluginInstance, Theme } from './pluginSettings.js';
import { SearchSelect } from './SearchSelect.js';
import type { SelectOption } from './SearchSelect.js';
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
  const [connectorSearch, setConnectorSearch] = useState('');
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
    (before.planner !== incoming.planner || before.executor !== incoming.executor) && 'Agent 配置',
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
      else closeRequested();
    };
    const backdrop = (event: MouseEvent) => {
      if (event.target === dialog) { event.stopPropagation(); closeRequested(); }
    };
    const closed = () => { reset(); setSelectedPlugin(undefined); setPage('profile'); };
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
      case 'agents': return <>
        <AgentPicker label="默认规划 Agent" value={draft.planner} onChange={planner => update({ ...draft, planner })} />
        <small>新规划对话使用此默认值，已有对话保留自己的选择。</small>
        <AgentPicker label="默认执行 Agent" value={draft.executor} onChange={executor => update({ ...draft, executor })} />
        <small>新任务的浏览器偏好，执行端尚未接入。</small>
        <div className="afk-settings-card"><h4>本机可用性</h4>{AGENT_OPTIONS.map(({ value, label }) => <p key={value}>{label} · 命令与权限未检测</p>)}</div>
      </>;
      case 'execution': return <>
        <label className="afk-settings-check"><input type="checkbox" checked={draft.reviewBeforeRun}
          onChange={event => update({ ...draft, reviewBeforeRun: event.target.checked })} />执行前需要人工确认</label>
        <p>此偏好保存在浏览器，执行服务尚未读取该设置。新对话的默认值在<button type="button" className="afk-settings-link" onClick={() => setPage('agents')}>Agent 配置</button>中设置。</p>
      </>;
      case 'connectors': {
        const connectors = snapshot.connectors ?? [];
        const matches = filterConnectors(connectors, connectorSearch);
        const ready = connectors.filter(connector => connector.status === 'ready').length;
        const partial = connectors.filter(connector => connector.status === 'partial').length;
        const errors = connectors.filter(connector => connector.status === 'error').length;
        const statusLabel = (status: typeof connectors[number]['status']) => status === 'ready' ? '已连接' : status === 'partial' ? '部分同步' : '连接异常';
        return <>
          <p>连接器是数据源边界。一个 Provider 插件可以同时创建多个账号或实例，任务与仓库会保留来源。</p>
          {snapshot.warning && <p className="afk-settings-warning" role="status"><CircleAlert size={14} />{snapshot.warning}</p>}
          <div className="afk-settings-connector-summary" aria-label="连接器状态汇总">
            <div><strong>{connectors.length}</strong><small>数据源实例</small></div><div data-tone="good"><strong>{ready}</strong><small>已连接</small></div><div data-tone="warn"><strong>{partial}</strong><small>部分同步</small></div><div data-tone="bad"><strong>{errors}</strong><small>异常</small></div>
          </div>
          <SettingsSearch label="搜索连接器" placeholder="搜索名称、Provider、地址或命名空间" value={connectorSearch} onChange={setConnectorSearch} />
          {matches.length ? <div className="afk-settings-connector-list">{matches.map(connector => <article className="afk-settings-card afk-connector-card" key={connector.id}>
            <div className="afk-settings-card-heading"><div className="afk-connector-heading"><span className="afk-connector-icon"><GitBranch size={15} /></span><div><h4>{connector.label}</h4><small>{connector.providerPluginId ?? connector.provider} · {connector.host ?? '本地镜像'}</small></div></div><StatusBadge tone={connector.status === 'ready' ? 'good' : connector.status === 'partial' ? 'warn' : 'bad'}>{statusLabel(connector.status)}</StatusBadge></div>
            <div className="afk-connector-identifiers"><span title={connector.namespace}>命名空间 · {connector.namespace}</span><span title={connector.id}>实例 ID · {connector.id}</span></div>
            <p>{connector.projectCount} 个仓库 · {connector.taskCount} 个任务 · 最近同步 {connector.lastSyncAt || '暂无'}</p>
            {connector.sources.length > 0 && <details><summary>{connector.sources.length} 个来源分片</summary><ul className="afk-settings-source-list">{connector.sources.map((source, index) => <li key={`${source.provider}:${source.host ?? ''}:${index}`}><span>{source.providerPluginId ?? source.provider} · {source.host ?? '本地'}</span><small>{source.projectCount} 个仓库 · {source.taskCount} 个任务</small></li>)}</ul></details>}
          </article>)}</div> : <p role="status">{connectors.length ? '没有匹配的连接器。' : '当前没有可用连接器。'}</p>}
          {snapshot.providers?.length ? <section className="afk-settings-card afk-settings-provider-panel"><div className="afk-settings-card-heading"><h4>Provider 能力</h4><small>{snapshot.providers.length} 个已发现 Provider</small></div><div className="afk-settings-provider-list">{snapshot.providers.map(provider => <div key={`${provider.id}:${provider.connectorId ?? ''}`}><span>{provider.label}</span><StatusBadge tone={provider.configured ? 'good' : 'warn'}>{provider.configured ? '已配置' : '待配置'}</StatusBadge><small>{provider.capabilities.join(' · ') || '暂无能力声明'}</small></div>)}</div></section> : null}
          <p>需要新增或编辑数据源时，在“插件管理”中选择 Provider 插件。凭据只保存为引用。</p>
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
        <h3 id="afk-settings-page-title">{PAGE_ITEMS.find(item => item.id === page)?.label}</h3>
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
