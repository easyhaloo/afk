import { Option, type Command } from 'commander';
import {
  candidateProposalSchema, candidateStateSchema, experienceQueryContextSchema, experienceScope,
  learningDirectory, proposalValidationArtifactSchema, proposalValidationReceiptSchema,
  queryLearningState, queryProposalValidationReceipt,
  type ExperienceQueryContext, type LearningCandidate, type LearningJob, type LearningState,
} from '@afk/runtime/execution';
import {
  emit, formatJson, learningCode, parseCandidateId, parseLimit, parseOffset, parseScope,
  parseText, readExchange, withStore, writeFormattedJson, type ExperienceCommandComposition,
} from './shared.js';

type ProjectedLearningJob = Omit<LearningJob, 'canRun'>;
type ProjectedLearningState = { jobs: ProjectedLearningJob[]; candidates: LearningCandidate[] };

function learningId(record: ProjectedLearningJob | LearningCandidate): string {
  return 'jobId' in record ? record.jobId : record.id;
}

function emitLearning(records: (ProjectedLearningJob | LearningCandidate)[], json?: boolean, single = false): void {
  const output = json
    ? JSON.stringify(single ? records[0] : records, null, 2)
    : records.map(record => {
      const reason = 'reasonCode' in record && record.reasonCode ? ` ${record.reasonCode}` : '';
      return `${learningId(record)} [${'status' in record ? record.status : record.state}]${reason}`;
    }).join('\n');
  process.stdout.write(`${output}\n`);
}

function projectJob(record: LearningJob, scope: string): ProjectedLearningJob {
  const { jobId, sourceId, sourceRunId, workItemId, status, reasonCode, attempts } = record;
  if (!['pending', 'blocked', 'failed', 'processed'].includes(status)) throw new Error('Invalid learning status');
  return {
    jobId: parseCandidateId(jobId), scope, sourceId, sourceRunId, workItemId, status, reasonCode: learningCode(reasonCode),
    attempts: attempts.map(({
      requestKey, callId, day, startedAt, ownerPid, host, status: attemptStatus,
      analysisRunId, sessionId, finishedAt, errorCode, usage,
    }) => ({
      requestKey, callId, day, startedAt, ownerPid, host, status: attemptStatus,
      analysisRunId, sessionId, finishedAt, errorCode: learningCode(errorCode),
      ...(usage ? { usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens } } : {}),
    })),
  };
}

async function queryLearning<Kind extends keyof ProjectedLearningState>(
  composition: ExperienceCommandComposition,
  kind: Kind,
  scope: string,
): Promise<ProjectedLearningState[Kind]> {
  try {
    const records = composition.pluginRuntime
      ? await composition.pluginRuntime.dispatchSystemAction(`learning.${kind}`, { scope }) as LearningState[Kind]
      : (composition.queryLearningState ?? queryLearningState)({ directory: learningDirectory(), scope })[kind];
    if (kind === 'jobs') {
      return (records as LearningJob[]).filter(record => record.scope === scope).map(record => projectJob(record, scope)) as ProjectedLearningState[Kind];
    }
    return (records as LearningCandidate[])
      .filter(record => record.proposal.applicability.project === scope)
      .map(({ id, requestKey, version, state, digest, evidenceDigest, proposal }) => ({
        id: parseCandidateId(id), requestKey, version, state: candidateStateSchema.parse(state),
        digest, evidenceDigest, proposal: candidateProposalSchema.parse(proposal),
      })) as ProjectedLearningState[Kind];
  } catch {
    throw new Error('Learning query failed');
  }
}

/** Register read/query subcommands (`jobs`, `candidates`, `inspect`, `list`, `recall`, `outcomes`, `metrics`). */
export function registerQueryCommands(experience: Command, composition: ExperienceCommandComposition): void {
  for (const kind of ['jobs', 'candidates'] as const) {
    experience.command(kind)
      .description(`Read scoped learning ${kind}, ordered by full ${kind === 'jobs' ? 'jobId' : 'id'} ascending`)
      .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
      .option('--limit <count>', 'Maximum records to return (0..100)', parseLimit, 100)
      .option('--offset <count>', 'Records to skip in ID order', parseOffset, 0)
      .option('--json', 'Emit existing learning DTOs as JSON')
      .action(async options => {
        const records = await queryLearning(composition, kind, options.scope);
        records.sort((first, second) => {
          const left = learningId(first);
          const right = learningId(second);
          return left < right ? -1 : left > right ? 1 : 0;
        });
        emitLearning(records.slice(options.offset).slice(0, options.limit), options.json);
      });
  }

  experience.command('inspect')
    .description('Read one learning candidate in its exact project scope')
    .argument('<candidateId>', '64 lowercase hexadecimal characters', parseCandidateId)
    .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
    .addOption(new Option('--proposal-receipt', 'Read the saved validation identity for a skill or tool proposal').conflicts('proposalArtifact'))
    .option('--proposal-artifact [baseline-file]', 'Read the saved receipt and matching source; skill patches require their original file')
    .option('--json', 'Emit compact JSON')
    .action(async (candidateId, options) => {
      if (options.proposalReceipt || options.proposalArtifact !== undefined) {
        try {
          const input = {
            scope: options.scope,
            candidateId,
            ...(options.proposalArtifact === undefined ? {} : {
              artifact: typeof options.proposalArtifact === 'string'
                ? { baseline: await readExchange(options.proposalArtifact, 64 * 1024) } : {},
            }),
          };
          const schema = input.artifact ? proposalValidationArtifactSchema : proposalValidationReceiptSchema;
          const receipt = schema.parse(composition.pluginRuntime
            ? await composition.pluginRuntime.dispatchSystemAction('learning.proposal.receipt', input)
            : queryProposalValidationReceipt({ ...input, directory: learningDirectory() }));
          if (receipt.scope !== input.scope || receipt.candidateId !== input.candidateId) throw new Error('Receipt identity differs');
          writeFormattedJson(receipt, options.json);
          return;
        } catch {
          throw new Error(options.proposalArtifact === undefined
            ? 'Proposal validation receipt unavailable in scope'
            : 'Validated proposal artifact unavailable in scope or does not match the supplied baseline');
        }
      }
      const records = await queryLearning(composition, 'candidates', options.scope);
      const record = records.find(candidate => candidate.id === candidateId);
      if (!record) throw new Error('Candidate not found in scope');
      emitLearning([record], options.json, true);
    });

  experience.command('list')
    .description('List experiences in one canonical project scope')
    .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
    .addOption(new Option('--status <status>', 'Experience status').choices(['candidate', 'verified', 'revoked']))
    .option('--limit <count>', 'Maximum records to return', parseLimit)
    .option('--json', 'Emit JSON')
    .action(options => withStore(composition, store => {
      const records = store.list({ scope: options.scope, status: options.status, limit: options.limit })
        .filter(record => record.scope === options.scope);
      emit(records, options.json);
    }));

  experience.command('recall')
    .description('Recall verified experience for a scoped query')
    .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
    .requiredOption('--query <text>', 'Current task or failure to match', parseText)
    .option('--context <file>', 'Strict JSON applicability and target context (at most 32 KiB)')
    .option('--json', 'Emit JSON')
    .action(async options => {
      let context: ExperienceQueryContext = {};
      if (options.context !== undefined) {
        try {
          context = experienceQueryContextSchema.parse(JSON.parse(await readExchange(options.context, 32 * 1024)));
          if (context.target && context.target.project !== options.scope) throw new Error('Context scope mismatch');
        } catch {
          throw new Error('Experience recall context is invalid');
        }
      }
      await withStore(composition, store => {
        const records = store.recall({ scope: options.scope, prompt: options.query, ...context })
          .filter(record => record.scope === options.scope);
        emit(records, options.json);
      });
    });

  experience.command('outcomes')
    .description('Read historical outcomes for selected experience references; selection is not adoption and benefit remains unknown')
    .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
    .requiredOption('--run-id <id>', 'Consuming run ID', parseText)
    .requiredOption('--work-item-id <id>', 'Canonical consuming work item ID', parseText)
    .option('--limit <count>', 'Maximum receipts, newest audit sequence first (0..100, default 20)', parseLimit, 20)
    .option('--json', 'Emit compact JSON')
    .action(async options => {
      if (experienceScope(options.workItemId) !== options.scope) throw new Error('Work item does not belong to scope');
      let output: string;
      try {
        await withStore(composition, store => {
          const receipts = store.outcomeReceipts({
            scope: options.scope, source: { runId: options.runId, workItemId: options.workItemId }, limit: options.limit,
          });
          output = formatJson(receipts, options.json);
        });
      } catch {
        throw new Error('Experience outcome query failed');
      }
      process.stdout.write(`${output!}\n`);
    });

  experience.command('metrics')
    .description('Read bounded persisted counts for retained scoped lessons; retrieval is separate from explicit adoption')
    .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
    .option('--json', 'Emit JSON')
    .action(options => withStore(composition, store => {
      const counts = store.metrics({ scope: options.scope });
      const output = options.json
        ? JSON.stringify(counts)
        : `Retrievals: ${counts.retrievals}\nExplicit adoptions: ${counts.adoptions}\nRecurrences: ${counts.recurrences}`;
      process.stdout.write(`${output}\n`);
    }));
}
