import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderBundle } from '../infrastructure/provider/providers.js';
import { WorkflowRunner, type RunnerDependencies } from './workflow-engine.js';
import type { RunObserver } from '../observability/run-observer.js';
import type { AgentRuntimeSelection } from '../domain/agents/types.js';
import { DEFAULT_CODEX_CONFIG, resolveCodexRuntime, type CodexConfig } from '../domain/agents/codex-runtime.js';
import { AgentProviderRegistry, type AgentProvider } from '../domain/agents/index.js';
import type { Step, StepResult } from '../domain/templates/types.js';
import type { ObservationContext } from '@afk/core';
import * as learningRuntime from './learning/runtime.js';

afterEach(() => { vi.restoreAllMocks(); });

/**
 * A step may run a different provider than the request did.
 *
 * When it does, the step must not inherit the request-level provider's
 * runtime: the runtime carries provider-specific settings (for Codex:
 * provider, profile and transport), so the wrong runtime silently points the
 * agent at the wrong endpoint instead of failing.
 */
const codexConfig = (overrides: Partial<CodexConfig> = {}): CodexConfig => ({
  ...DEFAULT_CODEX_CONFIG,
  appServer: { ...DEFAULT_CODEX_CONFIG.appServer },
  ...overrides,
});

function runnerWith(input: {
  agentProvider: 'claude-code' | 'codex';
  agentRuntime?: AgentRuntimeSelection;
  agentRuntimeRequest?: RunnerDependencies['agentRuntimeRequest'];
  codex?: CodexConfig;
  agentProviderRegistry?: AgentProviderRegistry;
}) {
  const prepareRuntime = vi.fn(async (runtime: AgentRuntimeSelection) => runtime);
  const workflow = new WorkflowRunner(
    { backlog: { claim: vi.fn(async () => null) } } as unknown as ProviderBundle,
    {
      observer: { record: vi.fn(async () => undefined) } as unknown as RunObserver,
      agentProvider: { name: input.agentProvider, capabilities: new Set(), createExecution: vi.fn() } as never,
      agentRuntime: input.agentRuntime,
      agentRuntimeRequest: input.agentRuntimeRequest,
      agentProviderRegistry: input.agentProviderRegistry,
      prepareRuntime,
      config: { agents: { codex: input.codex ?? codexConfig({ provider: 'afk-zyuncs', profile: 'afk' }) } } as never,
    },
  );
  const runtimeFor = (provider: 'claude-code' | 'codex', mode?: 'batch' | 'interactive') =>
    (workflow as unknown as { runtimeForProvider: (p: string, mode?: 'batch' | 'interactive') => Promise<AgentRuntimeSelection | undefined> })
      .runtimeForProvider(provider, mode);
  return { workflow, runtimeFor, prepareRuntime };
}

describe('WorkflowRunner runtime binding', () => {
  it.each(['codex', 'plugin-agent'])('binds the runtime of a step resolved from the isolated registry (%s)', async name => {
    const recordSelection = vi.fn(async () => {});
    vi.spyOn(learningRuntime, 'prepareExperienceContext').mockResolvedValue({ path: '.afk/experience-context.md', recordSelection });
    const provider: AgentProvider = { name, capabilities: new Set(), createExecution: vi.fn() };
    const registry = new AgentProviderRegistry();
    registry.register(provider);
    const { workflow, prepareRuntime } = runnerWith({ agentProvider: 'claude-code', agentProviderRegistry: registry });
    const internals = workflow as unknown as {
      observationContext: ObservationContext;
      runStep(step: Step, context: { iid: number; session: string; primaryWtPath: string; primaryBranch: string; executionMode: 'batch' }): Promise<StepResult>;
      runPhase(input: unknown): Promise<{ completed: boolean; output: string }>;
    };
    const runPhase = vi.spyOn(internals, 'runPhase').mockResolvedValue({ completed: true, output: '' });
    internals.observationContext = {
      traceId: 'integration', runId: 'integration-42', workItemId: 'github:acme/repo#42',
      profileId: 'development', attempt: 1, actor: { kind: 'system', id: 'integration-test' },
    };

    await internals.runStep({ id: 'implement', prompt: 'Implement the task', provider: name }, {
      iid: 42, session: 'integration-42', primaryWtPath: process.cwd(), primaryBranch: 'feature', executionMode: 'batch',
    });

    expect(runPhase).toHaveBeenCalledWith(expect.objectContaining({
      agentProvider: provider,
      recordSelection,
      runtime: name === 'codex' ? expect.objectContaining({ kind: 'codex', provider: 'afk-zyuncs', profile: 'afk' }) : undefined,
    }));
    expect(prepareRuntime).toHaveBeenCalledTimes(name === 'codex' ? 1 : 0);
    expect(recordSelection).not.toHaveBeenCalled();
  });

  it.each(['batch', 'interactive'] as const)('isolates the %s step sandbox override from the main sandbox', async executionMode => {
    vi.spyOn(learningRuntime, 'prepareExperienceContext').mockResolvedValue({ path: 'context.md', recordSelection: vi.fn() });
    const { workflow } = runnerWith({ agentProvider: 'claude-code' });
    const subject = workflow as any;
    const sandbox = { id: 'custom', close: vi.fn() };
    const create = vi.fn(async () => sandbox);
    subject.recordObservation = vi.fn();
    subject.sandbox = { id: 'main' };
    subject.sandboxProvider = { name: 'local', create: vi.fn() };
    subject.sandboxProviderByName = vi.fn(() => ({ name: 'custom', create }));
    subject.runPhase = vi.fn(async () => ({ completed: true }));
    subject.resourceScope = { registerSandbox: vi.fn() };
    const ctx = { iid: 42, session: 'demo', primaryWtPath: process.cwd(), primaryBranch: 'feature', executionMode };
    await subject.runStep({ id: 'implement', prompt: 'Work', runtime: { sandbox: 'sandbox.custom' } }, ctx);
    expect(subject.sandboxProviderByName).toHaveBeenCalledWith('custom');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ executionMode }));
    expect(subject.runPhase).toHaveBeenCalledWith(expect.objectContaining({ sandbox, sandboxProviderName: 'custom' }));
    expect(subject.resourceScope.registerSandbox).toHaveBeenCalledWith(sandbox);
    expect(subject.sandboxProvider.name).toBe('local');
    expect(subject.sandbox.id).toBe('main');
  });

  it('gives a Codex step the Codex runtime when the request level had none', async () => {
    // The production shape: the request ran Claude Code, so it carried no
    // Codex runtime, and the Codex step lost its profile entirely.
    const { runtimeFor, prepareRuntime } = runnerWith({
      agentProvider: 'claude-code',
      agentRuntime: { kind: 'default' },
    });

    const runtime = await runtimeFor('codex');

    expect(runtime).toMatchObject({ kind: 'codex', provider: 'afk-zyuncs', profile: 'afk', transport: 'exec' });
    expect(prepareRuntime).toHaveBeenCalledTimes(1);
  });

  it('reuses the request-level Codex runtime instead of probing twice', async () => {
    const requestRuntime: AgentRuntimeSelection = {
      kind: 'codex',
      transport: 'exec',
      auth: 'unknown',
      provider: 'afk-zyuncs',
      profile: 'afk',
      startupTimeoutMs: 30_000,
    };
    const { runtimeFor, prepareRuntime } = runnerWith({
      agentProvider: 'codex',
      agentRuntime: requestRuntime,
    });

    const runtime = await runtimeFor('codex');

    expect(runtime).toBe(requestRuntime);
    expect(prepareRuntime).not.toHaveBeenCalled();
  });

  it.each(['auto', 'exec'] as const)('selects a local transport for each step with a %s request', async transport => {
    const overrides = { transport, provider: 'request-provider' };
    const requestRuntime: AgentRuntimeSelection = {
      kind: 'codex', transport: 'exec', auth: 'unknown', provider: overrides.provider, startupTimeoutMs: 30_000,
    };
    const { runtimeFor, prepareRuntime } = runnerWith({
      agentProvider: 'codex', agentRuntime: requestRuntime, codex: codexConfig(),
      agentRuntimeRequest: { mode: 'interactive', overrides },
    });
    const batch = await runtimeFor('codex', 'batch');
    expect(batch).toMatchObject({ transport: transport === 'auto' ? 'app-server' : 'exec', provider: overrides.provider });
    expect(await runtimeFor('codex', 'interactive')).toBe(requestRuntime);
    expect(await runtimeFor('codex', 'batch')).toBe(batch);
    expect(prepareRuntime).toHaveBeenCalledTimes(1);
  });

  it('does not reuse local Codex live handoff for a container step', async () => {
    const codex = codexConfig();
    const { workflow } = runnerWith({
      agentProvider: 'codex', codex, agentRuntimeRequest: { mode: 'batch' },
      agentRuntime: resolveCodexRuntime({ config: codex, cli: {}, preferLiveHandoff: true }),
    });
    const subject = workflow as any;
    expect(await subject.runtimeForProvider('codex', 'batch', 'local')).toMatchObject({ transport: 'app-server' });
    expect(await subject.runtimeForProvider('codex', 'batch', 'docker')).toMatchObject({ transport: 'exec' });
  });

  it('never hands a Codex runtime to a non-Codex provider', async () => {
    const { runtimeFor } = runnerWith({
      agentProvider: 'codex',
      agentRuntime: {
        kind: 'codex',
        transport: 'exec',
        auth: 'unknown',
        provider: 'afk-zyuncs',
        profile: 'afk',
        startupTimeoutMs: 30_000,
      },
    });

    expect(await runtimeFor('claude-code')).toBeUndefined();
  });

  it('probes a provider at most once per run', async () => {
    const { runtimeFor, prepareRuntime } = runnerWith({
      agentProvider: 'claude-code',
      agentRuntime: { kind: 'default' },
    });

    await runtimeFor('codex');
    await runtimeFor('codex');

    expect(prepareRuntime).toHaveBeenCalledTimes(1);
  });
});
