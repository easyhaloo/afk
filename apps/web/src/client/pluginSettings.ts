import { preferenceKey } from './api.js';
import { useSyncExternalStore } from 'react';
import type { Conversation } from '../planning.js';
import { PLUGINS, validateFields } from './pluginDeclarations.js';
import type { FieldValues, PluginDeclaration, Slot } from './pluginDeclarations.js';

export type Agent = Conversation['agent'];
export type Theme = 'system' | 'light' | 'dark';
export interface PluginInstance { id: string; values: FieldValues }
interface PluginConfig { version: number; enabled: boolean; instances: PluginInstance[] }
export interface PluginBinding { slot: Slot; scope: string; pluginId: string; instanceId: string; version: number }
export interface BrowserSettings {
  version: 1;
  displayName: string;
  planner: Agent;
  executor: Agent;
  reviewBeforeRun: boolean;
  events: string[];
  plugins: Record<string, PluginConfig | undefined>;
  bindings: PluginBinding[];
}

export const DEFAULT_SETTINGS: BrowserSettings = {
  version: 1, displayName: '', planner: 'claude', executor: 'claude', reviewBeforeRun: true,
  events: [], plugins: {}, bindings: [],
};
export const SETTINGS_KEY = 'afk.web.browser-settings.v1';
const CHANGED = 'afk:web-settings-changed';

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
    storage.setItem(preferenceKey(SETTINGS_KEY), JSON.stringify(settings));
    window.dispatchEvent(new Event(CHANGED));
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
  return { version: record?.version ?? plugin.uiVersion, enabled: false, instances: [] };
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
