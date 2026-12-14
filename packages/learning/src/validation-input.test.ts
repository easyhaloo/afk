import { describe, expect, it } from 'vitest';
import {
  lessonQaConfigurationSchema,
  lessonRepairBindingSchema,
  lessonRepairConfigurationSchema,
  parseLearningValidationInput,
} from './validation-input.js';

const request = { scope: 'github:acme/api', candidateId: 'a'.repeat(64), expectedVersion: 1, checkerId: 'checker' };
const digest = 'b'.repeat(64);
const commit = 'c'.repeat(40);

describe('shared validation request boundary', () => {
  it('accepts only the four owned data fields, including null-prototype JSON objects', () => {
    expect(parseLearningValidationInput(request)).toEqual({ success: true, data: request });
    expect(parseLearningValidationInput(Object.assign(Object.create(null), request))).toEqual({ success: true, data: request });
    expect(parseLearningValidationInput(Object.create(request))).toBeUndefined();
  });

  it.each(Object.keys(request))('rejects an accessor without reading it (%s)', field => {
    let reads = 0;
    const input = Object.defineProperty({ ...request }, field, { enumerable: true, get: () => { reads++; throw new Error('getter invoked'); } });
    expect(parseLearningValidationInput(input)).toBeUndefined();
    expect(reads).toBe(0);
  });

  it.each([null, [], 'request', {}, { ...request, passed: true }, { ...request, [Symbol('hidden')]: true },
    { ...request, expectedVersion: 0 }, { ...request, expectedVersion: Infinity }, { ...request, candidateId: '../unsafe' },
    Object.defineProperty({ ...request }, 'checkerId', { value: 'checker', enumerable: false }),
  ])('rejects malformed or additional input (%#)', input => {
    expect(parseLearningValidationInput(input)?.success).not.toBe(true);
  });

  it('validates lesson QA and repair configuration/binding schemas', () => {
    const repair = {
      failure: { runId: 'run-fail', root: '/tmp/audit-fail', auditDigest: digest },
      fix: { runId: 'run-fix', root: '/tmp/audit-fix', auditDigest: digest },
    };
    expect(lessonRepairConfigurationSchema.parse(repair)).toEqual(repair);
    expect(lessonQaConfigurationSchema.parse({
      scope: 'github:acme/api',
      workItemId: 'github:acme/api#1',
      runId: 'qa-run-1',
      targetRevision: commit,
      root: '/tmp/audit-qa',
      auditDigest: digest,
      repair,
    }).runId).toBe('qa-run-1');
    expect(lessonRepairBindingSchema.parse({
      failure: { runId: 'run-fail', auditDigest: digest, auditHead: digest, auditSequence: 1 },
      fix: { runId: 'run-fix', auditDigest: digest, auditHead: digest, auditSequence: 2 },
      failureEventId: 'evt-fail',
      fixCommitEventId: 'evt-commit',
      fixCompletionEventId: 'evt-complete',
    }).fixCompletionEventId).toBe('evt-complete');
    expect(() => lessonQaConfigurationSchema.parse({
      scope: 'github:acme/api',
      workItemId: 'github:acme/api#1',
      runId: 'qa-run-1',
      targetRevision: 'main',
      root: 'relative/audit',
      auditDigest: digest,
    })).toThrow();
  });
});
