import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';
import { DISTILLATION_LIMITS, evidenceRefSchema, type EvidenceRef } from './contracts.js';

function redactUtf8Bytes(input: Uint8Array): Uint8Array {
  const original = Buffer.from(input).toString('utf8');
  const redacted = original
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#"'<>\\]*@/gi, '$1')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, '[redacted:github-token]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[redacted:github-token]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[redacted:api-key]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted:aws-access-key]')
    .replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*)[^\s'"`]+/gi, '$1[redacted]')
    .replace(/("(?:api[_-]?key|token|secret|password)"\s*:\s*")(?:\\.|[^"\\])*"/gi, '$1[redacted]"')
    .replace(/(Authorization:\s*Bearer\s+)[^\s]+/gi, '$1[redacted]');
  return Buffer.from(redacted, 'utf8');
}

const sourceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
  .refine(value => Buffer.from(redactUtf8Bytes(Buffer.from(value))).toString('utf8') === value, 'Source identity contains credentials');
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const completeness = z.enum(['complete', 'partial']);
const kind = z.enum(['audit', 'journal', 'session']);
const rangeSchema = z.object({ start: z.number().int().positive(), end: z.number().int().positive() }).strict()
  .refine(value => value.end >= value.start, 'Invalid message range');

export interface EvidenceEntry {
  readonly ref: Readonly<EvidenceRef>;
  readonly content: string;
  readonly position: Readonly<{ sourceId: string; messageIndex: number; line?: number; timestamp?: string; auditSequence?: number; workItemDigest?: string }>;
}

export interface EvidenceSource {
  readonly id: string;
  readonly kind: 'audit' | 'journal' | 'session';
  readonly sourceDigest?: string;
  readonly completeness: 'complete' | 'partial';
  readonly messageCount: number;
  readonly range?: Readonly<{ start: number; end: number }>;
}

export interface EvidencePack {
  readonly version: 1;
  readonly digest: string;
  readonly completeness: 'complete' | 'partial';
  readonly sources: readonly EvidenceSource[];
  readonly entries: readonly EvidenceEntry[];
  readonly warnings: readonly string[];
}

const packSchema = z.object({
  version: z.literal(1), digest: digestSchema, completeness,
  sources: z.array(z.object({ id: sourceId, kind, sourceDigest: digestSchema.optional(), completeness,
    messageCount: z.number().int().nonnegative(), range: rangeSchema.optional() }).strict()).max(64),
  entries: z.array(z.object({ ref: evidenceRefSchema, content: z.string().min(1), position: z.object({
    sourceId, messageIndex: z.number().int().positive(), line: z.number().int().positive().optional(),
    timestamp: z.string().max(128).optional(), auditSequence: z.number().int().positive().optional(), workItemDigest: digestSchema.optional(),
  }).strict() }).strict()).max(4096),
  warnings: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}:(?:missing|invalid-audit|malformed-jsonl|no-messages|message-shard)$/)).max(128),
}).strict();

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(',')}}`;
}

function hash(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

/** Redacts credentials, emails, IPs, URLs, and filesystem paths from untrusted evidence text. */
export function redactEvidenceText(value: string): string {
  const protectedText = value
    .replace(/-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, '[redacted:private-key]')
    .replace(/\b(?:https?|ssh):\/\/(?:[^\s<>"'`\\]|\\&)+/gi, '[redacted:url]')
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, '[redacted:authorization]')
    .replace(/((?:(?<![\w-])[\w-]*(?:token|secret|password|passwd)|api[_-]?key|authorization)\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;'"`\\{}\[\]]+)/gi, '$1[redacted]')
    .replace(/("(?:[\w-]*(?:token|secret|password|passwd)|api[_-]?key|authorization)"\s*:\s*")(?:\\.|[^"\\])*"/gi, '$1[redacted]"')
    .replace(/(\b(?:user(?:[_-]?(?:name|id))?|login|account(?:[_-]?(?:id|name))?|e[_-]?mail)\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;'"`\\{}\[\]]+)/gi, '$1[redacted]')
    .replace(/("(?:user(?:[_-]?(?:name|id))?|login|account(?:[_-]?(?:id|name))?|e[_-]?mail)"\s*:\s*")(?:\\.|[^"\\])*"/gi, '$1[redacted]"')
    .replace(/\b[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9.-]*[A-Z0-9])?\.[A-Z]{2,}\b/gi, '[redacted:email]')
    .replace(/(?:(?<![\w:])|(?<=\w:))(?:[a-f\d]{0,4}:){2,}[a-f\d]*(?:\.\d{1,3}){0,3}(?:%[\w.-]+)?(?![\w:])/gi, address => isIP(address) === 6 ? '[redacted:ip]' : address)
    .replace(/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])/g, address => isIP(address) === 4 ? '[redacted:ip]' : address)
    .replace(/\b[A-Za-z]:[\\/][^\s"'<>`,;{}\[\]]*/g, '[redacted:path]')
    .replace(/(?<![\w:])\/(?:[^\s"'<>\\,;{}\[\]]+\/?)+/g, (path, offset: number, text: string) =>
      /\b(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE)\s+$/i.test(text.slice(0, offset)) ? path : '[redacted:path]');
  return Buffer.from(redactUtf8Bytes(Buffer.from(protectedText))).toString('utf8');
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactEvidenceText(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redactEvidenceText(key),
    /^(?:[\w-]*(?:token|secret|password|passwd)|secrets|credentials|api[_-]?key|authorization|private[_-]?key|user(?:[_-]?(?:name|id))?|login|account(?:[_-]?(?:id|name))?|e[_-]?mail)$/i.test(key) ? '[redacted]' : redactValue(entry)]));
  return value;
}

function locator(position: EvidenceEntry['position']): string {
  return `source:${position.sourceId}/messages/${position.messageIndex}`;
}

function entryDigest(entry: Omit<EvidenceEntry, 'ref'>, status: EvidenceSource['completeness']): string {
  return hash(stableJson({ ...entry, completeness: status }));
}

/** Validates an EvidencePack's schema, digests, source ranges, provenance, and redaction invariants. */
export function validateEvidencePack(input: unknown): EvidencePack {
  const pack = packSchema.parse(input);
  if (Buffer.byteLength(JSON.stringify(pack)) > DISTILLATION_LIMITS.evidenceBytes) throw new Error('Evidence pack exceeds byte limit');
  const { digest, ...body } = pack;
  if (hash(stableJson(body)) !== digest) throw new Error('Evidence pack digest mismatch');
  const sources = new Map(pack.sources.map(source => [source.id, source]));
  if (sources.size !== pack.sources.length || new Set(pack.entries.map(entry => entry.ref.id)).size !== pack.entries.length) throw new Error('Duplicate evidence identity');
  if (pack.warnings.some(warning => !sources.has(warning.split(':')[0]))) throw new Error('Warning references an unknown evidence source');
  for (const source of pack.sources) {
    const entries = pack.entries.filter(entry => entry.position.sourceId === source.id);
    const start = source.range?.start ?? 1;
    const end = source.range?.end ?? source.messageCount;
    if (end > source.messageCount || (source.messageCount > 0 && !source.sourceDigest)
      || entries.length !== Math.max(0, end - start + 1)
      || entries.some((entry, index) => entry.position.messageIndex !== start + index)) throw new Error('Invalid evidence message range');
    if ((!source.sourceDigest || !source.messageCount || (source.range && (start !== 1 || end !== source.messageCount))) && source.completeness !== 'partial') throw new Error('Invalid source completeness');
  }
  for (const entry of pack.entries) {
    const source = sources.get(entry.position.sourceId);
    if (!source || entry.ref.completeness !== source.completeness || entry.ref.locator !== locator(entry.position)
      || entry.ref.digest !== entryDigest({ content: entry.content, position: entry.position }, source.completeness)
      || entry.ref.id !== `evidence:${entry.ref.digest}`) throw new Error('Evidence entry digest or locator mismatch');
    if ((entry.position.workItemDigest !== undefined && source.kind !== 'audit')
      || entry.ref.authority !== (source.kind === 'audit' && source.completeness === 'complete' ? 'observed' : 'declared')
      || (source.kind === 'session' ? !['message', 'tool-result'].includes(entry.ref.kind) : entry.ref.kind !== 'audit')) throw new Error('Invalid evidence provenance');
    if (stableJson(redactValue(JSON.parse(entry.content))) !== entry.content || (entry.position.timestamp && redactEvidenceText(entry.position.timestamp) !== entry.position.timestamp)) throw new Error('Evidence contains unredacted content');
  }
  const status = !pack.entries.length || pack.warnings.length || pack.sources.some(source => source.completeness === 'partial') ? 'partial' : 'complete';
  if (pack.completeness !== status) throw new Error('Invalid evidence completeness');
  return freeze(pack);
}
