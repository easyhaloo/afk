import { getAfkStore, type AfkStore } from './afkStore.js';

export const BOOTSTRAP_SECRET_NAMESPACE = 'bootstrap';

export const BOOTSTRAP_CREDENTIAL_KEYS = [
  'AFK_GITHUB_OAUTH_CLIENT_ID',
  'AFK_GITHUB_OAUTH_CLIENT_SECRET',
  'AFK_GITHUB_MCP_TOKEN',
  'AFK_GITLAB_OAUTH_CLIENT_ID',
  'AFK_GITLAB_OAUTH_CLIENT_SECRET',
  'AFK_GOOGLE_CLIENT_FILE',
  'AFK_GOOGLE_CLIENT_JSON',
  'AFK_CONNECTOR_SSO_CLIENT_ID',
  'AFK_CONNECTOR_SSO_ISSUER_URL',
  'AFK_CONNECTOR_SSO_AUTHORIZATION_URL',
  'AFK_CONNECTOR_SSO_TOKEN_URL',
  'AFK_CONNECTOR_SSO_RESOURCE_URL',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'GITLAB_URL',
] as const;

export type BootstrapCredentialKey = (typeof BOOTSTRAP_CREDENTIAL_KEYS)[number];

const BOOTSTRAP_KEY_SET = new Set<string>(BOOTSTRAP_CREDENTIAL_KEYS);

export function isBootstrapCredentialKey(key: string): key is BootstrapCredentialKey {
  return BOOTSTRAP_KEY_SET.has(key);
}

export interface ResolveBootstrapOptions {
  store?: AfkStore;
  allowStoreFallback?: boolean;
}

/**
 * Resolve a bootstrap credential with precedence:
 *   1. Non-empty `env[key]`
 *   2. Encrypted entry in `afk.sqlite` (`namespace = 'bootstrap'`)
 *
 * When a caller passes a custom `env` object (for example in unit tests),
 * SQLite fallback is disabled unless `store` or `allowStoreFallback: true`
 * is explicitly provided so tests stay isolated from the host database.
 */
export function resolveBootstrapCredential(
  key: BootstrapCredentialKey,
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveBootstrapOptions = {},
): string | undefined {
  const fromEnv = env[key]?.trim();
  if (fromEnv) return fromEnv;

  const shouldReadStore = options.allowStoreFallback ?? (options.store !== undefined || env === process.env);
  if (!shouldReadStore) return undefined;

  try {
    const store = options.store ?? getAfkStore();
    const fromStore = store.getSecret(BOOTSTRAP_SECRET_NAMESPACE, key)?.trim();
    return fromStore || undefined;
  } catch {
    return undefined;
  }
}

export function writeBootstrapCredential(
  key: BootstrapCredentialKey,
  value: string,
  store: AfkStore = getAfkStore(),
): void {
  if (!isBootstrapCredentialKey(key)) {
    throw new Error(`Unsupported bootstrap credential key: ${key}`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    store.deleteSecret(BOOTSTRAP_SECRET_NAMESPACE, key);
    return;
  }
  store.setSecret(BOOTSTRAP_SECRET_NAMESPACE, key, trimmed);
}

export function deleteBootstrapCredential(
  key: BootstrapCredentialKey,
  store: AfkStore = getAfkStore(),
): void {
  store.deleteSecret(BOOTSTRAP_SECRET_NAMESPACE, key);
}

export function listStoredBootstrapCredentialKeys(store: AfkStore = getAfkStore()): BootstrapCredentialKey[] {
  return store
    .listSecretKeys(BOOTSTRAP_SECRET_NAMESPACE)
    .filter((key): key is BootstrapCredentialKey => isBootstrapCredentialKey(key));
}

/**
 * Persist any non-empty bootstrap credential environment variables into the
 * encrypted `bootstrap` namespace of `afk.sqlite`.
 *
 * Never returns or logs secret values — only the list of keys persisted.
 */
export function persistBootstrapEnvToStore(
  env: NodeJS.ProcessEnv = process.env,
  store: AfkStore = getAfkStore(),
): BootstrapCredentialKey[] {
  const persisted: BootstrapCredentialKey[] = [];
  for (const key of BOOTSTRAP_CREDENTIAL_KEYS) {
    const value = env[key]?.trim();
    if (!value) continue;
    const current = store.getSecret(BOOTSTRAP_SECRET_NAMESPACE, key);
    if (current === value) continue;
    store.setSecret(BOOTSTRAP_SECRET_NAMESPACE, key, value);
    persisted.push(key);
  }
  return persisted;
}
