import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Snapshot } from '../model.js';
import { connectorDisplayTitle, connectorIconKind, connectorProviderLabel, filterConnectors, filterPlugins, formatConnectorSyncTime, PluginDetails, PluginSlot, Settings, useDefaultPlannerAgent } from './Settings.js';
import { initialFields, PLUGIN_KIND_LABELS, PLUGINS, pluginKindLabel, pluginScopeLabels, validateFields } from './pluginDeclarations.js';
import * as settingsStore from './pluginSettings.js';
import {
  availableInstances, bindingFor, bindInstance, DEFAULT_SETTINGS, deleteInstance, parseSettings, pluginConfig,
  saveSettings, SETTINGS_KEY, updateInstance,
} from './pluginSettings.js';

const snapshot: Snapshot = { projects: [], tasks: [], runs: [], updatedAt: '', connectors: [{ id: 'github-acme', provider: 'github', providerPluginId: 'tracker.github', providerHost: 'github.com', providerRef: 'acme', label: 'Acme GitHub', namespace: 'github:acme', host: 'github.com', status: 'ready', lastSyncAt: '刚刚', projectCount: 3, taskCount: 12, sources: [{ provider: 'github', providerPluginId: 'tracker.github', host: 'github.com', projectCount: 3, taskCount: 12 }] }], providers: [{ id: 'tracker.github', label: 'GitHub', capabilities: ['issues', 'pulls'], configured: true }] };
const ssh = PLUGINS.find(plugin => plugin.id === 'host.ssh')!;
const policy = PLUGINS.find(plugin => plugin.id === 'policy.secret-scan')!;
const host = { id: 'build', values: { ...initialFields(ssh), name: '构建机', host: 'build.example', credential: 'SSH_BUILD', user: 'runner' } };

function localStorageMock() {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: vi.fn((key: string, value: string) => values.set(key, value)) };
  const dispatchEvent = vi.fn();
  vi.stubGlobal('window', { localStorage: storage, dispatchEvent });
  return { storage, dispatchEvent };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('browser settings', () => {
  it('uses Claude for an empty or invalid default and reads saved Codex', () => {
    function NewConversation() { return <span>{useDefaultPlannerAgent(snapshot)}</span>; }
    expect(renderToStaticMarkup(<NewConversation />)).toBe('<span>claude</span>');
    expect(parseSettings('invalid JSON').planner).toBe('claude');
    expect(parseSettings('{"version":1,"planner":"unknown"}').planner).toBe('claude');
    expect(parseSettings('{"version":1,"planner":"codex"}').planner).toBe('codex');
  });

  it('exposes plugin kinds and supported scopes for the renderer', () => {
    expect(pluginKindLabel('provider')).toBe(PLUGIN_KIND_LABELS.provider);
    expect(pluginScopeLabels(ssh)).toEqual(['任务', '工作流步骤']);
  });

  it('filters connector instances across labels, providers and namespaces', () => {
    expect(filterConnectors(snapshot.connectors, 'acme')).toHaveLength(1);
    expect(filterConnectors(snapshot.connectors, 'linear')).toHaveLength(0);
    expect(filterConnectors(snapshot.connectors, '')).toHaveLength(1);
  });

  it('derives connector icons, deduplicated titles and compact sync times', () => {
    expect(connectorIconKind({ provider: 'gitlab', providerPluginId: 'tracker.gitlab', host: 'w.src.corp.qihoo.net' })).toBe('gitlab');
    expect(connectorIconKind({ provider: 'github', providerPluginId: 'tracker.github', host: 'github.com' })).toBe('github');
    expect(connectorIconKind({ provider: 'linear', providerPluginId: 'tracker.linear' })).toBe('other');
    expect(connectorProviderLabel('github', 'tracker.github')).toBe('GitHub');
    expect(connectorProviderLabel('gitlab', 'tracker.gitlab')).toBe('GitLab');
    expect(connectorProviderLabel('geelib')).toBe('geelib');
    expect(connectorDisplayTitle({ label: 'gitlab · w.src.corp.qihoo.net', provider: 'gitlab', host: 'w.src.corp.qihoo.net' })).toBe('w.src.corp.qihoo.net');
    expect(connectorDisplayTitle({ label: 'Acme GitHub', provider: 'github', host: 'github.com' })).toBe('Acme GitHub');
    expect(formatConnectorSyncTime('')).toBe('暂无同步');
    expect(formatConnectorSyncTime('刚刚')).toBe('刚刚');
    expect(formatConnectorSyncTime('2026-12-11T03:14:27.648Z')).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it('renders the stable dialog title without browser-only boilerplate notices', () => {
    const html = renderToStaticMarkup(<Settings snapshot={snapshot} theme="system" onTheme={vi.fn()} close={vi.fn()} />);
    expect(html).toContain('id="afk-settings-title"');
    expect(html).not.toContain('配置仅保存在当前浏览器');
    expect(html).not.toContain('插件连接、测试和通知投递均未接入');
    expect(html).toContain('Agent 配置');
    expect(html).toContain('插件管理');
    expect(html).toContain('class="afk-settings-mobile-nav"');
    expect(html).toContain('aria-label="设置分类"');
    expect(renderToStaticMarkup(<PluginSlot slot="task" scope="github:acme/web#7" />)).toBe('');
  });

  it('uses the shared search and a single list of plugin buttons without a preselected configuration', () => {
    const html = renderToStaticMarkup(<Settings snapshot={snapshot} theme="dark" onTheme={vi.fn()} close={vi.fn()} />);
    expect(html).toMatch(/<div class="afk-search"><svg[^>]*aria-hidden="true".*?<\/svg><input[^>]*aria-label="搜索插件"/);
    expect(html).toContain('role="group" aria-label="插件类型筛选"');
    const list = html.match(/<ul[^>]*aria-label="内置插件">(.*?)<\/ul>/)?.[1];
    expect(list?.match(/<li><button type="button">/g)).toHaveLength(PLUGINS.length);
    expect(list).toContain(ssh.title);
    expect(html).not.toContain('启用插件');
  });

  it('combines plugin name, ID, category and type searches with the active filter', () => {
    expect(filterPlugins('  HoSt.SsH ', 'all')).toEqual([ssh]);
    expect(filterPlugins('主机', 'capability')).toEqual([ssh]);
    expect(filterPlugins('执行环境', 'provider')).toEqual([]);
    expect(filterPlugins('执行环境', 'all')).toEqual([ssh]);
    expect(filterPlugins('provider', 'all')).toEqual(PLUGINS.filter(item => item.kind === 'provider'));
    expect(filterPlugins(' ', 'all')).toEqual(PLUGINS);
  });

  it('shows the selected configuration and guards navigation while editing an instance', () => {
    const props = { plugin: ssh, draft: updateInstance(DEFAULT_SETTINGS, ssh, host), back: vi.fn(), update: vi.fn(), setEditor: vi.fn() };
    const detail = renderToStaticMarkup(<PluginDetails {...props} editor={null} />);
    expect(detail).toContain('返回插件列表');
    expect(detail).toContain('启用插件');
    expect(detail).toContain('构建机');
    expect(detail).toContain('新增主机');
    expect(detail).not.toContain('搜索插件');
    const editor = renderToStaticMarkup(<PluginDetails {...props} editor={host} />);
    expect(editor).toMatch(/<button[^>]*disabled[^>]*>.*?返回插件列表/);
    expect(editor).toContain('主机地址');
    expect(editor).toContain('取消编辑');
    expect(editor).toContain('完成');
    const hostedEditor = renderToStaticMarkup(<PluginDetails {...props} editor={host} hideActions externalError="主机地址无效" />);
    expect(hostedEditor).not.toContain('取消编辑');
    expect(hostedEditor).not.toContain('>完成<');
    expect(hostedEditor).toContain('主机地址无效');
  });

  it('renders a disabled picker when an enabled plugin has no bindable instances', () => {
    const record = { version: 1, enabled: true, instances: [] };
    vi.spyOn(settingsStore, 'useSettingsRaw').mockReturnValue(JSON.stringify({
      ...DEFAULT_SETTINGS, plugins: { [ssh.id]: record },
    }));
    const html = renderToStaticMarkup(<PluginSlot slot="task" scope="github:acme/web#7" />);
    expect(html).toMatch(/<button[^>]*class="afk-picker-trigger"[^>]*>/);
    expect(html.match(/<button[^>]*>/)?.[0]).toMatch(/\bdisabled(?:="")?/);
    expect(html).toContain('待配置');
    expect(html).not.toMatch(/<select\b/);
  });

  it('keeps the picker enabled to allow clearing an unavailable binding', () => {
    const record = { version: 1, enabled: false, instances: [host] };
    const scope = 'github:acme/web#7';
    vi.spyOn(settingsStore, 'useSettingsRaw').mockReturnValue(JSON.stringify({
      ...DEFAULT_SETTINGS, plugins: { [ssh.id]: record },
      bindings: [{ slot: 'task', scope, pluginId: ssh.id, instanceId: host.id, version: 1 }],
    }));
    const html = renderToStaticMarkup(<PluginSlot slot="task" scope={scope} />);
    expect(html).toContain('SSH 主机实例：不可用 · 构建机');
    expect(html.match(/<button[^>]*>/)?.[0]).not.toMatch(/\bdisabled(?:="")?/);
    expect(html).toContain('可解除或重新选择');
  });

  it('rejects credentials other than configured references before writing storage', () => {
    const { storage } = localStorageMock();
    const enteredSecret = { ...host, values: { ...host.values, credential: 'https://example.invalid/secret' } };
    expect(validateFields(ssh, enteredSecret.values)).toContain('凭据引用');
    expect(updateInstance(DEFAULT_SETTINGS, ssh, enteredSecret)).toBe(DEFAULT_SETTINGS);
    const invalid = { ...DEFAULT_SETTINGS, plugins: { [ssh.id]: { version: 1, enabled: true, instances: [enteredSecret] } } };
    expect(saveSettings(invalid, null)).toContain('凭据引用');
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(validateFields(ssh, { ...host.values, port: 65536 })).toContain('端口');
    expect(validateFields(ssh, host.values)).toBeUndefined();
  });

  it('preserves a binding through rename and disable until it is explicitly removed', () => {
    const withHost = updateInstance(DEFAULT_SETTINGS, ssh, host);
    const record = { ...pluginConfig(withHost, ssh), enabled: true };
    const enabled = { ...withHost, plugins: { [ssh.id]: record } };
    const scope = 'github:acme/web#7';
    const bound = bindInstance(enabled, ssh, 'task', scope, host.id);
    const renamed = updateInstance(bound, ssh, { ...host, values: { ...host.values, name: '构建机 B' } });
    expect(bindingFor(renamed, ssh.id, 'task', scope)).toEqual({ slot: 'task', scope, pluginId: ssh.id, instanceId: host.id, version: 1 });
    expect(bindingFor(renamed, ssh.id, 'step', scope)).toBeUndefined();
    const disabled = { ...renamed, plugins: { [ssh.id]: { ...pluginConfig(renamed, ssh), enabled: false } } };
    expect(availableInstances(pluginConfig(disabled, ssh), ssh)).toEqual([]);
    expect(bindInstance(disabled, ssh, 'task', 'another-task', host.id)).toBe(disabled);
    expect(deleteInstance(disabled, ssh, host.id)).toBe(disabled);
    const unbound = bindInstance(disabled, ssh, 'task', scope, '');
    expect(pluginConfig(deleteInstance(unbound, ssh, host.id), ssh).instances).toEqual([]);
  });

  it('keeps a single stable instance for settings views and preserves incompatible versions', () => {
    const draft = updateInstance(DEFAULT_SETTINGS, policy, { id: 'ignore', values: initialFields(policy) });
    const updated = updateInstance(draft, policy, { id: 'ignored-again', values: { block: false } });
    expect(pluginConfig(updated, policy).instances).toEqual([{ id: 'settings', values: { block: false } }]);
    const future = { ...updated, plugins: { [policy.id]: { version: 2, enabled: true, instances: [] } } };
    expect(availableInstances(pluginConfig(future, policy), policy)).toEqual([]);
    expect(updateInstance(future, policy, { id: 'settings', values: { block: true } })).toBe(future);
  });

  it('rejects a stale save and dispatches changes only after writing successfully', () => {
    const { storage, dispatchEvent } = localStorageMock();
    expect(saveSettings({ ...DEFAULT_SETTINGS, planner: 'codex' }, null)).toBeUndefined();
    expect(parseSettings(storage.getItem(SETTINGS_KEY)).planner).toBe('codex');
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
    expect(saveSettings(DEFAULT_SETTINGS, null)).toContain('已更新');
    expect(storage.setItem).toHaveBeenCalledTimes(1);
  });

  it('parses per-agent configuration overrides without restoring apiKey from storage', () => {
    const parsed = parseSettings(JSON.stringify({
      version: 1,
      planner: 'codex',
      executor: 'claude',
      agentConfigs: {
        codex: { model: 'gpt-5-codex', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', command: '/usr/local/bin/codex', args: '--effort low', enabled: true },
        cursor: { model: '', baseUrl: '', apiKey: '', command: '', args: '', enabled: false },
        invalid: 'ignored',
      },
    }));
    expect(parsed.agentConfigs?.codex).toEqual({
      model: 'gpt-5-codex',
      baseUrl: 'https://api.example.com/v1',
      apiKey: '',
      command: '/usr/local/bin/codex',
      args: '--effort low',
      enabled: true,
    });
    expect(parsed.agentConfigs?.cursor?.enabled).toBe(false);
    expect(parsed.agentConfigs?.invalid).toBeUndefined();
  });

  it('defaults provider plugins to enabled while respecting explicit disable and hiding empty provider slots', () => {
    const github = PLUGINS.find(plugin => plugin.id === 'tracker.github')!;
    expect(pluginConfig(DEFAULT_SETTINGS, github).enabled).toBe(true);
    expect(pluginConfig(DEFAULT_SETTINGS, ssh).enabled).toBe(false);
    const disabled = {
      ...DEFAULT_SETTINGS,
      plugins: { [github.id]: { version: github.uiVersion, enabled: false, instances: [] } },
    };
    expect(pluginConfig(disabled, github).enabled).toBe(false);
    expect(renderToStaticMarkup(<PluginSlot slot="task" scope="github:acme/web#7" />)).toBe('');
  });

  it('keeps entered agent apiKeys strictly in page memory and never writes them to localStorage', () => {
    const { storage } = localStorageMock();
    const saved = {
      ...DEFAULT_SETTINGS,
      agentConfigs: {
        claude: { model: 'z-ai/glm-5.3-flash', baseUrl: 'https://llm.example.invalid', apiKey: 'mem-only-secret', command: 'claude', args: '', enabled: true },
      },
    };
    expect(saveSettings(saved, null)).toBeUndefined();
    const persistedRaw = storage.getItem(SETTINGS_KEY);
    expect(persistedRaw).not.toContain('mem-only-secret');
    expect(parseSettings(persistedRaw).agentConfigs?.claude?.apiKey).toBe('mem-only-secret');
    const cleared = {
      ...saved,
      agentConfigs: { claude: { ...saved.agentConfigs.claude, apiKey: '' } },
    };
    expect(saveSettings(cleared, persistedRaw)).toBeUndefined();
    expect(parseSettings(storage.getItem(SETTINGS_KEY)).agentConfigs?.claude?.apiKey).toBe('');
  });
});
