import { describe, expect, it } from 'vitest';
import {
  checkProposalToolParameterPaths,
  compileProposalToolSchema,
  validateProposalToolCases,
  type ProposalToolSchema,
} from './proposal-tool-schema.js';

describe('shared proposal tool schemas', () => {
  it('validates inputs without coercing or removing parameters', () => {
    const validate = compileProposalToolSchema({ type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false });
    expect(validate({ count: 2 })).toBe(true);
    const input = { count: '2', extra: true };
    expect(validate(input)).toBe(false);
    expect(input).toEqual({ count: '2', extra: true });
    expect(() => checkProposalToolParameterPaths({ nested: [{ '/private': 'value' }] })).toThrow('absolute paths');
    expect(() => checkProposalToolParameterPaths({ nested: ['relative/file'] })).not.toThrow();
  });

  it.each([
    { $ref: 'file:///private/schema' }, { $dynamicRef: '#input' }, { type: 'object', patternProperties: { '.*': {} } },
    { type: 'string', pattern: '(a+)+' }, { type: 'string', description: 'x'.repeat(8192) },
    Array.from({ length: 18 }).reduce<ProposalToolSchema>(schema => ({ type: 'object', properties: { nested: schema } }), {}),
  ])('preserves bounded schema restrictions %#', schema => {
    expect(() => compileProposalToolSchema(schema)).toThrow();
  });

  it('requires two distinct normal cases and schema-invalid refusal cases', () => {
    const base = {
      existingTools: [],
      inputSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
      dependencies: [],
      permissions: [],
      timeoutMs: 1000,
      sideEffects: 'none' as const,
      idempotency: 'pure',
      recovery: 'retry',
      source: 'return { ok: true };',
    };
    expect(() => validateProposalToolCases({
      ...base,
      tests: [
        { kind: 'normal', input: '{"count":1}', expected: '{"ok":true}' },
        { kind: 'normal', input: '{"count":2}', expected: '{"ok":true}' },
        { kind: 'refusal', input: '{"count":"bad"}', expected: '{"error":"invalid"}' },
      ],
    })).not.toThrow();
    expect(() => validateProposalToolCases({
      ...base,
      tests: [
        { kind: 'normal', input: '{"count":1}', expected: '{"ok":true}' },
        { kind: 'normal', input: '{"count":1}', expected: '{"ok":true}' },
        { kind: 'refusal', input: '{"count":"bad"}', expected: '{"error":"invalid"}' },
      ],
    })).toThrow(/two distinct/i);
    expect(() => validateProposalToolCases({
      ...base,
      tests: [
        { kind: 'normal', input: '{"count":1}', expected: '{"ok":true}' },
        { kind: 'normal', input: '{"count":2}', expected: '{"ok":true}' },
        { kind: 'refusal', input: '{"count":3}', expected: '{"error":"invalid"}' },
      ],
    })).toThrow(/schema-invalid/i);
  });
});
