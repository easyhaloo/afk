import type { OAuthSecretStore } from '@afk/runtime/infrastructure/providers';
import { getAfkStore, type AfkStore } from './afkStore.js';
import { ConnectorKeychainStore } from './connectorKeychain.js';

const CONNECTORS_NAMESPACE = 'connectors';

export class SqliteConnectorSecretStore implements OAuthSecretStore {
  constructor(
    private readonly secretKey: string,
    private readonly fallback?: OAuthSecretStore,
    private readonly resolveStore: () => AfkStore = getAfkStore,
  ) {}

  async read(): Promise<string | undefined> {
    const store = this.resolveStore();
    const existing = store.getSecret(CONNECTORS_NAMESPACE, this.secretKey);
    if (existing !== undefined) return existing;
    if (!this.fallback) return undefined;
    try {
      const legacy = await this.fallback.read();
      if (legacy !== undefined) {
        store.setSecret(CONNECTORS_NAMESPACE, this.secretKey, legacy);
      }
      return legacy;
    } catch {
      return undefined;
    }
  }

  async write(value: string): Promise<void> {
    this.resolveStore().setSecret(CONNECTORS_NAMESPACE, this.secretKey, value);
  }

  async remove(): Promise<void> {
    this.resolveStore().deleteSecret(CONNECTORS_NAMESPACE, this.secretKey);
    try {
      await this.fallback?.remove();
    } catch {
      // Best-effort cleanup of legacy keychain entry.
    }
  }
}

export function createConnectorSecretStore(service: string, name: string): OAuthSecretStore {
  return new SqliteConnectorSecretStore(service, new ConnectorKeychainStore(service, name));
}
