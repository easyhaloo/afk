import { fetchAppSettings, preferenceKey, saveAppSecret, saveAppSetting } from './api.js';
import { useSyncExternalStore } from 'react';
import type { Conversation } from '../chatTypes.js';
import { PLUGINS, validateFields } from './pluginDeclarations.js';
import type { FieldValues, PluginDeclaration, Slot } from './pluginDeclarations.js';

export type Agent = Conversation['agent'];
export type Theme = 'system' | 'light' | 'dark';
export interface PluginInstance { id: string; values: FieldValues }
interface PluginConfig { version: number; enabled: boolean; instances: PluginInstance[] }
export interface PluginBinding { slot: Slot; scope: string; pluginId: string; instanceId: string; version: number }
export interface AgentConfig {
  model: string;
  baseUrl: string;
  apiKey: string;
  command: string;
  args: string;
  enabled: boolean;
}
export interface BrowserSettings {
  version: 1;
  displayName: string;
  planner: Agent;
  executor: Agent;
  reviewBeforeRun: boolean;
  events: string[];
  agentConfigs?: Record<string, AgentConfig | undefined>;
  plugins: Record<string, PluginConfig | undefined>;
  bindings: PluginBinding[];
}

export const DEFAULT_SETTINGS: BrowserSettings = {
  version: 1, displayName: '', planner: 'claude', executor: 'claude', reviewBeforeRun: true,
  events: [], agentConfigs: {}, plugins: {}, bindings: [],
};
export const SETTINGS_KEY = 'afk.web.browser-settings.v1';
const CHANGED = 'afk:web-settings-changed';
// API keys stay in page memory on the client and are persisted encrypted in afk.sqlite on the server.
const runtimeApiKeys = new Map<string, string>();
let storedSecretKeys = new Set<string>();
let hydratedFromServer = false;

export function getStoredSecretKeys(): ReadonlySet<string> {
  return storedSecretKeys;
}

export async function hydrateSettingsFromServer(): Promise<void> {
  if (hydratedFromServer || typeof window === 'undefined') return;
  hydratedFromServer = true;
  try {
    const payload = await fetchAppSettings();
    storedSecretKeys = new Set(payload.secretKeys ?? []);
    const remote = payload.settings?.browser_settings;
    if (remote && typeof remote === 'object') {
      const serialized = JSON.stringify(stripAgentApiKeys(remote as BrowserSettings));
      try { window.localStorage.setItem(preferenceKey(SETTINGS_KEY), serialized); } catch { /* Ignore storage quota errors. */ }
      window.dispatchEvent(new Event(CHANGED));
      return;
    }
    // One-time automatic migration from localStorage into afk.sqlite.
    const localRaw = (() => {
      try { return window.localStorage.getItem(preferenceKey(SETTINGS_KEY)); } catch { return null; }
    })();
    if (localRaw) {
      await saveAppSetting('browser_settings', stripAgentApiKeys(parseSettings(localRaw)));
    }
  } catch {
    hydratedFromServer = false;
  }
}

export function getRuntimeApiKey(agentId: string): string {
  return runtimeApiKeys.get(agentId) ?? '';
}

export function stripAgentApiKeys(settings: BrowserSettings): BrowserSettings {
  if (!settings.agentConfigs) return settings;
  return {
    ...settings,
    agentConfigs: Object.fromEntries(
      Object.entries(settings.agentConfigs).map(([id, cfg]) => [id, cfg ? { ...cfg, apiKey: '' } : cfg]),
    ),
  };
}

function subscribe(notify: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === preferenceKey(SETTINGS_KEY) || event.key === null) notify();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(CHANGED, notify);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(CHANGED, notify);
  };
}

export function useSettingsRaw() {
  return useSyncExternalStore(subscribe, () => {
    try { return window.localStorage.getItem(preferenceKey(SETTINGS_KEY)); } catch { return null; }
  }, () => null);
}

export function parseSettings(raw: string | null): BrowserSettings {
  if (!raw) return DEFAULT_SETTINGS;
  try {
    const data = JSON.parse(raw) as Partial<BrowserSettings>;
    if (data?.version !== 1) return DEFAULT_SETTINGS;
    return {
      ...DEFAULT_SETTINGS,
      displayName: typeof data.displayName === 'string' ? data.displayName : '',
      planner: data.planner === 'codex' ? 'codex' : 'claude',
      executor: data.executor === 'codex' ? 'codex' : 'claude',
      reviewBeforeRun: data.reviewBeforeRun !== false,
      events: Array.isArray(data.events) ? data.events.filter(event => typeof event === 'string') : [],
      agentConfigs: data.agentConfigs && Object.getPrototypeOf(data.agentConfigs) === Object.prototype
        ? Object.fromEntries(Object.entries(data.agentConfigs).flatMap(([id, value]) => {
            if (!value || typeof value !== 'object') return [];
            return [[id, {
              model: typeof value.model === 'string' ? value.model.slice(0, 120) : '',
              baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl.slice(0, 300) : '',
              apiKey: runtimeApiKeys.get(id) ?? '',
              command: typeof value.command === 'string' ? value.command.slice(0, 200) : '',
              args: typeof value.args === 'string' ? value.args.slice(0, 400) : '',
              enabled: value.enabled !== false,
            }]];
          }))
        : {},
      plugins: data.plugins && Object.getPrototypeOf(data.plugins) === Object.prototype ? data.plugins : {},
      bindings: Array.isArray(data.bindings) ? data.bindings.filter(binding => binding && typeof binding.scope === 'string') : [],
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: BrowserSettings, base: string | null): string | undefined {
  try {
    const storage = window.localStorage;
    if (storage.getItem(preferenceKey(SETTINGS_KEY)) !== base) return '浏览器配置已更新，请先载入新版本。';
    for (const plugin of PLUGINS) {
      const record = pluginConfig(settings, plugin);
      if (record.version !== plugin.uiVersion) continue;
      for (const instance of record.instances) {
        const error = validateFields(plugin, instance.values);
        if (error) return `${plugin.title}：${error}`;
      }
    }
    if (settings.agentConfigs) {
      for (const [id, cfg] of Object.entries(settings.agentConfigs)) {
        const key = cfg?.apiKey?.trim() ?? '';
        if (key) {
          const bounded = key.slice(0, 256);
          runtimeApiKeys.set(id, bounded);
          void saveAppSecret(`agent.${id}.apiKey`, bounded).then(res => {
            storedSecretKeys = new Set(res.secretKeys);
          }).catch(() => { /* Keep in-memory key if server call fails. */ });
        } else {
          runtimeApiKeys.delete(id);
        }
      }
    }
    const stripped = stripAgentApiKeys(settings);
    storage.setItem(preferenceKey(SETTINGS_KEY), JSON.stringify(stripped));
    window.dispatchEvent(new Event(CHANGED));
    void saveAppSetting('browser_settings', stripped).catch(() => { /* Local cache remains updated. */ });
  } catch {
    return '浏览器存储不可用。更改尚未保存。';
  }
}

export function pluginConfig(settings: BrowserSettings, plugin: PluginDeclaration): PluginConfig {
  const record = settings.plugins[plugin.id];
  if (record && Array.isArray(record.instances)) {
    return { version: record.version, enabled: record.enabled === true, instances: record.instances.filter(instance =>
      typeof instance?.id === 'string' && instance.values && typeof instance.values === 'object') };
  }
  return { version: record?.version ?? plugin.uiVersion, enabled: plugin.kind === 'provider', instances: [] };
}

export function updateInstance(settings: BrowserSettings, plugin: PluginDeclaration, instance: PluginInstance): BrowserSettings {
  const record = pluginConfig(settings, plugin);
  if (record.version !== plugin.uiVersion || validateFields(plugin, instance.values)) return settings;
  const values = Object.fromEntries(plugin.fields.map(field => [field.key, instance.values[field.key]]));
  const saved = { id: plugin.view === 'settings' ? 'settings' : instance.id, values };
  const exists = record.instances.some(item => item.id === saved.id);
  const instances = plugin.view === 'settings' ? [saved] : exists
    ? record.instances.map(item => item.id === saved.id ? saved : item) : [...record.instances, saved];
  return { ...settings, plugins: { ...settings.plugins, [plugin.id]: { ...record, instances } } };
}

export function instanceReferences(settings: BrowserSettings, pluginId: string, instanceId: string) {
  return settings.bindings.filter(binding => binding.pluginId === pluginId && binding.instanceId === instanceId);
}

export function deleteInstance(settings: BrowserSettings, plugin: PluginDeclaration, instanceId: string): BrowserSettings {
  const record = pluginConfig(settings, plugin);
  if (record.version !== plugin.uiVersion || instanceReferences(settings, plugin.id, instanceId).length) return settings;
  const instances = record.instances.filter(instance => instance.id !== instanceId);
  return { ...settings, plugins: { ...settings.plugins, [plugin.id]: { ...record, instances } } };
}

export function bindingFor(settings: BrowserSettings, pluginId: string, slot: Slot, scope: string) {
  return settings.bindings.find(binding => binding.pluginId === pluginId && binding.slot === slot && binding.scope === scope);
}

export function availableInstances(record: PluginConfig, plugin: PluginDeclaration) {
  if (!record.enabled || record.version !== plugin.uiVersion) return [];
  return record.instances.filter(instance => !validateFields(plugin, instance.values));
}

export function bindInstance(settings: BrowserSettings, plugin: PluginDeclaration, slot: Slot, scope: string, id: string): BrowserSettings {
  if (!scope || !plugin.slots.includes(slot)) return settings;
  const record = pluginConfig(settings, plugin);
  if (id && !availableInstances(record, plugin).some(instance => instance.id === id)) return settings;
  const bindings = settings.bindings.filter(binding => binding.pluginId !== plugin.id || binding.slot !== slot || binding.scope !== scope);
  if (id) bindings.push({ slot, scope, pluginId: plugin.id, instanceId: id, version: record.version });
  return { ...settings, bindings };
}
