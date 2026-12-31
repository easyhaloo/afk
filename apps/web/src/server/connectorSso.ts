import { createHash, randomBytes } from 'node:crypto';
import { getAfkStore, type AfkStore } from './afkStore.js';
import { resolveBootstrapCredential } from './bootstrapCredentials.js';
import { readResponseWithLimit } from './connectorGateway.js';
import { readConfiguredConnectors, recordConnectorVerification } from './connectors.js';
import { validateMcpHttpUrl } from './connectorTest.js';
import { InputError } from './inputError.js';

const nonce = () => randomBytes(32).toString('base64url');
const flowLifetime = 5 * 60_000;
const SSO_SECRET_NAMESPACE = 'connectors';
const ssoSecretKey = (id: string) => `sso:${id}`;

interface StoredSsoGrant {
  url: string;
  token: string;
  expires: number;
}

const vault = new Map<string, StoredSsoGrant>();

function resolveSsoStore(env: NodeJS.ProcessEnv = process.env): AfkStore | undefined {
  if (env !== process.env) return undefined;
  try {
    return getAfkStore();
  } catch {
    return undefined;
  }
}

export function forgetSso(id: string, env: NodeJS.ProcessEnv = process.env) {
  vault.delete(id);
  try {
    resolveSsoStore(env)?.deleteSecret(SSO_SECRET_NAMESPACE, ssoSecretKey(id));
  } catch {
    // Best-effort cleanup.
  }
}

export function ssoCredential(id: string, url?: string, env: NodeJS.ProcessEnv = process.env) {
  let grant = vault.get(id);
  if (!grant) {
    try {
      const raw = resolveSsoStore(env)?.getSecret(SSO_SECRET_NAMESPACE, ssoSecretKey(id));
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<StoredSsoGrant>;
        if (typeof parsed.url === 'string' && typeof parsed.token === 'string' && typeof parsed.expires === 'number') {
          grant = { url: parsed.url, token: parsed.token, expires: parsed.expires };
          vault.set(id, grant);
        }
      }
    } catch {
      return undefined;
    }
  }
  if (!grant || grant.url !== url) return;
  if (Date.now() < grant.expires) return grant.token;
  forgetSso(id, env);
}

function endpoint(raw: unknown) {
  const href = typeof raw === 'string' && validateMcpHttpUrl(raw);
  if (!href) throw new InputError('请在服务端配置有效的 SSO 端点。');
  const url = new URL(href);
  if (url.hash || url.search || (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname))) {
    throw new InputError('SSO 端点须使用 HTTPS 或本机 HTTP，且不能包含查询参数或片段。');
  }
  return url;
}

type Flow = {
  id: string; url: string; state?: string; verifier: string; redirect: string;
  tokenUrl: string; clientId: string; expires: number; status: 'pending' | 'verified' | 'failed';
};
const messages = { pending: '等待 SSO 授权…', verified: '已认证', failed: 'SSO 授权失败或已过期。' };

export function createConnectorSso(env = process.env, fetchImpl = fetch) {
  const flows = new Map<string, Flow>();
  function prune() {
    for (const [key, flow] of flows) if (flow.expires <= Date.now()) flows.delete(key);
  }
  function configured(id: string) {
    return readConfiguredConnectors().find(c => c.id === id && c.enabled && c.authMode === 'sso' && c.transport === 'http');
  }
  async function oauthJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
    try {
      const response = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error();
      const body = await readResponseWithLimit(response, 64 * 1024);
      if ('tooLarge' in body) throw new Error();
      const data = JSON.parse(body.text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
      return data;
    } catch {
      throw new InputError('SSO 请求失败，请检查服务端 OAuth 配置。');
    }
  }
  return {
    async start(id: string, redirect: string) {
      prune();
      const connector = configured(id);
      if (!connector?.url) throw new InputError('请先保存并启用 SSO HTTP 连接器。');
      const resource = endpoint(connector.url);
      const pinned = resolveBootstrapCredential('AFK_CONNECTOR_SSO_RESOURCE_URL', env);
      const authUrl = resolveBootstrapCredential('AFK_CONNECTOR_SSO_AUTHORIZATION_URL', env);
      const tokenUrl = resolveBootstrapCredential('AFK_CONNECTOR_SSO_TOKEN_URL', env);
      const issuer = endpoint(
        resolveBootstrapCredential('AFK_CONNECTOR_SSO_ISSUER_URL', env)
        || (tokenUrl ? endpoint(tokenUrl).origin : resource.origin),
      );
      // Cross-origin grants require an exact resource configured by the operator.
      if (pinned ? endpoint(pinned).href !== resource.href : issuer.origin !== resource.origin) {
        throw new InputError('此连接器地址未在服务端配置为 SSO 资源。');
      }
      let clientId = resolveBootstrapCredential('AFK_CONNECTOR_SSO_CLIENT_ID', env);
      let metadata: Record<string, unknown> = {};
      if (!authUrl || !tokenUrl || !clientId) {
        const path = issuer.pathname === '/' ? '' : issuer.pathname;
        metadata = await oauthJson(`${issuer.origin}/.well-known/oauth-authorization-server${path}`);
        if (endpoint(metadata.issuer).href !== issuer.href) throw new InputError('SSO 发行者不匹配。');
        const methods = metadata.code_challenge_methods_supported;
        if (methods !== undefined && (!Array.isArray(methods) || !methods.includes('S256'))) {
          throw new InputError('SSO 服务不支持 PKCE S256。');
        }
      }
      function discovered(raw: unknown) {
        const url = endpoint(raw);
        if (url.origin !== issuer.origin) throw new InputError('SSO 发现的端点必须与发行者同源。');
        return url;
      }
      const auth = authUrl ? endpoint(authUrl) : discovered(metadata.authorization_endpoint);
      const token = tokenUrl ? endpoint(tokenUrl) : discovered(metadata.token_endpoint);
      if (!pinned && token.origin !== resource.origin) throw new InputError('SSO 资源与令牌端点不匹配。');
      if (!clientId) {
        if (!metadata.registration_endpoint) throw new InputError('SSO 服务未提供动态注册，请配置客户端 ID。');
        const registration = await oauthJson(discovered(metadata.registration_endpoint).href, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_name: 'AFK Web', redirect_uris: [redirect], grant_types: ['authorization_code'],
            response_types: ['code'], token_endpoint_auth_method: 'none' }),
        });
        if (typeof registration.client_id !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(registration.client_id)
          || registration.client_secret || (registration.token_endpoint_auth_method ?? 'none') !== 'none') {
          throw new InputError('SSO 动态注册未返回有效的公共客户端。');
        }
        clientId = registration.client_id;
      }
      if (configured(id)?.url !== connector.url) throw new InputError('SSO 连接器已变更，请重试。');
      for (const [key, flow] of flows) if (flow.id === id) flows.delete(key);
      const flowId = nonce(), state = nonce(), verifier = nonce();
      auth.search = new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: redirect, state,
        code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      }).toString();
      flows.set(flowId, { id, url: connector.url, state, verifier, redirect, tokenUrl: token.href, clientId,
        expires: Date.now() + flowLifetime, status: 'pending' });
      return { flowId, authorizationUrl: auth.href };
    },
    async callback(params: URLSearchParams) {
      prune();
      const state = params.get('state');
      if (!state || params.getAll('state').length !== 1) return false;
      const entry = [...flows].find(([, flow]) => flow.state === state);
      if (!entry) return false;
      const [key, flow] = entry;
      delete flow.state; // Consume before any await, including failed exchanges.
      const code = params.get('code');
      try {
        if (!code || params.has('error') || params.getAll('code').length !== 1 || code.length > 4096) return false;
        if (configured(flow.id)?.url !== flow.url) return false;
        const { access_token: token, expires_in: ttl = 3600, token_type: type = 'Bearer' } = await oauthJson(flow.tokenUrl, {
          method: 'POST',
          body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: flow.clientId,
            redirect_uri: flow.redirect, code_verifier: flow.verifier }),
        });
        if (typeof token !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(token) || typeof type !== 'string' || !/^bearer$/i.test(type)
          || typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0 || flows.get(key) !== flow || flow.expires <= Date.now()
          || configured(flow.id)?.url !== flow.url) return false;
        if (!recordConnectorVerification(flow.id, true)) return false;
        const grant: StoredSsoGrant = { url: flow.url, token, expires: Date.now() + Math.min(ttl, 86400) * 1000 };
        vault.set(flow.id, grant);
        try {
          resolveSsoStore(env)?.setSecret(SSO_SECRET_NAMESPACE, ssoSecretKey(flow.id), JSON.stringify(grant));
        } catch {
          // Keep in-memory grant active if store is temporarily unavailable.
        }
        flow.status = 'verified';
        return true;
      } catch {
        return false;
      } finally {
        flow.verifier = '';
        if (flow.status !== 'verified') flow.status = 'failed';
      }
    },
    status(flowId: string) {
      prune();
      const flow = flows.get(flowId);
      const status = !flow || (flow.status === 'verified' && !ssoCredential(flow.id, flow.url)) ? 'failed' : flow.status;
      return { status, message: messages[status] };
    },
  };
}
