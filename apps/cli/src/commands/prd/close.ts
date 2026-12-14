import type { Command } from 'commander';
import { closePrdDelivery } from '@afk/runtime/execution';
import { handleCommandError } from '../../output.js';
import { renderCloseDeliveryResult } from './render.js';

/** Register the `afk prd close` subcommand. */
export function registerPrdCloseCommand(prd: Command): void {
  prd.command('close')
    .description('Close a delivered PRD after integration MR merge and optionally trigger retro')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--retro', 'Trigger retrospective workflow/hook after delivery closure')
    .option('--json', 'Emit JSON output')
    .action(async options => {
      try {
        const result = await closePrdDelivery({
          prdId: options.id,
          triggerRetro: Boolean(options.retro),
        });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else renderCloseDeliveryResult(result);
        if (!result.delivered) process.exitCode = 1;
      } catch (error) {
        handleCommandError(error);
      }
    });
}
