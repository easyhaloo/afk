import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sourceReadCheck, sourceReadPathSchema, type KnowledgeSourceReadGrant } from './source-read-grant.js';

const roots: string[] = [];
afterEach(() => {
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

describe('knowledge source read grant', () => {
  it('returns undefined when no grant file is configured and enforces canonical absolute paths', () => {
    expect(sourceReadCheck(undefined, 'github:acme/api', { targetRef: 'wiki:approval', evidenceDigest: 'a'.repeat(64) })).toBeUndefined();
    expect(sourceReadPathSchema.parse('/tmp/source.md')).toBe('/tmp/source.md');
    expect(() => sourceReadPathSchema.parse('relative/source.md')).toThrow();
    expect(() => sourceReadPathSchema.parse('/tmp/../source.md')).toThrow();
  });

  it('allows authorized paths from a private grant file and denies revoked, missing, or loose-permission grants', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'source-grant-')));
    roots.push(root);
    chmodSync(root, 0o700);
    const grantFile = join(root, 'grants.json');
    const publication = { targetRef: 'wiki:approval', evidenceDigest: 'a'.repeat(64) };
    const grant: KnowledgeSourceReadGrant = {
      scope: 'github:acme/api',
      targetRef: publication.targetRef,
      evidenceDigest: publication.evidenceDigest,
      revoked: false,
      paths: ['/tmp/allowed-source.md'],
    };
    const save = (grants: KnowledgeSourceReadGrant[]) => writeFileSync(grantFile, JSON.stringify({ version: 1, grants }), { mode: 0o600 });
    const check = sourceReadCheck(grantFile, 'github:acme/api', publication)!;

    expect(() => check('/tmp/allowed-source.md')).toThrow();
    save([grant]);
    expect(() => check()).not.toThrow();
    expect(() => check('/tmp/allowed-source.md')).not.toThrow();
    expect(() => check('/tmp/other-source.md')).toThrow('knowledge_source_read_denied');

    save([{ ...grant, revoked: true }]);
    expect(() => check('/tmp/allowed-source.md')).toThrow('knowledge_source_read_denied');

    save([grant]);
    chmodSync(grantFile, 0o644);
    expect(() => check('/tmp/allowed-source.md')).toThrow('private_file_required');
  });
});
