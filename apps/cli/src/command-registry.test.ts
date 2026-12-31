import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { buildCommandArgv, CLI_VERSION, COMMANDS, dispatchCommand, INTERNAL_PROTOCOL_COMMANDS } from './command-registry.js';

describe('CLI v2 command registry and dispatcher', () => {
  it('derives CLI_VERSION from apps/cli/package.json instead of hardcoding 0.1.0', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(CLI_VERSION).toBe(pkg.version);
    expect(CLI_VERSION).not.toBe('0.1.0');
  });

  it('exposes exactly the 7 canonical top-level commands without aliases or legacy routes', () => {
    const names = COMMANDS.flatMap(entry => entry.names);
    expect(names).toEqual(['prd', 'run', 'backlog', 'observe', 'learn', 'system', 'dev']);
    expect(new Set(names).size).toBe(names.length);
    expect(names).not.toContain('__complete');
    expect([...INTERNAL_PROTOCOL_COMMANDS.keys()]).toEqual(['__complete']);
  });

  it.each(['prd', 'run', 'backlog', 'observe', 'learn', 'system', 'dev'])('loads the public %s command advertised by the registry', async name => {
    const entry = COMMANDS.find(candidate => candidate.names.includes(name));
    expect(entry).toBeDefined();

    const program = new Command().name('afk').exitOverride();
    const register = await entry!.loader();
    register(program);

    expect(program.commands.map(command => command.name())).toContain(name);
  });

  it('registers the expected v2 subtrees under each top-level command', async () => {
    const program = new Command().name('afk').enablePositionalOptions().exitOverride();
    for (const entry of COMMANDS) {
      (await entry.loader())(program);
    }

    const subNames = (name: string) =>
      program.commands.find(command => command.name() === name)?.commands.map(command => command.name()) ?? [];

    expect(subNames('prd').sort()).toEqual([
      'authorize', 'check', 'close', 'converge', 'env', 'init', 'run', 'status', 'verify',
    ]);
    expect(
      program.commands.find(c => c.name() === 'prd')?.commands.find(c => c.name() === 'env')?.commands.map(c => c.name()).sort(),
    ).toEqual(['lease', 'release', 'status']);

    expect(subNames('run').sort()).toEqual(['item', 'loop', 'qa', 'reconcile', 'schedule']);
    expect(
      program.commands.find(c => c.name() === 'run')?.commands.find(c => c.name() === 'loop')?.commands.map(c => c.name()).sort(),
    ).toEqual(['start', 'status', 'stop']);

    expect(subNames('backlog').sort()).toEqual([
      'children', 'create', 'list', 'retry', 'set', 'show', 'sync', 'triage',
    ]);

    expect(subNames('observe').sort()).toEqual([
      'execution', 'executions', 'explain', 'replay', 'runs', 'timeline', 'verify',
    ]);
    expect(subNames('observe')).not.toContain('doctor');
    expect(program.commands.map(c => c.name())).not.toContain('log');

    expect(subNames('learn').sort()).toEqual(['experience', 'retro']);
    expect(subNames('system').sort()).toEqual(['completion', 'doctor', 'host', 'kanban', 'plugin', 'update']);
    expect(subNames('dev').sort()).toEqual(['debug', 'graph', 'isolate', 'signal', 'tmux']);
  });

  it('characterizes the unified run command contract', async () => {
    const program = new Command().name('afk').exitOverride();
    const runEntry = COMMANDS.find(entry => entry.names.includes('run'))!;
    (await runEntry.loader())(program);

    const run = program.commands.find(command => command.name() === 'run');
    expect(run?.options.find(option => option.long === '--backlog-id')).toMatchObject({ mandatory: false, required: true });
    expect(run?.options.find(option => option.long === '--work-item-id')).toMatchObject({ mandatory: false, required: true });
    expect(run?.options.map(option => option.long)).toEqual(expect.arrayContaining([
      '--template', '--project', '--platform', '--json',
    ]));
    expect(run?.options.some(option => option.long === '--iid')).toBe(false);
  });

  it('builds argv for top-level and nested command parsing', () => {
    expect(buildCommandArgv('run', ['--backlog-id', '42'])).toEqual([
      'afk', 'run', '--backlog-id', '42',
    ]);
    expect(buildCommandArgv('backlog', ['show', '42'], 'show')).toEqual([
      'afk', 'show', '42',
    ]);
  });

  it('awaits asynchronous command actions before returning', async () => {
    const name = '__async_dispatch_test__';
    const entry = {
      names: [name],
      tier: 'internal' as const,
      loader: async () => (program: Command) => {
        program.command(name).action(async () => {
          await Promise.resolve();
          process.stdout.write('action-complete');
        });
      },
    };
    COMMANDS.push(entry);
    const captured: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    }) as typeof process.stdout.write;
    try {
      await dispatchCommand(name, []);
    } finally {
      COMMANDS.splice(COMMANDS.indexOf(entry), 1);
      process.stdout.write = originalWrite;
    }
    expect(captured.join('')).toContain('action-complete');
  });

  it.each(['not-a-command', 'log', 'execute', 'reconcile', 'qa', 'loop', 'schedule', 'doctor', 'env', 'plugin', 'host', 'retro', 'experience', 'signal', 'graph'])(
    'fails unknown or removed top-level command %s without compatibility aliases',
    async removed => {
      await expect(dispatchCommand(removed, [])).rejects.toThrow(
        `Unknown command '${removed}'. Run 'afk --help' to see available commands.`,
      );
    },
  );

  const core = ['prd', 'run', 'backlog', 'observe'];
  const advanced = ['learn', 'system'];
  const internal = ['dev'];
  it.each([
    { flag: '--help', args: [], expected: core },
    { flag: '-h', args: ['--advanced'], expected: [...core, ...advanced] },
    { flag: '--help', args: ['--all'], expected: [...core, ...advanced, ...internal] },
    { flag: '-h', args: ['--advanced', '--all'], expected: [...core, ...advanced, ...internal] },
    { flag: '--help', args: ['--', '--all'], expected: core },
  ])('lists the exact command tiers for $flag $args', async ({ flag, args, expected }) => {
    let help = '';
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      help += chunk;
      return true;
    });
    try {
      await expect(dispatchCommand(flag, args)).rejects.toMatchObject({ code: 'commander.helpDisplayed' });
    } finally {
      write.mockRestore();
    }
    expect(help).toContain('Usage: afk');
    expect(help).not.toContain('__complete');
    const commands = help.split('Commands:\n')[1]?.matchAll(/^  (\w+)\b/gm) ?? [];
    expect(Array.from(commands, ([, name]) => name).filter(name => name !== 'help').sort()).toEqual([...expected].sort());
  });

  it('dispatches the hidden shell completion protocol without output', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      await expect(dispatchCommand('__complete', ['backlog', 'show'])).resolves.toBeUndefined();
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  it.each([
    ['prd', ['env', 'status', '--help'], 'Inspect the current lease status'],
    ['run', ['qa', '--help'], 'Verify one backlog item'],
    ['run', ['loop', 'start', '--help'], 'Start the loop'],
    ['run', ['schedule', '--help'], 'Schedule a PRD tree'],
    ['run', ['item', '--help'], 'Implement, independently verify, and publish one managed work item'],
    ['run', ['reconcile', '--help'], 'Verify a human-merged root PR'],
    ['backlog', ['--help'], /Query commands:[\s\S]+show[\s\S]+Change commands:[\s\S]+create[\s\S]+Workflow & sync commands:[\s\S]+retry/],
    ['observe', ['timeline', '--help'], 'Show ordered audit events for a run'],
    ['learn', ['retro', 'run', '--help'], 'Read a completed run and generate a retro report'],
    ['learn', ['experience', 'verify', '--help'], 'Verify a scoped experience with correction evidence'],
    ['learn', ['experience', 'worker', 'once', '--help'], 'Process one exact learning request'],
    ['learn', ['experience', 'worker', 'watch', '--help'], 'Watch the saved learning queue until stopped'],
    ['system', ['doctor', '--help'], 'Usage: afk system doctor'],
    ['system', ['plugin', 'list', '--help'], 'List static plugin metadata'],
    ['system', ['completion', '--help'], 'Print a shell completion script'],
    ['dev', ['signal', 'read', '--help'], 'Read and display current signal'],
    ['dev', ['graph', 'workflow', '--help'], 'Generate a deterministic workflow graph'],
  ] as const)('runs the nested parser for %s %j', async (command, args, expectedHelp) => {
    const captured: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    }) as typeof process.stdout.write;

    try {
      await expect(dispatchCommand(command, [...args])).rejects.toMatchObject({ code: 'commander.helpDisplayed' });
    } finally {
      process.stdout.write = originalWrite;
    }
    expect(captured.join('')).toMatch(expectedHelp);
  });
});
