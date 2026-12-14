import { describe, it, expect } from 'vitest';
import { buildCompletionTree } from './tree.js';
import { extractSpec } from './spec.js';
import { emitZsh } from './shells.js';

const script = emitZsh(extractSpec(buildCompletionTree()));

describe('emitZsh', () => {
  it('produces a #compdef afk script wired with compdef', () => {
    expect(script).toContain('#compdef afk');
    expect(script).toContain('compdef _afk afk');
  });

  it('inlines the 7 v2 top-level command names and nested subcommands with descriptions', () => {
    const topMatch = script.match(/^_afk_top=\((.+)\)$/m);
    expect(topMatch).toBeDefined();
    const topLine = topMatch![1];
    for (const cmd of ['prd', 'run', 'backlog', 'observe', 'learn', 'system', 'dev']) {
      expect(topLine).toContain(`'${cmd}:`);
    }
    expect(topLine).not.toContain("'signal:");
    expect(topLine).not.toContain("'loop:");
    expect(script).toContain("_afk_sub_dev=(");
    expect(script).toContain("'signal:");
    expect(script).toContain("_afk_sub_run=(");
    expect(script).toContain("'loop:");
  });

  it('does not suggest the excluded board command', () => {
    expect(script).not.toMatch(/'board:/);
  });

  it('inlines option flags', () => {
    expect(script).toContain('--backlog-id');
    expect(script).toContain('--work-item-id');
  });

  it('pre-wires the __complete dynamic hook', () => {
    expect(script).toContain('afk __complete');
  });
});
