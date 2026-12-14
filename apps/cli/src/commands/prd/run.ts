import type { Command } from 'commander';
import { runPrdLifecycle } from '@afk/runtime/execution';
import type { CommandRegistrationContext } from '../../command-registry.js';
import { handleCommandError } from '../../output.js';
import {
  requireNonEmptyString,
  requirePositiveIntOption,
  requirePositiveNumberOption,
} from './config-parser.js';
import { renderRunPhaseEvent, renderRunResult, type PrdRunPhaseEvent } from './render.js';

interface RunPrdCommandOptions {
  id: string;
  config?: string;
  watch?: boolean;
  maxConcurrent?: number;
  pollInterval?: number;
  maxIterations?: number;
  retro?: boolean;
  json?: boolean;
}

/** Register the `afk prd run` end-to-end orchestration subcommand. */
export function registerPrdRunCommand(prd: Command, context: CommandRegistrationContext = {}): void {
  prd.command('run')
    .description('Run end-to-end PRD lifecycle orchestration')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--config <path>', 'Path to .afk/prd.yml or JSON config file')
    .option('--watch', 'Keep watching until human merges integration MRs and closes PRD')
    .option('--max-concurrent <count>', 'Global slice execution concurrency limit', Number)
    .option('--poll-interval <milliseconds>', 'Poll interval for waiting states', Number)
    .option('--max-iterations <count>', 'Maximum orchestration iterations', Number)
    .option('--retro', 'Trigger retrospective hook after delivery closure (with --watch)')
    .option('--json', 'Emit JSON report')
    .action(async (options: RunPrdCommandOptions) => {
      try {
        const configPath = options.config !== undefined
          ? requireNonEmptyString(options.config, '--config')
          : undefined;
        const maxConcurrent = requirePositiveIntOption(options.maxConcurrent, '--max-concurrent');
        const pollIntervalMs = requirePositiveNumberOption(options.pollInterval, '--poll-interval');
        const maxIterations = requirePositiveIntOption(options.maxIterations, '--max-iterations');

        const controller = new AbortController();
        const stop = () => controller.abort();
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
        try {
          const result = await runPrdLifecycle({
            prdId: options.id,
            ...(configPath !== undefined ? { configPath } : {}),
            ...(options.watch ? { watch: true } : {}),
            ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
            ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
            ...(maxIterations !== undefined ? { maxIterations } : {}),
            ...(options.retro ? { triggerRetro: true } : {}),
            ...(context.pluginRuntime !== undefined ? { pluginRuntime: context.pluginRuntime } : {}),
            signal: controller.signal,
            onPhase: (event: PrdRunPhaseEvent) => {
              if (!options.json) {
                renderRunPhaseEvent(event);
              }
            },
          });

          if (options.json) console.log(JSON.stringify(result, null, 2));
          else renderRunResult(result);
          if (result.blocked) process.exitCode = 1;
        } finally {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
        }
      } catch (error) {
        handleCommandError(error);
      }
    });
}
