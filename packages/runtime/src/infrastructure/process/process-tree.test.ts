import { describe, expect, it } from 'vitest';
import {
  collectDescendantPids,
  expandOwnedPids,
  parsePsProcessTable,
} from './process-tree.js';

describe('process-tree', () => {
  const samplePs = [
    '  100     1 Mon Jan  1 10:00:00 2026 S node server.js',
    '  101   100 Mon Jan  1 10:00:01 2026 S bash AFK_EXECUTION_OWNER=abc-123',
    '  102   101 Mon Jan  1 10:00:02 2026 S sleep 60',
    '  103   101 Mon Jan  1 10:00:03 2026 Z defunct',
    '  200     1 Mon Jan  1 10:00:04 2026 S worker AFK_EXECUTION_OWNER=abc-123',
    '  201   200 Mon Jan  1 10:00:05 2026 S child',
  ].join('\n');

  it('parses live processes, skips zombies, and matches exact owner tokens', () => {
    const table = parsePsProcessTable(samplePs, { ownerToken: 'AFK_EXECUTION_OWNER=abc-123' });
    expect(table.starts.has(100)).toBe(true);
    expect(table.starts.has(103)).toBe(false);
    expect(table.starts.get(101)).toBe('Mon Jan  1 10:00:01 2026');
    expect([...table.tagged].sort((a, b) => a - b)).toEqual([101, 200]);
    expect(table.children.get(101)).toEqual([102]);
  });

  it('does not match owner token substrings', () => {
    const table = parsePsProcessTable(samplePs, { ownerToken: 'AFK_EXECUTION_OWNER=abc' });
    expect(table.tagged.size).toBe(0);
  });

  it('collects descendants from seed PIDs', () => {
    const table = parsePsProcessTable(samplePs);
    expect(collectDescendantPids(table, [100])).toEqual([101, 102]);
    expect(collectDescendantPids(table, [200])).toEqual([201]);
  });

  it('expands owned PID set transitively', () => {
    const table = parsePsProcessTable(samplePs);
    const owned = expandOwnedPids(table, new Set([100, 200]));
    expect([...owned].sort((a, b) => a - b)).toEqual([100, 101, 102, 200, 201]);
  });
});
