import { InvalidArgumentError, type Command } from 'commander';
import { z } from 'zod';
import { learningReplayRevisionSchema, learningScopeSchema, type LearningValidationResult } from '@afk/runtime/execution';
import type { PluginRuntime } from '@afk/runtime/plugin-sdk';
import {
  learningCode, parseCandidateId, parseScope, parseText, parseVersion,
  readExchange, withRuntime, writeFormattedJson, type ExperienceCommandComposition,
} from './shared.js';

const REPLAY_ERRORS = new Set(['learning_disabled', 'learning_request_not_found', 'learning_replay_source_unavailable']);

async function withWorkerSignals<Result>(
  composition: ExperienceCommandComposition,
  operation: (plugins: PluginRuntime, signal: AbortSignal) => Promise<Result>,
  gracefulStop = false,
): Promise<Result> {
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort();
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    const result = await withRuntime(
      composition,
      'learning_worker_failed',
      plugins => {
        signal.throwIfAborted();
        return operation(plugins, signal);
      },
      error => {
        if (signal.aborted && error === signal.reason) return 'learning_worker_cancelled';
        if (!(error instanceof Error)) return undefined;
        switch (error.message) {
          case 'Trigger queue is already owned by a live or unverifiable listener': return 'learning_worker_busy';
          case "unknown system action 'learning.worker.once'":
          case "unknown system action 'learning.worker.watch'": return 'learning_worker_unavailable';
          case 'learning_disabled': return 'learning_disabled';
          case 'learning_request_not_found': return 'learning_request_not_found';
          case 'analysis_unsupported': return 'analysis_unsupported';
          default: return undefined;
        }
      },
    );
    if (signal.aborted && !gracefulStop) throw new Error('learning_worker_cancelled');
    return result;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

/** Register learning queue and worker subcommands (`replay`, `correct`, `validate`, `worker once`, `worker watch`). */
export function registerWorkerCommands(experience: Command, composition: ExperienceCommandComposition): void {
  experience.command('replay')
    .description('Queue a new analysis of an existing request’s frozen evidence')
    .argument('<requestKey>', '64 lowercase hexadecimal original request key', parseCandidateId)
    .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
    .requiredOption('--revision <id>', 'Replay revision for idempotent submission', value => {
      const parsed = learningReplayRevisionSchema.safeParse(value);
      if (!parsed.success) {
        throw new InvalidArgumentError('expected 1–64 letters, digits, dots, underscores or hyphens, starting with a letter or digit');
      }
      return parsed.data;
    })
    .option('--json', 'Emit compact JSON')
    .action(async (requestKey: string, options: { scope: string; revision: string; json?: boolean }) => {
      const { scope, revision } = options;
      const receipt = await withRuntime(
        composition,
        'Learning replay failed',
        async plugins => {
          const digest = z.string().regex(/^[a-f0-9]{64}$/);
          return z.object({
            jobId: digest.refine(value => value !== requestKey),
            scope: z.literal(scope),
            sourceRequestKey: z.literal(requestKey),
            evidenceDigest: digest,
          }).parse(await plugins.dispatchSystemAction('learning.replay', { scope, requestKey, revision }));
        },
        error => (error instanceof Error && REPLAY_ERRORS.has(error.message) ? error.message : undefined),
      );
      writeFormattedJson(receipt, options.json);
    });

  experience.command('correct')
    .description('Queue a candidate correction without running analysis or changing the original candidate')
    .argument('<candidateId>', '64 lowercase hexadecimal characters')
    .requiredOption('--scope <scope>', 'Canonical platform:projectKey')
    .requiredOption('--expected-version <version>', 'Current candidate version')
    .requiredOption('--file <path>', 'UTF-8 correction file (maximum 32768 bytes)')
    .option('--json', 'Emit compact JSON')
    .action(async (candidateId, options) => {
      try {
        const scope = parseScope(options.scope);
        parseCandidateId(candidateId);
        const expectedVersion = parseVersion(options.expectedVersion);
        const correction = await readExchange(options.file, 32768);
        parseText(correction);
        const result = await withRuntime(composition, 'Learning correction failed', async plugins => {
          const receipt = await plugins.dispatchSystemAction('learning.correct', {
            scope, candidateId, expectedVersion, correction,
          }) as { jobId: string; scope: string; candidateId: string; candidateVersion: number };
          if (typeof receipt.jobId !== 'string' || receipt.scope !== scope
            || receipt.candidateId !== candidateId || receipt.candidateVersion !== expectedVersion) {
            throw new Error('Learning correction failed');
          }
          return { jobId: parseCandidateId(receipt.jobId), scope, candidateId, candidateVersion: receipt.candidateVersion };
        });
        writeFormattedJson(result, options.json);
      } catch {
        throw new Error('Learning correction failed');
      }
    });

  experience.command('validate')
    .description('Independently validate a learning candidate using a saved checker binding')
    .argument('<candidateId>', '64 lowercase hexadecimal characters', parseCandidateId)
    .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
    .requiredOption('--expected-version <version>', 'Current candidate version', parseVersion)
    .requiredOption('--checker <id>', 'Saved checker identity', parseText)
    .option('--json', 'Emit the validation result as JSON')
    .action(async (candidateId, options) => withRuntime(composition, 'Learning validation failed', async active => {
      const result = await active.dispatchSystemAction('learning.validate', {
        scope: options.scope, candidateId, expectedVersion: options.expectedVersion, checkerId: options.checker,
      }) as LearningValidationResult;
      const line = options.json
        ? JSON.stringify(result)
        : result.status === 'validated'
          ? `${result.candidateId} [validated] version ${result.validatedVersion}`
          : `[blocked] ${result.code}`;
      process.stdout.write(`${line}\n`);
      if (result.status === 'blocked') process.exitCode = 1;
    }));

  const worker = experience.command('worker').description('Run the configured learning worker');
  worker.command('once')
    .description('Process one exact learning request')
    .requiredOption('--scope <scope>', 'Canonical platform:projectKey', value => {
      const scope = learningScopeSchema.safeParse(value);
      if (!scope.success || scope.data !== value) {
        throw new InvalidArgumentError('scope must be a canonical project (platform:projectKey)');
      }
      return value;
    })
    .requiredOption('--request <requestKey>', '64 lowercase hexadecimal learning request key', parseCandidateId)
    .option('--json', 'Emit compact JSON')
    .action(async (options: { scope: string; request: string; json?: boolean }) => {
      const target = { scope: options.scope, requestKey: options.request };
      const job = await withWorkerSignals(composition, async (plugins, signal) => {
        const result = await plugins.dispatchSystemAction('learning.worker.once', target, { signal });
        signal.throwIfAborted();
        const parsed = z.object({
          job: z.object({
            jobId: z.literal(target.requestKey), scope: z.literal(target.scope),
            status: z.enum(['pending', 'blocked', 'failed', 'processed']), canRun: z.boolean(),
            reasonCode: z.string().optional(), attempts: z.custom<unknown[]>(Array.isArray),
          }),
        }).parse(result);
        const { attempts, reasonCode, ...summary } = parsed.job;
        return { ...summary, attemptCount: attempts.length, reasonCode: learningCode(reasonCode) };
      });
      writeFormattedJson({ job }, options.json);
      if (job.status !== 'processed') process.exitCode = 1;
    });

  worker.command('watch')
    .description('Watch the saved learning queue until stopped')
    .option('--json', 'Emit compact JSON on shutdown')
    .action(async (options: { json?: boolean }) => {
      const result = await withWorkerSignals(composition, async (plugins, signal) => {
        const stopped = await plugins.dispatchSystemAction('learning.worker.watch', {}, { signal });
        if (!signal.aborted) throw new Error('learning_worker_stopped_unexpectedly');
        return z.object({ status: z.literal('stopped') }).parse(stopped);
      }, true);
      writeFormattedJson(result, options.json);
    });
}
