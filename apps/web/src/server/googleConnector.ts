import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoogleOAuthCredentialProvider, type FetchTransport, type OAuthSecretStore } from '@afk/runtime/infrastructure/providers';
import type { googleApps } from '../builtinOAuthSpecs.js';
import type { ConnectorAccessLevel } from '../model.js';
import { resolveBootstrapCredential } from './bootstrapCredentials.js';
import { readMcpJson, readResponseWithLimit, sanitizeValue } from './connectorGateway.js';
import { createConnectorSecretStore } from './connectorSecretStore.js';
import { readConfiguredConnectors, recordConnectorVerification } from './connectors.js';

type GoogleApp = typeof googleApps[number];
export interface GoogleDeps {
  store?: OAuthSecretStore;
  fetch?: FetchTransport;
  signal?: AbortSignal;
  openBrowser?: (url: string) => Promise<void>;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolve a readable Google OAuth client JSON file path for login:
 *   1. Explicit path argument
 *   2. Existing file referenced by `AFK_GOOGLE_CLIENT_FILE`
 *   3. Materialize `AFK_GOOGLE_CLIENT_JSON` from env / `afk.sqlite` into a 0o600 temp file and remove it afterwards
 */
export async function withGoogleClientFile<T>(
  explicitPath: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  run: (clientFilePath: string) => Promise<T>,
  options: { store?: Parameters<typeof resolveBootstrapCredential>[2] } = {},
): Promise<T> {
  const trimmedExplicit = explicitPath?.trim();
  if (trimmedExplicit) {
    return run(trimmedExplicit);
  }

  const effectiveEnv = env ?? process.env;
  const configuredPath = resolveBootstrapCredential('AFK_GOOGLE_CLIENT_FILE', effectiveEnv, options.store);
  if (configuredPath && existsSync(configuredPath)) {
    return run(configuredPath);
  }

  const inlineJson = resolveBootstrapCredential('AFK_GOOGLE_CLIENT_JSON', effectiveEnv, options.store);
  if (inlineJson) {
    const dir = mkdtempSync(join(tmpdir(), 'afk-google-oauth-'));
    const tempFile = join(dir, 'client.json');
    try {
      writeFileSync(tempFile, inlineJson, { encoding: 'utf8', mode: 0o600 });
      return await run(tempFile);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  if (configuredPath) {
    return run(configuredPath);
  }
  throw new Error('未配置 Google OAuth 客户端 JSON（可填写路径、设置 AFK_GOOGLE_CLIENT_FILE，或写入 afk.sqlite 的 AFK_GOOGLE_CLIENT_JSON）。');
}
type LoginOptions = { clientFile?: string; accessLevel?: ConnectorAccessLevel; connectorId?: string; returnUrl?: string };
export type GoogleResult = { ok: boolean; status: number; data?: Record<string, unknown>; error?: string };
const scope = (name: string) => `https://www.googleapis.com/auth/${name}`;

function store(app: GoogleApp, deps: GoogleDeps) {
  return deps.store ?? createConnectorSecretStore(`afk.${app.pluginId}`, app.name);
}

function provider(app: GoogleApp, deps: GoogleDeps, write = false, returnUrl?: string) {
  const scopes = ['openid', 'email', scope(app.readScope)];
  if (write) scopes.push(scope(app.writeScope));
  return new GoogleOAuthCredentialProvider({ ...deps, lockKey: app.pluginId, store: store(app, deps), scopes, returnUrl });
}

export async function googleStatus(app: GoogleApp, deps: GoogleDeps = {}) {
  const auth = provider(app, deps);
  const status = await auth.status();
  const scopes = status.connected ? [...await auth.grantedScopes()] : [];
  return { ...status, scopes, hasReadonly: scopes.includes(scope(app.readScope)), hasWrite: scopes.includes(scope(app.writeScope)) };
}

function configuredId(app: GoogleApp, id: string | undefined, deps: GoogleDeps) {
  const connector = readConfiguredConnectors(deps.homeDir, deps.env).find(c => c.providerPluginId === app.pluginId);
  if (id && connector?.id !== id) throw new Error('连接器与 Google 应用不匹配。');
  return connector?.id;
}

export async function googleLogin(app: GoogleApp, options: LoginOptions = {}, deps: GoogleDeps = {}) {
  const id = configuredId(app, options.connectorId, deps);
  await withGoogleClientFile(
    options.clientFile,
    deps.env,
    file => provider(app, deps, options.accessLevel === 'readwrite', options.returnUrl).login(file, { signal: deps.signal }),
  );
  const status = await googleStatus(app, deps);
  if (id) recordConnectorVerification(id, status.connected && status.hasReadonly, deps.homeDir, deps.env);
  return status;
}

export async function googleLogout(app: GoogleApp, connectorId?: string, deps: GoogleDeps = {}) {
  const id = configuredId(app, connectorId, deps);
  // Google revocation can revoke the whole project's grant, including Gmail. Disconnect locally only.
  await store(app, deps).remove();
  if (id) recordConnectorVerification(id, false, deps.homeDir, deps.env);
}

export class GoogleError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function requiredText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new GoogleError(400, '缺少必要的文本参数。');
  return value.trim();
}

export function pathId(value: unknown) {
  const id = requiredText(value);
  if (id === '.' || id === '..') throw new GoogleError(400, '无效的资源 ID。');
  return encodeURIComponent(id);
}

export function pageSize(value: unknown) {
  return String(typeof value === 'number' && Number.isInteger(value) ? Math.max(1, Math.min(value, 100)) : 20);
}

type JsonRequest = (path: string, body?: object) => Promise<Record<string, unknown>>;
type TextRequest = (path: string) => Promise<{ content: string; truncated: boolean }>;

export async function googleAction(app: GoogleApp, write: boolean, access: ConnectorAccessLevel, deps: GoogleDeps,
  run: (json: JsonRequest, readText: TextRequest) => Promise<Record<string, unknown>>): Promise<GoogleResult> {
  if (write && access !== 'readwrite') return { ok: false, status: 403, error: `${app.name} 当前为只读，无法执行写入操作。` };
  try {
    const signal = AbortSignal.timeout(20_000);
    const options = { signal: deps.signal ? AbortSignal.any([signal, deps.signal]) : signal };
    let secret: string;
    async function request(path: string, body?: object) {
      secret ??= (await provider(app, deps, write).resolveAccount(options, scope(write ? app.writeScope : app.readScope))).secret;
      const response = await (deps.fetch ?? fetch)(`https://www.googleapis.com/${app.api}/v3${path}`, {
        ...options, redirect: 'error', method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${secret}`, ...(body && { 'Content-Type': 'application/json' }) },
        ...(body && { body: JSON.stringify(body) }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new GoogleError(response.status, `${app.name} 请求失败（HTTP ${response.status}）。`);
      }
      return response;
    }
    const json: JsonRequest = async (path, body) => {
      const data = await readMcpJson(await request(path, body), 1024 * 1024);
      return sanitizeValue(data, secret, 4096) as Record<string, unknown>;
    };
    const readText: TextRequest = async path => {
      const limit = 64 * 1024;
      const body = await readResponseWithLimit(await request(path), limit, true);
      if ('tooLarge' in body) throw new GoogleError(413, '文件内容过大。');
      const bytes = Buffer.from(String(sanitizeValue(body.text, secret)));
      const content = new TextDecoder().decode(bytes.subarray(0, limit), { stream: true });
      return { content, truncated: !!body.truncated || bytes.length > limit };
    };
    return { ok: true, status: 200, data: await run(json, readText) };
  } catch (error) {
    if (error instanceof GoogleError) return { ok: false, status: error.status, error: error.message };
    const message = error instanceof Error ? error.message : '';
    if (/does not grant/.test(message)) return { ok: false, status: 403, error: '权限不足，请重新授权。' };
    if (/not connected|sign in again|revoked|expired/i.test(message)) return { ok: false, status: 401, error: '请重新使用 Google 登录。' };
    return { ok: false, status: 502, error: `${app.name} 请求失败。` };
  }
}
