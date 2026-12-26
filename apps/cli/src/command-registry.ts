import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import type { PluginRuntime } from '@afk/runtime/plugin-sdk';

const packageMetadata = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
export const CLI_VERSION = packageMetadata.version;

export interface CommandRegistrationContext {
  argv?: readonly string[];
  pluginRuntime?: PluginRuntime;
}

export type RegisterFn = (p: Command, context?: CommandRegistrationContext) => void;

export interface CommandEntry {
  /** Public command names handled by this loader. */
  names: string[];
  tier: 'core' | 'advanced' | 'internal';
  /** Dynamically imports the module that registers this command. */
  loader: () => Promise<RegisterFn>;
}

/**
 * Single source of truth for CLI v2 top-level commands and lazy registration.
 * The dispatcher lives here so the registry and the only supported dispatch
 * path cannot drift apart.
 */
export const COMMANDS: CommandEntry[] = [
  { names: ['prd'], tier: 'core', loader: () => import('./commands/prd.js').then(m => m.registerPrdCommands) },
  { names: ['run'], tier: 'core', loader: () => import('./commands/run.js').then(m => m.registerRunCommands) },
  { names: ['backlog'], tier: 'core', loader: () => import('./commands/backlog.js').then(m => m.registerBacklogCommands) },
  { names: ['observe'], tier: 'core', loader: () => import('./commands/observe.js').then(m => m.registerObserveCommands) },
  { names: ['learn'], tier: 'advanced', loader: () => import('./commands/learn.js').then(m => m.registerLearnCommands) },
  { names: ['system'], tier: 'advanced', loader: () => import('./commands/system.js').then(m => m.registerSystemCommands) },
  { names: ['dev'], tier: 'internal', loader: () => import('./commands/dev.js').then(m => m.registerDevCommands) },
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
    program.name('afk').version(CLI_VERSION).enablePositionalOptions().exitOverride()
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
  program.name('afk').version(CLI_VERSION).enablePositionalOptions().exitOverride();
  register(program, { ...context, argv: ['node', 'afk', command, ...args] });

  const matched = program.commands.find(candidate => candidate.name() === command || candidate.aliases().includes(command));
  if (!matched) {
    await program.parseAsync(['afk', command, ...args]);
    return;
  }

  let target = matched;
  let remaining = args;
  while (remaining.length > 0) {
    const next = target.commands.find(
      candidate => candidate.name() === remaining[0] || candidate.aliases().includes(remaining[0]),
    );
    if (!next) break;
    target = next;
    remaining = remaining.slice(1);
  }
  await target.parseAsync(buildCommandArgv(target.name(), remaining));
}
