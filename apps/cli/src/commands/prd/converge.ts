import type { Command } from 'commander';
import {
  convergePrdBaseline,
  publishPrdIntegrationRequests,
  reconcilePrdDelivery,
} from '@afk/runtime/execution';
import { handleCommandError } from '../../output.js';
import {
  renderConvergeBaselineResult,
  renderPublishRequestsResult,
  renderReconcileDeliveryResult,
} from './render.js';

/** Register the `afk prd converge` subcommand. */
export function registerPrdConvergeCommand(prd: Command): void {
  prd.command('converge')
    .description('Converge PRD baseline, publish integration MRs, or reconcile delivery')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--integration-branch <branch>', 'Override integration branch name (defaults to repository default)')
    .option('--publish', 'Publish prd/<n> -> integration-line merge requests after convergence')
    .option('--reconcile', 'Reconcile human-merged integration MRs to delivered and batch-done slices')
    .option('--json', 'Emit JSON result')
    .action(async options => {
      try {
        if (options.reconcile) {
          const result = await reconcilePrdDelivery({ prdId: options.id });
          if (options.json) console.log(JSON.stringify(result, null, 2));
          else renderReconcileDeliveryResult(result);
          return;
        }

        if (options.publish) {
          const result = await publishPrdIntegrationRequests({
            prdId: options.id,
            ...(options.integrationBranch !== undefined ? { integrationBranch: options.integrationBranch } : {}),
          });
          if (options.json) console.log(JSON.stringify(result, null, 2));
          else renderPublishRequestsResult(result);
          return;
        }

        const result = await convergePrdBaseline({
          prdId: options.id,
          ...(options.integrationBranch !== undefined ? { integrationBranch: options.integrationBranch } : {}),
        });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else renderConvergeBaselineResult(result);
        if (!result.converged) process.exitCode = 1;
      } catch (error) {
        handleCommandError(error);
      }
    });
}
