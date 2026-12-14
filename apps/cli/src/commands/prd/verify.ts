import type { Command } from 'commander';
import { runPrdLocalE2e, runPrdStagingE2e } from '@afk/runtime/execution';
import { handleCommandError } from '../../output.js';
import {
  readStagingE2eConfigFile,
  resolveLocalE2eConfig,
  type VerifyCommandOptions,
} from './config-parser.js';
import { renderStagingVerifyResult, renderVerifyResult } from './render.js';

/** Register the `afk prd verify` subcommand. */
export function registerPrdVerifyCommand(prd: Command): void {
  prd.command('verify')
    .description('Run PRD-level E2E verification before publishing integration MRs')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--mode <mode>', 'E2E verification mode (local | staging)', 'local')
    .option('--config <path>', 'Path to JSON file containing PrdLocalE2eConfig or StagingEnvironmentConfig')
    .option('--sha <sha>', 'Commit SHA to build and deploy in staging mode')
    .option('--start <command>', 'Local service start command (split by shell words or JSON array)')
    .option('--health-url <url>', 'Health check URL for the local service')
    .option('--health-timeout-ms <ms>', 'Health check timeout in milliseconds', Number)
    .option('--verify <command...>', 'E2E verification command(s) to run')
    .option('--isolate', 'Start isolated dependencies via afk isolate before running E2E')
    .option('--worktree <path>', 'Worktree path to run local E2E in')
    .option('--json', 'Emit JSON result')
    .action(async (options: VerifyCommandOptions) => {
      try {
        if (options.mode !== 'local' && options.mode !== 'staging') {
          throw new Error(`Unsupported E2E mode '${options.mode}'. Supported modes: local, staging.`);
        }

        if (options.mode === 'staging') {
          const configPath = options.config?.trim();
          if (!configPath) {
            throw new Error('Staging E2E requires --config <path> pointing to a StagingEnvironmentConfig JSON file');
          }
          const sha = options.sha?.trim();
          if (options.sha !== undefined && !sha) {
            throw new Error('--sha must be a non-empty commit SHA');
          }

          const config = await readStagingE2eConfigFile(configPath);
          const result = await runPrdStagingE2e({
            prdId: options.id,
            config,
            ...(sha !== undefined ? { sha } : {}),
          });

          if (options.json) console.log(JSON.stringify(result, null, 2));
          else renderStagingVerifyResult(result);
          if (result.status !== 'passed' && result.status !== 'queued') {
            process.exitCode = 1;
          }
          return;
        }

        const worktreePath = options.worktree?.trim();
        if (options.worktree !== undefined && !worktreePath) {
          throw new Error('--worktree must be a non-empty path');
        }

        const config = await resolveLocalE2eConfig(options);
        const result = await runPrdLocalE2e({
          prdId: options.id,
          config,
          ...(worktreePath !== undefined ? { worktreePath } : {}),
        });

        if (options.json) console.log(JSON.stringify(result, null, 2));
        else renderVerifyResult(result);
        if (!result.passed) process.exitCode = 1;
      } catch (error) {
        handleCommandError(error);
      }
    });
}
