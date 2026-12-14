import { describe, it, expect } from 'vitest';
import { buildCompletionTree } from './tree.js';
import { extractSpec } from './spec.js';
import { emitFish } from './shells.js';

const script = emitFish(extractSpec(buildCompletionTree()));

describe('emitFish', () => {
  it('uses complete -c afk declarations', () => {
    expect(script).toContain('complete -c afk');
  });

  it('inlines the 7 v2 top-level commands gated on __fish_use_subcommand', () => {
    for (const cmd of ['prd', 'run', 'backlog', 'observe', 'learn', 'system', 'dev']) {
      expect(script).toMatch(new RegExp(`complete -c afk -n '__fish_use_subcommand' -a '${cmd}'`));
    }
    expect(script).not.toMatch(/-n '__fish_use_subcommand' -a 'signal'/);
  });

  it('excludes board from top-level candidates', () => {
    expect(script).not.toMatch(/-n '__fish_use_subcommand' -a 'board'/);
  });

  it('gates subcommands on __fish_seen_subcommand_from', () => {
    expect(script).toMatch(/__fish_seen_subcommand_from backlog/);
    expect(script).toMatch(/__fish_seen_subcommand_from dev' -a 'signal'/);
    expect(script).toMatch(/__fish_seen_subcommand_from run' -a 'qa'/);
  });

  it('inlines option flags as -l long', () => {
    expect(script).toContain('-l backlog-id');
    expect(script).toContain('-l work-item-id');
  });

  it('pre-wires the __complete dynamic hook', () => {
    expect(script).toContain('afk __complete');
  });
});
