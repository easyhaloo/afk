import type { Command } from 'commander';
import { promises as fs } from 'node:fs';
import { experienceScope, verifyAdoptionRun, verifyExperienceRun } from '@afk/runtime/execution';
import {
  collectEvidence,
  emit,
  parseLimit,
  parseScope,
  parseText,
  readExchange,
  requireScopedRecord,
  withStore,
  type ExperienceCommandComposition,
} from './shared.js';

/** Register governance and exchange subcommands (`record`, `verify`, `revoke`, `export`, `import`, `copy`, `adopt`). */
export function registerRecordCommands(experience: Command, composition: ExperienceCommandComposition): void {
  experience.command('record')
    .description('Record a candidate failure experience for a canonical work item')
    .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
    .requiredOption('--trigger <text>', 'Observed failure trigger', parseText)
    .requiredOption('--root-cause <text>', 'Established root cause', parseText)
    .requiredOption('--action <text>', 'Proposed corrective action', parseText)
    .requiredOption('--run-id <id>', 'Source execution run ID', parseText)
    .requiredOption('--work-item-id <id>', 'Canonical work item ID', parseText)
    .requiredOption('--evidence <refs...>', 'Failure evidence references', collectEvidence)
    .action(options => {
      if (experienceScope(options.workItemId) !== options.scope) {
        throw new Error('Work item does not belong to scope');
      }
      return withStore(composition, store => {
        const record = store.recordFailure({
          scope: options.scope,
          trigger: options.trigger,
          rootCause: options.rootCause,
          action: options.action,
          source: { runId: options.runId, workItemId: options.workItemId },
          evidence: options.evidence,
        });
        process.stdout.write(`Recorded candidate ${record.id}\n`);
      });
    });

  experience.command('verify <id>')
    .description('Verify a scoped experience with correction evidence')
    .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
    .requiredOption('--run-id <id>', 'Successful verification run ID', parseText)
    .requiredOption('--action <text>', 'Verified corrective action', parseText)
    .option('--root-cause <text>', 'Corrected root cause', parseText)
    .option('--root <path>', 'Local event-store root (defaults to AFK_EVENT_STORE_DIR)', parseText)
    .requiredOption('--evidence <refs...>', 'Verification evidence references', collectEvidence)
    .action((id, options) => withStore(composition, async store => {
      parseText(id);
      requireScopedRecord(store, id, options.scope);
      const evidence = await (composition.verifyRun ?? verifyExperienceRun)({
        scope: options.scope,
        runId: options.runId,
        evidence: options.evidence,
        ...(options.root === undefined ? {} : { root: options.root }),
      });
      store.verify(id, {
        evidence,
        runId: options.runId,
        action: options.action,
        ...(options.rootCause === undefined ? {} : { rootCause: options.rootCause }),
      });
      process.stdout.write(`Verified experience ${id}\n`);
    }));

  experience.command('revoke <id>')
    .description('Revoke an experience in an explicit project scope')
    .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
    .action((id, options) => withStore(composition, store => {
      parseText(id);
      requireScopedRecord(store, id, options.scope);
      store.revoke(id);
      process.stdout.write(`Revoked experience ${id}\n`);
    }));

  experience.command('export')
    .description('Export up to 100 live scoped lessons as portable JSON without verification authority (maximum 1 MiB)')
    .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
    .option('--limit <count>', 'Maximum records to export (default 100)', parseLimit)
    .option('--output <file>', 'Write a new JSON file; otherwise emit JSON to stdout', parseText)
    .action(options => withStore(composition, async store => {
      const json = store.export({ scope: options.scope, limit: options.limit });
      if (options.output) await fs.writeFile(options.output, `${json}\n`, { flag: 'wx', mode: 0o600 });
      else process.stdout.write(`${json}\n`);
    }));

  experience.command('import')
    .description('Import portable JSON into an explicit target project as candidates; local QA verification is required')
    .requiredOption('--scope <project>', 'Target canonical platform:projectKey', parseScope)
    .requiredOption('--file <file>', 'Portable JSON file (maximum 1 MiB, 100 lessons)', parseText)
    .action(async options => {
      const json = await readExchange(options.file);
      return withStore(composition, store => emit(store.import({ scope: options.scope, json }), true));
    });

  experience.command('copy <id>')
    .description('Explicitly copy a live verified source lesson into another project as a candidate')
    .requiredOption('--scope <project>', 'Source canonical platform:projectKey', parseScope)
    .requiredOption('--target-scope <project>', 'Target canonical platform:projectKey', parseScope)
    .action((id, options) => withStore(composition, store => {
      emit([store.copy({ id, scope: options.scope, targetScope: options.targetScope })], true);
    }));

  experience.command('adopt <id>')
    .description('Explicitly acknowledge use of a verified lesson in an intact target run/task; emit metrics and a version-bound receipt (legacy receipts remain unbound); constrained lessons require a trusted successful QA target; this does not measure observed use (maximum 64 per lesson)')
    .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
    .requiredOption('--run-id <id>', 'Run where the lesson was used', parseText)
    .requiredOption('--work-item-id <id>', 'Canonical target work item ID', parseText)
    .option('--root <path>', 'Local event-store root (defaults to AFK_EVENT_STORE_DIR)', parseText)
    .action((id, options) => {
      if (experienceScope(options.workItemId) !== options.scope) {
        throw new Error('Work item does not belong to scope');
      }
      return withStore(composition, async store => {
        requireScopedRecord(store, id, options.scope);
        const context = await (composition.verifyAdoptionRun ?? verifyAdoptionRun)({
          scope: options.scope,
          runId: options.runId,
          workItemId: options.workItemId,
          ...(options.root === undefined ? {} : { root: options.root }),
        });
        const result = store.adopt(
          { id, scope: options.scope, source: { runId: options.runId, workItemId: options.workItemId } },
          context,
        );
        process.stdout.write(`${JSON.stringify(result)}\n`);
      });
    });
}
