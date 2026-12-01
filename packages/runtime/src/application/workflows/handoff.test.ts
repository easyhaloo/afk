import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HandoffCoordinator } from './handoff.js';
import type { AgentExecution } from '../../domain/agents/types.js';

describe('HandoffCoordinator', () => {
  it.each(['batch', 'timeout'])('saves the %s checkpoint and stops the old execution', async mode => {
    const wtPath = await mkdtemp(join(tmpdir(), 'afk-handoff-'));
    try {
      const kill = vi.fn();
      const captureOutput = vi.fn(async () => 'pane checkpoint');
      const execution = { kill, captureOutput, metadata: { provider: 'claude-code' } } as unknown as AgentExecution;
      const path = await new HandoffCoordinator().handoff({
        backlogId: 'github:org/repo#42', wtPath, gen: 1, execution,
        result: {
          version: 1, runId: 'old', status: 'context_high', provider: mode === 'batch' ? 'batch' : 'local', commits: [],
          ...(mode === 'batch' ? { handoffSummary: 'finished AC 1' } : {}),
        },
      });
      expect(kill).toHaveBeenCalledOnce();
      expect(await readFile(path, 'utf8')).toContain(mode === 'timeout' ? 'pane checkpoint' : 'finished AC 1');
    } finally {
      await rm(wtPath, { recursive: true, force: true });
    }
  });
});
