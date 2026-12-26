import { Command } from 'commander';
import {
  createDefaultPluginRuntime,
  startPluginListener,
  type PluginRuntime,
} from '@afk/runtime/plugin-sdk';
import { registerCompletionCommands } from './completion.js';
import { registerDoctorCommands, type DoctorCommandComposition } from './doctor.js';
import { registerHostCommands, type HostCommandComposition } from './host.js';
import { registerKanbanCommands } from './kanban.js';
import { registerPluginCommands, type PluginCommandComposition } from './plugin.js';
import { registerUpdateCommand } from './update.js';

export type SystemCommandComposition = DoctorCommandComposition &
  PluginCommandComposition &
  HostCommandComposition & {
    createListenerRuntime?: typeof createDefaultPluginRuntime;
    startPluginListener?: typeof startPluginListener;
    listenerSignal?: AbortSignal;
  };

/** Register the `afk system` command group (`doctor`, `plugin`, `host`, `kanban`, `update`, `completion`). */
export function registerSystemCommands(program: Command, composition: SystemCommandComposition = {}): void {
  const system = program
    .command('system')
    .description('Run system diagnostics, plugin/host management, board views, updates, and shell completion');

  registerDoctorCommands(system, composition);
  registerPluginCommands(system, composition);
  const listenCommand = system.commands
    .find(command => command.name() === 'plugin')
    ?.commands.find(command => command.name() === 'listen');
  if (listenCommand) {
    listenCommand
      .option(
        '--with-closure-defaults',
        'Attach built-in closure trigger routes and periodic event pruning',
      )
      .action(async (options: {
        tokenEnv: string;
        host: string;
        port: number;
        queue: string;
        withClosureDefaults?: boolean;
      }) => {
        const token = process.env[options.tokenEnv];
        if (!token) throw new Error('The listener token environment variable is not set');
        const stop = new AbortController();
        const abort = () => stop.abort();
        process.once('SIGINT', abort);
        process.once('SIGTERM', abort);
        composition.listenerSignal?.addEventListener('abort', abort, { once: true });
        if (composition.listenerSignal?.aborted) stop.abort();
        let host: PluginRuntime | undefined;
        let listener: Awaited<ReturnType<typeof startPluginListener>> | undefined;
        try {
          const createRuntime = composition.createListenerRuntime ?? createDefaultPluginRuntime;
          const startListener = composition.startPluginListener ?? startPluginListener;
          host = await createRuntime({
            activateTriggers: true,
            queuePath: options.queue,
            warn: message => process.stderr.write(`${message}\n`),
          });
          if ((await host.diagnostics()).some(diagnostic => diagnostic.severity === 'error')) {
            throw new Error('Plugin listener configuration failed validation; run plugin doctor for details');
          }
          listener = await startListener(host, {
            token,
            host: options.host,
            port: options.port,
            queuePath: options.queue,
            ...(options.withClosureDefaults ? { withClosureDefaults: true } : {}),
          });
          const address = listener.address;
          process.stdout.write(`Plugin listener ready at ${typeof address === 'object' && address ? `${address.address}:${address.port}` : address}\n`);
          if (!stop.signal.aborted) {
            await new Promise<void>(resolve => stop.signal.addEventListener('abort', () => resolve(), { once: true }));
          }
        } finally {
          process.off('SIGINT', abort);
          process.off('SIGTERM', abort);
          composition.listenerSignal?.removeEventListener('abort', abort);
          try { await listener?.close(); }
          finally { await host?.dispose(); }
        }
      });
  }
  registerHostCommands(system, composition);
  registerKanbanCommands(system);
  registerUpdateCommand(system);
  registerCompletionCommands(system);
}
