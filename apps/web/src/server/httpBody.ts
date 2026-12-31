import type { IncomingMessage, ServerResponse } from 'node:http';

export type JsonBodyResult<T = unknown> =
  | { ok: true; data: T; length: number }
  | { ok: false; status: 400 | 413 | 415; error?: string };

export interface ReadJsonBodyOptions {
  /** Allow exact `application/json` or also parameters like `; charset=utf-8`. Defaults to true. */
  allowCharset?: boolean;
  /** Allow missing Content-Type header when body may be empty. Defaults to false. */
  allowMissingContentType?: boolean;
  /** Return `{ ok: true, data: emptyValue, length: 0 }` when the body is empty. */
  allowEmpty?: boolean;
  emptyValue?: unknown;
  /** Reject non-object or array JSON payloads with 400. */
  requireObject?: boolean;
  /** Error message returned on invalid JSON. */
  invalidJsonMessage?: string;
}

export async function readJsonBody<T = unknown>(
  req: IncomingMessage,
  maxBytes: number,
  options: ReadJsonBodyOptions = {},
): Promise<JsonBodyResult<T>> {
  const contentType = req.headers['content-type'] ?? '';
  const typeValid = options.allowMissingContentType && !contentType
    ? true
    : options.allowCharset === false
      ? contentType === 'application/json'
      : /^application\/json(?:\s*;|$)/i.test(contentType);
  if (!typeValid) {
    return { ok: false, status: 415 };
  }

  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buf.length;
    if (length > maxBytes) {
      return { ok: false, status: 413 };
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  if (length === 0 || (options.allowEmpty && !raw.trim())) {
    if (options.allowEmpty) {
      return { ok: true, data: (options.emptyValue ?? {}) as T, length };
    }
    return { ok: false, status: 400, error: options.invalidJsonMessage };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, status: 400, error: options.invalidJsonMessage };
  }

  if (options.requireObject && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))) {
    return { ok: false, status: 400, error: options.invalidJsonMessage };
  }

  return { ok: true, data: parsed as T, length };
}

export function checkCsrf(
  req: IncomingMessage,
  res: ServerResponse,
  csrf: string,
  skipAuth: boolean,
  reply: (status: number, data?: unknown) => void,
): boolean {
  if (req.headers['x-afk-csrf'] !== csrf) {
    void res;
    reply(403, skipAuth ? { code: 'stale_local_session' } : undefined);
    return false;
  }
  return true;
}
