import { redactUtf8 } from '@afk/runtime/infrastructure/observability/local-evidence-store';
import { stripVTControlCharacters } from 'node:util';

export function redact(text: string): string {
  const plain = stripVTControlCharacters(text)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(/\b(?:Bearer|Basic)\s+\S+|\b(?:glpat-|ya29\.|ntn_|secret_(?=[\w-]{20}))[\w.-]+/gi, '[redacted]')
    .replace(/((?:api[_-]?key|token|secret(?:[_-]?key)?|password|passwd|authorization)["']?\s*[=:]\s*)(?:"[^"\n]*"|'[^'\n]*'|\S+)/gi, '$1[redacted]');
  return Buffer.from(redactUtf8(Buffer.from(plain)).bytes).toString('utf8');
}
