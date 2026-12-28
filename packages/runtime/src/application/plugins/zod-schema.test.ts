import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { zodToPluginConfigSchema } from './zod-schema.js';

describe('zodToPluginConfigSchema', () => {
  it('converts primitive, optional, default, enum, array, and nested object fields', () => {
    const schema = z.object({
      host: z.string().min(1),
      port: z.number().int().min(1).max(65535).default(22),
      enabled: z.boolean().optional(),
      mode: z.enum(['fast', 'safe']),
      tags: z.array(z.string()).min(1),
      meta: z.object({ region: z.string() }).optional(),
    }).strict();

    const json = zodToPluginConfigSchema(schema);
    expect(json).toEqual({
      type: 'object',
      properties: {
        host: { type: 'string', minLength: 1 },
        port: { type: 'integer', minimum: 1, maximum: 65535, default: 22 },
        enabled: { type: 'boolean' },
        mode: { type: 'string', enum: ['fast', 'safe'] },
        tags: { type: 'array', items: { type: 'string' } },
        meta: {
          type: 'object',
          properties: { region: { type: 'string' } },
          required: ['region'],
        },
      },
      required: ['host', 'mode', 'tags'],
    });
  });

  it('merges discriminated union object options and preserves enum choices', () => {
    const schema = z.discriminatedUnion('transport', [
      z.object({ transport: z.literal('cli'), command: z.string() }),
      z.object({ transport: z.literal('http'), endpoint: z.string(), token: z.string().optional() }),
    ]);

    const json = zodToPluginConfigSchema(schema);
    expect(json?.type).toBe('object');
    expect(json?.properties?.transport).toEqual({ type: 'string', enum: ['cli', 'http'] });
    expect(json?.properties?.command).toEqual({ type: 'string' });
    expect(json?.properties?.endpoint).toEqual({ type: 'string' });
    expect(json?.properties?.token).toEqual({ type: 'string' });
  });

  it('returns undefined for empty object schemas', () => {
    expect(zodToPluginConfigSchema(z.object({}))).toBeUndefined();
  });
});
