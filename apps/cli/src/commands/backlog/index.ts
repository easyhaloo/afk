import type { Command } from 'commander';
import type { CommandRegistrationContext } from '../../command-registry.js';
import { registerAttributeCommands } from './attributes.js';
import { registerChildrenCommand } from './children.js';
import { registerCrudCommands } from './crud.js';
import { registerInventoryCommands } from './inventory.js';
import { registerLifecycleCommands } from './lifecycle.js';
import { registerRelationCommands } from './relations.js';
import { hasBacklogJsonArgs } from './shared.js';

export type { JsonMode } from './shared.js';
export {
  runBacklogAdopt,
  runBacklogAssociate,
  runBacklogInventory,
  runBacklogList,
  runBacklogShow,
  type BacklogAssociateOptions,
  type BacklogInventoryOptions,
} from './inventory.js';
export {
  resolveBacklogChildrenIdentity,
  runBacklogChildren,
  type BacklogChildrenDependencies,
  type BacklogChildrenIdentitySources,
  type BacklogChildrenOptions,
} from './children.js';
export {
  runBacklogApplyManifest,
  runBacklogCreate,
  runBacklogRevise,
  type BacklogApplyManifestDependencies,
  type BacklogApplyManifestOptions,
  type BacklogReviseOptions,
} from './crud.js';
export {
  runBacklogConfirmMerge,
  runBacklogInterrupt,
  runBacklogReconcileMerge,
  runBacklogRetry,
  runBacklogTriage,
  type BacklogTriageOptions,
} from './lifecycle.js';
export {
  runBacklogRelationAdd,
  runBacklogRelationRemove,
  runBacklogReworkRevise,
  runBacklogTagAdd,
  runBacklogTagRemove,
  type BacklogRelationAddOptions,
  type BacklogRelationRemoveOptions,
} from './relations.js';
export {
  runBacklogExecutionBase,
  runBacklogMode,
  runBacklogPrdBaseline,
  runBacklogRole,
  type BacklogPrdBaselineReport,
  type BacklogPrdBaselineSlice,
} from './attributes.js';

/** Register the `afk backlog` command tree and all management subcommands. */
export function registerBacklogCommands(program: Command, context: CommandRegistrationContext = {}): void {
  const argv = context.argv ?? process.argv;
  const inheritedOutput = program.configureOutput();
  const inheritedOutputError = inheritedOutput.outputError;
  program.configureOutput({
    outputError: (message, write) => {
      if (!hasBacklogJsonArgs(argv)) {
        if (inheritedOutputError) inheritedOutputError(message, write);
        else write(message);
      }
    },
  });

  const backlog = program.command('backlog').description('Manage and inspect backlog items (read/manage only)');

  registerInventoryCommands(backlog, argv);
  registerChildrenCommand(backlog);
  registerCrudCommands(backlog, argv);
  registerLifecycleCommands(backlog, argv);
  registerRelationCommands(backlog, argv);
  registerAttributeCommands(backlog, argv);

  backlog.action(() => backlog.outputHelp());
}
