import type { Command } from 'commander';
import { checkPrdEntryContract } from '@afk/runtime/execution';
import { handleCommandError } from '../../output.js';
import { renderEntryCheckReport } from './render.js';

/** Register the `afk prd check` subcommand. */
export function registerPrdCheckCommand(prd: Command): void {
  prd.command('check')
    .description('Verify a PRD entry contract before scheduling execution')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--json', 'Emit the entry check report as JSON')
    .action(async options => {
      try {
        const report = await checkPrdEntryContract({ prdId: options.id });
        if (options.json) console.log(JSON.stringify(report, null, 2));
        else renderEntryCheckReport(report);
        if (!report.passed) process.exitCode = 1;
      } catch (error) {
        handleCommandError(error);
      }
    });
}
