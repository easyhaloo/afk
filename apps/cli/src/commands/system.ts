import { Command } from 'commander';
import { registerCompletionCommands } from './completion.js';
import { registerDoctorCommands, type DoctorCommandComposition } from './doctor.js';
import { registerHostCommands, type HostCommandComposition } from './host.js';
import { registerKanbanCommands } from './kanban.js';
import { registerPluginCommands, type PluginCommandComposition } from './plugin.js';
import { registerUpdateCommand } from './update.js';

export type SystemCommandComposition = DoctorCommandComposition & PluginCommandComposition & HostCommandComposition;

/** Register the `afk system` command group (`doctor`, `plugin`, `host`, `kanban`, `update`, `completion`). */
export function registerSystemCommands(program: Command, composition: SystemCommandComposition = {}): void {
  const system = program
    .command('system')
    .description('Run system diagnostics, plugin/host management, board views, updates, and shell completion');

  registerDoctorCommands(system, composition);
  registerPluginCommands(system, composition);
  registerHostCommands(system, composition);
  registerKanbanCommands(system);
  registerUpdateCommand(system);
  registerCompletionCommands(system);
}
