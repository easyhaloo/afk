import { workspaceDataDirectory } from '../../infrastructure/workspace.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { BudgetManager } from './budget.js';
import { BudgetStore, BudgetStoreCorruptionError } from './budget-store.js';
import { WorkflowRunner } from '../workflow-engine.js';
import type { AgentProvider } from '../../domain/agents/types.js';
import type { ProviderBundle } from '../../infrastructure/provider/providers.js';
import type { RunObserver } from '../../observability/run-observer.js';
import { handoffDocPath } from './handoff.js';

describe('BudgetStore', () => {
  it('persists a work item budget and deduplicates sessions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'afk-budget-'));
    try {
      const manager = new BudgetManager(3);
      expect(manager.recordSession('session-1', 100)).toBe(true);
      expect(manager.recordSession('session-1', 100)).toBe(false);
      manager.recordHandoff();
      const store = new BudgetStore(root, 'gitlab:org/repo#42');
      await store.save(manager.snapshot());

      const restored = await store.load();
      expect(restored).toMatchObject({ used: 1, tokens: 100, sessions: { 'session-1': 100 } });
      const nextRun = BudgetManager.fromSnapshot(restored!, 3);
      expect(nextRun.recordSession('session-1', 100)).toBe(false);
      expect(nextRun.recordSession('session-1', 150)).toBe(true);
      expect(nextRun.tokens).toBe(150);
      expect(await new BudgetStore(root, 'gitlab:other/repo#42').load()).toBeUndefined();
      expect(await readFile(join(workspaceDataDirectory(root), 'budgets', `${encodeURIComponent('gitlab:org/repo#42')}.json`), 'utf8')).toContain('session-1');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fails closed for corrupt snapshots', async () => {
    const root = await mkdtemp(join(tmpdir(), 'afk-budget-corrupt-'));
    try {
      const store = new BudgetStore(root, 'work-item-42');
      const path = join(workspaceDataDirectory(root), 'budgets', `${encodeURIComponent('work-item-42')}.json`);
      await store.save({ used: 0, tokens: 0, sessions: {} });
      await writeFile(path, '{broken', 'utf8');
      await expect(store.load()).rejects.toBeInstanceOf(BudgetStoreCorruptionError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('WorkflowRunner budget guard', () => {
  it('rejects a corrupt ledger before preparing work or starting an agent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'afk-budget-run-'));
    try {
      const store = new BudgetStore(root, 'github:org/repo#42');
      await store.save({ used: 1, tokens: 100, sessions: { 'session-1': 100 } });
      await writeFile(join(workspaceDataDirectory(root), 'budgets', `${encodeURIComponent('github:org/repo#42')}.json`), '{}');
      const createBranch = vi.fn();
      const createExecution = vi.fn();
      const transition = vi.fn(async () => {});
      const runner = new WorkflowRunner({ backlog: { transition, setExecutionMode: vi.fn() }, branches: { createBranch } } as unknown as ProviderBundle, {
        observer: { record: vi.fn() } as unknown as RunObserver,
        agentProvider: { name: 'claude-code', capabilities: new Set(), createExecution } as unknown as AgentProvider,
      }) as any;
      runner.activeBacklog = { id: '42', providerRef: 'github:org/repo#42' };
      const result = runner.runBody({ workspaceRoot: root, maxHandoffs: 1 });
      await expect(result).rejects.toBeInstanceOf(BudgetStoreCorruptionError);
      expect(createBranch).not.toHaveBeenCalled();
      expect(createExecution).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([1, 0])('saves progress with a handoff limit of %i even with high historical usage', async maxHandoffs => {
    const root = await mkdtemp(join(tmpdir(), 'afk-budget-handoff-'));
    try {
      const budget = BudgetManager.fromSnapshot({ used: 0, tokens: 12_000_000, sessions: { history: 12_000_000 } }, maxHandoffs);
      const completion = { type: 'goal_complete', kind: 'ac', result: 'PASS', summary: 'verified' };
      const execution = (status: 'context_high' | 'completed', tokens: number) => ({
        id: `execution-${tokens}`, metadata: { provider: 'claude-code' },
        waitForResult: vi.fn(async () => ({ version: 1, provider: 'batch', status, sessionId: `native-${tokens}`,
          usage: { inputTokens: tokens, outputTokens: 0, totalTokens: tokens }, commits: [], structuredOutput: completion,
          handoffSummary: 'saved progress' })),
        captureOutput: vi.fn(async () => ''),
        kill: vi.fn(async () => {}),
      });
      const initial = execution('context_high', 10);
      const next = execution('completed', 20);
      const persisted: Array<ReturnType<BudgetManager['snapshot']>> = [];
      const checkpoint = join(workspaceDataDirectory(root), 'handoff', `handoff-42-${maxHandoffs === 0 ? 'terminal' : 1}.md`);
      const createExecution = vi.fn().mockResolvedValueOnce(initial).mockImplementationOnce(async options => {
        expect(initial.kill).toHaveBeenCalledOnce();
        expect(await readFile(checkpoint, 'utf8')).toContain('saved progress');
        expect(options).toMatchObject({ worktreePath: root, signalType: 'goal_complete', generation: 2 });
        expect(options.prompt).toContain(checkpoint);
        expect(options.prompt).toContain('verify');
        expect(persisted.at(-1)?.used).toBe(1);
        return next;
      });
      const setExecutionMode = vi.fn();
      const runner = new WorkflowRunner({ backlog: { transition: vi.fn(), setExecutionMode } } as unknown as ProviderBundle, {
        observer: { record: vi.fn() } as unknown as RunObserver,
        agentProvider: { name: 'claude-code', capabilities: new Set(['resume']), createExecution } as unknown as AgentProvider,
      }) as any;
      runner.activeBacklog = { id: '42' };
      runner.heartbeatRuntime = vi.fn();
      runner.writeRuntimeDiagnostics = vi.fn();
      const result = await runner.runPhase({
        iid: 42, session: 'session-42', wtPath: root, hardTimeoutMs: 1000, completionTimeoutMs: 1000,
        contextHighTokens: 10, budget, persistBudget: async () => { persisted.push(budget.snapshot()); },
        prompt: 'verify', signalType: 'goal_complete', executionMode: 'batch', completionKind: 'ac', sandbox: {},
      });
      expect(await readFile(checkpoint, 'utf8')).toContain('saved progress');
      expect(initial.kill).toHaveBeenCalledOnce();
      expect(initial.waitForResult).toHaveBeenCalledWith(expect.objectContaining({ contextHighTokens: 10 }));
      if (maxHandoffs === 0) {
        expect(result).toEqual({ completed: false });
        expect(createExecution).toHaveBeenCalledOnce();
        expect(setExecutionMode).toHaveBeenCalledWith('42', 'hitl');
        expect(budget.snapshot()).toEqual({ used: 0, tokens: 12_000_010, sessions: { history: 12_000_000, 'native-10': 10 } });
      } else {
        expect(result).toEqual({ completed: true, output: completion });
        expect(createExecution).toHaveBeenCalledTimes(2);
        expect(next.waitForResult).toHaveBeenCalledWith(expect.objectContaining({ contextHighTokens: 10 }));
        expect(budget.snapshot()).toEqual({ used: 1, tokens: 12_000_030, sessions: { history: 12_000_000, 'native-10': 10, 'native-20': 20 } });
      }
      expect(persisted.at(-1)).toEqual(budget.snapshot());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
