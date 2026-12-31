import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bell,
  BookOpen,
  ChevronRight,
  FileText,
  FolderGit2,
  KeyRound,
  Lock,
  Plus,
  Puzzle,
  ShieldCheck,
  Sparkles,
  Terminal,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { fetchPlugins, savePluginConfig } from '../api.js';
import { SchemaForm } from '../cards/SchemaForm.js';
import {
  initialFields,
  mergePluginDeclarations,
  PLUGIN_CATEGORY_ORDER,
  PLUGINS,
  pluginKindLabel,
  pluginScopeLabels,
  SLOT_LABELS,
  validateFields,
} from '../pluginDeclarations.js';
import type { Field, FieldValue, PluginDeclaration, Slot } from '../pluginDeclarations.js';
import {
  availableInstances,
  bindingFor,
  bindInstance,
  deleteInstance,
  instanceReferences,
  parseSettings,
  pluginConfig,
  saveSettings,
  updateInstance,
  useSettingsRaw,
} from '../pluginSettings.js';
import type { BrowserSettings, PluginInstance } from '../pluginSettings.js';
import { SearchSelect, type SelectOption } from '../SearchSelect.js';
import { ToggleSwitch } from '../ui/index.js';
import {
  instanceDetail,
  instanceLabel,
  pluginHealth,
} from './connectorHelpers.js';
import { SettingsPicker, SettingsSearch, StatusBadge } from './shared.js';

interface SlotProps { slot: Slot; scope: string }
interface SlotControlsProps extends SlotProps {
  settings: BrowserSettings;
  update: (settings: BrowserSettings) => void;
}

export function SlotControls({ slot, scope, settings, update }: SlotControlsProps) {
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
    if (unavailable) {
      options.push({
        value: '__unavailable',
        label: `不可用 · ${boundInstance ? instanceLabel(plugin, boundInstance) : plugin.unit}`,
        disabled: true,
      });
    }
    options.push(...choices.map(item => ({ value: item.id, label: instanceLabel(plugin, item) })));
    return (
      <div className="afk-settings-slot-row" key={plugin.id}>
        <div className="afk-settings-slot-heading">
          <div>
            <strong>{plugin.title}</strong>
            <small>{pluginKindLabel(plugin.kind)} · {SLOT_LABELS[slot]}</small>
          </div>
          <StatusBadge tone={unavailable ? 'bad' : health.tone}>
            {unavailable ? '绑定不可用' : health.label}
          </StatusBadge>
        </div>
        <SettingsPicker
          label={`${plugin.title}实例`}
          value={value}
          options={options}
          disabled={!scope || (!choices.length && !binding)}
          onChange={next => update(bindInstance(settings, plugin, slot, scope, next))}
        />
        {hint && <small>{hint}</small>}
      </div>
    );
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
  return (
    <section className="afk-settings-slots" aria-label={`${SLOT_LABELS[slot]}插件`}>
      <SlotControls slot={slot} scope={scope} settings={settings} update={next => setError(saveSettings(next, raw))} />
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

const FIELD_HINTS: Record<string, { placeholder?: string; hint?: string }> = {
  host: { placeholder: '如 build.example.com', hint: '填写服务器域名或 IP 地址' },
  user: { placeholder: '如 runner', hint: 'SSH 登录用户名' },
  port: { hint: '默认 22' },
  timeout: { hint: '单位为秒' },
};

function fieldPlaceholder(plugin: PluginDeclaration, field: Field): string | undefined {
  if (field.type === 'credentialRef') return field.options[0] ? `如 ${field.options[0]}` : '如 API_TOKEN';
  if (field.key === 'name') return `如 常用${plugin.unit}`;
  return FIELD_HINTS[field.key]?.placeholder;
}

function fieldHint(field: Field): string | undefined {
  if (field.type === 'credentialRef') return '仅填写本机环境变量名，不保存明文密钥';
  if (field.type === 'json') return '请输入合法 JSON 格式（对象或数组）';
  if (field.type === 'number') {
    if (FIELD_HINTS[field.key]?.hint) return FIELD_HINTS[field.key]?.hint;
    if (field.min !== undefined && field.max !== undefined) return `范围 ${field.min}–${field.max}`;
    if (field.min !== undefined) return `最小值 ${field.min}`;
    if (field.max !== undefined) return `最大值 ${field.max}`;
    return undefined;
  }
  return FIELD_HINTS[field.key]?.hint;
}

function PluginFieldRow({
  plugin,
  field,
  value,
  change,
}: {
  plugin: PluginDeclaration;
  field: Field;
  value: FieldValue | undefined;
  change: (value: FieldValue) => void;
}) {
  const datalistId = useId();
  const hint = fieldHint(field);
  const placeholder = fieldPlaceholder(plugin, field);
  if (field.type === 'boolean') {
    return (
      <div className="afk-ms-row">
        <span className="afk-ms-row-text"><strong>{field.label}</strong></span>
        <ToggleSwitch checked={value === true} ariaLabel={field.label} onChange={change} />
      </div>
    );
  }
  if (field.type === 'enum') {
    const options = field.options.map(option => ({ value: option, label: option }));
    return (
      <div className="afk-ms-row">
        <span className="afk-ms-row-text"><strong>{field.label}</strong></span>
        <SearchSelect label={field.label} align="end" value={String(value ?? '')} options={options} onChange={change} />
      </div>
    );
  }
  if (field.type === 'credentialRef') {
    return (
      <label className="afk-ms-row">
        <span className="afk-ms-row-text">
          <strong>{field.label}</strong>
          {hint && <small>{hint}</small>}
        </span>
        <input
          type="text"
          className="afk-env-input"
          list={field.options.length ? datalistId : undefined}
          value={String(value ?? '')}
          maxLength={64}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          onChange={event => change(event.target.value)}
        />
        {field.options.length > 0 && (
          <datalist id={datalistId}>
            {field.options.map(option => <option key={option} value={option} />)}
          </datalist>
        )}
      </label>
    );
  }
  if (field.type === 'number') {
    return (
      <label className="afk-ms-row">
        <span className="afk-ms-row-text">
          <strong>{field.label}</strong>
          {hint && <small>{hint}</small>}
        </span>
        <input
          type="number"
          className="afk-ms-num-input"
          min={field.min}
          max={field.max}
          value={value === '' ? '' : Number(value)}
          onChange={event => change(event.target.value === '' ? '' : event.target.valueAsNumber)}
        />
      </label>
    );
  }
  if (field.type === 'textarea' || field.type === 'json') {
    return (
      <label className="afk-ms-row">
        <span className="afk-ms-row-text">
          <strong>{field.label}</strong>
          {hint && <small>{hint}</small>}
        </span>
        <textarea
          className={field.type === 'json' ? 'afk-env-input' : undefined}
          rows={field.type === 'json' ? 4 : 3}
          value={String(value ?? '')}
          placeholder={field.type === 'json' ? '例如 [] 或 {}' : placeholder}
          spellCheck={field.type === 'json' ? false : undefined}
          onChange={event => change(event.target.value)}
        />
      </label>
    );
  }
  if (field.type === 'secret') {
    return (
      <label className="afk-ms-row">
        <span className="afk-ms-row-text">
          <strong>{field.label}</strong>
          {hint && <small>{hint}</small>}
        </span>
        <input
          type="password"
          value={String(value ?? '')}
          autoComplete="off"
          placeholder={placeholder}
          onChange={event => change(event.target.value)}
        />
      </label>
    );
  }
  return (
    <label className="afk-ms-row">
      <span className="afk-ms-row-text">
        <strong>{field.label}</strong>
        {hint && <small>{hint}</small>}
      </span>
      <input
        type="text"
        value={String(value ?? '')}
        maxLength={16384}
        placeholder={placeholder}
        onChange={event => change(event.target.value)}
      />
    </label>
  );
}

interface PluginCategoryMeta {
  icon: LucideIcon;
  tone: string;
}

const PLUGIN_CATEGORY_META: Readonly<Record<string, PluginCategoryMeta>> = {
  执行环境: { icon: Terminal, tone: 'env' },
  验证: { icon: ShieldCheck, tone: 'verify' },
  通知: { icon: Bell, tone: 'notify' },
  智能学习: { icon: Sparkles, tone: 'learning' },
  上下文: { icon: BookOpen, tone: 'context' },
  凭据: { icon: KeyRound, tone: 'credential' },
  仓库: { icon: FolderGit2, tone: 'repo' },
  策略: { icon: Lock, tone: 'policy' },
  产物: { icon: FileText, tone: 'artifact' },
  触发器: { icon: Zap, tone: 'trigger' },
  其他: { icon: Puzzle, tone: 'other' },
};

function getCategoryMeta(category: string): PluginCategoryMeta {
  return PLUGIN_CATEGORY_META[category] ?? PLUGIN_CATEGORY_META['其他'];
}

function PluginCategoryIcon({ category, size = 16 }: { category: string; size?: number }) {
  const { icon: Icon, tone } = getCategoryMeta(category);
  return (
    <span className="afk-plugin-icon" data-category={tone} aria-hidden="true">
      <Icon size={size} strokeWidth={1.9} />
    </span>
  );
}

const DEFAULT_GROUP_PREVIEW_LIMIT = 4;

function resolveCardHealth(plugin: PluginDeclaration, draft: BrowserSettings) {
  const hasLocalOverride = Object.prototype.hasOwnProperty.call(draft.plugins, plugin.id);
  const local = pluginHealth(plugin, pluginConfig(draft, plugin));
  if (local.tone === 'bad') return local;
  if (plugin.configuration === 'invalid') {
    return { tone: 'bad' as const, label: '需修复', detail: '插件配置校验未通过' };
  }
  if (hasLocalOverride) return local;
  if (plugin.enabled === true && plugin.configuration === 'valid') {
    return { tone: 'good' as const, label: '已启用', detail: '已由系统配置启用' };
  }
  return local;
}

function isPluginSwitchChecked(plugin: PluginDeclaration, draft: BrowserSettings): boolean {
  const hasLocalOverride = Object.prototype.hasOwnProperty.call(draft.plugins, plugin.id);
  if (hasLocalOverride) return pluginConfig(draft, plugin).enabled;
  return plugin.enabled === true && plugin.configuration === 'valid';
}

function healthSortRank(tone: 'good' | 'warn' | 'bad' | 'off'): number {
  if (tone === 'good') return 0;
  if (tone === 'bad') return 1;
  if (tone === 'warn') return 2;
  return 3;
}

function groupPluginsByCategory(plugins: readonly PluginDeclaration[], draft?: BrowserSettings) {
  const groups = new Map<string, PluginDeclaration[]>();
  for (const plugin of plugins) {
    const category = plugin.category || '其他';
    const list = groups.get(category);
    if (list) list.push(plugin);
    else groups.set(category, [plugin]);
  }
  const rank = (category: string) => {
    const idx = PLUGIN_CATEGORY_ORDER.indexOf(category as (typeof PLUGIN_CATEGORY_ORDER)[number]);
    return idx === -1 ? PLUGIN_CATEGORY_ORDER.length : idx;
  };
  return [...groups.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b, 'zh-CN'))
    .map(([category, items]) => {
      const sorted = draft
        ? [...items].sort((a, b) => {
            const ra = healthSortRank(resolveCardHealth(a, draft).tone);
            const rb = healthSortRank(resolveCardHealth(b, draft).tone);
            return ra - rb;
          })
        : items;
      return { category, items: sorted };
    });
}

export function PluginCatalog({
  draft,
  update,
  selected,
  select,
}: {
  draft: BrowserSettings;
  update?: (settings: BrowserSettings) => void;
  selected?: PluginDeclaration;
  select: (plugin: PluginDeclaration) => void;
}) {
  const [search, setSearch] = useState('');
  const [activeCategory, setActiveCategory] = useState<string>('全部');
  const [catalog, setCatalog] = useState<readonly PluginDeclaration[]>(PLUGINS);
  const opener = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!selected) opener.current?.focus();
  }, [selected]);
  useEffect(() => {
    const controller = new AbortController();
    fetchPlugins(controller.signal)
      .then(entries => {
        if (!controller.signal.aborted && entries.length > 0) {
          setCatalog(mergePluginDeclarations(entries, PLUGINS));
        }
      })
      .catch(() => {
        // Silently fall back to static PLUGINS when offline or unauthenticated.
      });
    return () => controller.abort();
  }, []);

  const capabilityPlugins = catalog.filter(item => item.kind === 'capability');
  const orderedCategories = groupPluginsByCategory(capabilityPlugins).map(group => ({
    name: group.category,
    count: group.items.length,
  }));

  const normalized = search.trim().toLowerCase();
  const isFilteredView = activeCategory !== '全部' || normalized.length > 0;
  const matches = capabilityPlugins.filter(item => {
    if (activeCategory !== '全部' && (item.category || '其他') !== activeCategory) return false;
    if (!normalized) return true;
    return `${item.title} ${item.id} ${item.description ?? ''} ${item.category} ${pluginKindLabel(item.kind)}`
      .toLowerCase()
      .includes(normalized);
  });
  const groups = groupPluginsByCategory(matches, draft);

  return (
    <div className="afk-plugin-catalog-wrap" hidden={!!selected}>
      <div className="afk-plugin-toolbar">
        <SettingsSearch label="搜索插件" placeholder="搜索插件名称、功能或类型" value={search} onChange={setSearch} />
        <div className="afk-plugin-filter-scroll" role="tablist" aria-label="按类型筛选插件">
          <button
            type="button"
            role="tab"
            className="afk-plugin-filter-tab"
            aria-selected={activeCategory === '全部'}
            onClick={() => setActiveCategory('全部')}
          >
            全部
          </button>
          {orderedCategories.map(({ name }) => (
            <button
              key={name}
              type="button"
              role="tab"
              className="afk-plugin-filter-tab"
              aria-selected={activeCategory === name}
              onClick={() => setActiveCategory(name)}
            >
              {name}
            </button>
          ))}
        </div>
      </div>

      <section className="afk-plugin-groups" aria-label="内置插件">
        {groups.map(group => {
          const { icon: GroupIcon, tone: groupTone } = getCategoryMeta(group.category);
          const hasOverflow = !isFilteredView && group.items.length > DEFAULT_GROUP_PREVIEW_LIMIT;
          const visibleItems = hasOverflow ? group.items.slice(0, DEFAULT_GROUP_PREVIEW_LIMIT) : group.items;
          return (
            <div className="afk-plugin-group" key={group.category} data-category={groupTone}>
              <div className="afk-plugin-group-head">
                <span className="afk-plugin-group-title">
                  <GroupIcon size={14} strokeWidth={2} aria-hidden="true" />
                  <span>{group.category}</span>
                </span>
                {hasOverflow ? (
                  <button
                    type="button"
                    className="afk-plugin-group-more"
                    onClick={() => setActiveCategory(group.category)}
                  >
                    <span>查看全部 {group.items.length} 个</span>
                    <ChevronRight size={13} aria-hidden="true" />
                  </button>
                ) : (
                  isFilteredView && <span className="afk-plugin-group-count">{group.items.length}</span>
                )}
              </div>
              <ul className="afk-plugin-grid" aria-label={group.category}>
                {visibleItems.map(item => {
                  const record = pluginConfig(draft, item);
                  const compatible = record.version === item.uiVersion;
                  const health = resolveCardHealth(item, draft);
                  const checked = isPluginSwitchChecked(item, draft);
                  const showIssueBadge = health.tone === 'bad';
                  return (
                    <li key={item.id}>
                      <div className="afk-plugin-card" data-tone={health.tone}>
                        <button
                          type="button"
                          className="afk-plugin-card-main"
                          onClick={event => {
                            opener.current = event.currentTarget;
                            select(item);
                          }}
                        >
                          <PluginCategoryIcon category={item.category} />
                          <span className="afk-plugin-card-body">
                            <span className="afk-plugin-card-head">
                              <strong>{item.title}</strong>
                              {showIssueBadge && <StatusBadge tone={health.tone}>{health.label}</StatusBadge>}
                            </span>
                            {item.description && <small className="afk-plugin-card-desc">{item.description}</small>}
                          </span>
                        </button>
                        <div className="afk-plugin-card-switch">
                          <ToggleSwitch
                            checked={checked}
                            disabled={!compatible || !update}
                            ariaLabel={`启用 ${item.title}`}
                            onChange={enabled => {
                              if (!update) return;
                              update({
                                ...draft,
                                plugins: {
                                  ...draft.plugins,
                                  [item.id]: { ...record, enabled },
                                },
                              });
                              void savePluginConfig(item.id, { enabled }).catch(() => {
                                // Keep local draft responsive when offline.
                              });
                            }}
                          />
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </section>
      {!matches.length && (
        <div className="afk-plugin-empty" role="status">
          <p>没有匹配的插件。</p>
        </div>
      )}
    </div>
  );
}

export function PluginDetails({
  plugin,
  back,
  draft,
  update,
  editor,
  setEditor,
  hideActions = false,
  externalError,
}: {
  plugin: PluginDeclaration;
  back: () => void;
  draft: BrowserSettings;
  update: (settings: BrowserSettings) => void;
  editor: PluginInstance | null;
  setEditor: (editor: PluginInstance | null) => void;
  hideActions?: boolean;
  externalError?: string;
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
  const health = resolveCardHealth(plugin, draft);
  const unitLabel = plugin.unit === '配置' ? '参数' : plugin.unit;
  const isNewInstance = !!editor && !record.instances.some(item => item.id === editor.id);
  const editorHeading = isNewInstance ? `新增${unitLabel}` : `编辑${unitLabel}`;

  function openEditor(instance: PluginInstance) {
    setError(undefined);
    setEditor(instance);
  }
  function closeEditor() {
    setError(undefined);
    setEditor(null);
  }
  function serializeConfigPayload(values: PluginInstance['values']): Record<string, unknown> {
    const config: Record<string, unknown> = {};
    for (const field of plugin.fields) {
      const val = values[field.key];
      if (val === '' || val === undefined) continue;
      if (field.type === 'json' && typeof val === 'string') {
        try {
          config[field.key] = JSON.parse(val);
        } catch {
          config[field.key] = val;
        }
      } else {
        config[field.key] = val;
      }
    }
    return config;
  }

  function finish() {
    if (!editor) return;
    const problem = validateFields(plugin, editor.values);
    if (problem) {
      setError(problem);
      return;
    }
    update(updateInstance(draft, plugin, editor));
    void savePluginConfig(plugin.id, { config: serializeConfigPayload(editor.values) }).catch(() => {
      // Keep local draft when backend API is unavailable.
    });
    setEditor(null);
  }

  return (
    <section className="afk-settings-stack" aria-label={plugin.title}>
      <div className="afk-settings-page-head afk-settings-subhead">
        <button
          type="button"
          className="afk-settings-head-back"
          ref={backButton}
          onClick={back}
        >
          <ArrowLeft size={15} aria-hidden="true" />
          <span>插件管理</span>
        </button>
        <span className="afk-settings-subhead-sep" aria-hidden="true">/</span>
        <span className="afk-settings-subhead-title">{plugin.title}</span>
      </div>
      <div className="afk-ms-card afk-plugin-detail-card">
        <div className="afk-ms-row">
          <div className="afk-plugin-detail-head">
            <PluginCategoryIcon category={plugin.category} size={18} />
            <span className="afk-ms-row-text">
              <strong>启用插件</strong>
              <small>
                {plugin.category} · <code className="afk-plugin-detail-id">{plugin.id}</code>
                {pluginScopeLabels(plugin).length ? ` · ${pluginScopeLabels(plugin).join(' · ')}` : ''} · {health.detail}
              </small>
            </span>
          </div>
          <div className="afk-ms-row-trailing">
            {health.tone === 'bad' && <StatusBadge tone={health.tone}>{health.label}</StatusBadge>}
            <ToggleSwitch
              checked={isPluginSwitchChecked(plugin, draft)}
              disabled={!compatible || editing}
              ariaLabel="启用插件"
              onChange={enabled => {
                update({ ...draft, plugins: { ...draft.plugins, [plugin.id]: { ...record, enabled } } });
                void savePluginConfig(plugin.id, { enabled }).catch(() => {
                  // Keep local draft responsive when offline.
                });
              }}
            />
          </div>
        </div>
      </div>
      {refs.length > 0 && (
        <details className="afk-settings-plugin-bindings">
          <summary>{refs.length} 处绑定</summary>
          <ul>
            {refs.map(binding => (
              <li key={JSON.stringify([binding.slot, binding.scope])}>
                {SLOT_LABELS[binding.slot]} · {binding.slot === 'personal' ? '当前个人配置' : binding.scope}
              </li>
            ))}
          </ul>
        </details>
      )}
      {compatible && (plugin.fields.length === 0 && !plugin.formSchema ? (
        <div className="afk-ms-section">
          <div className="afk-ms-card">
            <div className="afk-ms-row">
              <span className="afk-ms-row-text">
                <small>该插件无需额外参数配置，可直接通过上方开关启用或停用。</small>
              </span>
            </div>
          </div>
        </div>
      ) : (
        <div className="afk-ms-section">
          <div className="afk-ms-section-head">
            <p className="afk-ms-section-label">{plugin.view === 'collection' ? `${plugin.unit}列表` : `${plugin.unit}项`}</p>
            {(plugin.view === 'collection' || !record.instances.length) && (
              <button
                type="button"
                className="afk-agents-text-action afk-settings-inline"
                onClick={() => openEditor({
                  id: plugin.view === 'settings' ? 'settings' : crypto.getRandomValues(new Uint32Array(4)).join('-'),
                  values: initialFields(plugin),
                })}
              >
                <Plus size={14} />
                {plugin.view === 'collection' ? `新增${unitLabel}` : `编辑${unitLabel}`}
              </button>
            )}
          </div>
          {record.instances.length > 0 ? (
            <div className="afk-ms-card">
              {record.instances.map(instance => {
                const count = instanceReferences(draft, plugin.id, instance.id).length;
                const detail = instanceDetail(instance);
                return (
                  <div className="afk-ms-row" key={instance.id}>
                    <span className="afk-ms-row-text">
                      <strong>{instanceLabel(plugin, instance)}</strong>
                      <small>{detail ? `${detail} · ` : ''}{count} 处绑定</small>
                    </span>
                    <div className="afk-settings-actions">
                      <button type="button" className="afk-agents-text-action" onClick={() => openEditor(instance)}>编辑</button>
                      <button
                        type="button"
                        className="afk-agents-text-action afk-connector-delete"
                        onClick={() => update(deleteInstance(draft, plugin, instance.id))}
                        disabled={count > 0}
                        title={count ? '请先解除全部绑定' : undefined}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="afk-ms-card">
              <div className="afk-ms-row">
                <span className="afk-ms-row-text">
                  <small>暂无{plugin.unit}，点击右上角「{plugin.view === 'collection' ? `新增${unitLabel}` : `编辑${unitLabel}`}」开始添加。</small>
                </span>
              </div>
            </div>
          )}
        </div>
      ))}
      {compatible && editor && (
        <div
          className="afk-mcp-modal-backdrop"
          role="presentation"
          onMouseDown={event => {
            if (event.target === event.currentTarget) closeEditor();
          }}
        >
          <div
            className="afk-mcp-modal afk-plugin-editor-modal"
            role="dialog"
            aria-modal="true"
            aria-label={editorHeading}
          >
            <div className="afk-mcp-modal-head">
              <div className="afk-mcp-modal-title-wrap">
                <PluginCategoryIcon category={plugin.category} size={16} />
                <h4 ref={editorTitle} tabIndex={-1}>{editorHeading}</h4>
              </div>
              <button
                type="button"
                className="afk-icon afk-plugin-modal-close"
                aria-label="关闭弹窗"
                onClick={closeEditor}
              >
                <X size={16} />
              </button>
            </div>
            <div className="afk-mcp-modal-body">
              {plugin.formSchema ? (
                <div className="afk-ms-card">
                  <SchemaForm
                    form={plugin.formSchema}
                    initialValues={editor.values}
                    onChange={nextValues => {
                      setError(undefined);
                      setEditor({ ...editor, values: nextValues });
                    }}
                    onSubmit={values => {
                      const nextInstance: PluginInstance = { ...editor, values };
                      const problem = validateFields(plugin, nextInstance.values);
                      if (problem) {
                        setError(problem);
                        return;
                      }
                      update(updateInstance(draft, plugin, nextInstance));
                      void savePluginConfig(plugin.id, { config: serializeConfigPayload(nextInstance.values) }).catch(() => {
                        // Keep local draft when backend API is unavailable.
                      });
                      setEditor(null);
                    }}
                  />
                </div>
              ) : (
                <div className="afk-ms-card">
                  {plugin.fields.map(field => (
                    <PluginFieldRow
                      key={field.key}
                      plugin={plugin}
                      field={field}
                      value={editor.values[field.key]}
                      change={value => {
                        setError(undefined);
                        setEditor({ ...editor, values: { ...editor.values, [field.key]: value } });
                      }}
                    />
                  ))}
                </div>
              )}
              {shownError && <p role="alert">{shownError}</p>}
            </div>
            {(!hideActions || !plugin.formSchema) && (
              <div className="afk-plugin-modal-foot">
                <button type="button" onClick={closeEditor}>取消</button>
                {!plugin.formSchema && (
                  <button type="button" className="afk-settings-save" onClick={finish}>完成</button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
