import type { Command } from 'commander';
import { getPrdStatus } from '@afk/runtime/execution';
import { handleCommandError } from '../../output.js';
import { renderPrdStatusReport } from './render.js';

/** Register the `afk prd status` subcommand. */
export function registerPrdStatusCommand(prd: Command): void {
  prd.command('status')
    .description('Inspect PRD lifecycle state, slice counts, coverage matrix, and integration MRs')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--json', 'Emit PRD status report as JSON')
    .action(async options => {
      try {
        const report = await getPrdStatus({ prdId: options.id });
        if (options.json) console.log(JSON.stringify(report, null, 2));
        else renderPrdStatusReport(report);
      } catch (error) {
        handleCommandError(error);
      }
    });
}
