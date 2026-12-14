import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { COMMANDS } from './command-registry.js';

describe('CLI v2 clean-slate registry', () => {
  it('registers only the 7 v2 public commands without duplicates or aliases', () => {
    const names = COMMANDS.flatMap(entry => entry.names);
    expect(names).toEqual(['prd', 'run', 'backlog', 'observe', 'learn', 'system', 'dev']);
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(['prd', 'run', 'backlog', 'observe', 'learn', 'system', 'dev'])('loads the public %s command advertised by the registry', async name => {
    const entry = COMMANDS.find(candidate => candidate.names.includes(name));
    expect(entry).toBeDefined();

    const program = new Command().name('afk').exitOverride();
    const register = await entry!.loader();
    register(program);

    expect(program.commands.map(command => command.name())).toContain(name);
  });

  it('exposes the canonical backlog and unified run command contracts', async () => {
    const program = new Command().name('afk').enablePositionalOptions().exitOverride();
    const backlogEntry = COMMANDS.find(entry => entry.names.includes('backlog'))!;
    const runEntry = COMMANDS.find(entry => entry.names.includes('run'))!;
    (await backlogEntry.loader())(program);
    (await runEntry.loader())(program);

    const backlog = program.commands.find(command => command.name() === 'backlog');
    const run = program.commands.find(command => command.name() === 'run');
    const backlogNames = backlog?.commands.map(command => command.name()) ?? [];
    expect(backlogNames.sort()).toEqual([
      'children', 'create', 'list', 'retry', 'set', 'show', 'sync', 'triage',
    ]);
    expect(new Set(backlogNames).size).toBe(backlogNames.length);
    expect(backlog?.commands.filter(command => command.name() === 'create')).toHaveLength(1);

    expect(run?.options.map(option => option.long)).toEqual(expect.arrayContaining([
      '--backlog-id', '--work-item-id', '--template', '--project', '--platform', '--json',
    ]));
    expect(run?.options.some(option => option.long === '--iid')).toBe(false);
    expect(run?.commands.map(command => command.name()).sort()).toEqual([
      'item', 'loop', 'qa', 'reconcile', 'schedule',
    ]);
  });
});
