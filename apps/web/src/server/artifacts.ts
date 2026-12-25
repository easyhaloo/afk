import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
export const ARTIFACT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

const MIME_BY_EXT: Record<string, { mime: string; sandbox?: boolean }> = {
  '.pdf': { mime: 'application/pdf' },
  '.html': { mime: 'text/html; charset=utf-8', sandbox: true },
  '.htm': { mime: 'text/html; charset=utf-8', sandbox: true },
  '.png': { mime: 'image/png' },
  '.svg': { mime: 'image/svg+xml', sandbox: true },
  '.csv': { mime: 'text/csv; charset=utf-8' },
  '.md': { mime: 'text/markdown; charset=utf-8' },
  '.txt': { mime: 'text/plain; charset=utf-8' },
};

export interface ArtifactMeta {
  name: string;
  size: number;
  updatedAt: number;
  mime: string;
  url: string;
}

export function defaultArtifactsDir(): string {
  return path.join(homedir(), '.afk', 'storage', 'web', 'artifacts');
}

export function assertValidArtifactName(name: string): { name: string; ext: string; mime: string; sandbox: boolean } {
  const trimmed = name.trim();
  if (!ARTIFACT_NAME_RE.test(trimmed) || trimmed.includes('..')) {
    throw new Error('Invalid artifact filename.');
  }
  const ext = path.extname(trimmed).toLowerCase();
  const entry = MIME_BY_EXT[ext];
  if (!entry) {
    throw new Error(`Unsupported artifact type: ${ext || '(none)'}`);
  }
  return { name: trimmed, ext, mime: entry.mime, sandbox: Boolean(entry.sandbox) };
}

function resolveSafePath(dir: string, name: string): string {
  const root = path.resolve(dir);
  const full = path.resolve(root, name);
  if (!full.startsWith(root + path.sep)) {
    throw new Error('Artifact path escapes sandbox directory.');
  }
  return full;
}

export function ensureArtifactsDir(dir = defaultArtifactsDir()): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function saveArtifact(name: string, content: string | Uint8Array, dir = defaultArtifactsDir()): ArtifactMeta {
  const info = assertValidArtifactName(name);
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
  if (bytes.byteLength > MAX_ARTIFACT_BYTES) {
    throw new Error(`Artifact exceeds maximum size (${MAX_ARTIFACT_BYTES} bytes).`);
  }
  const root = ensureArtifactsDir(dir);
  const target = resolveSafePath(root, info.name);
  writeFileSync(target, bytes, { mode: 0o600 });
  const stat = statSync(target);
  return {
    name: info.name,
    size: stat.size,
    updatedAt: Math.round(stat.mtimeMs),
    mime: info.mime,
    url: `/api/artifacts/${encodeURIComponent(info.name)}`,
  };
}

export function readArtifact(name: string, dir = defaultArtifactsDir()): {
  name: string;
  mime: string;
  sandbox: boolean;
  bytes: Buffer;
} | undefined {
  const info = assertValidArtifactName(name);
  const target = resolveSafePath(dir, info.name);
  try {
    const stat = statSync(target);
    if (!stat.isFile() || stat.size > MAX_ARTIFACT_BYTES) return undefined;
    return {
      name: info.name,
      mime: info.mime,
      sandbox: info.sandbox,
      bytes: readFileSync(target),
    };
  } catch {
    return undefined;
  }
}

export function listArtifacts(dir = defaultArtifactsDir()): ArtifactMeta[] {
  try {
    const root = path.resolve(dir);
    return readdirSync(root)
      .flatMap(entry => {
        try {
          const info = assertValidArtifactName(entry);
          const stat = statSync(resolveSafePath(root, info.name));
          if (!stat.isFile()) return [];
          return [{
            name: info.name,
            size: stat.size,
            updatedAt: Math.round(stat.mtimeMs),
            mime: info.mime,
            url: `/api/artifacts/${encodeURIComponent(info.name)}`,
          }];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}
