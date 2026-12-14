import { Help, type Command } from 'commander';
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

  const helpGroups = {
    'Query commands': ['inventory', 'list', 'show', 'children', 'triage'],
    'Change commands': ['init', 'adopt', 'create', 'apply-manifest', 'tag', 'mode', 'confirm-merge', 'reconcile-merge'],
    'Relationship commands': ['associate', 'relation', 'role', 'base', 'baseline'],
    'Rework commands': ['interrupt', 'retry', 'rework', 'revise'],
  };
  backlog.configureHelp({
    formatHelp(command, helper) {
      const groups = new Map(Object.keys(helpGroups).concat('Other commands').map(title => [title, [] as string[]]));
      const width = helper.longestSubcommandTermLength(command, helper) + 2;
      for (const subcommand of helper.visibleCommands(command)) {
        const group = Object.entries(helpGroups).find(([, names]) => names.includes(subcommand.name()))?.[0];
        const term = helper.subcommandTerm(subcommand).padEnd(width);
        const line = helper.wrap(`${term}${helper.subcommandDescription(subcommand)}`, (helper.helpWidth ?? 80) - 2, width);
        groups.get(group ?? 'Other commands')!.push(line.replace(/^/gm, '  '));
      }
      const standardHelp = Object.assign(new Help(), helper, { visibleCommands: () => [] });
      return [Help.prototype.formatHelp(command, standardHelp), ...Array.from(groups, ([title, lines]) =>
        lines.length ? `${title}:\n${lines.join('\n')}\n` : '').filter(Boolean)].join('\n');
    },
  });
  backlog.action(() => backlog.outputHelp());
}
