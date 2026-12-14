import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { buildCommandArgv, COMMANDS, dispatchCommand, INTERNAL_PROTOCOL_COMMANDS } from './command-registry.js';

describe('CLI command registry and dispatcher', () => {
  it('exposes the canonical public command registry without duplicate routes', () => {
    const names = COMMANDS.flatMap(entry => entry.names);
    expect(names).toEqual(expect.arrayContaining([
      'signal',
      'tmux',
      'kanban',
      'debug',
      'isolate',
      'backlog',
      'run',
      'execute',
      'qa',
      'loop',
      'schedule',
      'doctor',
      'observe',
      'log',
      'retro',
      'graph',
      'completion',
      'host',
      'plugin',
      'experience',
      'update',
      'reconcile',
    ]));
    expect(new Set(names).size).toBe(names.length);
    expect(names).not.toContain('__complete');
    expect([...INTERNAL_PROTOCOL_COMMANDS.keys()]).toEqual(['__complete']);
  });

  it.each(['backlog', 'run', 'execute', 'loop', 'schedule', 'doctor', 'qa', 'observe', 'log', 'retro', 'graph', 'completion', 'host', 'plugin', 'experience'])('loads the public %s command advertised by the registry', async name => {
    const entry = COMMANDS.find(candidate => candidate.names.includes(name));
    expect(entry).toBeDefined();

    const program = new Command().name('afk').exitOverride();
    const register = await entry!.loader();
    register(program);

    expect(program.commands.map(command => command.name())).toContain(name);
  });

  it('registers backlog create and nested tag commands exactly once', async () => {
    const backlogEntry = COMMANDS.find(entry => entry.names.includes('backlog'))!;
    const registerBacklog = await backlogEntry.loader();
    const program = new Command().name('afk').exitOverride();
    registerBacklog(program);

    const backlog = program.commands.find(command => command.name() === 'backlog');
    const create = backlog?.commands.filter(command => command.name() === 'create');
    const inventory = backlog?.commands.filter(command => command.name() === 'inventory');
    const adopt = backlog?.commands.filter(command => command.name() === 'adopt');
    const tag = backlog?.commands.find(command => command.name() === 'tag');

    expect(create).toHaveLength(1);
    expect(inventory).toHaveLength(1);
    expect(adopt).toHaveLength(1);
    expect(adopt?.[0]?.options.filter(option => option.mandatory).map(option => option.long)).toEqual([
      '--id', '--project', '--platform',
    ]);
    expect(adopt?.[0]?.options.find(option => option.long === '--platform')?.argChoices).toEqual(['github', 'gitlab', 'geelib']);
    expect(adopt?.[0]?.options.some(option => option.long === '--json')).toBe(true);
    expect(inventory?.[0]?.options.map(option => option.long)).toEqual(expect.arrayContaining([
      '--platform', '--state', '--mode', '--tag', '--project', '--json',
    ]));
    expect(create?.[0]?.options.map(option => option.long)).toEqual(expect.arrayContaining([
      '--description-file', '--parent', '--base-backlog', '--depends-on', '--mode', '--tag', '--project', '--platform', '--json',
    ]));
    const tagNames = tag?.commands.map(command => command.name()) ?? [];
    expect(tagNames).toEqual(expect.arrayContaining(['add', 'remove']));
    expect(new Set(tagNames).size).toBe(tagNames.length);
  });

  it('characterizes the current run command contract', async () => {
    const program = new Command().name('afk').exitOverride();
    const runEntry = COMMANDS.find(entry => entry.names.includes('run'))!;
    (await runEntry.loader())(program);

    const run = program.commands.find(command => command.name() === 'run');
    expect(run?.options.find(option => option.long === '--backlog-id')).toMatchObject({ required: true });
    expect(run?.options.some(option => option.long === '--iid')).toBe(false);
  });

  it('builds argv for top-level and nested command parsing', () => {
    expect(buildCommandArgv('run', ['--backlog-id', '42'])).toEqual([
      'afk', 'run', '--backlog-id', '42',
    ]);
    expect(buildCommandArgv('backlog', ['tag', 'add', '--id', '42'], 'tag')).toEqual([
      'afk', 'tag', 'add', '--id', '42',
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

  it('fails unknown commands without loading the full command set', async () => {
    await expect(dispatchCommand('not-a-command', [])).rejects.toThrow(
      "Unknown command 'not-a-command'. Run 'afk --help' to see available commands.",
    );
  });

  const core = ['backlog', 'run', 'reconcile', 'execute', 'qa'];
  const advanced = ['host', 'plugin', 'experience', 'kanban', 'loop', 'schedule', 'prd', 'env', 'observe', 'log', 'update'];
  const internal = ['signal', 'tmux', 'debug', 'isolate', 'doctor', 'retro', 'graph', 'completion'];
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
    ['doctor', ['--help'], 'Usage: afk doctor'],
    ['backlog', ['--help'], /Query commands:[\s\S]+show[\s\S]+Change commands:[\s\S]+create[\s\S]+Relationship commands:[\s\S]+relation[\s\S]+Rework commands:[\s\S]+retry/],
    ['backlog', ['tag', 'add', '--help'], 'Add a business tag'],
    ['backlog', ['tag', 'remove', '--help'], 'Remove a business tag'],
    ['observe', ['timeline', '--help'], 'Show ordered audit events for a run'],
    ['log', ['--help'], 'Show one observed run and its verified timeline'],
    ['experience', ['verify', '--help'], 'Verify a scoped experience with correction evidence'],
    ['experience', ['worker', 'once', '--help'], 'Process one exact learning request'],
    ['experience', ['worker', 'watch', '--help'], 'Watch the saved learning queue until stopped'],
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
