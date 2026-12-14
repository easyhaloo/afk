import { Command } from 'commander';
import type { PluginRuntime } from '@afk/runtime/plugin-sdk';

export interface CommandRegistrationContext {
  argv?: readonly string[];
  pluginRuntime?: PluginRuntime;
}

export type RegisterFn = (p: Command, context?: CommandRegistrationContext) => void;

export interface CommandEntry {
  /** Public command names and aliases handled by this loader. */
  names: string[];
  tier: 'core' | 'advanced' | 'internal';
  /** Dynamically imports the module that registers this command. */
  loader: () => Promise<RegisterFn>;
}

/**
 * Single source of truth for command names, aliases, and lazy registration.
 * The dispatcher lives here so the registry and the only supported dispatch
 * path cannot drift apart.
 */
export const COMMANDS: CommandEntry[] = [
  { names: ['host'], tier: 'advanced', loader: () => import('./commands/host.js').then(m => m.registerHostCommands) },
  { names: ['plugin'], tier: 'advanced', loader: () => import('./commands/plugin.js').then(m => m.registerPluginCommands) },
  { names: ['experience'], tier: 'advanced', loader: () => import('./commands/experience.js').then(m => m.registerExperienceCommands) },
  { names: ['signal'], tier: 'internal', loader: () => import('./commands/signal.js').then(m => m.registerSignalCommands) },
  { names: ['tmux'], tier: 'internal', loader: () => import('./commands/tmux.js').then(m => m.registerTmuxCommands) },
  { names: ['kanban'], tier: 'advanced', loader: () => import('./commands/kanban.js').then(m => m.registerKanbanCommands) },
  { names: ['debug'], tier: 'internal', loader: () => import('./commands/debug.js').then(m => m.registerDebugCommands) },
  { names: ['isolate'], tier: 'internal', loader: () => import('./commands/isolate.js').then(m => m.registerIsolateCommands) },
  { names: ['backlog'], tier: 'core', loader: () => import('./commands/backlog.js').then(m => m.registerBacklogCommands) },
  { names: ['prd'], tier: 'advanced', loader: () => import('./commands/prd.js').then(m => m.registerPrdCommands) },
  { names: ['env'], tier: 'advanced', loader: () => import('./commands/env.js').then(m => m.registerEnvCommands) },
  { names: ['run'], tier: 'core', loader: () => import('./commands/run.js').then(m => m.registerRunCommands) },
  { names: ['execute', 'reconcile'], tier: 'core', loader: () => import('./commands/execute.js').then(m => m.registerExecuteCommands) },
  { names: ['qa'], tier: 'core', loader: () => import('./commands/qa.js').then(m => m.registerQACommands) },
  { names: ['loop'], tier: 'advanced', loader: () => import('./commands/loop.js').then(m => m.registerLoopCommands) },
  { names: ['schedule'], tier: 'advanced', loader: () => import('./commands/schedule.js').then(m => m.registerScheduleCommands) },
  { names: ['doctor'], tier: 'internal', loader: () => import('./commands/doctor.js').then(m => m.registerDoctorCommands) },
  { names: ['observe', 'log'], tier: 'advanced', loader: () => import('./commands/observe.js').then(m => m.registerObserveCommands) },
  { names: ['retro'], tier: 'internal', loader: () => import('./commands/retro.js').then(m => m.registerRetroCommands) },
  { names: ['graph'], tier: 'internal', loader: () => import('./commands/graph.js').then(m => m.registerGraphCommands) },
  { names: ['completion'], tier: 'internal', loader: () => import('./commands/completion.js').then(m => m.registerCompletionCommands) },
  { names: ['update'], tier: 'advanced', loader: () => import('./commands/update.js').then(m => m.registerUpdateCommand) },
];

export const INTERNAL_PROTOCOL_COMMANDS = new Map<string, CommandEntry['loader']>([
  ['__complete', () => import('./commands/completion.js').then(m => m.registerCompletionProtocol)],
]);

/** Build the argv expected by Commander when launching a nested command. */
export function buildCommandArgv(command: string, args: string[], subcommand?: string): string[] {
  return subcommand
    ? ['afk', subcommand, ...args.slice(1)]
    : ['afk', command, ...args];
}

/** Load and parse exactly one registered command; unknown commands fail directly. */
export async function dispatchCommand(command: string, args: string[], context: CommandRegistrationContext = {}): Promise<void> {
  if (command === '--help' || command === '-h') {
    const program = new Command();
    program.name('afk').version('0.1.0').exitOverride()
      .option('--advanced', 'Show core and advanced commands')
      .option('--all', 'Show all command tiers');
    program.parseOptions(args);
    const { all, advanced } = program.opts<{ all?: boolean; advanced?: boolean }>();
    const entries = COMMANDS.filter(({ tier }) => all || tier === 'core' || (advanced && tier === 'advanced'));
    const registrations = await Promise.all(entries.map(entry => entry.loader()));
    for (const register of registrations) register(program);
    await program.parseAsync(['node', 'afk', command, ...args]);
    return;
  }

  const loader = INTERNAL_PROTOCOL_COMMANDS.get(command)
    ?? COMMANDS.find(candidate => candidate.names.includes(command))?.loader;
  if (!loader) {
    throw new Error(`Unknown command '${command}'. Run 'afk --help' to see available commands.`);
  }

  const register = await loader();
  const program = new Command();
  program.name('afk').version('0.1.0').exitOverride();
  register(program, { ...context, argv: ['node', 'afk', command, ...args] });

  const matched = program.commands.find(candidate => candidate.name() === command || candidate.aliases().includes(command));
  if (!matched) {
    await program.parseAsync(['afk', command, ...args]);
    return;
  }

  const subcommand = matched.commands.find(candidate => candidate.name() === args[0]);
  const target = subcommand ?? matched;
  await target.parseAsync(buildCommandArgv(command, args, subcommand?.name()));
}
