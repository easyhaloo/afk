import { oauthByPlugin, type OAuthConnectorId } from '../builtinOAuthSpecs.js';
import type { Connector } from '../model.js';
import { googleAccount } from './api.js';

export type ConnectorAuthStrategy = 'server_loopback' | 'browser_popup_poll';

export type ConnectorAuthKind = 'google' | 'github' | 'gitlab' | 'notion' | 'oauth_mcp';

export interface ConnectorAuthDescriptor {
  readonly pluginId: string;
  readonly kind: ConnectorAuthKind;
  readonly label: string;
  readonly strategy: ConnectorAuthStrategy;
  readonly canDirectConnect: true;
  readonly requiresClientConfig: boolean;
  readonly oauthId?: OAuthConnectorId;
}

export interface ConnectorConnectionState {
  readonly connector?: Connector;
  readonly isAdded?: boolean;
  readonly providerConnected?: boolean;
}

/**
 * Single source of truth describing how each built-in connector plugin
 * authenticates when triggered from the market `+` button, detail modal,
 * or added-connectors list.
 */
export function resolveConnectorAuth(pluginId?: string): ConnectorAuthDescriptor | undefined {
  if (!pluginId) return undefined;

  const google = googleAccount(pluginId);
  if (google) {
    return {
      pluginId,
      kind: 'google',
      label: google.name,
      strategy: 'server_loopback',
      canDirectConnect: true,
      requiresClientConfig: true,
    };
  }

  if (pluginId === 'connector.github') {
    return {
      pluginId,
      kind: 'github',
      label: 'GitHub',
      strategy: 'browser_popup_poll',
      canDirectConnect: true,
      requiresClientConfig: true,
    };
  }

  if (pluginId === 'connector.gitlab') {
    return {
      pluginId,
      kind: 'gitlab',
      label: 'GitLab',
      strategy: 'browser_popup_poll',
      canDirectConnect: true,
      requiresClientConfig: false,
    };
  }

  if (pluginId === 'connector.notion') {
    return {
      pluginId,
      kind: 'notion',
      label: 'Notion',
      strategy: 'browser_popup_poll',
      canDirectConnect: true,
      requiresClientConfig: false,
    };
  }

  const oauth = oauthByPlugin(pluginId);
  if (oauth) {
    return {
      pluginId,
      kind: 'oauth_mcp',
      label: oauth.name,
      strategy: 'browser_popup_poll',
      canDirectConnect: true,
      requiresClientConfig: false,
      oauthId: oauth.id,
    };
  }

  return undefined;
}

/**
 * Unified predicate deciding whether clicking `+` on a catalog card should
 * immediately launch the OAuth flow instead of opening the detail modal.
 */
export function shouldDirectConnect(
  descriptor: ConnectorAuthDescriptor | undefined,
  state: ConnectorConnectionState,
): boolean {
  if (!descriptor?.canDirectConnect) return false;
  const { connector, isAdded, providerConnected } = state;

  if (descriptor.kind === 'google') {
    return !connector || !isAdded || providerConnected === false;
  }

  if (!connector || connector.authStatus !== 'verified') return true;
  if (providerConnected === false) return true;
  return false;
}
