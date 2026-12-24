import { describe, expect, it } from 'vitest';
import { MANUS_CONNECTOR_CATALOG, MANUS_CONNECTOR_CATEGORIES } from './manusConnectors.js';

describe('MANUS_CONNECTOR_CATALOG', () => {
  it('contains unique IDs and valid required fields for all entries', () => {
    expect(MANUS_CONNECTOR_CATALOG.length).toBeGreaterThanOrEqual(400);
    const ids = new Set<string>();
    for (const entry of MANUS_CONNECTOR_CATALOG) {
      expect(entry.id).toBeTruthy();
      expect(ids.has(entry.id)).toBe(false);
      ids.add(entry.id);
      expect(entry.name.trim().length).toBeGreaterThan(0);
      expect(MANUS_CONNECTOR_CATEGORIES).toContain(entry.category);
      for (const url of [entry.websiteUrl, entry.docsUrl, entry.privacyUrl]) {
        if (url) {
          expect(() => new URL(url)).not.toThrow();
          expect(url.startsWith('https://') || url.startsWith('http://')).toBe(true);
        }
      }
    }
  });

  it('replaces directory placeholders rather than duplicating the new providers', () => {
    for (const name of ['Hugging Face', 'Airtable', 'GitLab', 'Railway', 'ClickUp', 'Sanity', 'Amplitude', 'Grafana']) {
      const entries = MANUS_CONNECTOR_CATALOG.filter(item => item.name.toLowerCase() === name.toLowerCase());
      expect(entries).toEqual([expect.objectContaining({ name, implemented: true })]);
    }
  });

  it('marks only supported integrations as implemented and keeps unimplemented connectors honest', () => {
    const gmail = MANUS_CONNECTOR_CATALOG.find(item => item.pluginId === 'connector.gmail');
    const notion = MANUS_CONNECTOR_CATALOG.find(item => item.pluginId === 'connector.notion');
    expect(gmail?.implemented).toBe(true);
    expect(notion?.implemented).toBe(true);
    const implemented = MANUS_CONNECTOR_CATALOG.filter(item => item.implemented);
    expect(implemented).toHaveLength(34);
    expect(MANUS_CONNECTOR_CATALOG.find(e => e.id === 'google-workspace')?.implemented).toBe(false);
    expect(implemented.map(entry => entry.id).sort()).toEqual([
      'airtable', 'amplitude', 'atlassian', 'canva', 'clickup', 'cloudflare', 'context7', 'datadog', 'figma', 'fireflies', 'gitlab', 'gmail', 'google-calendar', 'google-drive', 'grafana', 'granola', 'hugging-face',
      'intercom', 'linear', 'miro', 'neon', 'netlify', 'notion', 'paypal', 'postman', 'prisma', 'railway', 'sanity', 'sentry',
      'square', 'stripe', 'vercel', 'webflow', 'zapier',
    ]);
    expect(MANUS_CONNECTOR_CATALOG.some(entry => ['prisma-postgres', 'paypal-for-business', 'fireflies-ai'].includes(entry.id))).toBe(false);
    for (const entry of implemented) expect(entry.pluginId).toBe(`connector.${entry.id}`);
  });
});
