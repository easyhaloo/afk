import type { Command } from 'commander';
import { registerKnowledgeCommands } from './knowledge.js';
import { registerQueryCommands } from './query.js';
import { registerRecordCommands } from './record.js';
import { registerReviewCommand } from './review.js';
import type { ExperienceCommandComposition } from './shared.js';
import { registerWorkerCommands } from './worker.js';

export type { ExperienceCommandComposition } from './shared.js';

/** Register the `afk experience` command tree and all governance, query, worker, knowledge, and review subcommands. */
export function registerExperienceCommands(program: Command, composition: ExperienceCommandComposition = {}): void {
  const experience = program
    .command('experience')
    .description('Inspect and govern scoped execution experiences');

  registerReviewCommand(experience, composition);
  registerQueryCommands(experience, composition);
  registerWorkerCommands(experience, composition);
  registerKnowledgeCommands(experience, composition);
  registerRecordCommands(experience, composition);
}
