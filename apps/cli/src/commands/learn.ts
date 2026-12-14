import { Command } from 'commander';
import { registerExperienceCommands, type ExperienceCommandComposition } from './experience.js';
import { registerRetroCommands } from './retro.js';

export type LearnCommandComposition = ExperienceCommandComposition;

/** Register the `afk learn` command group (`retro` and `experience`). */
export function registerLearnCommands(program: Command, composition: LearnCommandComposition = {}): void {
  const learn = program
    .command('learn')
    .description('Run execution retrospectives and govern scoped learning experiences');

  registerRetroCommands(learn, composition);
  registerExperienceCommands(learn, composition);
}
