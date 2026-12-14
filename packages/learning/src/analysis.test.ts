import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { EvidenceEntry, EvidencePack, EvidenceSource } from './internal/evidence.js';
import type { DistillationRequest } from './internal/contracts.js';
import { buildAnalysisPrompt, buildRetroPrompt, parseAnalysisOutput, parseModelJson, retroModelOutputSchema } from './analysis.js';

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(',')}}`;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function makePack(items: Array<{ id: string; kind: 'audit' | 'session'; completeness: 'complete' | 'partial'; content: string }>,
  warnings: string[] = []): EvidencePack {
  const sources: EvidenceSource[] = [];
  const entries: EvidenceEntry[] = [];
  for (const item of items) {
    sources.push({
      id: item.id,
      kind: item.kind,
      sourceDigest: sha256(item.content),
      completeness: item.completeness,
      messageCount: 1,
    });
    const position = { sourceId: item.id, messageIndex: 1 };
    const digest = sha256(stableJson({ content: item.content, position, completeness: item.completeness }));
    entries.push({
      ref: {
        id: `evidence:${digest}`,
        kind: item.kind === 'session' ? 'message' : 'audit',
        digest,
        locator: `source:${item.id}/messages/1`,
        completeness: item.completeness,
        authority: item.kind === 'audit' && item.completeness === 'complete' ? 'observed' : 'declared',
      },
      content: item.content,
      position,
    });
  }
  const completeness: 'complete' | 'partial' =
    !entries.length || warnings.length > 0 || sources.some(source => source.completeness === 'partial') ? 'partial' : 'complete';
  const body = { version: 1 as const, completeness, sources, entries, warnings };
  return { ...body, digest: sha256(stableJson(body)) };
}

function requestFor(pack: EvidencePack): DistillationRequest {
  return {
    version: 1,
    scope: 'github:acme/api',
    sourceId: 'session-1',
    sourceRunId: 'source-run-1',
    workItemId: 'github:acme/api#1',
    evidenceDigest: pack.digest,
    analyzerVersion: '1',
    reason: 'import',
  };
}

describe('shared analysis without model execution', () => {
  it('asks for a single revision when complete observations identify a repaired asset', () => {
    const pack = makePack([]);
    const preference = 'When complete observations identify an existing repository asset and show its behavior before and after repair, return only one grounded revision of that asset.';
    const repair = buildAnalysisPrompt(pack, { ...requestFor(pack), reason: 'repaired' });
    expect(repair).toContain(preference);
    expect(repair).toContain('Cite only the complete observations for validation');
    expect(buildAnalysisPrompt(pack, requestFor(pack))).not.toContain(preference);
  });

  it('requires complete observations for lesson citations and puts validated inline evidence in untrusted block', () => {
    const pack = makePack([]);
    const prompt = buildAnalysisPrompt(pack, requestFor(pack));
    expect(prompt).toContain('For a lesson, every candidate.evidenceIds entry must have authority="observed" and completeness="complete"');
    expect(prompt).toContain('goal_complete');
    expect(prompt).toContain(pack.digest);
    expect(prompt).toContain('For this pack, every process candidate requires a step with missingEvidence');
    expect(() => buildAnalysisPrompt({ ...pack, digest: '0'.repeat(64) }, requestFor(pack))).toThrow();
    expect(() => buildAnalysisPrompt(pack, { ...requestFor(pack), evidenceDigest: '0'.repeat(64) })).toThrow(/digest/i);
    expect(() => buildAnalysisPrompt(pack, { ...requestFor(pack), sourceId: '/private/session.jsonl' })).toThrow(/private paths/i);
  });

  it.each(['skill', 'tool'] as const)('describes only the %s contract in a focused prompt', kind => {
    const pack = makePack([]);
    const prompt = buildAnalysisPrompt(pack, { ...requestFor(pack), candidateKind: kind });
    expect(prompt).toContain(`Evaluate only the ${kind} kind.`);
    expect(prompt).toContain(`kind="${kind}": payload=`);
    for (const other of ['fact', 'process', 'lesson', kind === 'skill' ? 'tool' : 'skill']) {
      expect(prompt).not.toContain(`kind="${other}": payload=`);
    }
  });

  it('requires complete observed citations in model-generated skill and tool proposals', () => {
    const pack = makePack([
      { id: 'audit', kind: 'audit', completeness: 'complete', content: '{"kind":"qa.started"}' },
      { id: 'session', kind: 'session', completeness: 'complete', content: '{"content":"a declaration","role":"user"}' },
    ]);
    const [observed, declared] = pack.entries.map(entry => entry.ref.id);
    const request = requestFor(pack);
    const applicability = { project: request.scope, environments: [], versions: [], preconditions: [], exclusions: [], invalidationConditions: [] };
    const evaluationCases = ['normal', 'recovery', 'refusal'].map(kind => ({ kind, input: kind, expected: kind }));
    const common = { title: 'revision', statement: 'observed operation', applicability };
    const proposals = [
      { ...common, kind: 'skill', payload: { newReason: 'new flow', triggers: ['on request'], prohibitedConditions: [], inputs: [], branches: [], recovery: [], completion: 'done', patch: 'new steps', evaluationCases } },
      { ...common, kind: 'tool', payload: { existingTools: [], inputSchema: { type: 'integer' }, outputSchema: { type: 'integer' }, dependencies: [], permissions: [], timeoutMs: 1000, sideEffects: 'none', idempotency: 'pure', recovery: 'retry', source: 'return 1', tests: [
        { kind: 'normal', input: '1', expected: '1' },
        { kind: 'normal', input: '2', expected: '1' },
        { kind: 'refusal', input: 'null', expected: 'refused' },
      ] } },
      { ...common, kind: 'fact', payload: { subject: 'subject', rule: 'rule', classification: 'proposal' } },
    ];
    for (const proposal of proposals) {
      const output = (evidenceIds: string[]) => ({ type: 'goal_complete', distillation: { version: 1, warnings: [], candidates: [{ ...proposal, evidenceIds }] } });
      expect(parseAnalysisOutput(output([observed]), request, pack).candidates).toHaveLength(1);
      if (proposal.kind === 'fact') expect(parseAnalysisOutput(output([declared]), request, pack).candidates).toHaveLength(1);
      else expect(() => parseAnalysisOutput(output([observed, declared]), request, pack)).toThrow(/complete observed evidence/);
    }
  });

  it('rejects complete process claims from partial evidence and builds retro prompts', () => {
    const pack = makePack([{ id: 's1', kind: 'session', completeness: 'partial', content: '{"content":"a declaration","role":"user"}' }]);
    const request: DistillationRequest = { version: 1, scope: 'github:acme/api', sourceId: 's1', evidenceDigest: pack.digest, analyzerVersion: '1', reason: 'import' };
    const candidate = { kind: 'process', title: 'partial process', statement: 'a possible path', evidenceIds: [pack.entries[0].ref.id],
      applicability: { project: request.scope, environments: [], versions: [], preconditions: [], exclusions: [], invalidationConditions: [] },
      payload: { entry: 'entry', systems: ['system'], preconditions: [], steps: [{ id: 'step1', action: 'action', stateChange: 'change', evidenceIds: [pack.entries[0].ref.id] }], exceptions: [], completion: 'completion' } };
    const output = { type: 'goal_complete', distillation: { version: 1, candidates: [candidate], warnings: [] } };
    expect(() => parseAnalysisOutput(output, request, pack)).toThrow(/partial|gaps/i);
    const partial = { ...candidate, payload: { ...candidate.payload, steps: [{ ...candidate.payload.steps[0], missingEvidence: 'completion is unknown' }] } };
    expect(parseAnalysisOutput({ ...output, distillation: { ...output.distillation, candidates: [partial] } }, request, pack).candidates).toHaveLength(1);
    expect(buildRetroPrompt(pack)).toContain('EvidencePack');
  });

  it('preserves retro model JSON wrappers and category aliases', () => {
    const output = { summary: 'ok', findings: [{ id: 'f1', category: 'process', severity: 'low', title: 't', evidence: ['evidence://1'], rootCause: 'r', recommendation: 'r', confidence: 1, disposition: 'record_only' }] };
    const raw = JSON.stringify([{ type: 'assistant' }, { type: 'result', result: `\`\`\`json\n${JSON.stringify(output)}\n\`\`\`` }]);
    expect(retroModelOutputSchema.parse(parseModelJson(raw)).findings[0].category).toBe('automated_checks');
  });
});
