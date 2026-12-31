import { readJsonBody } from '../httpBody.js';
import type { RouteContext } from './types.js';

function sanitizeSettingValue(key: string, value: unknown): unknown {
  if (key !== 'browser_settings' || !value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  if (!record.agentConfigs || typeof record.agentConfigs !== 'object') return value;
  const sanitizedConfigs: Record<string, unknown> = {};
  for (const [id, cfg] of Object.entries(record.agentConfigs as Record<string, unknown>)) {
    sanitizedConfigs[id] = cfg && typeof cfg === 'object' ? { ...(cfg as Record<string, unknown>), apiKey: '' } : cfg;
  }
  return { ...record, agentConfigs: sanitizedConfigs };
}

export async function handleSettingsRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, url, store, storeNs, reply } = ctx;

  if (url.pathname === '/api/settings') {
    if (req.method === 'GET') {
      reply(200, {
        settings: store.getAllSettings(storeNs),
        secretKeys: store.listSecretKeys(storeNs),
      });
      return true;
    }
    if (req.method === 'PUT') {
      const parsed = await readJsonBody<{ key?: unknown; value?: unknown; settings?: unknown }>(req, 256 * 1024, {
        requireObject: true,
      });
      if (!parsed.ok) { reply(parsed.status); return true; }
      const payload = parsed.data;
      if (typeof payload.key === 'string' && payload.key.trim() && payload.key.length <= 200) {
        store.setSetting(storeNs, payload.key.trim(), sanitizeSettingValue(payload.key.trim(), payload.value));
      } else if (payload.settings && typeof payload.settings === 'object' && !Array.isArray(payload.settings)) {
        for (const [k, v] of Object.entries(payload.settings as Record<string, unknown>)) {
          if (!k.trim() || k.length > 200) { reply(400); return true; }
          store.setSetting(storeNs, k.trim(), sanitizeSettingValue(k.trim(), v));
        }
      } else {
        reply(400);
        return true;
      }
      reply(200, {
        settings: store.getAllSettings(storeNs),
        secretKeys: store.listSecretKeys(storeNs),
      });
      return true;
    }
  }

  if (url.pathname === '/api/settings/secret') {
    if (req.method === 'PUT') {
      const parsed = await readJsonBody<{ key?: unknown; value?: unknown }>(req, 16 * 1024, {
        requireObject: true,
      });
      if (!parsed.ok) { reply(parsed.status); return true; }
      const { key, value } = parsed.data;
      if (typeof key !== 'string' || !key.trim() || key.length > 200 || typeof value !== 'string' || value.length > 8192) {
        reply(400);
        return true;
      }
      store.setSecret(storeNs, key.trim(), value);
      reply(200, { ok: true, secretKeys: store.listSecretKeys(storeNs) });
      return true;
    }
    if (req.method === 'DELETE') {
      let key = url.searchParams.get('key')?.trim() ?? '';
      if (!key) {
        const parsed = await readJsonBody<{ key?: unknown }>(req, 4 * 1024, {
          allowMissingContentType: true,
          allowEmpty: true,
          emptyValue: {},
        });
        if (!parsed.ok) { reply(parsed.status); return true; }
        if (parsed.data && typeof parsed.data === 'object' && typeof parsed.data.key === 'string') {
          key = parsed.data.key.trim();
        }
      }
      if (!key || key.length > 200) { reply(400); return true; }
      store.deleteSecret(storeNs, key);
      reply(200, { ok: true, secretKeys: store.listSecretKeys(storeNs) });
      return true;
    }
  }

  return false;
}
