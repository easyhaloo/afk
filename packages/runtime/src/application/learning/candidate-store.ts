import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { TokenUsage } from '../../domain/agents/types.js';
import { openSqlite, transaction, type SqliteDatabase } from '../../infrastructure/storage/sqlite.js';
import { assertCandidateTransition, candidateStateSchema, DISTILLATION_LIMITS, learningScopeSchema,
  learningReplayRevisionSchema, parseDistillationOutput, type CandidateProposal, type CandidateState } from './contracts.js';
import { blockedReasonSchema, canonicalLearningJson, learningDigestSchema, learningIdentitySchema,
  prepareDistillationRequest, type DistillationSubmission, type PreparedDistillationRequest } from '@afk/learning/requests';
import { validateEvidencePack, type EvidencePack } from './evidence.js';
import { proposalOwnershipRegistrationSchema, type ProposalOwnershipRegistration } from '@afk/learning/proposal-ownership';
import { factOwnershipRegistrationSchema, type FactOwnershipRegistration } from '@afk/learning/execution-ownership';

const schema = `CREATE TABLE learning_ledger (
  kind TEXT NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK(bytes > 0), PRIMARY KEY(kind, key)
) STRICT, WITHOUT ROWID;`;
const cursorSchema = z.object({ sequence: z.number().int().nonnegative().safe(), head: learningDigestSchema }).strict();
const scanIdentitySchema = z.object({ scope: learningScopeSchema, runId: learningIdentitySchema, analyzerVersion: learningIdentitySchema }).strict();
const scanSchema = scanIdentitySchema.extend({ expectedCursor: cursorSchema.nullable(), cursor: cursorSchema,
  requests: z.array(z.unknown()).max(DISTILLATION_LIMITS.pendingRequests),
  sourceRoot: z.string().min(1).max(4096).refine(isAbsolute).optional() }).strict();
const logicalRef = learningIdentitySchema.refine(value => /^[a-z][a-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)
  && !value.split(/[/:]/).some(part => part === '.' || part === '..'), 'Expected logical reference');
const validationSchema = z.object({ candidateDigest: learningDigestSchema, evidenceDigest: learningDigestSchema,
  validatorVersion: learningIdentitySchema, passed: z.boolean(), results: z.array(blockedReasonSchema).min(1).max(32) }).strict();
const publicationSchema = z.object({ key: learningIdentitySchema, validatorVersion: learningIdentitySchema,
  targetRef: logicalRef, originalDigest: learningDigestSchema.nullable(), targetDigest: learningDigestSchema,
  recoveryRef: logicalRef }).strict();
const versionSchema = z.number().int().positive().safe();
const utcDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}, 'Expected a valid UTC calendar day');
const modelCallSchema = z.object({ day: utcDaySchema, callId: learningIdentitySchema,
  limit: z.number().int().nonnegative().safe() }).strict();
const analysisStartSchema = modelCallSchema.extend({ requestKey: learningDigestSchema,
  startedAt: z.string().datetime({ offset: true }) }).strict();
const analysisIdentitySchema = z.object({ analysisRunId: learningIdentitySchema, sessionId: learningIdentitySchema }).strict();
const usageCounterSchema = z.number().int().nonnegative().safe();
const analysisUsageSchema = z.object({ inputTokens: usageCounterSchema.optional(), outputTokens: usageCounterSchema.optional(),
  totalTokens: usageCounterSchema.optional() }).strict().refine(usage => Object.values(usage).some(value => value !== undefined),
  'Expected at least one known usage counter');
const analysisResultSchema = z.object({ status: z.enum(['succeeded', 'failed', 'cancelled']),
  finishedAt: z.string().datetime({ offset: true }), errorCode: z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/).optional(),
  usage: analysisUsageSchema.optional() }).strict();
const limitsSchema = z.object({
  pendingRequests: z.number().int().positive().max(DISTILLATION_LIMITS.pendingRequests).default(DISTILLATION_LIMITS.pendingRequests),
  pendingBytes: z.number().int().positive().max(DISTILLATION_LIMITS.pendingBytes).default(DISTILLATION_LIMITS.pendingBytes),
  records: z.number().int().positive().max(DISTILLATION_LIMITS.records).default(DISTILLATION_LIMITS.records),
  recordBytes: z.number().int().positive().max(DISTILLATION_LIMITS.recordBytes).default(DISTILLATION_LIMITS.recordBytes),
}).strict();

export interface CandidateStoreOptions { file: string; limits?: Partial<z.infer<typeof limitsSchema>> }
export type ScanCursor = z.infer<typeof cursorSchema>;
export type ScanIdentity = z.infer<typeof scanIdentitySchema>;
export interface ScanSubmission extends ScanIdentity {
  expectedCursor: ScanCursor | null; cursor: ScanCursor; requests: DistillationSubmission[]; sourceRoot?: string;
}
export interface HandoffReceipt { requestKey: string; deliveryKey: string }
export interface StoredDistillationRequest extends PreparedDistillationRequest { handoff?: HandoffReceipt }
export interface ProcessingReceipt { requestKey: string; outputDigest: string; candidateIds: string[]; warnings: string[] }
export type ModelCallInput = z.infer<typeof modelCallSchema>;
export interface ModelCallReservation { day: string; callId: string; ordinal: number }
export type StartAnalysisAttemptInput = z.infer<typeof analysisStartSchema>;
export type AnalysisIdentity = z.infer<typeof analysisIdentitySchema>;
export type AnalysisAttemptResult = z.infer<typeof analysisResultSchema>;
export interface AnalysisAttempt {
  requestKey: string; callId: string; day: string; startedAt: string; ownerPid: number; host: string;
  status: 'started' | AnalysisAttemptResult['status']; analysisRunId?: string; sessionId?: string;
  finishedAt?: string; errorCode?: string; usage?: Partial<TokenUsage>;
}
export interface LearningCandidate {
  id: string; requestKey: string; version: number; state: CandidateState;
  digest: string; evidenceDigest: string; proposal: CandidateProposal;
}
export type CandidateValidation = z.infer<typeof validationSchema>;
export interface ValidationReceipt extends CandidateValidation { candidateId: string; candidateVersion: number; validatedVersion: number }
export type PublicationInput = z.infer<typeof publicationSchema>;
export interface PublicationRecord extends PublicationInput {
  candidateId: string; candidateVersion: number; candidateDigest: string; evidenceDigest: string;
  phase: 'prepared' | 'applied' | 'committed' | 'conflict' | 'superseded'; supersededBy?: string;
  observedDigest?: string | null; blockedReason?: string;
}

function digest(input: unknown): string {
  return createHash('sha256').update(canonicalLearningJson(input)).digest('hex');
}

function runBeforeCommit(guard: (() => void) | undefined, purpose: string): void {
  const result: unknown = guard?.();
  if (result === undefined) return;
  void Promise.resolve(result).catch(() => undefined);
  throw new Error(`${purpose} beforeCommit guard must be synchronous and return no value`);
}

function createOrRepairOutsideSqliteProcess(file: string, identity?: { dev: number; ino: number }): void {
  execFileSync(process.execPath, ['--input-type=commonjs', '-e', `
    const { constants, openSync, fstatSync, fchmodSync, closeSync } = require('node:fs');
    const [file, dev, ino] = process.argv.slice(1);
    try {
      if (dev === undefined) {
        closeSync(openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
      } else {
        const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const opened = fstatSync(descriptor);
          if (String(opened.dev) !== dev || String(opened.ino) !== ino || !opened.isFile()
            || opened.nlink !== 1 || opened.uid !== process.getuid()) throw new Error('Learning ledger private file changed during open');
          fchmodSync(descriptor, 0o600);
        } finally { closeSync(descriptor); }
      }
    } catch (error) {
      if (error.code !== (dev === undefined ? 'EEXIST' : 'ENOENT')) throw error;
    }
  `, '--', file, ...(identity ? [String(identity.dev), String(identity.ino)] : [])],
  { env: { ELECTRON_RUN_AS_NODE: '1' }, stdio: 'pipe', timeout: 5000 });
}

function privateFile(file: string, repairPermissions = false, unlinkedRetries = 0): void {
  try {
    const stats = lstatSync(file);
    if (stats.isSymbolicLink()) throw new Error('Learning ledger refuses symbolic links');
    if (!stats.isFile() || (process.getuid && stats.uid !== process.getuid())) throw new Error('Learning ledger requires an owned regular private file');
    if (stats.nlink === 0 && unlinkedRetries > 0) return privateFile(file, repairPermissions, unlinkedRetries - 1);
    if (stats.nlink !== 1) throw new Error('Learning ledger requires an owned regular private file');
    if (!repairPermissions) {
      if (process.platform !== 'win32' && (stats.mode & 0o077)) throw new Error('Learning ledger file permissions must be private (0600)');
      return;
    }
    if (process.platform !== 'win32' && (stats.mode & 0o7777) !== 0o600) {
      createOrRepairOutsideSqliteProcess(file, stats);
      return;
    }
    const current = lstatSync(file);
    if (current.nlink === 0 && unlinkedRetries > 0) return privateFile(file, true, unlinkedRetries - 1);
    if (current.ino !== stats.ino || current.dev !== stats.dev || current.uid !== stats.uid
      || current.nlink !== 1 || current.mode !== stats.mode) throw new Error('Learning ledger private file changed during open');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function privatePath(file: string): string {
  if (!isAbsolute(file) || file.includes('\0')) throw new Error('Learning ledger requires an absolute private file path');
  const absolute = resolve(file);
  let current = parse(absolute).root;
  for (const segment of relative(current, dirname(absolute)).split(sep).filter(Boolean)) {
    current = join(current, segment);
    try { mkdirSync(current, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const stats = lstatSync(current);
    if (stats.isSymbolicLink() || !stats.isDirectory()) throw new Error('Learning ledger refuses symbolic link directories');
  }
  if (realpathSync(dirname(absolute)) !== dirname(absolute)) throw new Error('Learning ledger refuses symbolic link parents');
  const parent = lstatSync(dirname(absolute));
  if ((process.getuid && parent.uid !== process.getuid()) || (process.platform !== 'win32' && (parent.mode & 0o077))) {
    throw new Error('Learning ledger parent directory must be owned and private (0700)');
  }
  for (const path of [absolute, `${absolute}-wal`, `${absolute}-shm`, `${absolute}-journal`]) privateFile(path, true, path === absolute ? 0 : 2);
  if (!lstatSync(absolute, { throwIfNoEntry: false })) createOrRepairOutsideSqliteProcess(absolute);
  privateFile(absolute, true);
  return absolute;
}

export class CandidateStore {
  private readonly database: SqliteDatabase;
  private readonly limits: z.infer<typeof limitsSchema>;
  private readonly file: string;
  private readonly fileIdentity: { dev: number; ino: number };
  private closed = false;

  constructor(options: CandidateStoreOptions) {
    this.limits = limitsSchema.parse(options.limits ?? {});
    this.file = privatePath(z.string().min(1).parse(options.file));
    this.fileIdentity = lstatSync(this.file);
    this.database = openSqlite({ file: this.file, schema, durability: 'FULL', version: 2,
      migrations: [{ from: 1, to: 2, migrate: () => undefined }],
      initialize: database => { database.prepare('SELECT kind, key, payload, bytes FROM learning_ledger LIMIT 1').all(); } });
    try {
      const pageSize = Number(this.database.prepare('PRAGMA page_size').get()?.page_size);
      this.database.exec(`PRAGMA max_page_count = ${Math.floor(128 * 1024 * 1024 / pageSize)}; PRAGMA journal_size_limit = 1048576; PRAGMA wal_autocheckpoint = 128;`);
      this.secureFiles();
    }
    catch (error) { this.database.close(); throw error; }
  }

  reserveModelCall(input: ModelCallInput): ModelCallReservation {
    const parsed = modelCallSchema.parse(input);
    return this.write(() => this.reserveModelCallInTransaction(parsed));
  }

  startAnalysisAttempt(input: StartAnalysisAttemptInput): AnalysisAttempt {
    const parsed = analysisStartSchema.parse(input);
    return this.write(() => {
      const request = this.requireRequest(parsed.requestKey);
      if (request.blockedReason) throw new Error(`Learning request blocked: ${request.blockedReason}`);
      const existing = this.read<AnalysisAttempt>('analysis-attempt', parsed.callId);
      if (existing && (existing.requestKey !== parsed.requestKey || existing.day !== parsed.day || existing.startedAt !== parsed.startedAt)) {
        throw new Error('Learning analysis attempt: same callId has conflicting content');
      }
      if (!existing) {
        const attempts = this.listAnalysisAttempts(parsed.requestKey);
        if (attempts.some(attempt => attempt.status === 'started')) throw new Error('Learning analysis attempt already in progress');
        if (attempts.length >= DISTILLATION_LIMITS.attempts) throw new Error('Learning analysis attempts exhausted');
        if (this.getProcessingReceipt(parsed.requestKey)) throw new Error('Learning request already processed');
      }
      this.reserveModelCallInTransaction(parsed);
      if (existing) return existing;
      const attempt: AnalysisAttempt = { requestKey: parsed.requestKey, callId: parsed.callId, day: parsed.day,
        startedAt: parsed.startedAt, ownerPid: process.pid, host: hostname(), status: 'started' };
      this.put('analysis-attempt', parsed.callId, attempt);
      return attempt;
    });
  }

  recordAnalysisIdentity(callId: string, identity: AnalysisIdentity): AnalysisAttempt {
    return this.bindAnalysisIdentity(callId, identity, 'record');
  }

  claimAnalysisLaunch(callId: string, identity: AnalysisIdentity): AnalysisAttempt {
    return this.bindAnalysisIdentity(callId, identity, 'launch');
  }

  private bindAnalysisIdentity(callId: string, identity: AnalysisIdentity, mode: 'record' | 'launch'): AnalysisAttempt {
    const key = learningIdentitySchema.parse(callId);
    const parsed = analysisIdentitySchema.parse(identity);
    return this.write(() => {
      const current = this.requireAnalysisAttempt(key);
      if (mode === 'launch') {
        if (current.ownerPid !== process.pid || current.host !== hostname()) throw new Error('Learning analysis launch owner differs');
        if (current.status !== 'started') throw new Error('Learning analysis attempt is terminal');
        const request = this.requireRequest(current.requestKey);
        if (request.blockedReason) throw new Error(`Learning request blocked: ${request.blockedReason}`);
        if (this.getProcessingReceipt(current.requestKey)) throw new Error('Learning request already processed');
      }
      if (current.analysisRunId !== undefined || current.sessionId !== undefined) {
        if (mode === 'launch') throw new Error('analysis_outcome_unknown');
        if (current.analysisRunId !== parsed.analysisRunId || current.sessionId !== parsed.sessionId) {
          throw new Error('Learning analysis attempt identity cannot be replaced');
        }
        return current;
      }
      const attempt = { ...current, ...parsed };
      this.put('analysis-attempt', key, attempt);
      return attempt;
    });
  }

  finishAnalysisAttempt(callId: string, result: AnalysisAttemptResult): AnalysisAttempt {
    const key = learningIdentitySchema.parse(callId);
    return this.write(() => this.finishAnalysisAttemptInTransaction(key, result));
  }

  completeAnalysisAttempt(callId: string, modelOutput: unknown,
    result: Pick<AnalysisAttemptResult, 'finishedAt' | 'usage'>): ProcessingReceipt {
    const key = learningIdentitySchema.parse(callId);
    const completion = analysisResultSchema.omit({ status: true, errorCode: true }).parse(result);
    return this.write(() => {
      const attempt = this.requireAnalysisAttempt(key);
      const receipt = this.completeRequestInTransaction(attempt.requestKey, modelOutput);
      this.finishAnalysisAttemptInTransaction(key, { ...completion, status: 'succeeded' });
      return receipt;
    });
  }

  private finishAnalysisAttemptInTransaction(key: string, result: AnalysisAttemptResult): AnalysisAttempt {
    const parsed = analysisResultSchema.parse(result);
    const terminal: AnalysisAttemptResult = { status: parsed.status, finishedAt: parsed.finishedAt };
    if (parsed.errorCode !== undefined) terminal.errorCode = parsed.errorCode;
    if (parsed.usage !== undefined) {
      terminal.usage = Object.fromEntries(Object.entries(parsed.usage).filter(([, value]) => value !== undefined));
    }
    const current = this.requireAnalysisAttempt(key);
    if (Date.parse(terminal.finishedAt) < Date.parse(current.startedAt)) throw new Error('Learning analysis attempt finishedAt precedes startedAt');
    if (current.status !== 'started') {
      const existing = { status: current.status, finishedAt: current.finishedAt, errorCode: current.errorCode, usage: current.usage };
      if (canonicalLearningJson(existing) !== canonicalLearningJson(terminal)) {
        throw new Error('Learning analysis attempt has conflicting terminal content');
      }
      return current;
    }
    const attempt = { ...current, ...terminal };
    this.put('analysis-attempt', key, attempt);
    if (terminal.status === 'failed' && terminal.errorCode === 'analysis_executable_changed'
      && this.requireRequest(current.requestKey).blockedReason !== 'source_invalidated' && !this.getProcessingReceipt(current.requestKey)) {
      this.put('blocking', current.requestKey, { reason: terminal.errorCode });
    }
    return attempt;
  }

  listAnalysisAttempts(requestKey?: string): AnalysisAttempt[] {
    const key = requestKey === undefined ? undefined : learningDigestSchema.parse(requestKey);
    return this.all<AnalysisAttempt>('analysis-attempt').filter(attempt => key === undefined || attempt.requestKey === key);
  }

  getModelCallCount(day: string): number {
    utcDaySchema.parse(day);
    this.assertOpen();
    return Number(this.database.prepare("SELECT COUNT(*) AS count FROM learning_ledger WHERE kind = 'model-call' AND json_extract(payload, '$.day') = ?").get(day)!.count);
  }

  submitRequest(input: DistillationSubmission, snapshot?: EvidencePack): StoredDistillationRequest {
    const prepared = prepareDistillationRequest(input);
    if (prepared.request.replay) throw new Error('Use frozen evidence replay admission');
    return this.write(() => {
      this.insertRequest(prepared);
      if (snapshot) this.insertSnapshots([prepared], [snapshot]);
      return this.getRequest(prepared.key)!;
    });
  }

  submitReplay(input: { scope: string; requestKey: string; revision: string }): StoredDistillationRequest {
    const scope = learningScopeSchema.parse(input.scope);
    const sourceRequestKey = learningDigestSchema.parse(input.requestKey);
    const revision = learningReplayRevisionSchema.parse(input.revision);
    return this.write(() => {
      const source = this.getRequest(sourceRequestKey);
      if (!source || source.key !== sourceRequestKey || source.request.scope !== scope) throw new Error('learning_request_not_found');
      if (source.request.replay || source.blockedReason === 'source_invalidated' || source.blockedReason === 'source_unstable') {
        throw new Error('learning_replay_source_unavailable');
      }
      const original = source.request;
      let pack: EvidencePack | undefined;
      try { pack = this.getEvidencePack(original.evidenceDigest); }
      catch { throw new Error('learning_replay_source_unavailable'); }
      if (!pack?.entries.length) throw new Error('learning_replay_source_unavailable');
      const evidence = pack.entries.map(entry => entry.ref);
      const verified = prepareDistillationRequest({ request: original, evidence });
      if (verified.key !== source.key || canonicalLearningJson(verified.evidence) !== canonicalLearningJson(source.evidence)) {
        throw new Error('learning_replay_source_unavailable');
      }
      const identity = original.sourceRunId ? { scope, runId: original.sourceRunId, analyzerVersion: original.analyzerVersion } : undefined;
      const cursor = identity && this.getScanCursor(identity);
      const prepared = prepareDistillationRequest({ request: { ...original, replay: { sourceRequestKey, revision } }, evidence });
      if (identity && cursor) {
        const sourceRoot = this.getScanSourceRoot(identity);
        if (!sourceRoot || !this.getScanRequestKeys(identity).includes(source.key)) throw new Error('learning_replay_source_unavailable');
        this.attachScanRequests(identity, cursor, sourceRoot, [prepared.key]);
      }
      this.insertRequest(prepared);
      return this.getRequest(prepared.key)!;
    });
  }

  getEvidencePack(digest: string): EvidencePack | undefined {
    const pack = this.read<EvidencePack>('snapshot', learningDigestSchema.parse(digest));
    if (!pack) return undefined;
    const validated = validateEvidencePack(pack);
    if (validated.digest !== digest) throw new Error('Evidence snapshot digest differs from its ledger key');
    return validated;
  }

  getRequest(key: string): StoredDistillationRequest | undefined {
    const request = this.read<PreparedDistillationRequest>('request', learningDigestSchema.parse(key));
    if (!request) return undefined;
    const blocking = this.read<{ reason: string | null }>('blocking', key);
    if (blocking) {
      delete request.blockedReason;
      if (blocking.reason !== null) request.blockedReason = blocking.reason;
    }
    return { ...request, handoff: this.read<HandoffReceipt>('handoff', key) };
  }

  listPendingRequests(): StoredDistillationRequest[] {
    return this.all<PreparedDistillationRequest>('request').map(entry => this.getRequest(entry.key)!)
      .filter(entry => !entry.handoff && !entry.blockedReason && !this.getProcessingReceipt(entry.key));
  }

  listRequests(): StoredDistillationRequest[] {
    return this.all<PreparedDistillationRequest>('request').map(entry => this.getRequest(entry.key)!);
  }

  setRequestBlocked(key: string, reason: string | null, expectedReason?: string | null): void {
    const parsed = reason === null ? null : blockedReasonSchema.parse(reason);
    if (parsed === 'source_invalidated') { this.invalidateRequestSource(key, expectedReason); return; }
    this.write(() => {
      const current = this.requireRequest(key);
      if (expectedReason !== undefined && (current.blockedReason ?? null) !== expectedReason) return;
      this.put('blocking', key, { reason: parsed });
    }, parsed === 'source_unstable');
  }

  invalidateRequestSource(key: string, expectedReason?: string | null): boolean {
    return this.invalidateRequestSources([key], expectedReason) > 0;
  }

  invalidateRequestSources(keys: readonly string[], expectedReason?: string | null): number {
    if (!keys.length) return 0;
    return this.write(() => {
      const invalidated = new Set<string>();
      const replays = this.database.prepare(`SELECT key FROM learning_ledger
        WHERE kind = 'request' AND json_extract(payload, '$.request.replay.sourceRequestKey') = ?`);
      for (const key of keys) {
        const current = this.requireRequest(key);
        if (expectedReason !== undefined && (current.blockedReason ?? null) !== expectedReason) continue;
        const related = current.request.replay ? [] : replays.all(key).map(row => String(row.key));
        for (const affected of [key, ...related]) {
          if (this.requireRequest(affected).blockedReason !== 'source_invalidated') {
            this.put('blocking', affected, { reason: 'source_invalidated' });
            invalidated.add(affected);
          }
          for (const id of this.getProcessingReceipt(affected)?.candidateIds ?? []) {
            const candidate = this.requireCandidate(id);
            if (['candidate', 'validated', 'published'].includes(candidate.state)) this.move(candidate, 'conflict');
          }
        }
      }
      return invalidated.size;
    }, true);
  }

  markHandedOff(key: string, deliveryKey: string): HandoffReceipt {
    const receipt = { requestKey: learningDigestSchema.parse(key), deliveryKey: learningIdentitySchema.parse(deliveryKey) };
    return this.write(() => { this.requireRequest(key); return this.insertImmutable('handoff', key, receipt); });
  }

  getScanCursor(input: ScanIdentity): ScanCursor | undefined {
    const identity = scanIdentitySchema.parse({ scope: input.scope, runId: input.runId, analyzerVersion: input.analyzerVersion });
    const cursor = this.read<ScanCursor>('cursor', digest(identity));
    return cursor && { sequence: cursor.sequence, head: cursor.head };
  }

  getScanSourceRoot(input: ScanIdentity): string | undefined {
    const identity = scanIdentitySchema.parse({ scope: input.scope, runId: input.runId, analyzerVersion: input.analyzerVersion });
    return this.read<{ sourceRoot?: string }>('cursor', digest(identity))?.sourceRoot;
  }

  getScanRequestKeys(input: ScanIdentity): readonly string[] {
    const identity = scanIdentitySchema.parse({ scope: input.scope, runId: input.runId, analyzerVersion: input.analyzerVersion });
    return z.array(learningDigestSchema).max(DISTILLATION_LIMITS.records)
      .parse(this.read<{ requestKeys?: string[] }>('cursor', digest(identity))?.requestKeys ?? []);
  }

  listScanSources(): Array<ScanIdentity & { sourceRoot: string }> {
    return this.all<Partial<ScanIdentity> & { sourceRoot?: string }>('cursor').flatMap(entry =>
      entry.scope && entry.runId && entry.analyzerVersion && entry.sourceRoot
        ? [{ scope: entry.scope, runId: entry.runId, analyzerVersion: entry.analyzerVersion, sourceRoot: entry.sourceRoot }] : []);
  }

  commitScan(input: ScanSubmission, snapshots: readonly EvidencePack[] = []): StoredDistillationRequest[] {
    const parsed = scanSchema.parse(input);
    const identity = { scope: parsed.scope, runId: parsed.runId, analyzerVersion: parsed.analyzerVersion };
    const requests = parsed.requests.map(entry => prepareDistillationRequest(entry as DistillationSubmission));
    if (requests.some(entry => entry.request.replay)) throw new Error('Use frozen evidence replay admission');
    if (requests.some(entry => entry.request.sourceRunId !== identity.runId || entry.request.scope !== identity.scope
      || entry.request.analyzerVersion !== identity.analyzerVersion)) throw new Error('Scan request differs from run, scope or analyzer version');
    return this.write(() => {
      const current = this.getScanCursor(identity) ?? null;
      const sourceRoot = this.getScanSourceRoot(identity);
      if (sourceRoot && parsed.sourceRoot && sourceRoot !== resolve(parsed.sourceRoot)) throw new Error('Scan source root differs from its registered origin');
      if (canonicalLearningJson(current) !== canonicalLearningJson(parsed.expectedCursor)) throw new Error('Scan cursor version conflict');
      if (current && (parsed.cursor.sequence < current.sequence || parsed.cursor.sequence === current.sequence
        && (parsed.cursor.head !== current.head || !requests.length))) throw new Error('Scan cursor must advance or atomically accept late-source evidence at the same head');
      for (const entry of requests) this.insertRequest(entry);
      this.insertSnapshots(requests, snapshots);
      this.attachScanRequests(identity, parsed.cursor, sourceRoot ?? (parsed.sourceRoot && resolve(parsed.sourceRoot)), requests.map(entry => entry.key));
      return requests.map(entry => this.getRequest(entry.key)!);
    });
  }

  private attachScanRequests(identity: ScanIdentity, cursor: ScanCursor, sourceRoot: string | undefined, newKeys: readonly string[]): void {
    const requestKeys = [...new Set([...this.getScanRequestKeys(identity), ...newKeys])];
    this.put('cursor', digest(identity), { ...identity, ...cursor, requestKeys, ...(sourceRoot ? { sourceRoot } : {}) });
  }

  getProcessingReceipt(key: string): ProcessingReceipt | undefined {
    return this.read('processing', learningDigestSchema.parse(key));
  }

  completeRequest(key: string, modelOutput: unknown): ProcessingReceipt {
    return this.write(() => this.completeRequestInTransaction(key, modelOutput));
  }

  private completeRequestInTransaction(key: string, modelOutput: unknown): ProcessingReceipt {
    const source = this.requireRequest(key);
    if (source.blockedReason) throw new Error(`Learning request blocked: ${source.blockedReason}`);
    const output = parseDistillationOutput(modelOutput, source.request, source.evidence);
    const outputDigest = digest(output);
    const existing = this.getProcessingReceipt(key);
    if (existing) {
      if (existing.outputDigest !== outputDigest) throw new Error('Processing receipt content digest differs for the same key');
      return existing;
    }
    const candidateIds = output.candidates.map((proposal, index) => {
      const id = digest([key, index]);
      this.saveCandidate({ id, requestKey: key, version: 1, state: 'candidate', digest: digest(proposal),
        evidenceDigest: source.request.evidenceDigest, proposal });
      return id;
    });
    const receipt = { requestKey: key, outputDigest, candidateIds, warnings: output.warnings };
    this.put('processing', key, receipt);
    return receipt;
  }

  getCandidate(id: string): LearningCandidate | undefined { return this.read('candidate', learningDigestSchema.parse(id)); }
  listCandidates(): LearningCandidate[] { return this.all('candidate'); }
  getCandidateVersions(id: string): LearningCandidate[] {
    learningDigestSchema.parse(id);
    return this.all<LearningCandidate>('candidate-version').filter(entry => entry.id === id).sort((first, second) => first.version - second.version);
  }

  transitionCandidate(id: string, expectedVersion: number, state: CandidateState): LearningCandidate {
    versionSchema.parse(expectedVersion);
    candidateStateSchema.parse(state);
    return this.write(() => {
      const current = this.requireCandidate(id, expectedVersion);
      if (state === 'validated') throw new Error('Validated state requires an explicit validation receipt');
      if (state === 'published') throw new Error('Published state requires the explicit publication journal');
      return this.move(current, state);
    });
  }

  recordProposalOwnership(input: unknown, beforeCommit?: () => void): ProposalOwnershipRegistration {
    const parsed = proposalOwnershipRegistrationSchema.parse(input);
    return this.write(() => {
      const current = this.requireCandidate(parsed.binding.candidateId, parsed.binding.candidateVersion);
      if (current.state !== 'candidate') throw new Error('Proposal ownership requires candidate state');
      if (current.proposal.kind !== 'tool' && current.proposal.kind !== 'skill') throw new Error('Proposal ownership requires an executable asset kind');
      const source = this.requireRequest(current.requestKey);
      if (source.request.scope !== parsed.binding.scope || current.evidenceDigest !== parsed.binding.evidenceDigest) {
        throw new Error('Proposal ownership candidate scope or evidence differs');
      }
      if (source.blockedReason) throw new Error('Proposal ownership source is blocked');
      if (parsed.check.runId === source.request.sourceRunId || this.listAnalysisAttempts(current.requestKey).some(attempt =>
        attempt.analysisRunId === parsed.check.runId || attempt.sessionId === parsed.check.runId)) {
        throw new Error('Proposal ownership requires an independent validation run');
      }
      runBeforeCommit(beforeCommit, 'Proposal ownership');
      if (this.getFactOwnership(parsed.ownership.operationId)) throw new Error('Execution ownership operation already belongs to a fact check');
      return this.insertImmutable('proposal-ownership', parsed.ownership.operationId, parsed);
    });
  }

  getProposalOwnership(operationId: string): ProposalOwnershipRegistration | undefined {
    const key = z.string().uuid().parse(operationId);
    const value = this.read<ProposalOwnershipRegistration>('proposal-ownership', key);
    if (value === undefined) return undefined;
    const parsed = proposalOwnershipRegistrationSchema.parse(value);
    if (parsed.ownership.operationId !== key) throw new Error('Proposal ownership operation identity differs');
    return parsed;
  }

  recordFactOwnership(input: unknown, beforeCommit: () => void): FactOwnershipRegistration {
    const parsed = factOwnershipRegistrationSchema.parse(input);
    if (typeof beforeCommit !== 'function') throw new Error('Fact ownership requires a current-authority guard');
    return this.write(() => {
      const assertCurrent = () => {
        const current = this.requireCandidate(parsed.binding.candidateId, parsed.binding.candidateVersion);
        if (current.state !== 'candidate' || current.proposal.kind !== 'fact') throw new Error('Fact ownership requires a fact in candidate state');
        const source = this.requireRequest(current.requestKey);
        if (source.request.scope !== parsed.binding.scope || current.evidenceDigest !== parsed.binding.evidenceDigest) {
          throw new Error('Fact ownership candidate scope or evidence differs');
        }
        if (source.blockedReason) throw new Error('Fact ownership source is blocked');
        if (parsed.check.executionId === source.request.sourceRunId || this.listAnalysisAttempts(current.requestKey).some(attempt =>
          attempt.analysisRunId === parsed.check.executionId || attempt.sessionId === parsed.check.executionId)) {
          throw new Error('Fact ownership requires an independent validation execution');
        }
      };
      assertCurrent();
      runBeforeCommit(beforeCommit, 'Fact ownership');
      assertCurrent();
      if (this.getProposalOwnership(parsed.ownership.operationId)) throw new Error('Execution ownership operation already belongs to a proposal check');
      return this.insertImmutable('fact-ownership', parsed.ownership.operationId, parsed);
    });
  }

  getFactOwnership(operationId: string): FactOwnershipRegistration | undefined {
    const key = z.string().uuid().parse(operationId);
    const value = this.read<FactOwnershipRegistration>('fact-ownership', key);
    if (value === undefined) return undefined;
    const parsed = factOwnershipRegistrationSchema.parse(value);
    if (parsed.ownership.operationId !== key) throw new Error('Fact ownership operation identity differs');
    return parsed;
  }

  listFactOwnership(scope: string): FactOwnershipRegistration[] {
    const selectedScope = learningScopeSchema.parse(scope);
    return this.all<FactOwnershipRegistration>('fact-ownership')
      .map(value => factOwnershipRegistrationSchema.parse(value)).filter(value => value.binding.scope === selectedScope);
  }

  recordValidation(id: string, expectedVersion: number, input: CandidateValidation, beforeCommit?: () => void): LearningCandidate {
    versionSchema.parse(expectedVersion);
    const parsed = validationSchema.parse(input);
    return this.write(() => {
      const current = this.requireCandidate(id, expectedVersion);
      if (current.digest !== parsed.candidateDigest || current.evidenceDigest !== parsed.evidenceDigest) throw new Error('Validation candidate or evidence digest differs');
      if (current.state !== 'candidate') throw new Error('Validation requires candidate state');
      runBeforeCommit(beforeCommit, 'Validation');
      const next = parsed.passed ? this.move(current, 'validated') : current;
      const receipt: ValidationReceipt = { ...parsed, candidateId: id, candidateVersion: current.version, validatedVersion: next.version };
      this.insertImmutable('validation', digest([id, current.version, parsed.validatorVersion]), receipt);
      return next;
    });
  }

  getValidation(id: string): ValidationReceipt | undefined {
    learningDigestSchema.parse(id);
    return this.all<ValidationReceipt>('validation').filter(entry => entry.candidateId === id)
      .sort((first, second) => second.validatedVersion - first.validatedVersion)[0];
  }

  preparePublication(id: string, expectedVersion: number, input: PublicationInput, beforeCommit?: () => void): PublicationRecord {
    versionSchema.parse(expectedVersion);
    const parsed = publicationSchema.parse(input);
    return this.write(() => {
      const current = this.requireCandidate(id, expectedVersion);
      this.assertPublicationValidation(current, parsed);
      runBeforeCommit(beforeCommit, 'Publication');
      const record: PublicationRecord = { ...parsed, candidateId: id, candidateVersion: current.version,
        candidateDigest: current.digest, evidenceDigest: current.evidenceDigest, phase: 'prepared' };
      const existing = this.read<PublicationRecord>('publication', parsed.key);
      if (existing) {
        const { phase: _phase, observedDigest: _observed, blockedReason: _reason, supersededBy: _successor, ...identity } = existing;
        if (canonicalLearningJson(identity) !== canonicalLearningJson({ ...record, phase: undefined })) throw new Error('Publication same key has different content');
        return existing;
      }
      if (this.listUnfinishedPublications().some(entry => entry.candidateId === id)) throw new Error('Candidate has an unfinished publication');
      this.put('publication', parsed.key, record);
      return record;
    });
  }

  supersedePreparedPublication(oldKey: string, newInput: PublicationInput, beforeCommit?: () => void): PublicationRecord {
    learningIdentitySchema.parse(oldKey);
    const parsed = publicationSchema.parse(newInput);
    if (parsed.key === oldKey) throw new Error('Superseding publication requires a different key');
    return this.write(() => {
      const old = this.getPublication(oldKey);
      if (!old) throw new Error('Publication not found');
      runBeforeCommit(beforeCommit, 'Publication');
      if (old.phase === 'superseded') {
        if (old.supersededBy !== parsed.key) throw new Error('Publication already superseded by a different key');
      } else if (old.phase !== 'prepared') throw new Error('Supersession requires a prepared publication phase');
      if (old.observedDigest != null) throw new Error('Supersession refuses observed publication writes');
      if (old.blockedReason) throw new Error('Supersession refuses a blocked publication');
      if (old.targetRef !== parsed.targetRef || old.validatorVersion !== parsed.validatorVersion) {
        throw new Error('Supersession must preserve validator and target identity');
      }
      const current = this.requireCandidate(old.candidateId, old.candidateVersion);
      this.assertPublicationValidation(current, old);
      if (current.digest !== old.candidateDigest || current.evidenceDigest !== old.evidenceDigest) {
        throw new Error('Publication candidate or evidence identity changed');
      }
      const source = this.requireRequest(current.requestKey);
      if (source.blockedReason || source.request.evidenceDigest !== current.evidenceDigest
        || !this.getProcessingReceipt(current.requestKey)?.candidateIds.includes(current.id)) {
        throw new Error('Publication source provenance is no longer valid');
      }
      this.assertPublicationTarget(current, parsed);
      const next: PublicationRecord = { ...parsed, candidateId: current.id, candidateVersion: current.version,
        candidateDigest: current.digest, evidenceDigest: current.evidenceDigest, phase: 'prepared' };
      const existing = this.getPublication(parsed.key);
      if (old.phase === 'superseded') {
        if (!existing) throw new Error('Superseded publication successor not found');
        const { phase: _phase, observedDigest: _observed, blockedReason: _reason, supersededBy: _successor, ...identity } = existing;
        if (canonicalLearningJson(identity) !== canonicalLearningJson({ ...next, phase: undefined })) {
          throw new Error('Superseded publication same key has different content');
        }
        return existing;
      }
      if (existing) throw new Error('Superseding publication key already exists');
      this.put('publication', oldKey, { ...old, phase: 'superseded', supersededBy: parsed.key });
      this.put('publication', parsed.key, next);
      return next;
    });
  }

  advancePublication(key: string, phase: 'applied' | 'committed', observedDigest: string | null, beforeCommit?: () => void): PublicationRecord {
    learningIdentitySchema.parse(key);
    z.enum(['applied', 'committed']).parse(phase);
    learningDigestSchema.nullable().parse(observedDigest);
    return this.write(() => {
      const publication = this.read<PublicationRecord>('publication', key);
      if (!publication) throw new Error('Publication not found');
      runBeforeCommit(beforeCommit, 'Publication');
      if (publication.phase === phase && publication.observedDigest === observedDigest) return publication;
      if (publication.phase === 'committed' && phase === 'applied' && publication.observedDigest === observedDigest) return publication;
      if (!((publication.phase === 'prepared' && phase === 'applied') || (publication.phase === 'applied' && phase === 'committed'))) throw new Error('Invalid publication phase');
      const current = this.requireCandidate(publication.candidateId);
      this.assertPublicationTarget(current, publication);
      let next: PublicationRecord;
      if (observedDigest !== publication.targetDigest || current.version !== publication.candidateVersion
        || current.digest !== publication.candidateDigest || current.evidenceDigest !== publication.evidenceDigest) {
        next = { ...publication, phase: 'conflict', observedDigest, blockedReason: 'Target digest or candidate version changed; manual recovery required' };
        if (['candidate', 'validated', 'published'].includes(current.state)) this.move(current, 'conflict');
      } else {
        next = { ...publication, phase, observedDigest };
        if (phase === 'committed') this.move(current, 'published');
      }
      this.put('publication', key, next);
      return next;
    });
  }

  getPublication(key: string): PublicationRecord | undefined { return this.read('publication', learningIdentitySchema.parse(key)); }
  listPublications(candidateId?: string): PublicationRecord[] {
    const id = candidateId === undefined ? undefined : learningDigestSchema.parse(candidateId);
    return this.all<PublicationRecord>('publication').filter(entry => id === undefined || entry.candidateId === id);
  }

  listUnfinishedPublications(): PublicationRecord[] {
    return this.listPublications().filter(entry => entry.phase === 'prepared' || entry.phase === 'applied');
  }

  close(): void {
    if (this.closed) return;
    this.database.close();
    this.closed = true;
  }

  private requireRequest(key: string): StoredDistillationRequest {
    const entry = this.getRequest(key);
    if (!entry) throw new Error('Learning request not found');
    return entry;
  }

  private assertPublicationTarget(candidate: LearningCandidate, publication: PublicationInput): void {
    const proposal = candidate.proposal;
    if (proposal.targetRef && proposal.targetRef !== publication.targetRef) throw new Error('Publication target differs from candidate target');
    if (proposal.kind !== 'skill') return;
    if (proposal.payload.targetSkill && proposal.payload.targetSkill !== publication.targetRef) throw new Error('Publication target differs from validated skill target');
    if (publication.originalDigest !== (proposal.payload.targetSkill ? proposal.payload.originalDigest : null)) {
      throw new Error('Publication original digest differs from validated skill version');
    }
  }

  private assertPublicationValidation(candidate: LearningCandidate, publication: PublicationInput): void {
    const receipt = this.getValidation(candidate.id);
    if (candidate.state !== 'validated' || !receipt?.passed || receipt.validatedVersion !== candidate.version
      || receipt.candidateDigest !== candidate.digest || receipt.evidenceDigest !== candidate.evidenceDigest
      || receipt.validatorVersion !== publication.validatorVersion) throw new Error('Publication requires a matching validation receipt');
    this.assertPublicationTarget(candidate, publication);
  }

  private requireCandidate(id: string, expectedVersion?: number): LearningCandidate {
    const candidate = this.getCandidate(id);
    if (!candidate) throw new Error('Learning candidate not found');
    if (expectedVersion !== undefined && candidate.version !== versionSchema.parse(expectedVersion)) throw new Error('Candidate version conflict');
    return candidate;
  }

  private reserveModelCallInTransaction(input: ModelCallInput): ModelCallReservation {
    if (input.limit === 0) throw new Error('Learning model daily budget is disabled (limit=0)');
    const key = digest([input.day, input.callId]);
    const existing = this.read<ModelCallReservation>('model-call', key);
    if (existing) return existing;
    const count = this.getModelCallCount(input.day);
    if (count >= input.limit) throw new Error(`Learning model daily budget reached (${count}/${input.limit}, UTC ${input.day})`);
    const reservation = { day: input.day, callId: input.callId, ordinal: count + 1 };
    this.put('model-call', key, reservation);
    return reservation;
  }

  private requireAnalysisAttempt(callId: string): AnalysisAttempt {
    const attempt = this.read<AnalysisAttempt>('analysis-attempt', callId);
    if (!attempt) throw new Error('Learning analysis attempt not found');
    return attempt;
  }

  private insertRequest(entry: PreparedDistillationRequest): void { this.insertImmutable('request', entry.key, entry); }

  private saveCandidate(candidate: LearningCandidate): LearningCandidate {
    this.insertImmutable('candidate-version', `${candidate.id}:${candidate.version}`, candidate);
    this.put('candidate', candidate.id, candidate);
    return candidate;
  }

  private move(current: LearningCandidate, state: CandidateState): LearningCandidate {
    assertCandidateTransition(current.state, state);
    if (current.state === state) return current;
    return this.saveCandidate({ ...current, state, version: versionSchema.parse(current.version + 1) });
  }

  private insertImmutable<Value>(kind: string, key: string, value: Value): Value {
    const existing = this.read<Value>(kind, key);
    if (existing !== undefined) {
      if (canonicalLearningJson(existing) !== canonicalLearningJson(value)) throw new Error(`Learning ${kind}: same key has different content`);
      return existing;
    }
    this.put(kind, key, value);
    return value;
  }

  private insertSnapshots(requests: readonly PreparedDistillationRequest[], snapshots: readonly EvidencePack[]): void {
    for (const snapshot of snapshots) {
      const pack = validateEvidencePack(snapshot);
      const references = [...pack.entries.map(entry => entry.ref)].sort((first, second) => first.id < second.id ? -1 : first.id > second.id ? 1 : 0);
      if (!requests.some(entry => entry.request.evidenceDigest === pack.digest
        && canonicalLearningJson(entry.evidence) === canonicalLearningJson(references))) {
        throw new Error('Evidence snapshot does not match a submitted request');
      }
      this.insertImmutable('snapshot', pack.digest, pack);
    }
  }

  private put(kind: string, key: string, value: unknown): void {
    const payload = canonicalLearningJson(value);
    const bytes = Buffer.byteLength(payload) + Buffer.byteLength(key) + Buffer.byteLength(kind) + 64;
    this.database.prepare(`INSERT INTO learning_ledger(kind, key, payload, bytes) VALUES (?, ?, ?, ?)
      ON CONFLICT(kind, key) DO UPDATE SET payload=excluded.payload, bytes=excluded.bytes`).run(kind, key, payload, bytes);
  }

  private read<Value>(kind: string, key: string): Value | undefined {
    this.assertOpen();
    const row = this.database.prepare('SELECT payload FROM learning_ledger WHERE kind = ? AND key = ?').get(kind, key);
    return row ? JSON.parse(String(row.payload)) as Value : undefined;
  }

  private all<Value>(kind: string): Value[] {
    this.assertOpen();
    return this.database.prepare('SELECT payload FROM learning_ledger WHERE kind = ? ORDER BY key').all(kind)
      .map(row => JSON.parse(String(row.payload)) as Value);
  }

  private assertOpen(): void { if (this.closed) throw new Error('Learning candidate store is closed'); }

  private secureFiles(): void {
    if (realpathSync(dirname(this.file)) !== dirname(this.file)) throw new Error('Learning ledger refuses symbolic link parents');
    const parent = lstatSync(dirname(this.file));
    if ((process.getuid && parent.uid !== process.getuid()) || (process.platform !== 'win32' && (parent.mode & 0o077))) {
      throw new Error('Learning ledger parent directory must remain private (0700)');
    }
    for (const path of [this.file, `${this.file}-wal`, `${this.file}-shm`, `${this.file}-journal`]) privateFile(path, false, path === this.file ? 0 : 2);
    const current = lstatSync(this.file);
    if (current.dev !== this.fileIdentity.dev || current.ino !== this.fileIdentity.ino) throw new Error('Learning ledger database file changed after open');
  }

  private write<Result>(operation: () => Result, sourceSafetyReserve = false): Result {
    this.assertOpen();
    this.secureFiles();
    return transaction(this.database, () => {
      const result = operation();
      const pending = this.database.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes FROM learning_ledger AS request
        WHERE request.kind = 'request' AND NOT EXISTS
        (SELECT 1 FROM learning_ledger AS receipt WHERE receipt.kind = 'processing' AND receipt.key = request.key)`).get()!;
      const total = this.database.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes FROM learning_ledger').get()!;
      const snapshots = this.database.prepare(`SELECT COALESCE(SUM(snapshot.bytes), 0) AS bytes FROM learning_ledger AS snapshot
        WHERE snapshot.kind = 'snapshot' AND EXISTS (SELECT 1 FROM learning_ledger AS request WHERE request.kind = 'request'
          AND json_extract(request.payload, '$.request.evidenceDigest') = snapshot.key AND NOT EXISTS
          (SELECT 1 FROM learning_ledger AS receipt WHERE receipt.kind = 'processing' AND receipt.key = request.key))`).get()!;
      const pendingBytes = Number(pending.bytes) + Number(snapshots.bytes);
      const recordLimit = this.limits.records * (sourceSafetyReserve ? 2 : 1);
      const byteLimit = this.limits.recordBytes * (sourceSafetyReserve ? 2 : 1);
      if (Number(pending.count) > this.limits.pendingRequests || pendingBytes > this.limits.pendingBytes
        || Number(total.count) > recordLimit || Number(total.bytes) > byteLimit) {
        throw new Error(`Learning ledger capacity reached (pending ${pending.count}/${this.limits.pendingRequests}, pending bytes ${pendingBytes}/${this.limits.pendingBytes}, records ${total.count}/${recordLimit}, record bytes ${total.bytes}/${byteLimit}); transaction rolled back; explicit retention or capacity recovery required`);
      }
      this.secureFiles();
      return result;
    });
  }
}
