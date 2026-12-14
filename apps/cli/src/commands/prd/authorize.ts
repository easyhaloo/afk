import type { Command } from 'commander';
import { authorizePrd } from '@afk/runtime/execution';
import { handleCommandError } from '../../output.js';
import { renderAuthorizeResult } from './render.js';

/** Register the `afk prd authorize` subcommand. */
export function registerPrdAuthorizeCommand(prd: Command): void {
  prd.command('authorize')
    .description('Authorize or revoke PRD baseline auto-merge for an approved PRD')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--approval-evidence <path>', 'Path to approval evidence file (required when authorizing)')
    .option('--revoke', 'Revoke an existing PRD baseline auto-merge authorization')
    .option('--reason <text>', 'Reason for revocation')
    .option('--agent <name>', 'Agent name recording the authorization')
    .option('--session <id>', 'Session ID recording the authorization')
    .option('--json', 'Emit JSON output')
    .action(async options => {
      try {
        if (!options.revoke && !options.approvalEvidence?.trim()) {
          throw new Error('--approval-evidence is required when authorizing');
        }
        const result = await authorizePrd({
          prdId: options.id,
          ...(options.approvalEvidence !== undefined ? { approvalEvidencePath: options.approvalEvidence } : {}),
          ...(options.revoke ? { revoke: true } : {}),
          ...(options.reason !== undefined ? { reason: options.reason } : {}),
          ...(options.agent !== undefined ? { agent: options.agent } : {}),
          ...(options.session !== undefined ? { sessionId: options.session } : {}),
        });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else renderAuthorizeResult(result);
      } catch (error) {
        handleCommandError(error);
      }
    });
}
