import { Command } from 'commander';
import type { CommandRegistrationContext } from '../command-registry.js';
import { registerDebugCommands } from './debug.js';
import { registerGraphCommands } from './graph.js';
import { registerIsolateCommands } from './isolate.js';
import { registerSignalCommands } from './signal.js';
import { registerTmuxCommands } from './tmux.js';

/** Register the `afk dev` internal developer/runtime command group (`signal`, `tmux`, `isolate`, `debug`, `graph`). */
export function registerDevCommands(program: Command, composition: CommandRegistrationContext = {}): void {
  const dev = program
    .command('dev')
    .description('Internal developer and runtime helpers (signal, tmux, isolate, debug, graph)');

  registerSignalCommands(dev);
  registerTmuxCommands(dev);
  registerIsolateCommands(dev);
  registerDebugCommands(dev);
  registerGraphCommands(dev, composition);
}
