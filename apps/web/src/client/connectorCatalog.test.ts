import { describe, expect, it } from 'vitest';
import { CONNECTOR_CATALOG, CONNECTOR_CATEGORIES } from './connectorCatalog.js';

describe('CONNECTOR_CATALOG', () => {
  it('contains unique IDs and valid required fields for all implemented entries', () => {
    expect(CONNECTOR_CATALOG.length).toBeGreaterThan(0);
    const ids = new Set<string>();
    for (const entry of CONNECTOR_CATALOG) {
      expect(entry.id).toBeTruthy();
      expect(ids.has(entry.id)).toBe(false);
      ids.add(entry.id);
      expect(entry.name.trim().length).toBeGreaterThan(0);
      expect(CONNECTOR_CATEGORIES).toContain(entry.category);
      expect(entry.implemented).toBe(true);
      expect(entry.pluginId).toBe(`connector.${entry.id}`);
      for (const url of [entry.websiteUrl, entry.docsUrl, entry.privacyUrl]) {
        if (url) {
          expect(() => new URL(url)).not.toThrow();
          expect(url.startsWith('https://') || url.startsWith('http://')).toBe(true);
        }
      }
    }
  });

  it('includes all supported integrations without unimplemented placeholders', () => {
    const gmail = CONNECTOR_CATALOG.find(item => item.pluginId === 'connector.gmail');
    const notion = CONNECTOR_CATALOG.find(item => item.pluginId === 'connector.notion');
    expect(gmail?.implemented).toBe(true);
    expect(notion?.implemented).toBe(true);
    expect(CONNECTOR_CATALOG.map(entry => entry.id).sort()).toEqual([
      'airtable', 'amplitude', 'atlassian', 'canva', 'clickup', 'cloudflare', 'context7', 'datadog', 'figma', 'fireflies', 'github', 'gitlab', 'gmail', 'google-calendar', 'google-drive', 'grafana', 'granola', 'hugging-face',
      'intercom', 'linear', 'miro', 'neon', 'netlify', 'notion', 'paypal', 'postman', 'prisma', 'railway', 'sanity', 'sentry',
      'square', 'stripe', 'vercel', 'webflow', 'zapier',
    ]);
    expect(CONNECTOR_CATALOG.some(entry => ['google-workspace', 'prisma-postgres', 'paypal-for-business', 'fireflies-ai'].includes(entry.id))).toBe(false);
  });
});
