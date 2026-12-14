import type { Command } from 'commander';
import type {
  publishConfiguredKnowledge,
  reconcileConfiguredKnowledge,
} from '@afk/runtime/execution';
import {
  parseCandidateId,
  parseScope,
  parseText,
  parseVersion,
  withRuntime,
  writeFormattedJson,
  type ExperienceCommandComposition,
} from './shared.js';

type PublishKnowledgeResult = Awaited<ReturnType<typeof publishConfiguredKnowledge>>;
type ReconcileKnowledgeResult = Awaited<ReturnType<typeof reconcileConfiguredKnowledge>>;

function hasBlockedReconcileOutcome(result: ReconcileKnowledgeResult): boolean {
  if (result.blocked.length > 0) return true;
  return result.results.some(
    entry => entry.withdrawal?.status === 'rollback_blocked'
      || (entry.publication.phase !== 'committed' && entry.withdrawal?.status !== 'withdrawn'),
  );
}

/** Register authorized knowledge publication and reconciliation subcommands (`prepare`, `publish`, `reconcile`). */
export function registerKnowledgeCommands(experience: Command, composition: ExperienceCommandComposition): void {
  const knowledge = experience
    .command('knowledge')
    .description('Preview, publish and recover authorized knowledge');

  knowledge.command('prepare')
    .description('Prepare an immutable publication preview for a validated candidate')
    .argument('<candidateId>', '64 lowercase hexadecimal characters', parseCandidateId)
    .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
    .requiredOption('--expected-version <version>', 'Current candidate version', parseVersion)
    .option('--target <ref>', 'Authorized logical target reference', parseText)
    .option('--json', 'Emit compact JSON')
    .action(async (candidateId, options) => withRuntime(
      composition,
      'Learning knowledge operation failed',
      async plugins => {
        const result = await plugins.dispatchSystemAction('learning.knowledge.prepare', {
          scope: options.scope,
          candidateId,
          expectedVersion: options.expectedVersion,
          ...(options.target ? { targetRef: options.target } : {}),
        });
        writeFormattedJson(result, options.json);
      },
    ));

  knowledge.command('publish')
    .description('Apply the exact prepared publication through its current authorization guards')
    .argument('<key>', '64 lowercase hexadecimal publication key', parseCandidateId)
    .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
    .option('--json', 'Emit compact JSON')
    .action(async (key, options) => withRuntime(
      composition,
      'Learning knowledge operation failed',
      async plugins => {
        const result = await plugins.dispatchSystemAction('learning.knowledge.publish', {
          scope: options.scope,
          key,
        }) as PublishKnowledgeResult;
        writeFormattedJson(result, options.json);
        if (result.publication.phase !== 'committed') process.exitCode = 1;
      },
    ));

  knowledge.command('reconcile')
    .description('Recover publications and withdraw invalid assets in one project')
    .requiredOption('--scope <project>', 'Canonical platform:projectKey', parseScope)
    .option('--json', 'Emit compact JSON')
    .action(async options => withRuntime(
      composition,
      'Learning knowledge operation failed',
      async plugins => {
        const result = await plugins.dispatchSystemAction('learning.knowledge.reconcile', {
          scope: options.scope,
        }) as ReconcileKnowledgeResult;
        writeFormattedJson(result, options.json);
        if (hasBlockedReconcileOutcome(result)) process.exitCode = 1;
      },
    ));
}
