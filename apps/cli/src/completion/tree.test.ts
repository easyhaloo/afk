import { describe, it, expect } from 'vitest';
import type { Command } from 'commander';
import { buildCompletionTree } from './tree.js';

describe('buildCompletionTree', () => {
  it('registers only the 7 v2 completable top-level commands (board and legacy commands excluded)', () => {
    const program: Command = buildCompletionTree();
    const names = program.commands.map(c => c.name()).sort();
    expect(names).toEqual([
      'backlog', 'dev', 'learn', 'observe', 'prd', 'run', 'system',
    ]);
  });

  it('mounts nested v2 subcommands under prd, run, observe, learn, system, and dev', () => {
    const program = buildCompletionTree();
    const subNames = (name: string) =>
      program.commands.find(c => c.name() === name)?.commands.map(c => c.name()).sort();

    expect(subNames('prd')).toEqual(['authorize', 'check', 'close', 'converge', 'env', 'init', 'run', 'status', 'verify']);
    expect(subNames('run')).toEqual(['item', 'loop', 'qa', 'reconcile', 'schedule']);
    expect(subNames('observe')).toEqual(['execution', 'executions', 'explain', 'replay', 'runs', 'timeline', 'verify']);
    expect(subNames('learn')).toEqual(['experience', 'retro']);
    expect(subNames('system')).toEqual(['completion', 'doctor', 'host', 'kanban', 'plugin', 'update']);
    expect(subNames('dev')).toEqual(['debug', 'graph', 'isolate', 'signal', 'tmux']);
  });

  it('completes observe execution/timeline with the shared runId argument and options', () => {
    const observe = buildCompletionTree().commands.find(candidate => candidate.name() === 'observe');
    const timeline = observe?.commands.find(candidate => candidate.name() === 'timeline');
    expect(timeline?.registeredArguments.map(argument => argument.name())).toEqual(['runId']);
    expect(timeline?.options.map(option => option.long)).toEqual(expect.arrayContaining(['--root', '--watch', '--tail', '--json']));
  });
});
