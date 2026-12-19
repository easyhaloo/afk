import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Activity, ArrowLeft, Bell, Bot, CheckCircle2, ChevronRight, CircleAlert, Database, Eye, EyeOff, GitBranch, Monitor, Plug, Plus, Search, Server, Settings2, UserRound, X } from 'lucide-react';
import type { Connector, Snapshot } from '../model.js';
import { initialFields, PLUGINS, pluginKindLabel, pluginScopeLabels, SLOT_LABELS, validateFields } from './pluginDeclarations.js';
import type { Field, FieldValue, FieldValues, PluginDeclaration, Slot } from './pluginDeclarations.js';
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
const EVENTS = [
  { key: 'review_requested', label: '待我评审', detail: '任务等待人工确认或 PR 评审时通知' },
  { key: 'run_failed', label: '运行失败', detail: '执行异常中断或超时时通知' },
  { key: 'run_completed', label: '执行完成', detail: '任务执行完毕并产出结果时通知' },
] as const;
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

export function connectorProviderLabel(provider: string, providerPluginId?: string): string {
  const hint = [providerPluginId, provider].filter(Boolean).join(' ').toLowerCase();
  if (hint.includes('github')) return 'GitHub';
  if (hint.includes('gitlab')) return 'GitLab';
  if (hint.includes('linear')) return 'Linear';
  if (hint.includes('jira')) return 'Jira';
  return provider;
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

const PROVIDER_PLUGINS = PLUGINS.filter(plugin => plugin.kind === 'provider');
const PROVIDER_OPTIONS: SelectOption[] = PROVIDER_PLUGINS.map(plugin => ({ value: plugin.id, label: plugin.title }));

function resolveProviderPlugin(connector: Pick<Connector, 'provider' | 'providerPluginId' | 'host'>): PluginDeclaration | undefined {
  const byId = connector.providerPluginId
    ? PROVIDER_PLUGINS.find(plugin => plugin.id === connector.providerPluginId)
    : undefined;
  if (byId) return byId;
  const kind = connectorIconKind(connector);
  if (kind === 'github') return PROVIDER_PLUGINS.find(plugin => plugin.id === 'tracker.github');
  if (kind === 'gitlab') return PROVIDER_PLUGINS.find(plugin => plugin.id === 'tracker.gitlab');
  const hint = connector.provider.trim().toLowerCase();
  return PROVIDER_PLUGINS.find(plugin => plugin.id.endsWith(`.${hint}`) || plugin.title.toLowerCase() === hint);
}

function createInstanceId() {
  return crypto.getRandomValues(new Uint32Array(4)).join('-');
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
    if (!binding && (!record.enabled || (plugin.kind === 'provider' && !record.instances.length))) return null;
    const choices = availableInstances(record, plugin);
    const current = binding?.version === record.version && choices.some(item => item.id === binding?.instanceId);
    const unavailable = binding && !current;
    const boundInstance = record.instances.find(item => item.id === binding?.instanceId);
    const value = unavailable ? '__unavailable' : binding?.instanceId ?? '';
    const health = pluginHealth(plugin, record);
    let hint: string | undefined;
    if (unavailable) hint = '已保留不可用的绑定，可解除或重新选择。';
    else if (record.version !== plugin.uiVersion) hint = '配置版本不兼容。';
    else if (!choices.length) hint = plugin.kind === 'provider'
      ? `待配置。请在设置的连接器中添加${plugin.unit}。`
      : `待配置。请在设置的插件管理中添加${plugin.unit}。`;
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
  const visible = PLUGINS.some(plugin => {
    if (!plugin.slots.includes(slot)) return false;
    if (bindingFor(settings, plugin.id, slot, scope)) return true;
    const record = pluginConfig(settings, plugin);
    if (!record.enabled) return false;
    return plugin.kind !== 'provider' || record.instances.length > 0;
  });
  if (!visible) return null;
  return <section className="afk-settings-slots" aria-label={`${SLOT_LABELS[slot]}插件`}>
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

export function PluginDetails({ plugin, back, draft, update, editor, setEditor, hideActions = false, externalError }: {
  plugin: PluginDeclaration; back: () => void;
  draft: BrowserSettings; update: (settings: BrowserSettings) => void;
  editor: PluginInstance | null; setEditor: (editor: PluginInstance | null) => void;
  hideActions?: boolean; externalError?: string;
}) {
  const [error, setError] = useState<string>();
  const backButton = useRef<HTMLButtonElement>(null);
  const editorTitle = useRef<HTMLHeadingElement>(null);
  const editing = !!editor;
  const shownError = externalError ?? error;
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
      <ToggleSwitch
        checked={record.enabled}
        disabled={!compatible || editing}
        label="启用插件"
        onChange={enabled => update({ ...draft, plugins: { ...draft.plugins, [plugin.id]: { ...record, enabled } } })}
      />
    </div>
    <p>{plugin.kind === 'provider' ? '连接器类型 · 支持多个独立实例和数据源并存' : '能力插件 · 可绑定到任务、工作流步骤或仓库'}</p>
    <div className="afk-settings-plugin-meta"><span><Database size={14} />作用域</span>{pluginScopeLabels(plugin).join(' · ')}</div>
    <p className="afk-settings-diagnostic"><CircleAlert size={14} />{health.detail}</p>
    {refs.length > 0 && <details><summary>{refs.length} 处绑定</summary><ul>{refs.map(binding => <li key={JSON.stringify([binding.slot, binding.scope])}>
      {SLOT_LABELS[binding.slot]} · {binding.slot === 'personal' ? '当前个人配置' : binding.scope}
    </li>)}</ul></details>}
    {compatible && (editor ? <div className="afk-settings-instance afk-settings-stack">
      <h4 ref={editorTitle} tabIndex={-1}>编辑{plugin.unit}</h4>
      {plugin.fields.map(field => <FieldControl key={field.key} field={field} value={editor.values[field.key]}
        change={value => { setError(undefined); setEditor({ ...editor, values: { ...editor.values, [field.key]: value } }); }} />)}
      {shownError && <p role="alert">{shownError}</p>}
      {!hideActions && <div className="afk-settings-actions"><button type="button" onClick={() => setEditor(null)}>取消编辑</button><button type="button" onClick={finish}>完成</button></div>}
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
    {plugin.testLabel && <div className="afk-settings-actions"><button type="button" disabled>{plugin.testLabel}</button></div>}
  </section>;
}

function ToggleSwitch({ checked, onChange, disabled, label, ariaLabel }: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: string;
  ariaLabel?: string;
}) {
  return <label className="afk-switch">
    <input
      type="checkbox"
      role="switch"
      className="afk-switch-input"
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={event => onChange(event.target.checked)}
    />
    <span className="afk-switch-track" aria-hidden="true"><span className="afk-switch-thumb" /></span>
    {label && <span className="afk-switch-label">{label}</span>}
  </label>;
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
  const [pluginEditorError, setPluginEditorError] = useState<string>();
  const [selectedPlugin, setSelectedPlugin] = useState<PluginDeclaration>();
  const [page, setPage] = useState<Page>('profile');
  const [editingAgentId, setEditingAgentId] = useState<string>();
  const [showApiKey, setShowApiKey] = useState(false);
  const [connectorSearch, setConnectorSearch] = useState('');
  const [connectorStatus, setConnectorStatus] = useState<'all' | Connector['status']>('all');
  const [connectorEditor, setConnectorEditor] = useState<{ pluginId: string; instance: PluginInstance; isNew: boolean } | null>(null);
  const [connectorError, setConnectorError] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const [mobilePaired, setMobilePaired] = useState(true);
  const [error, setError] = useState<string>();
  const root = useRef<HTMLDivElement>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const draft = editing?.draft ?? parseSettings(raw);
  const dirty = !!editing || draftTheme !== undefined || !!editor || !!connectorEditor;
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
    setEditing(undefined); setDraftTheme(undefined); setEditor(null); setPluginEditorError(undefined); setConnectorEditor(null); setConnectorError(undefined); setConfirm(false); setError(undefined);
  }
  function closeRequested() { if (dirty) setConfirm(true); else close(); }
  useEffect(() => {
    const dialog = root.current?.closest('dialog');
    if (!dialog) return;
    const cancel = (event: Event) => {
      event.preventDefault();
      if (confirm) setConfirm(false);
      else if (page === 'plugins' && editor) { setEditor(null); setPluginEditorError(undefined); }
      else if (page === 'plugins' && selectedPlugin) setSelectedPlugin(undefined);
      else if (page === 'connectors' && connectorEditor) { setConnectorEditor(null); setConnectorError(undefined); }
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
    if (conflict) return;
    if (page === 'plugins' && selectedPlugin && editor) {
      const problem = validateFields(selectedPlugin, editor.values);
      if (problem) { setPluginEditorError(problem); return; }
      const nextDraft = updateInstance(draft, selectedPlugin, editor);
      const saveProblem = saveSettings(nextDraft, base);
      if (saveProblem) { setPluginEditorError(saveProblem); return; }
      if (draftTheme !== undefined) onTheme(draftTheme);
      setEditing(undefined);
      setDraftTheme(undefined);
      setError(undefined);
      setEditor(null);
      setPluginEditorError(undefined);
      return;
    }
    if (page === 'connectors' && connectorEditor) {
      const activePlugin = PROVIDER_PLUGINS.find(item => item.id === connectorEditor.pluginId) ?? PROVIDER_PLUGINS[0];
      if (!activePlugin) return;
      const problem = validateFields(activePlugin, connectorEditor.instance.values);
      if (problem) { setConnectorError(problem); return; }
      const record = pluginConfig(draft, activePlugin);
      const updatedDraft = updateInstance(draft, activePlugin, connectorEditor.instance);
      const nextRecord = pluginConfig(updatedDraft, activePlugin);
      const nextDraft: BrowserSettings = {
        ...updatedDraft,
        plugins: {
          ...updatedDraft.plugins,
          [activePlugin.id]: { ...nextRecord, enabled: record.enabled },
        },
      };
      const saveProblem = saveSettings(nextDraft, base);
      if (saveProblem) { setConnectorError(saveProblem); return; }
      if (draftTheme !== undefined) onTheme(draftTheme);
      setEditing(undefined);
      setDraftTheme(undefined);
      setError(undefined);
      setConnectorEditor(null);
      setConnectorError(undefined);
      return;
    }
    if (page === 'agents' && editingAgentId) {
      if (editing) {
        const problem = saveSettings(draft, base);
        if (problem) { setError(problem); return; }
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
      if (problem) { setError(problem); return; }
    }
    if (draftTheme !== undefined) onTheme(draftTheme);
    reset();
    close();
  }
  function renderPage(): ReactNode {
    switch (page) {
      case 'profile': return <div className="afk-settings-stack">
        <div className="afk-ms-identity">
          <div className="afk-ms-identity-main">
            <span className="afk-ms-avatar" aria-hidden="true">SS</span>
            <div className="afk-ms-row-text"><strong>Shenggang Shu</strong><small>@shenggangshu · 当前用户</small></div>
          </div>
          <span className="afk-ms-identity-badge">当前账户</span>
        </div>
        <div className="afk-ms-section">
          <p className="afk-ms-section-label">基本偏好</p>
          <div className="afk-ms-card">
            <label className="afk-ms-row">
              <span className="afk-ms-row-text"><strong>显示名称</strong><small>用于任务、通知和运行记录中的署名</small></span>
              <input maxLength={80} value={draft.displayName} placeholder="输入显示名称" onChange={event => update({ ...draft, displayName: event.target.value })} />
            </label>
            <div className="afk-ms-row">
              <span className="afk-ms-row-text"><strong>显示时区</strong><small>用于查看运行记录和通知时间</small></span>
              <select aria-label="显示时区" defaultValue="Asia/Shanghai"><option>Asia/Shanghai</option><option>UTC</option><option>America/New_York</option></select>
            </div>
          </div>
        </div>
        <div className="afk-ms-section">
          <p className="afk-ms-section-label">设备</p>
          <div className="afk-ms-card">
            <div className="afk-ms-row">
              <span className="afk-ms-row-text"><strong>当前设备</strong><small>Desktop · 此设备</small></span>
              <span className="afk-ms-row-value">在线</span>
            </div>
            <div className="afk-ms-row">
              <span className="afk-ms-row-text"><strong>移动端配对</strong><small>示例配对设备 · 手机</small></span>
              <ToggleSwitch checked={mobilePaired} onChange={setMobilePaired} ariaLabel="移动端配对" />
            </div>
          </div>
        </div>
      </div>;
      case 'appearance': {
        const activeTheme = draftTheme ?? theme;
        return <div className="afk-ms-section">
          <p className="afk-ms-section-label">主题外观</p>
          <div className="afk-theme-grid" role="radiogroup" aria-label="主题">
            {THEME_OPTIONS.map(option => {
              const selected = activeTheme === option.value;
              return <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                className="afk-theme-card"
                onClick={() => setDraftTheme(option.value === theme ? undefined : option.value)}
              >
                <div className="afk-theme-preview" data-mode={option.value} aria-hidden="true">
                  <div className="afk-theme-preview-side"><span /><span /><span /></div>
                  <div className="afk-theme-preview-body"><span /><span /><span /></div>
                </div>
                <div className="afk-theme-card-foot">
                  <strong>{option.label}</strong>
                  {selected && <CheckCircle2 size={14} aria-hidden="true" />}
                </div>
              </button>;
            })}
          </div>
        </div>;
      }
      case 'notifications': {
        const hasPersonalChannel = PLUGINS.some(plugin => plugin.slots.includes('personal') && pluginConfig(draft, plugin).enabled);
        return <div className="afk-settings-stack">
          <div className="afk-ms-section">
            <p className="afk-ms-section-label">订阅事件</p>
            <div className="afk-ms-card">
              {EVENTS.map(item => <div className="afk-ms-row" key={item.key}>
                <span className="afk-ms-row-text"><strong>{item.label}</strong><small>{item.detail}</small></span>
                <ToggleSwitch
                  checked={draft.events.includes(item.key)}
                  ariaLabel={item.label}
                  onChange={checked => update({
                    ...draft,
                    events: checked ? [...draft.events, item.key] : draft.events.filter(existing => existing !== item.key),
                  })}
                />
              </div>)}
            </div>
          </div>
          <div className="afk-ms-section">
            <p className="afk-ms-section-label">通知渠道</p>
            {hasPersonalChannel ? (
              <div className="afk-ms-card" style={{ padding: '12px 15px' }}>
                <SlotControls slot="personal" scope={PERSONAL_SCOPE} settings={draft} update={update} />
              </div>
            ) : (
              <div className="afk-ms-card">
                <div className="afk-ms-row">
                  <span className="afk-ms-row-text"><strong>暂未启用通知渠道</strong><small>可在插件管理中启用飞书等通知渠道</small></span>
                  <button type="button" className="afk-agents-text-action" onClick={() => setPage('plugins')}>插件管理</button>
                </div>
              </div>
            )}
          </div>
        </div>;
      }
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
                      placeholder="填写 API Key 或环境变量引用"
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
                <ToggleSwitch
                  checked={cfg.enabled}
                  label="启用此 Agent"
                  onChange={enabled => updateAgentConfig(selectedAgent, { enabled })}
                />
                <button type="button" className="afk-agents-text-action" onClick={() => resetAgentConfig(selectedAgent)}>恢复默认</button>
              </div>
            </div>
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
        </div>;
      }
      case 'execution': return <div className="afk-ms-section">
        <p className="afk-ms-section-label">执行策略</p>
        <div className="afk-ms-card">
          <div className="afk-ms-row">
            <span className="afk-ms-row-text"><strong>执行前需要人工确认</strong><small>启动 Agent 执行任务前暂停并等待确认</small></span>
            <ToggleSwitch
              checked={draft.reviewBeforeRun}
              ariaLabel="执行前需要人工确认"
              onChange={reviewBeforeRun => update({ ...draft, reviewBeforeRun })}
            />
          </div>
          <div className="afk-ms-row">
            <span className="afk-ms-row-text"><strong>默认规划与执行 Agent</strong><small>新对话的默认值可在 Agent 配置中调整</small></span>
            <button type="button" className="afk-agents-text-action" onClick={() => setPage('agents')}>前往配置</button>
          </div>
        </div>
      </div>;
      case 'connectors': {
        const openNewConnector = (plugin?: PluginDeclaration, preset?: FieldValues) => {
          const target = plugin ?? PROVIDER_PLUGINS[0];
          if (!target) return;
          setConnectorError(undefined);
          setConnectorEditor({
            pluginId: target.id,
            instance: { id: createInstanceId(), values: { ...initialFields(target), ...preset } },
            isNew: true,
          });
        };
        const openEditConnector = (plugin: PluginDeclaration, instance: PluginInstance) => {
          setConnectorError(undefined);
          setConnectorEditor({
            pluginId: plugin.id,
            instance: { id: instance.id, values: { ...instance.values } },
            isNew: false,
          });
        };
        if (connectorEditor) {
          const activePlugin = PROVIDER_PLUGINS.find(item => item.id === connectorEditor.pluginId) ?? PROVIDER_PLUGINS[0];
          const switchProvider = (nextPluginId: string) => {
            const nextPlugin = PROVIDER_PLUGINS.find(item => item.id === nextPluginId);
            if (!nextPlugin || !connectorEditor.isNew) return;
            const prevName = typeof connectorEditor.instance.values.name === 'string' ? connectorEditor.instance.values.name : '';
            const prevHost = typeof connectorEditor.instance.values.host === 'string' ? connectorEditor.instance.values.host : '';
            setConnectorError(undefined);
            setConnectorEditor({
              ...connectorEditor,
              pluginId: nextPlugin.id,
              instance: {
                ...connectorEditor.instance,
                values: {
                  ...initialFields(nextPlugin),
                  ...(prevName ? { name: prevName } : {}),
                  ...(prevHost ? { host: prevHost } : {}),
                },
              },
            });
          };
          const existingRefCount = !connectorEditor.isNew
            ? instanceReferences(draft, activePlugin.id, connectorEditor.instance.id).length
            : 0;
          return <section className="afk-settings-stack afk-connector-editor" aria-label={connectorEditor.isNew ? '新建连接器' : '编辑连接器'}>
            <div className="afk-connector-editor-card afk-settings-stack">
              {connectorEditor.isNew ? (
                <SettingsPicker label="Provider" value={activePlugin.id} options={PROVIDER_OPTIONS} onChange={switchProvider} />
              ) : (
                <div className="afk-settings-plugin-meta"><span>Provider</span><strong>{activePlugin.title}</strong></div>
              )}
              {activePlugin.fields.map(field => <FieldControl
                key={field.key}
                field={field}
                value={connectorEditor.instance.values[field.key]}
                change={value => {
                  setConnectorError(undefined);
                  setConnectorEditor({
                    ...connectorEditor,
                    instance: { ...connectorEditor.instance, values: { ...connectorEditor.instance.values, [field.key]: value } },
                  });
                }}
              />)}
              {!connectorEditor.isNew && (
                <div className="afk-connector-editor-danger">
                  <button
                    type="button"
                    className="afk-agents-text-action afk-connector-delete"
                    disabled={existingRefCount > 0}
                    title={existingRefCount ? '请先解除全部绑定' : undefined}
                    onClick={() => {
                      update(deleteInstance(draft, activePlugin, connectorEditor.instance.id));
                      setConnectorEditor(null);
                      setConnectorError(undefined);
                    }}
                  >
                    删除此连接器
                  </button>
                </div>
              )}
              {connectorError && <p role="alert">{connectorError}</p>}
            </div>
          </section>;
        }
        const connectors = snapshot.connectors ?? [];
        const searched = filterConnectors(connectors, connectorSearch);
        const matches = connectorStatus === 'all' ? searched : searched.filter(connector => connector.status === connectorStatus);
        const normalizedQuery = connectorSearch.trim().toLowerCase();
        const configuredItems = PROVIDER_PLUGINS.flatMap(plugin => {
          const record = pluginConfig(draft, plugin);
          return record.instances.map(instance => ({ plugin, record, instance }));
        }).filter(({ plugin, instance }) => {
          if (connectorStatus !== 'all') return false;
          if (!normalizedQuery) return true;
          const haystack = [plugin.title, plugin.id, instance.values.name, instance.values.host, instance.values.credential].filter(Boolean).join(' ').toLowerCase();
          return haystack.includes(normalizedQuery);
        });
        const ready = connectors.filter(connector => connector.status === 'ready').length;
        const partial = connectors.filter(connector => connector.status === 'partial').length;
        const errors = connectors.filter(connector => connector.status === 'error').length;
        const statusLabel = (status: Connector['status']) => status === 'ready' ? '已连接' : status === 'partial' ? '部分同步' : '连接异常';
        const filters: { id: 'all' | Connector['status']; label: string; count: number; tone?: HealthTone }[] = [
          { id: 'all', label: '全部', count: connectors.length + configuredItems.length },
          { id: 'ready', label: '已连接', count: ready, tone: ready > 0 ? 'good' : undefined },
          { id: 'partial', label: '部分同步', count: partial, tone: partial > 0 ? 'warn' : undefined },
          { id: 'error', label: '异常', count: errors, tone: errors > 0 ? 'bad' : undefined },
        ];
        return <>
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
          {configuredItems.length > 0 && <div className="afk-ms-section">
            {matches.length > 0 && <p className="afk-ms-section-label">已配置</p>}
            <div className="afk-connector-list" aria-label="已配置连接器">{configuredItems.map(({ plugin, record, instance }) => {
              const invalid = !!validateFields(plugin, instance.values);
              const tone: HealthTone = !record.enabled ? 'off' : invalid ? 'bad' : 'good';
              const badge = !record.enabled ? '已停用' : invalid ? '需修复' : '已配置';
              const hostText = typeof instance.values.host === 'string' ? instance.values.host : '';
              const credText = typeof instance.values.credential === 'string' ? instance.values.credential : '';
              return <article className="afk-connector-row" key={`${plugin.id}:${instance.id}`}>
                <button type="button" className="afk-connector-row-trigger" onClick={() => openEditConnector(plugin, instance)}>
                  <ConnectorGlyph connector={{ provider: plugin.title, providerPluginId: plugin.id, host: hostText }} />
                  <div className="afk-connector-body">
                    <div className="afk-connector-title-line">
                      <h4>{instanceLabel(plugin, instance)}</h4>
                      <span className="afk-connector-provider-tag">{plugin.title}</span>
                    </div>
                    <p className="afk-connector-meta">
                      {hostText && <span>{hostText}</span>}
                      {hostText && credText && <span aria-hidden="true">·</span>}
                      {credText && <span>{credText}</span>}
                    </p>
                  </div>
                  <div className="afk-connector-row-trailing">
                    <StatusBadge tone={tone}>{badge}</StatusBadge>
                    <ChevronRight size={15} className="afk-connector-chevron" aria-hidden="true" />
                  </div>
                </button>
              </article>;
            })}</div>
          </div>}
          {matches.length ? <div className="afk-ms-section">
            {configuredItems.length > 0 && <p className="afk-ms-section-label">已发现数据源</p>}
            <div className="afk-connector-list">{matches.map(connector => {
              const title = connectorDisplayTitle(connector);
              const providerLabel = connectorProviderLabel(connector.provider, connector.providerPluginId);
              const syncLabel = formatConnectorSyncTime(connector.lastSyncAt);
              const targetPlugin = resolveProviderPlugin(connector);
              const existingInstance = targetPlugin
                ? pluginConfig(draft, targetPlugin).instances.find(item => {
                    const hostVal = typeof item.values.host === 'string' ? item.values.host.trim().toLowerCase() : '';
                    const connHost = (connector.host ?? '').trim().toLowerCase();
                    return connHost && hostVal === connHost;
                  })
                : undefined;
              const openConnector = targetPlugin ? () => {
                if (existingInstance) openEditConnector(targetPlugin, existingInstance);
                else openNewConnector(targetPlugin, { name: title, host: connector.host ?? '' });
              } : undefined;
              const content = <>
                <ConnectorGlyph connector={connector} />
                <div className="afk-connector-body">
                  <div className="afk-connector-title-line">
                    <h4>{title}</h4>
                    <span className="afk-connector-provider-tag">{providerLabel}</span>
                    {connector.sources.length > 1 && <span className="afk-connector-shard-tag">{connector.sources.length} 分片</span>}
                  </div>
                  <p className="afk-connector-meta" title={connector.lastSyncAt ? `最近同步 ${connector.lastSyncAt}` : undefined}>
                    <span>{connector.projectCount} 仓库</span>
                    <span aria-hidden="true">·</span>
                    <span>{connector.taskCount} 任务</span>
                    <span aria-hidden="true">·</span>
                    <span>{syncLabel}</span>
                  </p>
                </div>
                <div className="afk-connector-row-trailing">
                  <StatusBadge tone={connector.status === 'ready' ? 'good' : connector.status === 'partial' ? 'warn' : 'bad'}>{statusLabel(connector.status)}</StatusBadge>
                  {openConnector && <ChevronRight size={15} className="afk-connector-chevron" aria-hidden="true" />}
                </div>
              </>;
              return <article className="afk-connector-row" key={connector.id}>
                {openConnector ? (
                  <button type="button" className="afk-connector-row-trigger" onClick={openConnector}>{content}</button>
                ) : (
                  <div className="afk-connector-row-main">{content}</div>
                )}
                {connector.sources.length > 1 && <details className="afk-connector-sources">
                  <summary><ChevronRight size={13} aria-hidden="true" />来源明细</summary>
                  <ul className="afk-settings-source-list">{connector.sources.map((source, index) => <li key={`${source.provider}:${source.host ?? ''}:${index}`}><span>{connectorProviderLabel(source.provider, source.providerPluginId)}{source.host ? ` · ${source.host}` : ''}</span><small>{source.projectCount} 仓库 · {source.taskCount} 任务</small></li>)}</ul>
                </details>}
              </article>;
            })}</div>
          </div> : !configuredItems.length ? <p role="status">{connectors.length ? '没有匹配的连接器。' : '当前没有可用连接器。'}</p> : null}
          {snapshot.providers?.length ? <section className="afk-settings-card afk-settings-provider-panel"><div className="afk-settings-card-heading"><h4>Provider 能力</h4><small>{snapshot.providers.length} 个已发现 Provider</small></div><div className="afk-settings-provider-list">{snapshot.providers.map(provider => <div key={`${provider.id}:${provider.connectorId ?? ''}`}><span>{provider.label}</span><StatusBadge tone={provider.configured ? 'good' : 'warn'}>{provider.configured ? '已配置' : '待配置'}</StatusBadge><small>{provider.capabilities.join(' · ') || '暂无能力声明'}</small></div>)}</div></section> : null}
        </>;
      }
      case 'service': return <div className="afk-ms-section">
        <p className="afk-ms-section-label">服务状态</p>
        <div className="afk-ms-card">
          <div className="afk-ms-row">
            <span className="afk-ms-row-text"><strong>运行模式</strong><small>启动方式、监听地址及认证状态</small></span>
            <StatusBadge tone="off">未检测</StatusBadge>
          </div>
          <div className="afk-ms-row">
            <span className="afk-ms-row-text"><strong>远程访问</strong><small>Web 服务远程访问配置</small></span>
            <span className="afk-ms-row-value">未启用</span>
          </div>
        </div>
      </div>;
      case 'plugins': return null;
    }
  }
  return <div className="afk-settings" ref={root}>
    <header className="afk-settings-header">
      <h2 id="afk-settings-title">设置</h2>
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
          {page === 'connectors' && connectorEditor ? (
            <button
              type="button"
              className="afk-settings-head-back"
              aria-label="返回连接器列表"
              onClick={() => { setConnectorEditor(null); setConnectorError(undefined); }}
            >
              <ArrowLeft size={16} aria-hidden="true" />
              <h3 id="afk-settings-page-title">{connectorEditor.isNew ? '新建连接器' : '编辑连接器'}</h3>
            </button>
          ) : (
            <h3 id="afk-settings-page-title">{PAGE_ITEMS.find(item => item.id === page)?.label}</h3>
          )}
          {page === 'agents' && <span className="afk-settings-instance-tag">当前 AFK 实例</span>}
          {page === 'connectors' && !connectorEditor && PROVIDER_PLUGINS[0] && (
            <button
              type="button"
              className="afk-icon afk-connector-add"
              aria-label="新建连接器"
              title="新建连接器"
              onClick={() => {
                setConnectorError(undefined);
                setConnectorEditor({
                  pluginId: PROVIDER_PLUGINS[0].id,
                  instance: { id: createInstanceId(), values: initialFields(PROVIDER_PLUGINS[0]) },
                  isNew: true,
                });
              }}
            >
              <Plus size={16} aria-hidden="true" />
            </button>
          )}
        </div>
        {renderPage()}
        <div hidden={page !== 'plugins'}>
          <PluginCatalog draft={draft} selected={selectedPlugin} select={setSelectedPlugin} />
          {selectedPlugin && <PluginDetails plugin={selectedPlugin} back={() => { setSelectedPlugin(undefined); setPluginEditorError(undefined); }}
            draft={draft} update={update} editor={editor} setEditor={next => { setPluginEditorError(undefined); setEditor(next); }}
            hideActions externalError={pluginEditorError} />}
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
          <button type="button" onClick={() => {
            if (page === 'connectors' && connectorEditor) {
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
          }}>取消</button>
          <button
            type="button"
            className="afk-settings-save"
            disabled={
              (page === 'connectors' && connectorEditor) || (page === 'plugins' && editor)
                ? conflict
                : page === 'agents' && editingAgentId
                  ? !dirty || conflict
                  : !dirty || !!editor || conflict
            }
            onClick={save}
          >
            {page === 'connectors' && connectorEditor
              ? (connectorEditor.isNew ? '添加' : '保存')
              : (page === 'plugins' && editor) || (page === 'agents' && editingAgentId)
                ? '保存'
                : '保存更改'}
          </button>
        </div>
      </>}
    </footer>
  </div>;
}
