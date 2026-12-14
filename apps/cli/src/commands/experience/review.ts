import { Option, type Command } from 'commander';
import {
  LearningReviewIncompleteError,
  learningIdentitySchema,
  learningReviewIncompleteSchema,
  learningScopeSchema,
} from '@afk/runtime/execution';
import {
  runOptimizationReviewWorkflow,
  runRepairReviewWorkflow,
  runSuccessReviewWorkflow,
} from '@afk/runtime/application/workflows/run-cmd';
import { parseWorkItemId } from '@afk/runtime/domain/work-item/identity';
import {
  formatJson,
  parseText,
  parseVersion,
  withRuntime,
  type ExperienceCommandComposition,
} from './shared.js';

const MAX_HARD_TIMEOUT_MS = 2147483647;

interface ReviewOptions {
  backlogId: string;
  runId: string;
  checker: string;
  kind: 'success' | 'repair' | 'skill' | 'tool';
  session?: string;
  hardTimeout?: string;
  json?: boolean;
}

/** Register the `afk experience review` subcommand. */
export function registerReviewCommand(experience: Command, composition: ExperienceCommandComposition): void {
  experience.command('review')
    .description('Review an execution for process or repair-lesson previews, or skill/tool optimization validation')
    .requiredOption('--backlog-id <canonical>', 'Canonical platform:projectKey#issueNumber')
    .requiredOption('--run-id <source>', 'Source execution run identity')
    .requiredOption('--checker <id>', 'Saved checker identity')
    .addOption(
      new Option('--kind <kind>', 'Success review, three-run repair review, or skill/tool validation')
        .choices(['success', 'repair', 'skill', 'tool'])
        .default('success'),
    )
    .option('--session <name>', 'Learning workflow session name')
    .option('--hard-timeout <ms>', 'Maximum workflow duration in milliseconds')
    .option('--json', 'Emit compact JSON')
    .action(async (options: ReviewOptions) => {
      try {
        const identity = parseWorkItemId(options.backlogId);
        const scope = learningScopeSchema.parse(`${identity.platform}:${identity.projectKey}`);
        const backlogId = identity.id;
        const sourceRunId = learningIdentitySchema.parse(options.runId);
        const checkerId = learningIdentitySchema.parse(options.checker);
        const session = options.session === undefined ? undefined : parseText(options.session);
        const hardTimeoutMs = options.hardTimeout === undefined ? undefined : parseVersion(options.hardTimeout);
        if (hardTimeoutMs !== undefined && hardTimeoutMs > MAX_HARD_TIMEOUT_MS) {
          throw new Error('Learning review failed');
        }
        let incompleteOutput: string | undefined;
        const result = await withRuntime(composition, 'Learning review failed', async plugins => {
          try {
            const reviewOptions = {
              plugins,
              backlogId,
              sourceRunId,
              checkerId,
              ...(session === undefined ? {} : { session }),
              ...(hardTimeoutMs === undefined ? {} : { hardTimeoutMs }),
            };
            const workflow = options.kind === 'skill' || options.kind === 'tool'
              ? await (composition.runOptimizationReviewWorkflow ?? runOptimizationReviewWorkflow)({
                ...reviewOptions,
                kind: options.kind,
              })
              : await (options.kind === 'repair'
                ? composition.runRepairReviewWorkflow ?? runRepairReviewWorkflow
                : composition.runSuccessReviewWorkflow ?? runSuccessReviewWorkflow)(reviewOptions);
            if (!workflow.success) throw new Error('Learning review failed');
            const output = workflow.steps?.review?.output;
            if (!output || typeof output !== 'object' || Array.isArray(output)) {
              throw new Error('Learning review failed');
            }
            return { status: 'success' as const, output: formatJson(output, options.json) };
          } catch (error) {
            if (!(error instanceof LearningReviewIncompleteError)) throw error;
            const output = learningReviewIncompleteSchema.parse(error.output);
            if (output.scope !== scope || output.runId !== sourceRunId) {
              throw new Error('Learning review failed');
            }
            incompleteOutput = formatJson(output, options.json);
            return { status: 'incomplete' as const, output: incompleteOutput };
          }
        }).catch(error => {
          if (incompleteOutput !== undefined) process.stdout.write(`${incompleteOutput}\n`);
          throw error;
        });
        process.stdout.write(`${result.output}\n`);
        if (result.status === 'incomplete') throw new Error('Learning review failed');
      } catch {
        throw new Error('Learning review failed');
      }
    });
}
