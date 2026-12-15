import { afterEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

const mocks = vi.hoisted(() => {
  const agentRegistry = {};
  return {
    runWorkflowCli: vi.fn(async (_options: { signal: AbortSignal }) => ({ success: true })),
    executeWorkItem: vi.fn(async () => ({ executionId: 'exec-1', workItemId: 'github:acme/api#42', status: 'merge_ready' })),
    reconcileWorkItemMerge: vi.fn(async () => ({ status: 'done' })),
    scheduleWorkItems: vi.fn(async () => ({ capacity: 1, executions: [], waiting: [], waves: [] })),
    resolveTemplateProjectRoot: vi.fn(async () => '/source/project'),
    agentRegistry,
    getAgentProviderRegistry: vi.fn(() => agentRegistry),
    resolveAgentProviderName: vi.fn(() => { throw new Error('Agent resolved before routing'); }),
    resolveAgentRuntimeOptions: vi.fn(() => { throw new Error('Agent runtime resolved before routing'); }),
    dispose: vi.fn(),
  };
});
vi.mock('@afk/runtime/plugin-sdk', () => ({ createDefaultPluginRuntime: async () => ({ getAgentProviderRegistry: mocks.getAgentProviderRegistry, dispose: mocks.dispose }) }));

vi.mock('@afk/runtime/application/workflows/run-cmd', () => ({ runWorkflowCli: mocks.runWorkflowCli }));
vi.mock('@afk/runtime/execution', async importOriginal => ({
  ...await importOriginal<typeof import('@afk/runtime/execution')>(),
  executeWorkItem: mocks.executeWorkItem,
  reconcileWorkItemMerge: mocks.reconcileWorkItemMerge,
  scheduleWorkItems: mocks.scheduleWorkItems,
  resolveTemplateProjectRoot: mocks.resolveTemplateProjectRoot,
}));
vi.mock('@afk/runtime/infrastructure/config/manager', async importOriginal => ({
  ...await importOriginal<typeof import('@afk/runtime/infrastructure/config/manager')>(),
  getWorkflowConfig: () => ({
    agentDefault: 'claude-code',
    maxRetries: 2,
    workflowHardTimeout: 1000,
    contextThreshold: 100,
    maxHandoffs: 2,
    agents: { codex: {} },
  }),
  getSchedulerConfig: () => ({ pollInterval: 60 }),
}));
vi.mock('@afk/runtime/domain/agents/index', () => ({
  defaultAgentProviderRegistry: {},
  resolveAgentProviderName: mocks.resolveAgentProviderName,
}));
vi.mock('./agent-runtime-options.js', async () => ({
  ...await vi.importActual<typeof import('./agent-runtime-options.js')>('./agent-runtime-options.js'),
  resolveAgentRuntimeOptions: mocks.resolveAgentRuntimeOptions,
}));
vi.mock('../output.js', () => ({
  handleCommandError: (error: unknown) => { throw error; },
  success: vi.fn(),
  warning: vi.fn(),
  detail: vi.fn(),
  info: vi.fn(),
  fail: vi.fn(),
}));

import { registerRunCommands } from './run.js';

describe('run command', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    process.exitCode = 0;
  });

  it('groups run help without dropping options or changing subcommand help', async () => {
    let help = '';
    const program = new Command().name('afk').exitOverride().configureOutput({ writeOut: text => { help += text; } });
    registerRunCommands(program);
    await expect(program.parseAsync(['node', 'afk', 'run', '--help'])).rejects.toMatchObject({ code: 'commander.helpDisplayed' });

    expect(help).toContain('Usage: afk run');
    expect(help).toContain('[id]');
    const sections = help.split(/^(?:Core Execution|Workspace & Branches|Agent & Transport|Lifecycle & Output|Subcommands):$/m);
    expect(sections).toHaveLength(6);
    expect(sections[1]).toContain('--work-item-id');
    expect(sections[2]).toContain('--execution-manifest');
    expect(sections[3]).toContain('--agent <name>');
    expect(sections[3]).toContain('--agent-transport');
    expect(sections[4]).toContain('--max-retries');
    expect(sections[4]).toContain('--json');
    const run = program.commands[0];
    for (const option of run.options) expect(help.split(option.flags)).toHaveLength(2);
    for (const sub of run.commands) expect(sections[5]).toContain(sub.name());
    expect(run.commands.find(sub => sub.name() === 'item')!.helpInformation()).toContain('Options:');
  });

  it('accepts --execution-manifest and passes it to runWorkflowCli', async () => {
    const program = new Command().name('afk').exitOverride();
    registerRunCommands(program);

    await program.parseAsync([
      'node', 'afk', 'run', '--backlog-id', 'github:acme/api#42',
      '--execution-manifest', '/workspace/.afk/execution-manifest.json',
    ]);

    expect(mocks.runWorkflowCli).toHaveBeenCalledWith(expect.objectContaining({
      backlogId: 'github:acme/api#42',
      executionManifestPath: '/workspace/.afk/execution-manifest.json',
      plugins: expect.anything(),
    }));
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });

  it('defers Agent defaults and validation until shared workflow routing', async () => {
    const program = new Command().name('afk').exitOverride();
    registerRunCommands(program);

    await program.parseAsync(['node', 'afk', 'run', '--backlog-id', 'github:acme/api#42']);

    expect(mocks.runWorkflowCli).toHaveBeenCalledWith(expect.objectContaining({ agentProvider: undefined }));
    expect(mocks.runWorkflowCli).not.toHaveBeenCalledWith(expect.objectContaining({ agentRuntime: expect.anything() }));
    expect(mocks.runWorkflowCli).not.toHaveBeenCalledWith(expect.objectContaining({ agentRuntimeOverrides: expect.anything() }));
    expect(mocks.getAgentProviderRegistry).not.toHaveBeenCalled();
    expect(mocks.resolveAgentProviderName).not.toHaveBeenCalled();
    expect(mocks.resolveAgentRuntimeOptions).not.toHaveBeenCalled();
  });

  it('passes explicit Agent and all raw Codex runtime overrides to shared routing', async () => {
    const program = new Command().name('afk').exitOverride();
    registerRunCommands(program);

    await program.parseAsync([
      'node', 'afk', 'run', '--backlog-id', 'github:acme/api#42', '--agent', 'codex',
      '--agent-transport', 'app-server', '--agent-auth', 'api', '--agent-provider', 'custom',
      '--agent-profile', 'work', '--agent-app-server', 'ws://127.0.0.1:4500',
      '--agent-app-server-auth-env', 'CODEX_TEST_TOKEN',
    ]);

    expect(mocks.runWorkflowCli).toHaveBeenCalledWith(expect.objectContaining({
      agentProvider: 'codex',
      agentRuntimeOverrides: {
        transport: 'app-server', auth: 'api', provider: 'custom', profile: 'work',
        endpoint: 'ws://127.0.0.1:4500', authTokenEnv: 'CODEX_TEST_TOKEN',
      },
    }));
    expect(mocks.resolveAgentRuntimeOptions).not.toHaveBeenCalled();
  });

  it('routes --work-item-id directly to executeWorkItem and supports --json', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const program = new Command().name('afk').exitOverride();
    registerRunCommands(program);

    await program.parseAsync([
      'node', 'afk', 'run', '--work-item-id', 'github:acme/api#42',
      '--template', 'custom', '--project', 'acme/api', '--json',
    ]);

    expect(mocks.runWorkflowCli).not.toHaveBeenCalled();
    expect(mocks.executeWorkItem).toHaveBeenCalledWith(expect.objectContaining({
      workItemId: 'github:acme/api#42',
      template: 'custom',
      project: 'acme/api',
      templateProjectRoot: '/source/project',
    }), expect.any(Object));
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({ status: 'merge_ready' });
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });

  it('qualifies numeric --backlog-id when --platform and --project are provided', async () => {
    const program = new Command().name('afk').exitOverride();
    registerRunCommands(program);

    await program.parseAsync([
      'node', 'afk', 'run', '--backlog-id', '42', '--platform', 'github', '--project', 'acme/api',
    ]);

    expect(mocks.runWorkflowCli).toHaveBeenCalledWith(expect.objectContaining({
      backlogId: 'github:acme/api#42',
      projectName: 'acme/api',
    }));
  });

  it('rejects missing or conflicting target selectors on default run', async () => {
    const program = new Command().name('afk').exitOverride();
    registerRunCommands(program);

    await expect(program.parseAsync(['node', 'afk', 'run'])).rejects.toThrow('--backlog-id');
    await expect(program.parseAsync([
      'node', 'afk', 'run', '--backlog-id', 'github:acme/api#42', '--work-item-id', 'github:acme/api#42',
    ])).rejects.toThrow('not both');
    await expect(program.parseAsync([
      'node', 'afk', 'run', 'github:acme/api#42', '--backlog-id', 'github:acme/api#42',
    ])).rejects.toThrow('Cannot combine positional [id] with --backlog-id or --work-item-id');
    await expect(program.parseAsync([
      'node', 'afk', 'run', 'github:acme/api#42', '--work-item-id', 'github:acme/api#42',
    ])).rejects.toThrow('Cannot combine positional [id] with --backlog-id or --work-item-id');
  });

  it('routes positional [id] without workflow flags to executeWorkItem', async () => {
    const program = new Command().name('afk').exitOverride();
    registerRunCommands(program);

    await program.parseAsync(['node', 'afk', 'run', 'github:owner/repo#42']);

    expect(mocks.runWorkflowCli).not.toHaveBeenCalled();
    expect(mocks.executeWorkItem).toHaveBeenCalledWith(expect.objectContaining({
      workItemId: 'github:owner/repo#42',
    }), expect.any(Object));
  });

  it('qualifies numeric positional [id] with canonical --project or --platform + --project', async () => {
    const program = new Command().name('afk').exitOverride();
    registerRunCommands(program);

    await program.parseAsync(['node', 'afk', 'run', '42', '--project', 'github:owner/repo']);
    expect(mocks.executeWorkItem).toHaveBeenLastCalledWith(expect.objectContaining({
      workItemId: 'github:owner/repo#42',
      project: 'owner/repo',
    }), expect.any(Object));

    await program.parseAsync(['node', 'afk', 'run', '42', '--platform', 'github', '--project', 'acme/api']);
    expect(mocks.executeWorkItem).toHaveBeenLastCalledWith(expect.objectContaining({
      workItemId: 'github:acme/api#42',
      project: 'acme/api',
    }), expect.any(Object));
  });

  it('routes positional [id] with --template or workflow-only flags to runWorkflowCli', async () => {
    const program = new Command().name('afk').exitOverride();
    registerRunCommands(program);

    await program.parseAsync([
      'node', 'afk', 'run', 'github:owner/repo#42', '--template', 'custom',
    ]);
    expect(mocks.executeWorkItem).not.toHaveBeenCalled();
    expect(mocks.runWorkflowCli).toHaveBeenLastCalledWith(expect.objectContaining({
      backlogId: 'github:owner/repo#42',
      template: 'custom',
    }));

    await program.parseAsync([
      'node', 'afk', 'run', 'github:owner/repo#42', '--execution-manifest', '/tmp/manifest.json',
    ]);
    expect(mocks.executeWorkItem).not.toHaveBeenCalled();
    expect(mocks.runWorkflowCli).toHaveBeenLastCalledWith(expect.objectContaining({
      backlogId: 'github:owner/repo#42',
      executionManifestPath: '/tmp/manifest.json',
    }));

    await program.parseAsync([
      'node', 'afk', 'run', '42', '--project', 'github:owner/repo', '--session', 'custom-session',
    ]);
    expect(mocks.runWorkflowCli).toHaveBeenLastCalledWith(expect.objectContaining({
      backlogId: 'github:owner/repo#42',
      projectName: 'owner/repo',
      session: 'custom-session',
    }));
  });

  it('mounts item, qa, loop, schedule, and reconcile subcommands under run without swallowing by [id]', async () => {
    const program = new Command().name('afk').exitOverride();
    registerRunCommands(program);
    const run = program.commands.find(command => command.name() === 'run')!;
    expect(run.commands.map(c => c.name()).sort()).toEqual([
      'item', 'loop', 'qa', 'reconcile', 'schedule',
    ]);

    const dispatched: string[] = [];
    run.hook('preSubcommand', (_thisCommand, subCommand) => {
      dispatched.push(subCommand.name());
    });

    await program.parseAsync(['node', 'afk', 'run', 'item', '--work-item-id', 'github:acme/api#42']);
    expect(mocks.executeWorkItem).toHaveBeenCalledWith(expect.objectContaining({
      workItemId: 'github:acme/api#42',
    }), expect.any(Object));

    await program.parseAsync([
      'node', 'afk', 'run', 'reconcile', '--work-item-id', 'github:acme/api#42', '--execution-id', 'exec-1',
    ]);
    expect(mocks.reconcileWorkItemMerge).toHaveBeenCalledWith(expect.objectContaining({
      workItemId: 'github:acme/api#42',
      executionId: 'exec-1',
    }));

    await program.parseAsync([
      'node', 'afk', 'run', 'schedule', '--parent', 'github:acme/api#1', '--dry-run',
    ]);
    expect(mocks.scheduleWorkItems).toHaveBeenCalledWith(expect.objectContaining({
      parent: 'github:acme/api#1',
      dryRun: true,
    }), expect.any(Object));

    await expect(program.parseAsync([
      'node', 'afk', 'run', 'qa', '--backlog-id', 'github:acme/api#42', '--mode', 'invalid',
    ])).rejects.toThrow('invalid QA execution mode: invalid');

    await expect(program.parseAsync([
      'node', 'afk', 'run', 'loop', 'start', '--work-item-id', 'github:acme/api#42',
    ])).rejects.toThrow('managed loop execution requires --work-item-id, exactly one --backlog-id');

    expect(dispatched).toEqual(['item', 'reconcile', 'schedule', 'qa', 'loop']);
    expect(mocks.runWorkflowCli).not.toHaveBeenCalled();
  });

  it.each(['SIGINT', 'SIGTERM'] as const)('forwards %s to the workflow and disposes before returning', async signalName => {
    const program = new Command().name('afk').exitOverride();
    registerRunCommands(program);
    const listeners = process.listeners(signalName);
    mocks.runWorkflowCli.mockImplementationOnce(async ({ signal }) => {
      const handler = process.listeners(signalName).find(listener => !listeners.includes(listener));
      expect(handler).toBeDefined();
      handler!(signalName);
      signal.throwIfAborted();
      return { success: true };
    });

    await expect(program.parseAsync(['node', 'afk', 'run', '--backlog-id', 'github:acme/api#42']))
      .rejects.toThrow(`Workflow cancelled by ${signalName}`);
    expect(mocks.dispose).toHaveBeenCalledOnce();
    expect(process.listeners(signalName)).toEqual(listeners);
  });

  it('disposes its owned plugin runtime when shared routing fails', async () => {
    const failure = new Error('Learning workflow rejected explicit Agent');
    mocks.runWorkflowCli.mockRejectedValueOnce(failure);
    const program = new Command().name('afk').exitOverride();
    registerRunCommands(program);

    await expect(program.parseAsync([
      'node', 'afk', 'run', '--backlog-id', 'github:acme/api#42', '--template', 'learning',
    ])).rejects.toBe(failure);

    expect(mocks.runWorkflowCli).toHaveBeenCalledOnce();
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });
});
