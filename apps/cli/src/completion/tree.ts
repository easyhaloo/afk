import { Command } from 'commander';
import { registerPrdCommands } from '../commands/prd.js';
import { registerRunCommands } from '../commands/run.js';
import { registerBacklogCommands } from '../commands/backlog.js';
import { registerObserveCommands } from '../commands/observe.js';
import { registerLearnCommands } from '../commands/learn.js';
import { registerSystemCommands } from '../commands/system.js';
import { registerDevCommands } from '../commands/dev.js';

export function buildCompletionTree(): Command {
  const program = new Command();
  program.name('afk').enablePositionalOptions();
  registerPrdCommands(program);
  registerRunCommands(program);
  registerBacklogCommands(program);
  registerObserveCommands(program);
  registerLearnCommands(program);
  registerSystemCommands(program);
  registerDevCommands(program);
  return program;
}
