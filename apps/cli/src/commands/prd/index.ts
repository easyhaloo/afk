import { Command } from 'commander';
import type { CommandRegistrationContext } from '../../command-registry.js';
import { registerEnvCommands } from '../env.js';
import { registerPrdAuthorizeCommand } from './authorize.js';
import { registerPrdCheckCommand } from './check.js';
import { registerPrdCloseCommand } from './close.js';
import { registerPrdConvergeCommand } from './converge.js';
import { registerPrdInitCommand } from './init.js';
import { registerPrdRunCommand } from './run.js';
import { registerPrdStatusCommand } from './status.js';
import { registerPrdVerifyCommand } from './verify.js';

/** Register all `afk prd` lifecycle subcommands on the CLI root program. */
export function registerPrdCommands(program: Command, composition: CommandRegistrationContext = {}): void {
  const prd = program.command('prd')
    .description('Manage, init, authorize, verify, converge, run, and close PRDs');

  registerPrdInitCommand(prd);
  registerPrdCheckCommand(prd);
  registerPrdAuthorizeCommand(prd);
  registerPrdStatusCommand(prd);
  registerPrdConvergeCommand(prd);
  registerPrdVerifyCommand(prd);
  registerPrdCloseCommand(prd);
  registerPrdRunCommand(prd, composition);
  registerEnvCommands(prd, composition);
}
