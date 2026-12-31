import { describe, expect, it } from 'vitest';
import type { Connector } from '../model.js';
import { resolveConnectorAuth, shouldDirectConnect } from './connectorAuthRegistry.js';

function makeConnector(overrides: Partial<Connector> = {}): Connector {
  return {
    id: 'conn-1',
    name: 'Test',
    kind: 'mcp',
    enabled: true,
    status: 'ready',
    ...overrides,
  } as Connector;
}

describe('connectorAuthRegistry', () => {
  it('resolves all built-in auth strategies from a single registry', () => {
    expect(resolveConnectorAuth('connector.gmail')).toMatchObject({
      kind: 'google',
      strategy: 'server_loopback',
      requiresClientConfig: true,
    });
    expect(resolveConnectorAuth('connector.github')).toMatchObject({
      kind: 'github',
      strategy: 'browser_popup_poll',
      requiresClientConfig: true,
    });
    expect(resolveConnectorAuth('connector.gitlab')).toMatchObject({
      kind: 'gitlab',
      strategy: 'browser_popup_poll',
      requiresClientConfig: false,
    });
    expect(resolveConnectorAuth('connector.notion')).toMatchObject({
      kind: 'notion',
      strategy: 'browser_popup_poll',
      requiresClientConfig: false,
    });
    expect(resolveConnectorAuth('connector.linear')).toMatchObject({
      kind: 'oauth_mcp',
      oauthId: 'linear',
      strategy: 'browser_popup_poll',
      requiresClientConfig: false,
    });
    expect(resolveConnectorAuth('connector.vercel')).toMatchObject({
      kind: 'oauth_mcp',
      oauthId: 'vercel',
      strategy: 'browser_popup_poll',
    });
    expect(resolveConnectorAuth(undefined)).toBeUndefined();
    expect(resolveConnectorAuth('connector.unknown')).toBeUndefined();
  });

  it('direct-connects unverified or missing Notion, OAuth MCP, GitHub, GitLab, and Google entries', () => {
    expect(shouldDirectConnect(resolveConnectorAuth('connector.notion'), {})).toBe(true);
    expect(shouldDirectConnect(resolveConnectorAuth('connector.linear'), {})).toBe(true);
    expect(shouldDirectConnect(resolveConnectorAuth('connector.github'), {})).toBe(true);
    expect(shouldDirectConnect(resolveConnectorAuth('connector.gitlab'), {})).toBe(true);
    expect(shouldDirectConnect(resolveConnectorAuth('connector.gmail'), {})).toBe(true);

    const verified = makeConnector({ authStatus: 'verified' });
    expect(shouldDirectConnect(resolveConnectorAuth('connector.notion'), { connector: verified, providerConnected: true })).toBe(false);
    expect(shouldDirectConnect(resolveConnectorAuth('connector.notion'), { connector: verified, providerConnected: false })).toBe(true);
    expect(shouldDirectConnect(resolveConnectorAuth('connector.linear'), { connector: verified, providerConnected: true })).toBe(false);
    expect(shouldDirectConnect(resolveConnectorAuth('connector.linear'), { connector: verified, providerConnected: false })).toBe(true);
    expect(shouldDirectConnect(resolveConnectorAuth('connector.github'), { connector: makeConnector({ authStatus: 'failed' }) })).toBe(true);
    expect(shouldDirectConnect(resolveConnectorAuth('connector.github'), { connector: verified })).toBe(false);
    expect(shouldDirectConnect(resolveConnectorAuth('connector.gmail'), { connector: verified, isAdded: true, providerConnected: true })).toBe(false);
    expect(shouldDirectConnect(resolveConnectorAuth('connector.gmail'), { connector: verified, isAdded: false, providerConnected: true })).toBe(true);
  });
});
