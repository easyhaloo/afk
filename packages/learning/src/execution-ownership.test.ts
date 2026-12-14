import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  factOwnershipRegistrationSchema,
  factWorkspaceSchema,
  learningExecutionBindingSchema,
  learningExecutionOwnershipSchema,
} from './execution-ownership.js';

const digest = 'a'.repeat(64);
const baseImageId = `sha256:${'b'.repeat(64)}`;

function validRegistration() {
  const operationId = randomUUID();
  return {
    ownership: {
      operationId,
      engine: 'docker' as const,
      containerName: `afk-frozen-${operationId}`,
      baseImageId,
      inputDigest: digest,
      contextDigest: digest,
    },
    binding: {
      scope: 'github:acme/api',
      candidateId: digest,
      candidateVersion: 1,
      evidenceDigest: digest,
    },
    check: {
      executionId: 'exec-1',
      checkerId: 'checker-1',
      checkerVersion: 'v1',
      configurationDigest: digest,
      authorizationDigest: digest,
      checkerDigest: digest,
      requestDigest: digest,
      targetDigest: digest,
      workspace: {
        kind: 'repository' as const,
        providerId: 'github',
        id: 'repo-1',
        cwd: '/tmp/workspace',
        revision: 'rev-1',
      },
      leaseId: 'lease-1',
    },
  };
}

describe('learning execution ownership schemas', () => {
  it('accepts valid execution binding, ownership, workspace, and registration', () => {
    const reg = validRegistration();
    expect(learningExecutionBindingSchema.parse(reg.binding)).toEqual(reg.binding);
    expect(learningExecutionOwnershipSchema.parse(reg.ownership)).toEqual(reg.ownership);
    expect(factWorkspaceSchema.parse(reg.check.workspace)).toEqual(reg.check.workspace);
    expect(factOwnershipRegistrationSchema.parse(reg)).toEqual(reg);
  });

  it('enforces containerName prefix, canonical absolute cwd, and strict fields', () => {
    const reg = validRegistration();
    expect(() => learningExecutionOwnershipSchema.parse({ ...reg.ownership, containerName: 'other' })).toThrow();
    expect(() => factWorkspaceSchema.parse({ ...reg.check.workspace, cwd: 'relative/path' })).toThrow();
    expect(() => factWorkspaceSchema.parse({ ...reg.check.workspace, cwd: '/tmp/a/../b' })).toThrow();
    expect(() => factOwnershipRegistrationSchema.parse({ ...reg, extra: true })).toThrow();
  });
});
