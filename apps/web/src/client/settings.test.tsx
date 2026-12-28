import { oauthProviders } from '../builtinOAuthSpecs.js';
import { ConsoleIcon } from './ConsoleIcon.js';
import { ConnectorsMarket } from './ConnectorsMarket.js';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Snapshot } from '../model.js';
import { CONNECTOR_FILTER_TABS, ConnectorEditorFields, connectorCleanSubtitle, connectorCleanTitle, connectorDisplayTitle, connectorIconKind, connectorProviderLabel, filterConnectors, filterConnectorsByTab, filterPlugins, formatConnectorSyncTime, PluginDetails, PluginSlot, Settings, useDefaultPlannerAgent, validateConnectorEditor } from './Settings.js';
import { fromBackendPluginCatalog, initialFields, mergePluginDeclarations, PLUGIN_KIND_LABELS, PLUGINS, pluginKindLabel, pluginScopeLabels, validateFields } from './pluginDeclarations.js';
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
    expect(connectorIconKind({ provider: 'github', providerPluginId: 'connector.github', connectorKind: 'mcp' })).toBe('github');
    expect(connectorIconKind({ provider: 'gitlab', providerPluginId: 'connector.gitlab', connectorKind: 'mcp' })).toBe('gitlab');
    expect(connectorIconKind({ provider: 'linear', providerPluginId: 'tracker.linear' })).toBe('other');
    expect(connectorProviderLabel('github', 'tracker.github')).toBe('GitHub');
    expect(connectorProviderLabel('gitlab', 'tracker.gitlab')).toBe('GitLab');
    expect(connectorProviderLabel('geelib')).toBe('Geelib');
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

  it('groups capability plugins with progressive disclosure cards and single-line category tabs', () => {
    const html = renderToStaticMarkup(<Settings snapshot={snapshot} theme="dark" onTheme={vi.fn()} close={vi.fn()} />);
    expect(html).toMatch(/<div class="afk-search"><svg[^>]*aria-hidden="true".*?<\/svg><input[^>]*aria-label="搜索插件"/);
    expect(html).toContain('aria-label="按类型筛选插件"');
    const catalog = html.match(/<section[^>]*aria-label="内置插件">(.*?)<\/section>/)?.[1];
    expect(catalog?.match(/class="afk-plugin-card"/g)).toHaveLength(PLUGINS.filter(item => item.kind === 'capability').length);
    expect(catalog).toContain(ssh.title);
    expect(catalog).toContain('aria-label="启用 SSH 主机"');
    expect(catalog).toContain('afk-switch-track');
    expect(catalog).toContain('aria-label="执行环境"');
    expect(catalog).toContain('aria-label="验证"');
    expect(catalog).not.toContain('host.ssh');
    expect(catalog).not.toContain('已停用');
    expect(catalog).not.toContain('Provider 插件');
    expect(catalog).not.toContain('GitHub');
    expect(html).not.toContain('启用插件');
  });

  it('maps backend plugin IDs without titles to friendly Chinese names, descriptions, and categories', () => {
    const jumpserver = fromBackendPluginCatalog({
      id: 'host.jumpserver',
      title: 'host.jumpserver',
      capabilities: ['host.connection'],
      builtin: true,
      enabled: false,
      configuration: 'default',
      slots: ['task'],
      diagnostics: [],
    });
    expect(jumpserver.title).toBe('JumpServer 堡垒机');
    expect(jumpserver.category).toBe('执行环境');
    expect(jumpserver.description).toBeTruthy();

    const distiller = fromBackendPluginCatalog({
      id: 'learning.distiller',
      capabilities: ['workflow.action'],
      builtin: true,
      enabled: false,
      configuration: 'default',
      diagnostics: [],
    });
    expect(distiller.title).toBe('经验蒸馏');
    expect(distiller.category).toBe('智能学习');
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
    expect(hostedEditor).toContain('返回 SSH 主机');
    expect(hostedEditor).not.toMatch(/<button[^>]*disabled[^>]*>.*?返回 SSH 主机/);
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

  it('renders connector category tabs and filters connectors by category', () => {
    const list = [
      { id: 'gh', provider: 'github', providerPluginId: 'tracker.github', label: 'tracker.github', displayName: 'GitHub', namespace: 'github:a', host: 'github.com', category: '代码托管' as const, status: 'ready' as const, lastSyncAt: '', projectCount: 1, taskCount: 1, sources: [] },
      { id: 'ln', provider: 'linear', providerPluginId: 'tracker.linear', label: 'tracker.linear', displayName: 'Linear', namespace: 'linear:a', category: '需求同步' as const, status: 'partial' as const, lastSyncAt: '', projectCount: 0, taskCount: 2, sources: [] },
      { id: 'mc', provider: 'mcp', providerPluginId: 'mcp.custom', connectorKind: 'mcp' as const, label: 'mcp.custom', displayName: 'Docs MCP', url: 'https://docs.example.org/rpc', namespace: 'mcp:docs', category: '连接器' as const, toolCount: 8, status: 'ready' as const, lastSyncAt: '', projectCount: 0, taskCount: 0, sources: [] },
    ];
    expect(CONNECTOR_FILTER_TABS.map(tab => tab.label)).toEqual(['全部', '已连接', '代码托管', '需求同步', '连接器']);
    expect(filterConnectorsByTab(list, 'all', '')).toHaveLength(3);
    expect(filterConnectorsByTab(list, 'ready', '')).toHaveLength(2);
    expect(filterConnectorsByTab(list, 'code', '')).toHaveLength(1);
    expect(filterConnectorsByTab(list, 'tracker', '')).toHaveLength(1);
    expect(filterConnectorsByTab(list, 'mcp', '')).toHaveLength(1);
    expect(connectorCleanTitle(list[0])).toBe('GitHub');
    expect(connectorCleanSubtitle(list[2])).toBe('8 个工具');

    const sourcesHtml = renderToStaticMarkup(<Settings snapshot={{ ...snapshot, connectors: list }} theme="system" onTheme={vi.fn()} close={vi.fn()} initialPage="sources" />);
    expect(sourcesHtml).toContain('代码托管');
    expect(sourcesHtml).toContain('需求同步');
    expect(sourcesHtml).not.toContain('MCP 工具');
    expect(sourcesHtml).toContain('GitHub');
    expect(sourcesHtml).not.toContain('Docs MCP');

    const connectorsHtml = renderToStaticMarkup(<Settings snapshot={{ ...snapshot, connectors: list }} theme="system" onTheme={vi.fn()} close={vi.fn()} initialPage="connectors" />);
    expect(connectorsHtml).not.toContain('MCP 工具');
    expect(connectorsHtml).not.toContain('代码托管');
    expect(connectorsHtml).not.toContain('需求同步');
    expect(connectorsHtml).toContain('Docs MCP');
    expect(connectorsHtml).not.toContain('tracker.github');
    expect(connectorsHtml).not.toContain('tracker.linear');
    expect(connectorsHtml).not.toContain('mcp.custom');
  });

  it('switches custom MCP form fields dynamically between http and stdio transports', () => {
    const mcpPlugin = PLUGINS.find(plugin => plugin.id === 'mcp.custom')!;
    const httpHtml = renderToStaticMarkup(
      <ConnectorEditorFields
        plugin={mcpPlugin}
        values={{ ...initialFields(mcpPlugin), name: 'Docs MCP', transport: 'http', url: 'https://mcp.example.com' }}
        isNew
        authMode="env"
        token=""
        showToken={false}
        onFieldChange={vi.fn()}
        onAuthModeChange={vi.fn()}
        onTokenChange={vi.fn()}
        onToggleShowToken={vi.fn()}
      />,
    );
    expect(httpHtml).toContain('传输方式');
    expect(httpHtml).toContain('服务地址');
    expect(httpHtml).not.toContain('启动命令');

    const stdioHtml = renderToStaticMarkup(
      <ConnectorEditorFields
        plugin={mcpPlugin}
        values={{ ...initialFields(mcpPlugin), name: 'Local MCP', transport: 'stdio', command: 'npx', args: '-y server' }}
        isNew
        authMode="env"
        token=""
        showToken={false}
        onFieldChange={vi.fn()}
        onAuthModeChange={vi.fn()}
        onTokenChange={vi.fn()}
        onToggleShowToken={vi.fn()}
      />,
    );
    expect(stdioHtml).toContain('启动命令');
    expect(stdioHtml).toContain('启动参数');
    expect(stdioHtml).not.toContain('服务地址');

    expect(validateConnectorEditor(mcpPlugin, { name: 'Docs', transport: 'http', url: '' })).toContain('服务地址');
    expect(validateConnectorEditor(mcpPlugin, { name: 'Local', transport: 'stdio', command: '' })).toContain('启动命令');
    expect(validateConnectorEditor(mcpPlugin, { name: 'Docs', transport: 'http', url: 'https://mcp.example.com', credential: 'MCP_API_KEY' })).toBeUndefined();
    expect(validateConnectorEditor(mcpPlugin, { name: 'Local', transport: 'stdio', command: 'npx', args: '-y srv' })).toBeUndefined();
  });

  it('renders access level segmented switch and auth status in ConnectorEditorFields', () => {
    const mcpPlugin = PLUGINS.find(plugin => plugin.id === 'mcp.custom')!;
    const defaultHtml = renderToStaticMarkup(
      <ConnectorEditorFields
        plugin={mcpPlugin}
        values={{ ...initialFields(mcpPlugin), name: 'Docs MCP', transport: 'http', url: 'https://mcp.example.com' }}
        isNew
        authMode="env"
        token=""
        showToken={false}
        onFieldChange={vi.fn()}
        onAuthModeChange={vi.fn()}
        onTokenChange={vi.fn()}
        onToggleShowToken={vi.fn()}
      />,
    );
    expect(defaultHtml).toContain('访问权限');
    expect(defaultHtml).toContain('配置完成后对话中按此权限静默执行，不再重复弹窗');
    expect(defaultHtml).toMatch(/<button[^>]*aria-pressed="true"[^>]*>只读<\/button>/);
    expect(defaultHtml).toMatch(/<button[^>]*aria-pressed="false"[^>]*>读写<\/button>/);
    expect(defaultHtml).not.toContain('认证状态');

    const editHtml = renderToStaticMarkup(
      <ConnectorEditorFields
        plugin={mcpPlugin}
        values={{ ...initialFields(mcpPlugin), name: 'Docs MCP', transport: 'http', url: 'https://mcp.example.com' }}
        isNew={false}
        authMode="env"
        token=""
        showToken={false}
        accessLevel="readwrite"
        authStatus="verified"
        lastVerifiedAt="2026-12-23T09:50:00.000Z"
        onFieldChange={vi.fn()}
        onAuthModeChange={vi.fn()}
        onTokenChange={vi.fn()}
        onToggleShowToken={vi.fn()}
      />,
    );
    expect(editHtml).toMatch(/<button[^>]*aria-pressed="false"[^>]*>只读<\/button>/);
    expect(editHtml).toMatch(/<button[^>]*aria-pressed="true"[^>]*>读写<\/button>/);
    expect(editHtml).toContain('认证状态');
    expect(editHtml).toContain('已认证');
    expect(editHtml).toContain('最近验证：');
  });
});

it('keeps supported OAuth cards out of sources and distinct from preview entries', () => {
  const render = (initialPage: 'sources' | 'connectors') => renderToStaticMarkup(
    <Settings snapshot={snapshot} theme="system" onTheme={vi.fn()} close={vi.fn()} initialPage={initialPage} />);
  const sources = render('sources');
  const connectors = render('connectors');
  for (const p of oauthProviders) {
    expect(connectorProviderLabel(p.pluginId)).toBe(p.name);
    expect(renderToStaticMarkup(<ConsoleIcon name={p.id} />)).toMatch(/<(path|rect|circle)\b/);
    expect(connectorIconKind({ provider: p.pluginId })).toBe(p.id);
    const expectedFields = p.id === 'gitlab' ? ['name', 'host', 'clientId', 'credential'] : ['name'];
    expect(PLUGINS.find(plugin => plugin.id === p.pluginId)?.fields.map(field => field.key)).toEqual(expectedFields);
    expect(connectors.includes(`添加 ${p.name} 连接器`)).toBe(false);
    expect(connectors.includes(`查看 ${p.name} 连接器`)).toBe(false);
    expect(sources.includes(`添加 ${p.name} 连接器`)).toBe(false);
    expect(p.samplePrompts).toHaveLength(4);
  }
  expect(connectors).toContain('浏览连接器市场');
  expect(connectors).not.toContain('连接器目录');
  expect(connectors.includes('MCP 工具')).toBe(false);
});


it('shows only added connectors with persisted switch values, including disabled authorizations', () => {
  const base = { ...snapshot.connectors![0], connectorKind: 'mcp' as const, sources: [] };
  const connectors = [
    { ...base, id: 'mail', providerPluginId: 'connector.gmail', displayName: 'Gmail', enabled: false, authStatus: 'verified' as const },
    { ...base, id: 'notes', providerPluginId: 'connector.notion', displayName: 'Notion', authStatus: 'unverified' as const },
    { ...base, id: 'custom', providerPluginId: 'mcp.custom', displayName: '文档', credentialConfigured: true },
    { ...base, id: 'blank', providerPluginId: 'mcp.custom', displayName: '空配置' },
  ];
  const html = renderToStaticMarkup(<Settings snapshot={{ ...snapshot, connectors }} theme="system" onTheme={vi.fn()} close={vi.fn()} initialPage="connectors" />);
  expect(html).toContain('已添加');
  expect(html).toContain('更多连接器');
  const addedSection = html.match(/<section[^>]*class="afk-added-connectors"[^>]*>(.*?)<\/section>/)?.[1]
    ?? html.slice(html.indexOf('class="afk-added-connectors"'), html.indexOf('aria-label="内置插件"'));
  expect(addedSection.match(/role="switch"/g)).toHaveLength(2);
  expect(html).toContain('aria-label="启用 Gmail"/>');
  expect(html).toContain('aria-label="启用 文档" checked=""');
  expect(html).not.toContain('空配置');
  expect(html).not.toContain('管理 Notion 连接器');
});

it.each([['google-drive', 'Google Drive'], ['google-calendar', 'Google Calendar']])('lists %s in the market and only after verification in settings', (id, name) => {
  const pluginId = `connector.${id}`;
  expect(connectorIconKind({ provider: pluginId })).toBe(id);
  expect(connectorProviderLabel(pluginId)).toBe(name);
  expect(PLUGINS.find(plugin => plugin.id === pluginId)?.fields.map(field => field.key)).toEqual(['name']);
  const render = (authStatus: 'verified' | 'unverified', market = false, page: 'sources' | 'connectors' = 'connectors') => {
    const connector = { ...snapshot.connectors![0], connectorKind: 'mcp' as const, provider: pluginId, providerPluginId: pluginId, displayName: name,
      enabled: true, authStatus, credentialConfigured: authStatus === 'verified', sources: [] };
    return renderToStaticMarkup(<Settings snapshot={{ ...snapshot, connectors: [connector] }} theme="system" onTheme={vi.fn()} close={vi.fn()}
      onManageConnectors={market ? vi.fn() : undefined} initialPage={page} />);
  };
  expect(render('unverified')).not.toContain(name);
  expect(render('verified')).toContain(`启用 ${name}`);
  expect(render('verified', false, 'sources')).not.toContain(name);
  for (const auth of ['unverified', 'verified'] as const) {
    const popular = render(auth, true).split('aria-label="热门连接器"')[1].split('</section>')[0];
    const label = `${auth === 'verified' ? '管理' : '添加'} ${name} 连接器`;
    const previewLabel = `查看 ${name} 详情`;
    const previewBtn = popular.split(previewLabel)[1]?.split('</button>')[0];
    const actionBtn = popular.split(label)[1]?.split('</button>')[0];
    expect(previewBtn).toContain('fill="#4285F4"');
    expect(actionBtn).toContain(auth === 'verified' ? 'lucide-check' : 'lucide-plus');
  }
});

it('merges backend plugin catalog with formSchema precedence and renders SchemaForm in PluginDetails', () => {
  const formSchema = {
    schemaVersion: 1 as const,
    id: 'custom.lint',
    title: '代码规范检查',
    description: '从后端下发的声明式配置',
    fields: [
      { key: 'strict', label: '严格模式', type: 'boolean' as const, defaultValue: true },
      { key: 'maxWarnings', label: '最大告警数', type: 'number' as const, defaultValue: 10, min: 0, max: 100 },
      { key: 'apiToken', label: '检查服务密钥', type: 'secret' as const, envVar: 'LINT_TOKEN', required: true },
    ],
    submitLabel: '保存配置',
  };
  const converted = fromBackendPluginCatalog({
    id: 'custom.lint',
    title: '代码规范检查',
    builtin: false,
    enabled: true,
    configuration: 'valid',
    capabilities: ['verification.provider'],
    slots: ['task', 'step'],
    formSchema,
    diagnostics: [],
  });
  expect(converted.formSchema).toEqual(formSchema);
  expect(converted.fields.map(field => field.type)).toEqual(['boolean', 'number', 'credentialRef']);

  const merged = mergePluginDeclarations([
    {
      id: 'host.ssh',
      title: '远程 SSH（后端覆盖）',
      builtin: true,
      enabled: true,
      configuration: 'valid',
      capabilities: ['host.connection'],
      formSchema: { ...formSchema, id: 'host.ssh', title: '远程 SSH（后端覆盖）' },
      diagnostics: [],
    },
    {
      id: 'custom.lint',
      title: '代码规范检查',
      builtin: false,
      enabled: true,
      configuration: 'valid',
      capabilities: ['verification.provider'],
      slots: ['task', 'step'],
      formSchema,
      diagnostics: [],
    },
  ]);

  const overriddenSsh = merged.find(item => item.id === 'host.ssh');
  const dynamicLint = merged.find(item => item.id === 'custom.lint');
  expect(overriddenSsh?.title).toBe('远程 SSH（后端覆盖）');
  expect(overriddenSsh?.formSchema?.id).toBe('host.ssh');
  expect(dynamicLint?.slots).toEqual(['task', 'step']);
  expect(merged.some(item => item.id === 'policy.secret-scan')).toBe(true);

  const html = renderToStaticMarkup(
    <PluginDetails
      plugin={converted}
      back={vi.fn()}
      draft={DEFAULT_SETTINGS}
      update={vi.fn()}
      editor={{ id: 'settings', values: initialFields(converted) }}
      setEditor={vi.fn()}
    />,
  );
  expect(html).toContain('class="afk-schema-form"');
  expect(html).toContain('aria-label="代码规范检查"');
  expect(html).toContain('严格模式');
  expect(html).toContain('最大告警数');
  expect(html).toContain('LINT_TOKEN');
  expect(html).toContain('保存配置');
});

it('declares connector.github and connector.gitlab MCP plugins with optional host/url/clientId fields', () => {
  const githubMcp = PLUGINS.find(plugin => plugin.id === 'connector.github');
  const gitlabMcp = PLUGINS.find(plugin => plugin.id === 'connector.gitlab');
  expect(githubMcp).toMatchObject({ kind: 'provider', title: 'GitHub MCP', category: '连接器', testLabel: '检查登录状态' });
  expect(githubMcp?.fields.map(field => field.key)).toEqual(['name', 'url', 'clientId', 'credential']);
  expect(gitlabMcp).toMatchObject({ kind: 'provider', title: 'GitLab MCP', category: '连接器', testLabel: '检查登录状态' });
  expect(gitlabMcp?.fields.map(field => field.key)).toEqual(['name', 'host', 'clientId', 'credential']);
  expect(gitlabMcp?.fields.find(field => field.key === 'host')?.required).toBeFalsy();
});

it('includes GitHub and GitLab in popular market cards with the real GitHub icon', () => {
  const html = renderToStaticMarkup(
    <ConnectorsMarket
      added={[]}
      query=""
      category="全部"
      limit={12}
      onCategory={vi.fn()}
      onMore={vi.fn()}
      onOpen={vi.fn()}
    />,
  );
  const popularSection = html.split('aria-label="连接器目录"')[0] ?? '';
  expect(popularSection).toContain('添加 GitHub 连接器');
  expect(popularSection).toContain('添加 GitLab 连接器');
  // GitHub octocat SVG path must be rendered instead of falling back to Notion's icon.
  expect(popularSection).toContain('M12 1a11 11 0 0 0-3.5 21.4');
});
