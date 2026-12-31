import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { readJsonBody } from './httpBody.js';

function fakeRequest(body: string, contentType?: string): IncomingMessage {
  const stream = Readable.from(body ? [Buffer.from(body, 'utf8')] : []) as IncomingMessage;
  stream.headers = contentType !== undefined ? { 'content-type': contentType } : {};
  return stream;
}

describe('readJsonBody', () => {
  it('parses valid JSON bodies with optional charset', async () => {
    const result = await readJsonBody<{ hello: string }>(
      fakeRequest('{"hello":"world"}', 'application/json; charset=utf-8'),
      1024,
    );
    expect(result).toEqual({ ok: true, data: { hello: 'world' }, length: 17 });
  });

  it('rejects unsupported content types with 415', async () => {
    const result = await readJsonBody(fakeRequest('{"a":1}', 'text/plain'), 1024);
    expect(result).toEqual({ ok: false, status: 415 });
  });

  it('enforces exact application/json when allowCharset is false', async () => {
    const result = await readJsonBody(fakeRequest('{"a":1}', 'application/json; charset=utf-8'), 1024, {
      allowCharset: false,
    });
    expect(result).toEqual({ ok: false, status: 415 });
  });

  it('rejects oversized bodies with 413', async () => {
    const result = await readJsonBody(fakeRequest('{"a":"1234567890"}', 'application/json'), 5);
    expect(result).toEqual({ ok: false, status: 413 });
  });

  it('handles empty bodies according to allowEmpty option', async () => {
    const rejected = await readJsonBody(fakeRequest('', 'application/json'), 1024);
    expect(rejected).toEqual({ ok: false, status: 400, error: undefined });

    const allowed = await readJsonBody(fakeRequest('', 'application/json'), 1024, {
      allowEmpty: true,
      emptyValue: { default: true },
    });
    expect(allowed).toEqual({ ok: true, data: { default: true }, length: 0 });
  });

  it('rejects arrays and primitives when requireObject is true', async () => {
    const arr = await readJsonBody(fakeRequest('[1,2]', 'application/json'), 1024, { requireObject: true });
    expect(arr.ok).toBe(false);
    if (!arr.ok) expect(arr.status).toBe(400);
  });
});
