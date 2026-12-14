import { afterEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

const mocks = vi.hoisted(() => ({
  executeWorkItem: vi.fn(),
  reconcileWorkItemMerge: vi.fn(),
  resolveTemplateProjectRoot: vi.fn(async (_directory: string) => '/source/project'),
  dispose: vi.fn(),
  registry: {},
}));
const plugins = expect.objectContaining({ dispose: mocks.dispose });
vi.mock('@afk/runtime/plugin-sdk', () => ({
  createDefaultPluginRuntime: vi.fn(async () => ({ getAgentProviderRegistry: () => mocks.registry, dispose: mocks.dispose })),
}));
vi.mock('@afk/runtime/execution', () => ({
  executeWorkItem: mocks.executeWorkItem, reconcileWorkItemMerge: mocks.reconcileWorkItemMerge,
  resolveTemplateProjectRoot: mocks.resolveTemplateProjectRoot,
}));
vi.mock('../output.js', () => ({
  handleCommandError: (error: unknown) => { expect(mocks.dispose).toHaveBeenCalledOnce(); throw error; }, success: vi.fn(), warning: vi.fn(), detail: vi.fn(),
}));

import { registerExecuteCommands } from './execute.js';
import type { PluginRuntime } from '@afk/runtime/plugin-sdk';

async function invoke(argv: string[], command = 'item') {
  const program = new Command().name('afk').exitOverride();
  registerExecuteCommands(program);
  await program.parseAsync(['node', 'afk', command, ...argv]);
}

describe('execute subcommands (run item & run reconcile)', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); process.exitCode = 0; });
  const argv = ['--work-item-id', 'github:acme/api#42', '--execution-manifest', '/tmp/item.json', '--template', 'custom'];

  it('reuses the process composition without disposing a runtime owned by its caller', async () => {
    mocks.executeWorkItem.mockResolvedValue({ status: 'merge_ready' });
    const shared = { getAgentProviderRegistry: () => mocks.registry, dispose: mocks.dispose } as unknown as PluginRuntime;
    const program = new Command().name('afk').exitOverride();
    registerExecuteCommands(program, { pluginRuntime: shared });
    await program.parseAsync(['node', 'afk', 'item', ...argv]);
    expect(mocks.executeWorkItem).toHaveBeenCalledWith(expect.anything(), { plugins: shared, agentProviderRegistry: mocks.registry });
    expect(mocks.dispose).not.toHaveBeenCalled();
  });

  it('allows the shared runtime to locate the work item workspace automatically', async () => {
    mocks.executeWorkItem.mockResolvedValue({ status: 'merge_ready' });
    await invoke(['--work-item-id', 'github:acme/api#42']);
    expect(mocks.executeWorkItem).toHaveBeenCalledWith(expect.objectContaining({ workItemId: 'github:acme/api#42', manifestPath: undefined }),
      { plugins, agentProviderRegistry: mocks.registry });
  });

  it('passes the invocation project root alongside a named template without a backlog ID', async () => {
    mocks.executeWorkItem.mockResolvedValue({ status: 'merge_ready', changeUrl: 'https://example.test/pr/1' });
    await invoke(argv);
    expect(mocks.resolveTemplateProjectRoot).toHaveBeenCalledWith(process.cwd());
    expect(mocks.executeWorkItem).toHaveBeenCalledWith(expect.objectContaining({
      workItemId: 'github:acme/api#42', manifestPath: '/tmp/item.json', template: 'custom', templateProjectRoot: '/source/project',
    }), { plugins, agentProviderRegistry: mocks.registry });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('passes explicit provider and mode selection to both managed phases', async () => {
    mocks.executeWorkItem.mockResolvedValue({ status: 'merge_ready' });
    await invoke([...argv, '--agent', 'claude-code', '--sandbox', 'local', '--execution-mode', 'batch']);
    expect(mocks.executeWorkItem).toHaveBeenCalledWith(expect.objectContaining({
      runOptions: { agentProvider: 'claude-code', sandboxProvider: 'local', executionMode: 'batch' },
    }), { plugins, agentProviderRegistry: mocks.registry });
  });

  it('emits JSON output for item and reconcile when --json is passed', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mocks.executeWorkItem.mockResolvedValueOnce({ status: 'done', executionId: 'exec-1', workItemId: 'github:acme/api#42' });
    await invoke([...argv, '--json']);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({ status: 'done' });

    mocks.reconcileWorkItemMerge.mockResolvedValueOnce({ status: 'integrated', changeUrl: 'https://example.test/pr/1' });
    await invoke(['--work-item-id', 'github:acme/api#42', '--execution-id', 'attempt-1', '--json'], 'reconcile');
    expect(JSON.parse(String(logSpy.mock.calls[1][0]))).toMatchObject({ status: 'integrated' });
  });

  it.each(['rework', 'blocked', 'not_claimed'])('exits nonzero on %s', async status => {
    mocks.executeWorkItem.mockResolvedValue({ status });
    await invoke(argv);
    expect(process.exitCode).toBe(1);
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });

  it('exits zero for an eligible merged child', async () => {
    mocks.executeWorkItem.mockResolvedValue({ status: 'done' });
    await invoke(argv);
    expect(process.exitCode ?? 0).toBe(0);
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });

  it('disposes the runtime when execution fails', async () => {
    mocks.executeWorkItem.mockRejectedValueOnce(new Error('execution failed'));
    await expect(invoke(argv)).rejects.toThrow('execution failed');
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });

  it('reconciles a root PR by explicit attempt ID without rerunning implementation', async () => {
    mocks.reconcileWorkItemMerge.mockResolvedValue({ status: 'done', changeUrl: 'https://example.test/pr/1' });
    await invoke(['--work-item-id', 'github:acme/api#42', '--execution-manifest', '/tmp/item.json', '--execution-id', 'attempt-1'], 'reconcile');
    expect(mocks.reconcileWorkItemMerge).toHaveBeenCalledWith(expect.objectContaining({
      workItemId: 'github:acme/api#42', executionId: 'attempt-1', manifestPath: '/tmp/item.json',
    }));
    expect(mocks.executeWorkItem).not.toHaveBeenCalled();
  });

  it('does not report a pending human merge as a completed reconciliation', async () => {
    mocks.reconcileWorkItemMerge.mockResolvedValue({ status: 'merge_ready' });
    await invoke(['--work-item-id', 'github:acme/api#42', '--execution-manifest', '/tmp/item.json', '--execution-id', 'attempt-1'], 'reconcile');
    expect(process.exitCode).toBe(1);
  });
});
