import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readPluginConfiguration } from '@afk/runtime/plugin-sdk';
import { isAddedConnector, isChatConnector, type Connector } from '../model.js';
import {
  classifyConnector,
  createConnectorConfig,
  deleteConnectorConfig,
  mergeConnectors,
  readConfiguredConnectors,
  recordConnectorVerification,
  updateConnectorConfig,
} from './connectors.js';

const tempDirs: string[] = [];

function createHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'afk-connectors-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('classifyConnector', () => {
  it('maps known providers to clean Chinese categories and display names', () => {
    expect(classifyConnector('tracker.github')).toMatchObject({ connectorKind: 'tracker', category: '代码托管', displayName: 'GitHub' });
    expect(classifyConnector('github')).toMatchObject({ connectorKind: 'tracker', category: '代码托管', displayName: 'GitHub' });
    expect(classifyConnector('tracker.gitlab')).toMatchObject({ connectorKind: 'tracker', category: '代码托管', displayName: 'GitLab' });
    expect(classifyConnector('tracker.linear')).toMatchObject({ connectorKind: 'tracker', category: '需求同步', displayName: 'Linear' });
    expect(classifyConnector('tracker.jira')).toMatchObject({ connectorKind: 'tracker', category: '需求同步', displayName: 'Jira' });
    expect(classifyConnector('geelib')).toMatchObject({ connectorKind: 'tracker', category: '需求同步', displayName: 'Geelib' });
    expect(classifyConnector('mcp.custom', '文档检索')).toMatchObject({ connectorKind: 'mcp', category: '连接器', displayName: '文档检索' });
    expect(classifyConnector('mcp.custom')).toMatchObject({ connectorKind: 'mcp', category: '连接器', displayName: '自定义连接器' });
    const githubMcp = classifyConnector('connector.github');
    expect(githubMcp).toMatchObject({ connectorKind: 'mcp', category: '连接器', displayName: 'GitHub MCP', capabilities: ['tools'] });
    expect(githubMcp.toolViews?.length).toBeGreaterThanOrEqual(4);
    const gitlabMcp = classifyConnector('connector.gitlab');
    expect(gitlabMcp).toMatchObject({ connectorKind: 'mcp', category: '连接器', displayName: 'GitLab MCP', capabilities: ['tools'] });
    expect(gitlabMcp.toolViews?.length).toBeGreaterThanOrEqual(4);
  });
});

describe('mergeConnectors', () => {
  it('deduplicates multiple hex-namespace slices pointing to the same provider and host', () => {
    const nsA = 'a'.repeat(64);
    const nsB = 'b'.repeat(64);
    const discovered: Connector[] = [
      {
        id: nsA,
        provider: 'github',
        providerPluginId: 'tracker.github',
        host: 'github.com',
        label: 'tracker.github · github.com',
        subtitle: 'tracker.github · github.com',
        namespace: nsA,
        status: 'ready',
        lastSyncAt: '2026-01-01T00:00:00.000Z',
        projectCount: 2,
        taskCount: 10,
        sources: [{ provider: 'github', providerPluginId: 'tracker.github', host: 'github.com', projectCount: 2, taskCount: 10 }],
      },
      {
        id: nsB,
        provider: 'github',
        providerPluginId: 'tracker.github',
        host: 'github.com',
        label: 'tracker.github · github.com',
        namespace: nsB,
        status: 'partial',
        lastSyncAt: '2026-02-01T00:00:00.000Z',
        projectCount: 3,
        taskCount: 15,
        sources: [{ provider: 'github', providerPluginId: 'tracker.github', host: 'github.com', projectCount: 3, taskCount: 15 }],
      },
    ];
    const result = mergeConnectors(discovered, []);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      connectorKind: 'tracker',
      category: '代码托管',
      displayName: 'GitHub',
      subtitle: 'github.com',
      projectCount: 5,
      taskCount: 25,
      status: 'partial',
      lastSyncAt: '2026-02-01T00:00:00.000Z',
      sourceNamespaces: [nsA, nsB],
    });
    expect(result[0].displayName).not.toContain('tracker.');
    expect(result[0].subtitle).not.toContain('tracker.');
  });

  it('merges configured connectors with discovered counts and computes credentialConfigured', () => {
    const ns = 'c'.repeat(64);
    const configured: Connector[] = [
      {
        id: 'tracker.github:github.com',
        provider: 'github',
        providerPluginId: 'tracker.github',
        host: 'github.com',
        displayName: 'GitHub 主账号',
        subtitle: 'github.com',
        label: 'GitHub 主账号 · github.com',
        namespace: 'tracker.github:github.com',
        credentialRef: 'GH_TOKEN',
        enabled: true,
        configurable: true,
        status: 'error',
        lastSyncAt: '',
        projectCount: 0,
        taskCount: 0,
        sources: [],
      },
    ];
    const discovered: Connector[] = [
      {
        id: ns,
        provider: 'github',
        providerPluginId: 'tracker.github',
        host: 'github.com',
        label: 'github · github.com',
        namespace: ns,
        status: 'ready',
        lastSyncAt: '2026-03-01T00:00:00.000Z',
        projectCount: 4,
        taskCount: 9,
        sources: [{ provider: 'github', providerPluginId: 'tracker.github', host: 'github.com', projectCount: 4, taskCount: 9 }],
      },
    ];
    const result = mergeConnectors(discovered, configured, { GH_TOKEN: 'present' });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: 'tracker.github:github.com',
      displayName: 'GitHub 主账号',
      credentialConfigured: true,
      configurable: true,
      projectCount: 4,
      taskCount: 9,
      status: 'ready',
      sourceNamespaces: ['tracker.github:github.com', ns],
    });
  });
});

describe('connector config CRUD and security', () => {
  it('reads empty config when plugins.yml does not exist', () => {
    expect(readConfiguredConnectors(createHome())).toEqual([]);
  });

  it('creates, updates, and deletes connectors while preserving unrelated entries and fields', () => {
    const home = createHome();
    mkdirSync(join(home, '.afk'), { recursive: true });
    writeFileSync(
      join(home, '.afk', 'plugins.yml'),
      'customRoot: keep-me\nplugins:\n  - id: agent.codex\n    enabled: true\n    config:\n      model: o3\n',
    );

    const created = createConnectorConfig({
      id: 'mcp-docs',
      pluginId: 'mcp.custom',
      name: 'Docs MCP',
      transport: 'http',
      url: 'http://127.0.0.1:8787/mcp',
      credentialRef: 'DOCS_MCP_TOKEN',
    }, home, { DOCS_MCP_TOKEN: 'set' });

    expect(created).toMatchObject({
      id: 'mcp-docs',
      connectorKind: 'mcp',
      category: '连接器',
      displayName: 'Docs MCP',
      subtitle: 'http://127.0.0.1:8787/mcp',
      credentialConfigured: true,
      enabled: true,
      configurable: true,
    });

    const updated = updateConnectorConfig('mcp-docs', { name: '文档 MCP', enabled: false }, home, {});
    expect(updated).toMatchObject({
      id: 'mcp-docs',
      displayName: '文档 MCP',
      enabled: false,
      status: 'disconnected',
    });

    const raw = readPluginConfiguration(home);
    expect(raw.customRoot).toBe('keep-me');
    expect(raw.plugins.some(p => p.id === 'agent.codex')).toBe(true);
    expect(raw.plugins.some(p => p.connectorId === 'mcp-docs')).toBe(true);

    expect(deleteConnectorConfig('mcp-docs', home)).toBe(true);
    expect(deleteConnectorConfig('mcp-docs', home)).toBe(false);
    expect(readConfiguredConnectors(home)).toEqual([]);

    const afterDelete = readPluginConfiguration(home);
    expect(afterDelete.customRoot).toBe('keep-me');
    expect(afterDelete.plugins).toHaveLength(1);
    expect(afterDelete.plugins[0].id).toBe('agent.codex');
  });

  it('rejects raw tokens, invalid credentialRef, unsafe URLs, and shell metacharacters', () => {
    const home = createHome();
    expect(() => createConnectorConfig({
      pluginId: 'tracker.github',
      name: 'GH',
      token: 'ghp_secret',
    } as never, home)).toThrow(/明文凭据/);

    expect(() => createConnectorConfig({
      pluginId: 'tracker.github',
      name: 'GH',
      credentialRef: 'bad-env-name',
    }, home)).toThrow(/环境变量名/);

    expect(() => createConnectorConfig({
      pluginId: 'mcp.custom',
      name: 'Bad URL',
      transport: 'http',
      url: 'file:///etc/passwd',
    }, home)).toThrow(/HTTP 地址无效/);

    expect(() => createConnectorConfig({
      pluginId: 'mcp.custom',
      name: 'Insecure Remote',
      transport: 'http',
      url: 'http://example.com/mcp',
    }, home)).toThrow(/HTTP 地址无效/);

    expect(() => createConnectorConfig({
      pluginId: 'mcp.custom',
      name: 'Bad Cmd',
      transport: 'stdio',
      command: 'npx; rm -rf /',
    }, home)).toThrow(/Shell 特殊字符/);
  });

  it('persists enabled independently of OAuth authorization and access level', () => {
    const home = createHome();
    const created = createConnectorConfig({ pluginId: 'connector.vercel', name: 'Vercel', accessLevel: 'readwrite' }, home);
    expect(isAddedConnector(created)).toBe(false);
    recordConnectorVerification(created.id, true, home);
    for (const enabled of [false, true]) {
      updateConnectorConfig(created.id, { enabled }, home);
      const [saved] = readConfiguredConnectors(home);
      expect(saved).toMatchObject({ enabled, authStatus: 'verified', accessLevel: 'readwrite' });
      expect(isAddedConnector(saved)).toBe(true);
      expect(isChatConnector(saved)).toBe(enabled);
    }
    expect(() => updateConnectorConfig(created.id, { enabled: 'false' as never }, home)).toThrow(/布尔值/);
  });

  it('defaults accessLevel to readonly, supports updating to readwrite, and rejects invalid values', () => {
    const home = createHome();
    const created = createConnectorConfig({
      id: 'mcp-rw-test',
      pluginId: 'mcp.custom',
      name: 'Docs MCP',
      transport: 'http',
      url: 'http://127.0.0.1:8787/mcp',
    }, home);
    expect(created.accessLevel).toBe('readonly');
    expect(created.authStatus).toBe('verified');

    const updated = updateConnectorConfig('mcp-rw-test', { accessLevel: 'readwrite' }, home);
    expect(updated.accessLevel).toBe('readwrite');

    const raw = readPluginConfiguration(home);
    const saved = raw.plugins.find(p => p.connectorId === 'mcp-rw-test');
    expect(saved?.config?.accessLevel).toBe('readwrite');

    expect(() => createConnectorConfig({
      id: 'mcp-bad-level',
      pluginId: 'mcp.custom',
      name: 'Bad Level',
      transport: 'http',
      url: 'http://127.0.0.1:8787/mcp',
      accessLevel: 'admin' as never,
    }, home)).toThrow(/访问权限/);

    expect(() => updateConnectorConfig('mcp-rw-test', { accessLevel: 'write' as never }, home)).toThrow(/访问权限/);
  });

  it('preserves missing connectorId when updating legacy entries without writing synthetic colon IDs', () => {
    const home = createHome();
    mkdirSync(join(home, '.afk'), { recursive: true });
    writeFileSync(
      join(home, '.afk', 'plugins.yml'),
      [
        'plugins:',
        '  - id: tracker.github',
        '    enabled: true',
        '    config:',
        '      name: Legacy GitHub',
        '      host: github.com',
        '      credentialRef: MISSING_GH_TOKEN',
      ].join('\n'),
    );

    const before = readConfiguredConnectors(home, {});
    expect(before).toHaveLength(1);
    expect(before[0].id).toBe('tracker.github:github.com');
    expect(before[0].authStatus).toBe('unverified');
    expect(before[0].accessLevel).toBe('readonly');

    const updated = updateConnectorConfig('tracker.github:github.com', { accessLevel: 'readwrite' }, home, {});
    expect(updated.accessLevel).toBe('readwrite');

    const raw = readPluginConfiguration(home);
    expect(raw.plugins).toHaveLength(1);
    expect(raw.plugins[0].connectorId).toBeUndefined();
    expect(raw.plugins[0].config?.accessLevel).toBe('readwrite');
  });

  it('records connector verification status and lastVerifiedAt without modifying other fields', () => {
    const home = createHome();
    createConnectorConfig({
      id: 'mcp-verify',
      pluginId: 'mcp.custom',
      name: 'Verify MCP',
      transport: 'http',
      url: 'http://127.0.0.1:8787/mcp',
      accessLevel: 'readwrite',
    }, home);

    const failed = recordConnectorVerification('mcp-verify', false, home);
    expect(failed?.authStatus).toBe('failed');
    expect(failed?.accessLevel).toBe('readwrite');
    expect(failed?.lastVerifiedAt).toBeDefined();
    expect(Number.isFinite(Date.parse(failed!.lastVerifiedAt!))).toBe(true);

    const verified = recordConnectorVerification('mcp-verify', true, home);
    expect(verified?.authStatus).toBe('verified');
    expect(verified?.accessLevel).toBe('readwrite');
    expect(verified?.displayName).toBe('Verify MCP');

    expect(recordConnectorVerification('non-existent', true, home)).toBeNull();
  });

  it('allows creating connector.github with authMode sso without requiring a custom HTTP url', () => {
    const home = createHome();
    const created = createConnectorConfig({
      pluginId: 'connector.github',
      name: 'GitHub',
      enabled: true,
      accessLevel: 'readonly',
      authMode: 'sso',
    }, home);
    expect(created.providerPluginId).toBe('connector.github');
    expect(created.authMode).toBe('sso');
    expect(created.connectorKind).toBe('mcp');
    expect(created.authStatus).toBe('unverified');
    expect(created.status).toBe('partial');
  });
});
