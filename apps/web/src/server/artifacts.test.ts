import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertValidArtifactName, listArtifacts, MAX_ARTIFACT_BYTES, readArtifact, saveArtifact } from './artifacts.js';

describe('isolated artifacts storage', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'afk-artifacts-test-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('rejects path traversal and disallowed extensions', () => {
    expect(() => assertValidArtifactName('../secret.pdf')).toThrow();
    expect(() => assertValidArtifactName('a/../b.pdf')).toThrow();
    expect(() => assertValidArtifactName('script.sh')).toThrow();
    expect(() => assertValidArtifactName('.hidden.pdf')).toThrow();
    expect(assertValidArtifactName('daily-summary_2026.pdf').mime).toBe('application/pdf');
    expect(assertValidArtifactName('report.html').sandbox).toBe(true);
  });

  it('saves, reads, and lists allowed artifacts inside the sandbox directory', () => {
    const saved = saveArtifact('summary.pdf', Buffer.from('%PDF-1.4\n'), dir);
    expect(saved.url).toBe('/api/artifacts/summary.pdf');
    const loaded = readArtifact('summary.pdf', dir);
    expect(loaded?.mime).toBe('application/pdf');
    expect(loaded?.bytes.toString('utf8')).toBe('%PDF-1.4\n');
    expect(listArtifacts(dir).map(item => item.name)).toEqual(['summary.pdf']);
  });

  it('rejects artifacts exceeding the size limit', () => {
    const huge = Buffer.alloc(MAX_ARTIFACT_BYTES + 1, 0x41);
    expect(() => saveArtifact('huge.pdf', huge, dir)).toThrow(/maximum size/i);
  });
});
