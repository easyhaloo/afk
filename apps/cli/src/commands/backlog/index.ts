import { Help, type Command } from 'commander';
import type { CommandRegistrationContext } from '../../command-registry.js';
import type { BacklogPluginRuntime } from './shared.js';
import { registerChildrenCommand } from './children.js';
import { registerCreateCommand } from './create.js';
import { registerLifecycleCommands } from './lifecycle.js';
import { registerQueryCommands } from './query.js';
import { registerSetCommand } from './set.js';
import { hasBacklogJsonArgs } from './shared.js';
import { registerSyncCommands } from './sync.js';

export type { BacklogTarget, JsonMode } from './shared.js';
export {
  runBacklogInventory,
  runBacklogList,
  runBacklogShow,
  type BacklogInventoryOptions,
  type BacklogListOptions,
} from './query.js';
export {
  resolveBacklogChildrenIdentity,
  runBacklogChildren,
  type BacklogChildrenDependencies,
  type BacklogChildrenIdentitySources,
  type BacklogChildrenOptions,
} from './children.js';
export {
  runBacklogCreate,
  type BacklogCreateOptions,
} from './create.js';
export {
  buildBacklogRelationUpdate,
  parseBacklogRelationSpec,
  runBacklogSet,
  type BacklogSetOptions,
  type BacklogSetProvider,
  type BacklogSetRelationType,
  type BacklogSetResult,
} from './set.js';
export {
  runBacklogRetry,
  runBacklogTriage,
  type BacklogRetryOptions,
  type BacklogTriageOptions,
} from './lifecycle.js';
export {
  runBacklogSyncAdopt,
  runBacklogSyncAssociate,
  runBacklogSyncInit,
  runBacklogSyncManifest,
  runBacklogSyncMerge,
  runBacklogSyncReconcile,
  type BacklogSyncAssociateOptions,
  type BacklogSyncManifestDependencies,
  type BacklogSyncManifestOptions,
  type BacklogSyncMergeOptions,
  type BacklogSyncReconcileOptions,
} from './sync.js';

/** Register the `afk backlog` command tree with its 8 core subcommands. */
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

  const pluginRuntime = context.pluginRuntime as BacklogPluginRuntime | undefined;
  registerQueryCommands(backlog, argv, pluginRuntime);
  registerChildrenCommand(backlog, argv);
  registerCreateCommand(backlog, argv, pluginRuntime);
  registerSetCommand(backlog, argv, pluginRuntime);
  registerLifecycleCommands(backlog, argv, pluginRuntime);
  registerSyncCommands(backlog, argv, pluginRuntime);

  const helpGroups = {
    'Query commands': ['list', 'show', 'children', 'triage'],
    'Change commands': ['create', 'set'],
    'Workflow & sync commands': ['retry', 'sync'],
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
}
