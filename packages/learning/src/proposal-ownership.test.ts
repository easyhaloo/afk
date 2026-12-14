import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { proposalOwnershipRegistrationSchema } from './proposal-ownership.js';

const digest = 'a'.repeat(64);
const commit = 'b'.repeat(40);

function validRegistration() {
  const operationId = randomUUID();
  return {
    ownership: {
      operationId,
      engine: 'docker' as const,
      containerName: `afk-frozen-${operationId}`,
      baseImageId: `sha256:${'c'.repeat(64)}`,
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
      checkId: 'behavior-1',
      checkDigest: digest,
      version: 'proposed' as const,
      configurationDigest: digest,
      commit,
      inventoryDigest: digest,
      artifactDigest: digest,
      artifactPath: 'scripts/asset.js',
      workspaceId: 'owned:workspace',
      runId: 'validation:independent',
    },
  };
}

describe('proposal ownership registration schema', () => {
  it('accepts valid immutable proposal ownership registration', () => {
    const entry = validRegistration();
    expect(proposalOwnershipRegistrationSchema.parse(entry)).toEqual(entry);
  });

  it.each([
    (entry: ReturnType<typeof validRegistration>) => ({ ...entry, extra: true }),
    (entry: ReturnType<typeof validRegistration>) => ({ ...entry, ownership: { ...entry.ownership, operationId: 'invalid' } }),
    (entry: ReturnType<typeof validRegistration>) => ({ ...entry, ownership: { ...entry.ownership, engine: 'podman' } }),
    (entry: ReturnType<typeof validRegistration>) => ({ ...entry, ownership: { ...entry.ownership, containerName: 'foreign-container' } }),
    (entry: ReturnType<typeof validRegistration>) => ({ ...entry, check: { ...entry.check, artifactPath: '../escape' } }),
    (entry: ReturnType<typeof validRegistration>) => ({ ...entry, check: { ...entry.check, artifactPath: '/absolute' } }),
    (entry: ReturnType<typeof validRegistration>) => ({ ...entry, check: { ...entry.check, artifactPath: 'nested\\asset.js' } }),
    (entry: ReturnType<typeof validRegistration>) => ({ ...entry, check: { ...entry.check, artifactPath: '.git/config' } }),
    (entry: ReturnType<typeof validRegistration>) => ({ ...entry, check: { ...entry.check, artifactPath: '.GIT/config' } }),
    (entry: ReturnType<typeof validRegistration>) => ({ ...entry, check: { ...entry.check, version: 'unknown' } }),
    (entry: ReturnType<typeof validRegistration>) => ({ ...entry, check: { ...entry.check, commit: 'main' } }),
    (entry: ReturnType<typeof validRegistration>) => ({ ...entry, check: { ...entry.check, checkDigest: 'invalid' } }),
  ])('rejects malformed proposal ownership (%#)', mutate => {
    expect(() => proposalOwnershipRegistrationSchema.parse(mutate(validRegistration()))).toThrow();
  });
});
