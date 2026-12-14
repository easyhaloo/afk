import { describe, it, expect } from 'vitest';
import { buildCompletionTree } from './tree.js';
import { extractSpec, type CommandSpec } from './spec.js';

describe('extractSpec', () => {
  const spec = extractSpec(buildCompletionTree());

  it('includes the backlog command with its 8 v2 management subcommands', () => {
    const backlog = spec.commands.find(c => c.name === 'backlog');
    expect(backlog).toBeDefined();
    expect(backlog!.subcommands.map(c => c.name).sort()).toEqual([
      'children', 'create', 'list', 'retry', 'set', 'show', 'sync', 'triage',
    ]);
  });

  it('captures unified options and subcommands on run', () => {
    const run = spec.commands.find(c => c.name === 'run')!;
    expect(run.args).toEqual([{ name: 'id', required: false, variadic: false }]);
    expect(run.options.map(o => o.long)).toEqual(expect.arrayContaining([
      '--backlog-id', '--work-item-id', '--template', '--project', '--platform', '--json',
    ]));
    expect(run.subcommands.map(s => s.name).sort()).toEqual([
      'item', 'loop', 'qa', 'reconcile', 'schedule',
    ]);
  });

  it('excludes commander auto-generated help subcommands at every depth', () => {
    const visit = (commands: CommandSpec[]) => {
      for (const c of commands) {
        expect(c.name).not.toBe('help');
        visit(c.subcommands);
      }
    };
    visit(spec.commands);
  });
});
