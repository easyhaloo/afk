import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { registerBacklogCommands } from './backlog.js';
import { registerQACommands } from './qa.js';
import { createManagementProviders } from '@afk/runtime/infrastructure/provider/tracker-provider-factory';
import { assembleProviders } from '@afk/runtime/infrastructure/provider/assembly';
import { QARunner } from '@afk/runtime/application/runners/qa-runner';
import { executionWorkspacePath } from '@afk/runtime/infrastructure/workspace';
import { join } from 'node:path';

const plugins = vi.hoisted(() => {
  const agent = { name: 'claude-code' };
  const sandbox = {};
  const registry = { require: vi.fn(() => agent) };
  return { agent, sandbox, registry, getAgentProviderRegistry: () => registry,
    getSandboxProviderRegistry: () => ({ create: () => sandbox }), dispose: vi.fn() };
});
vi.mock('@afk/runtime/plugin-sdk', () => ({ createDefaultPluginRuntime: async () => plugins }));

vi.mock('@afk/runtime/infrastructure/provider/tracker-provider-factory', () => ({
  createManagementProviders: vi.fn(),
}));
vi.mock('@afk/runtime/infrastructure/provider/assembly', () => ({ assembleProviders: vi.fn() }));
vi.mock('../output.js', () => ({
  handleCommandError: (error: unknown) => { throw error; },
  success: vi.fn(), info: vi.fn(), warning: vi.fn(), fail: vi.fn(), detail: vi.fn(),
}));
vi.mock('@afk/runtime/infrastructure/config/manager', async importOriginal => ({
  ...await importOriginal<typeof import('@afk/runtime/infrastructure/config/manager')>(),
  getSchedulerConfig: () => ({ maxConcurrent: 3, pollInterval: 60 }),
  getWorkflowConfig: () => ({}),
  repositoryExecutionDefaults: () => ({ baseRef: 'main', targetRef: 'main' }),
}));
vi.mock('@afk/runtime/domain/agents/index', () => ({
  defaultAgentProviderRegistry: {},
  prepareAgentRuntime: vi.fn(() => ({})),
  resolveAgentProviderName: vi.fn(() => 'claude-code'),
}));
vi.mock('./agent-runtime-options.js', () => ({
  addAgentRuntimeOptions: (command: Command) => command,
  resolveAgentRuntimeOptions: () => ({}),
}));
vi.mock('@afk/runtime/application/runners/qa-runner', () => ({ QARunner: vi.fn() }));

async function runCommand(register: (program: Command) => void, ...args: string[]): Promise<void> {
  const program = new Command().exitOverride();
  register(program);
  await program.parseAsync(['node', 'afk', ...args]);
}

describe('canonical command provider wiring', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(['github', 'gitlab'])('uses the canonical management bundle for %s backlog administration', async (platform) => {
    const initialize = vi.fn().mockResolvedValue(undefined);
    vi.mocked(createManagementProviders).mockResolvedValue({ backlog: { initialize } } as never);

    await runCommand(registerBacklogCommands, 'backlog', 'init', '--project', 'group/repo', '--platform', platform);

    expect(createManagementProviders).toHaveBeenCalledWith('group/repo', process.cwd(), platform, undefined);
    expect(initialize).toHaveBeenCalledOnce();
  });

  it('uses the canonical management bundle for QA without claiming work', async () => {
    const backlog = { get: vi.fn().mockResolvedValue({ id: '42', state: 'verification' }) };
    const providers = { backlog };
    const processItem = vi.fn().mockResolvedValue({ success: true, mrUrl: 'https://example.com/mr/1' });
    vi.mocked(assembleProviders).mockResolvedValue({ management: providers } as never);
    vi.mocked(QARunner).mockImplementation(() => ({ process: processItem }) as never);

    await runCommand(registerQACommands, 'qa', '--backlog-id', 'github:group/repo#42', '--mode', 'interactive');

    const workspaceRoot = executionWorkspacePath('github:group/repo#42');
    expect(assembleProviders).toHaveBeenCalledWith(expect.objectContaining({ workItemId: 'github:group/repo#42',
      projectId: 'group/repo', cwd: join(workspaceRoot, 'repositories/repo'), platform: 'github', plugins }));
    expect(backlog.get).toHaveBeenCalledWith('42');
    expect(QARunner).toHaveBeenCalledWith(providers, expect.anything(), {
      executionMode: 'interactive',
      plugins,
      agentProviderRegistry: plugins.registry,
      agentProvider: plugins.agent,
      sandboxProvider: plugins.sandbox,
      agentRuntime: expect.anything(),
      probeAgentRuntime: true,
      contextHighTokens: undefined,
      maxHandoffs: undefined,
      projectRoot: workspaceRoot,
      repositories: expect.arrayContaining([expect.objectContaining({ repoRoot: join(workspaceRoot, 'repositories/repo'), primary: true })]),
      executionPlan: { baseRef: 'main', targetRef: 'main' },
    });
    expect(processItem).toHaveBeenCalledWith('42', { signal: expect.any(AbortSignal) });
    expect(plugins.dispose).toHaveBeenCalledOnce();
  });
});
