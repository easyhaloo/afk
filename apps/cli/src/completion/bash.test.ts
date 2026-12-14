import { describe, it, expect } from 'vitest';
import { buildCompletionTree } from './tree.js';
import { extractSpec } from './spec.js';
import { emitBash } from './shells.js';

const script = emitBash(extractSpec(buildCompletionTree()));

describe('emitBash', () => {
  it('registers a complete -F _afk afk binding', () => {
    expect(script).toContain('complete -F _afk afk');
  });

  it('inlines the 7 v2 top-level commands in _afk_sub_TOP and nested groups in sub-arrays', () => {
    const m = script.match(/_afk_sub_TOP="([^"]*)"/);
    expect(m).toBeDefined();
    const words = m![1].split(/\s+/);
    expect(words.sort()).toEqual(['backlog', 'dev', 'learn', 'observe', 'prd', 'run', 'system']);
    expect(words).not.toContain('board');

    expect(script).toMatch(/_afk_sub_run="[^"]*\bqa\b[^"]*"/);
    expect(script).toMatch(/_afk_sub_dev="[^"]*\bsignal\b[^"]*"/);
  });

  it('inlines option flags', () => {
    expect(script).toContain('--backlog-id');
    expect(script).toContain('--work-item-id');
  });

  it('pre-wires the __complete dynamic hook', () => {
    expect(script).toContain('afk __complete');
  });
});
