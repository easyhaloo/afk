import { createHash } from 'node:crypto';
import { z } from 'zod';

const WORK_ITEM_PLATFORMS = ['github', 'gitlab', 'geelib'] as const;
type WorkItemPlatform = typeof WORK_ITEM_PLATFORMS[number];

function isWorkItemProjectKey(value: unknown): value is string {
  if (typeof value !== 'string' || !value || /[#\s\x00-\x1f\x7f]/.test(value)) return false;
  const [host, ...path] = value.split('/');
  if ([host, ...path].some(segment => !segment || segment === '.' || segment === '..')) return false;
  if (path.some(segment => segment.includes(':'))) return false;
  if (!host.includes(':')) return true;
  return path.length > 0 && /^[^:]+:[1-9]\d{0,4}$/.test(host) && Number(host.split(':')[1]) <= 65535;
}

function parseWorkItemPlatform(input: unknown): WorkItemPlatform {
  if (typeof input !== 'string' || !(WORK_ITEM_PLATFORMS as readonly string[]).includes(input)) {
    throw new Error(`work item platform must be one of: ${WORK_ITEM_PLATFORMS.join(', ')}`);
  }
  return input as WorkItemPlatform;
}

function parseProjectKey(input: unknown): string {
  if (!isWorkItemProjectKey(input)) {
    throw new Error('work item project key is invalid');
  }
  return input;
}

function parseIssueNumber(input: unknown): number {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input <= 0) {
    throw new Error('work item issue number must be a positive safe integer');
  }
  return input;
}

function canonicalProjectKey(platform: WorkItemPlatform, projectId: string, providerHost?: string): string {
  const path = projectId.trim().replace(/^\/+|\/+$/g, '');
  if (!path) throw new Error('provider project id must not be empty');
  if (platform === 'github') {
    const segments = path.split('/').filter(Boolean);
    if (segments.length !== 2) throw new Error('GitHub project key must use owner/repo');
    return segments.join('/');
  }
  if (platform === 'geelib') {
    const segments = path.split('/').filter(Boolean);
    if (segments.length !== 1 || !/^\d+$/.test(segments[0] ?? '')) {
      throw new Error('Geelib project key must be the numeric project id');
    }
    return segments[0] as string;
  }
  const host = (providerHost ?? 'gitlab.com').trim().toLowerCase();
  const prefix = `${host}/`;
  const projectPath = path.toLowerCase().startsWith(prefix) ? path.slice(prefix.length) : path;
  if (!projectPath) throw new Error('GitLab project key must include a project path');
  return host === 'gitlab.com' ? projectPath : `${host}/${projectPath}`;
}

function gitLabProjectHost(projectKey: string): string | undefined {
  const [first] = projectKey.split('/');
  return first && first.includes('.') ? first : undefined;
}

function parseCanonicalProject(value: string): { platform: WorkItemPlatform; projectKey: string; projectId: string; host?: string } {
  const separator = value.indexOf(':');
  if (separator < 0) throw new Error(`canonical project key must use platform:projectKey: ${value}`);
  const platform = parseWorkItemPlatform(value.slice(0, separator));
  const projectKey = parseProjectKey(value.slice(separator + 1));
  if (platform === 'github' || platform === 'geelib') {
    return { platform, projectKey, projectId: projectKey };
  }
  const host = gitLabProjectHost(projectKey);
  const projectId = host === undefined ? projectKey : projectKey.slice(host.length + 1);
  if (!projectId) throw new Error(`GitLab project key must include a project path: ${value}`);
  return { platform, projectKey, projectId, host };
}

function parseWorkItemId(input: unknown): { id: string; platform: WorkItemPlatform; projectKey: string; issueNumber: number } {
  if (typeof input !== 'string' || input.trim() !== input) throw new Error('work item ID must be a canonical string');
  const match = /^([^:]+):([^#]+)#([1-9]\d*)$/.exec(input);
  if (!match) throw new Error('work item ID must use platform:projectKey#issueNumber');

  const platform = parseWorkItemPlatform(match[1]);
  const projectKey = parseProjectKey(match[2]);
  const issueNumber = parseIssueNumber(Number(match[3]));
  const id = `${platform}:${projectKey}#${issueNumber}`;
  if (id !== input) throw new Error('work item ID is not canonical');

  return { id, platform, projectKey, issueNumber };
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

function lexicalTerms(value: string): string[] {
  const normalized = value.toLowerCase();
  const identifier = /[\p{Script=Latin}\p{N}_]+(?:[./:-][\p{Script=Latin}\p{N}_]+)*/gu;
  const identifiers = normalized.match(identifier) ?? [];
  const words = [...segmenter.segment(normalized.replace(identifier, ' '))]
    .filter(part => part.isWordLike).map(part => part.segment);
  return [...identifiers, ...words];
}

function recallTerms(value: string): Set<string> {
  return new Set(lexicalTerms(value).filter(term => term.length >= 2
    && !['the', 'and', 'for', 'with', 'this', 'that', 'please', 'fix', 'is', 'are', 'was', 'were', 'not', 'no', 'only'].includes(term)));
}

export const DISTILLATION_LIMITS = {
  evidenceBytes: 128 * 1024, outputBytes: 32 * 1024, candidates: 10,
  pendingRequests: 1000, pendingBytes: 16 * 1024 * 1024,
  records: 2000, recordBytes: 32 * 1024 * 1024,
  timeoutMs: 120_000, attempts: 2, dailyCalls: 20,
} as const;

function text(bytes: number) {
  return z.string().max(bytes).trim().min(1)
    .refine(value => Buffer.byteLength(value, 'utf8') <= bytes, 'UTF-8 text exceeds limit')
    .refine(value => !value.includes('\0'), 'NUL is not allowed');
}

const identity = text(512).refine(value => !/[\r\n\t]/.test(value), 'Identity must be one line');
export const learningScopeSchema = identity.superRefine((value, context) => {
  try {
    const parsed = parseCanonicalProject(value);
    if (`${parsed.platform}:${canonicalProjectKey(parsed.platform, parsed.projectId, parsed.host)}` !== value) throw new Error();
  } catch {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Expected canonical project scope' });
  }
});

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const strings = z.array(text(1024)).max(32);
const evidenceIds = z.array(identity).max(64).refine(values => new Set(values).size === values.length, 'Duplicate evidence IDs');
const targetRef = text(512).refine(value => /^[a-z][a-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value), 'Expected logical target reference')
  .refine(value => !value.split(/[/:]/).some(part => part === '.' || part === '..'), 'Invalid logical target reference');

export const evidenceRefSchema = z.object({
  id: identity,
  kind: z.enum(['audit', 'message', 'tool-result', 'code', 'test', 'human-confirmation']),
  digest, locator: identity, completeness: z.enum(['complete', 'partial']),
  authority: z.enum(['observed', 'declared', 'inferred']),
}).strict();

export const learningReplayRevisionSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

export const distillationRequestSchema = z.object({
  version: z.literal(1), scope: learningScopeSchema, sourceId: identity,
  sourceRunId: identity.optional(), workItemId: identity.optional(), evidenceDigest: digest,
  candidateKind: z.enum(['skill', 'tool']).optional(),
  replay: z.object({ sourceRequestKey: digest, revision: learningReplayRevisionSchema }).strict().optional(),
  analyzerVersion: identity, reason: z.enum(['completed', 'failed', 'repaired', 'correction', 'import']),
}).strict().superRefine((value, context) => {
  if (value.workItemId === undefined) return;
  try {
    const parsed = parseWorkItemId(value.workItemId);
    if (parsed.id !== value.workItemId || `${parsed.platform}:${parsed.projectKey}` !== value.scope) throw new Error();
  } catch {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['workItemId'], message: 'Work item must belong to the canonical project scope' });
  }
});

const applicability = z.object({
  project: learningScopeSchema, environments: strings, versions: strings,
  preconditions: strings, exclusions: strings, invalidationConditions: strings,
}).strict();
const proposal = z.object({
  title: text(256), statement: text(4096), evidenceIds: evidenceIds.refine(values => values.length > 0, 'Evidence is required'),
  applicability, targetRef: targetRef.optional(),
}).strict();
const processStep = z.object({
  id: identity, action: text(2048), stateChange: text(1024), evidenceIds,
  missingEvidence: text(1024).optional(),
}).strict().refine(value => value.evidenceIds.length > 0 || value.missingEvidence !== undefined,
  'Process node requires evidence or an explicit gap');
const evaluationCase = z.object({
  kind: z.enum(['normal', 'recovery', 'refusal']), input: text(2048), expected: text(2048),
}).strict();
const skillPayload = z.object({
  targetSkill: targetRef.optional(), originalDigest: digest.optional(), newReason: text(1024).optional(),
  triggers: strings.min(1), prohibitedConditions: strings, inputs: z.array(z.object({
    name: identity, description: text(1024), required: z.boolean(),
  }).strict()).max(32), branches: strings, recovery: strings, completion: text(2048),
  patch: text(24 * 1024), evaluationCases: z.array(evaluationCase).min(3).max(12),
}).strict().refine(value => value.targetSkill ? value.originalDigest !== undefined : value.newReason !== undefined,
  'Existing skill requires original digest; new skill requires justification')
  .refine(value => ['normal', 'recovery', 'refusal'].every(kind => value.evaluationCases.some(entry => entry.kind === kind)),
    'Skill evaluation requires normal, recovery and refusal cases');

export const candidateProposalSchema = z.discriminatedUnion('kind', [
  proposal.extend({ kind: z.literal('fact'), payload: z.object({
    subject: text(512), rule: text(4096), classification: z.enum(['fact', 'proposal']),
  }).strict() }),
  proposal.extend({ kind: z.literal('process'), payload: z.object({
    entry: text(1024), systems: strings.min(1), preconditions: strings,
    steps: z.array(processStep).min(1).max(32), exceptions: strings, completion: text(2048),
  }).strict() }),
  proposal.extend({ kind: z.literal('lesson'), applicability: applicability.extend({ productId: identity.refine(value => value !== '__proto__').optional() })
    .refine(value => value.productId === undefined || value.versions.length > 0, 'A named product requires a version'), payload: z.object({
    trigger: text(1024), rootCause: text(2048), rootCauseStatus: z.enum(['hypothesis', 'confirmed']),
    triggerAliases: z.array(text(128).refine(value => !/[\r\n\t]/u.test(value) && recallTerms(value).size > 0,
      'Expected a single-line searchable phrase')).min(1).max(8).optional(),
    attempts: strings, fix: text(4096), prevention: strings.min(1),
  }).strict() }),
  proposal.extend({ kind: z.literal('skill'), payload: skillPayload }),
  proposal.extend({ kind: z.literal('tool'), payload: z.object({
    existingTools: strings, inputSchema: z.record(z.unknown()), outputSchema: z.record(z.unknown()),
    dependencies: strings, permissions: strings, timeoutMs: z.number().int().positive().max(120_000),
    sideEffects: z.enum(['none', 'filesystem', 'network', 'process', 'mixed']),
    idempotency: text(2048), recovery: text(2048),
    source: z.string().max(24 * 1024).regex(/\S/u, 'Tool source must not be blank')
      .refine(value => Buffer.byteLength(value, 'utf8') <= 24 * 1024, 'UTF-8 text exceeds limit')
      .refine(value => !value.includes('\0'), 'NUL is not allowed'),
    tests: z.array(evaluationCase).min(3).max(12),
  }).strict() }),
]);

export const distillationOutputSchema = z.object({
  version: z.literal(1), candidates: z.array(candidateProposalSchema).max(DISTILLATION_LIMITS.candidates),
  warnings: z.array(text(2048)).max(32),
}).strict();

export type EvidenceRef = z.infer<typeof evidenceRefSchema>;
export type DistillationRequest = z.infer<typeof distillationRequestSchema>;
export type CandidateProposal = z.infer<typeof candidateProposalSchema>;
export type DistillationOutput = z.infer<typeof distillationOutputSchema>;

/** Computes the deterministic deduplication key for a distillation request. */
export function distillationKey(input: DistillationRequest): string {
  const request = distillationRequestSchema.parse(input);
  return createHash('sha256').update(JSON.stringify([
    request.scope, request.sourceId, request.evidenceDigest, request.analyzerVersion,
    ...(request.candidateKind ? [request.candidateKind] : []),
    ...(request.replay ? [[request.replay.sourceRequestKey, request.replay.revision]] : []),
  ])).digest('hex');
}

/** Parses and validates model distillation output against request scope and supplied evidence refs. */
export function parseDistillationOutput(input: unknown, source: DistillationRequest, evidence: readonly EvidenceRef[]): DistillationOutput {
  const request = distillationRequestSchema.parse(source);
  const serialized = typeof input === 'string' ? input : JSON.stringify(input);
  if (serialized === undefined || Buffer.byteLength(serialized) > DISTILLATION_LIMITS.outputBytes) throw new Error('Distillation output exceeds size limit');
  const output = distillationOutputSchema.parse(JSON.parse(serialized));
  const available = new Set(evidence.map(entry => evidenceRefSchema.parse(entry).id));
  if (available.size !== evidence.length) throw new Error('Duplicate evidence IDs');
  for (const candidate of output.candidates) {
    if (request.candidateKind && candidate.kind !== request.candidateKind) throw new Error('Candidate kind differs from request kind');
    if (candidate.applicability.project !== request.scope) throw new Error('Candidate project differs from request scope');
    const refs = [...candidate.evidenceIds, ...(candidate.kind === 'process' ? candidate.payload.steps.flatMap(step => step.evidenceIds) : [])];
    if (refs.some(ref => !available.has(ref))) throw new Error('Unknown evidence reference');
  }
  return output;
}
