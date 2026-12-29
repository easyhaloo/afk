import { describe, expect, it, vi } from 'vitest';
import { simpleGit } from 'simple-git';
import { WorkflowRunner } from '../workflow-engine.js';
import { PluginRuntime } from '../plugins/runtime.js';
import { BudgetManager } from './budget.js';
import { assemblePrompt } from './execution-protocol.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderBundle } from '../../infrastructure/provider/providers.js';
import type { BacklogClaim, BacklogItem } from '../../domain/backlog/index.js';
import { planReworkRevision } from '../../domain/backlog/rework-revision.js';
import type { AgentProvider } from '../../domain/agents/types.js';
import type { RunObserver } from '../../observability/run-observer.js';
import { RunResourceScope, assertWorkspaceOwnershipAvailable, type ExecutionCleanupOwnership } from './resource-scope.js';

const observer = { record: vi.fn(async () => undefined) } as unknown as RunObserver;

vi.mock('../runners/project-resolver.js', () => ({ default: () => ({ name: 'project-resolver' }) }));

const item: BacklogItem = {
  id: '42', title: 'Item', dependsOn: [], tags: [], state: 'in_progress', executionMode: 'afk',
  branchName: 'afk/backlog-42', providerRef: 'github:org/repo#42',
};

function providers(claim: ProviderBundle['backlog']['claim']): ProviderBundle {
  return {
    backlog: {
      claim, transition: vi.fn(async () => {}), setExecutionMode: vi.fn(async () => {}),
      get: vi.fn(async () => item), list: vi.fn(async () => []), isRunnable: vi.fn(async () => true),
      getActiveRework: vi.fn(async () => undefined),
    },
    branches: { createBranch: vi.fn(), push: vi.fn(), commit: vi.fn(async () => ({ sha: '', skippedBinaryFiles: [] })), cleanup: vi.fn() },
    changes: { create: vi.fn(), get: vi.fn(), findForBacklog: vi.fn(), merge: vi.fn(), close: vi.fn() },
  } as unknown as ProviderBundle;
}

function claimed(itemToClaim = item): { claim: BacklogClaim; release: BacklogClaim['release'] } {
  const release = vi.fn(async () => {});
  return {
    claim: {
      item: itemToClaim,
      claimId: 'claim-42',
      heartbeat: async () => {},
      release,
    },
    release,
  };
}

function runner(bundle: ProviderBundle): WorkflowRunner {
  const agent = { name: 'claude-code', capabilities: new Set(), createExecution: async () => { throw new Error('not used'); } } as unknown as AgentProvider;
  return new WorkflowRunner(bundle, { agentProvider: agent, observer });
}

/**
 * The goal of a step, as the agent receives it.
 *
 * The step's worktree is a temporary directory: the backlog context is
 * written into it, and the repository under test must not collect it.
 */
async function stepGoal(subject: unknown, step: unknown, ctx: unknown, worktreePath: string): Promise<string> {
  const { segments } = await (subject as { resolveStepPrompt(step: unknown, ctx: unknown, worktree: string): ReturnType<WorkflowRunner['resolveStepPrompt']> })
    .resolveStepPrompt(step, ctx, worktreePath);
  return assemblePrompt(segments);
}

describe('WorkflowRunner backlog provider mode', () => {
  it('rejects a PRD anchor before claiming or preparing a workspace', async () => {
    const bundle = providers(vi.fn());
    vi.mocked(bundle.backlog.get).mockResolvedValue({ ...item, kind: 'prd' });
    await expect(runner(bundle).run({ backlogId: '42', session: 'worker', targetBranch: 'main' })).rejects.toThrow('PRD anchor');
    expect(bundle.backlog.claim).not.toHaveBeenCalled();
    expect(bundle.branches.createBranch).not.toHaveBeenCalled();
  });

  it.each([false, true])('propagates the execution base into implementation and repository preparation (explicit override: %s)', async baseBranchExplicit => {
    const child = { ...item, baseBacklogId: '1' };
    const { claim } = claimed(child);
    const bundle = providers(vi.fn(async () => claim));
    vi.mocked(bundle.backlog.get).mockImplementation(async id => id === '1'
      ? { ...item, id: '1', branchName: 'afk/backlog-1', providerRef: 'github:org/repo#1' } : child);
    const subject = runner(bundle) as any;
    subject.runBody = vi.fn(async () => ({ success: true }));
    await subject.run({ backlogId: '42', session: 'worker', targetBranch: 'master', baseBranch: 'master', baseBranchExplicit,
      branchStrategy: { type: 'named', branch: 'afk/backlog-42' } });
    const expected = baseBranchExplicit ? 'master' : 'afk/backlog-1';
    expect(subject.runBody).toHaveBeenCalledWith(expect.objectContaining({ baseBranch: expected }));
    expect(subject.activeBacklog.branchName).toBe('afk/backlog-42');
  });

  it('passes the resolved base to primary repository preparation', async () => {
    const child = { ...item, baseBacklogId: '1' };
    const { claim, release } = claimed(child);
    const bundle = providers(vi.fn(async () => claim));
    vi.mocked(bundle.backlog.get).mockImplementation(async id => id === '1'
      ? { ...item, id: '1', branchName: 'afk/backlog-1', providerRef: 'github:org/repo#1' } : child);
    const subject = runner(bundle) as any;
    const preparationError = new Error('stop at repository preparation');
    let ownership: ExecutionCleanupOwnership | undefined;
    const prepare = vi.fn(async (_repositories: unknown, root: string, authority?: ExecutionCleanupOwnership) => {
      ownership = authority;
      expect(authority?.claims).toEqual(subject.resourceScope.ownershipClaims);
      expect(authority?.claims).toHaveLength(1);
      expect(() => authority!.assertClosed()).not.toThrow();
      await expect(assertWorkspaceOwnershipAvailable(root, [])).rejects.toThrow('quarantined');
      await assertWorkspaceOwnershipAvailable(root, [], authority!.claims);
      throw preparationError;
    });
    subject.multiRepositoryPreparer = { prepare };
    await expect(subject.run({ backlogId: '42', session: 'worker', targetBranch: 'master', baseBranch: 'master',
      repositories: [{ primary: true, baseBranch: 'master' }, { primary: false, baseBranch: 'develop' }] }))
      .rejects.toBe(preparationError);
    expect(prepare).toHaveBeenCalledWith([{ primary: true, baseBranch: 'afk/backlog-1' }, { primary: false, baseBranch: 'develop' }], expect.any(String), ownership);
    expect(subject.resourceScope.ownershipClaims).toEqual([]);
    expect(release).toHaveBeenCalledTimes(1);
    await assertWorkspaceOwnershipAvailable(prepare.mock.calls[0][1], []);
  });

  it('runs a phase through a provider that exposes only createExecution', async () => {
    const bundle = providers(vi.fn(async () => null));
    const runtime = {
      kind: 'codex', transport: 'exec', auth: 'chatgpt', provider: 'openai', startupTimeoutMs: 5_000,
    } as const;
    const execution = {
      id: 'execution-42',
      metadata: { provider: 'codex', transport: 'exec' },
      waitForResult: vi.fn(async () => ({
        version: 1, runId: 'execution-42', status: 'completed', provider: 'batch',
        structuredOutput: { type: 'goal_complete', kind: 'task', summary: 'done' }, commits: [],
      })),
      waitForEvent: vi.fn(async () => null), interrupt: vi.fn(), kill: vi.fn(),
      captureOutput: vi.fn(async () => ''), captureSession: vi.fn(async () => undefined), resume: vi.fn(),
    };
    const createExecution = vi.fn(async () => execution);
    const agent = { name: 'codex', capabilities: new Set(), createExecution } as unknown as AgentProvider;
    const sandbox = { id: 'sandbox-42' };
    const subject = new WorkflowRunner(bundle, { agentProvider: agent, agentRuntime: runtime, observer }) as any;
    subject.heartbeatRuntime = vi.fn(async () => {});
    subject.writeRuntimeDiagnostics = vi.fn(async () => {});

    await expect(subject.runPhase({
      iid: 42,
      session: 'session-42',
      wtPath: '/tmp/worktree-42',
      hardTimeoutMs: 1_000,
      completionTimeoutMs: 2_000,
      contextHighTokens: 3_000,
      budget: new BudgetManager(3, 10000),
      persistBudget: vi.fn(async () => {}),
      prompt: 'implement backlog 42',
      signalType: 'goal_complete',
      executionMode: 'batch',
      agentProvider: agent,
      runtime,
      sandbox,
      completionKind: 'task',
    })).resolves.toMatchObject({ completed: true });

    expect(createExecution).toHaveBeenCalledWith({
      sandbox,
      worktreePath: '/tmp/worktree-42',
      sessionId: 'session-42',
      prompt: expect.stringContaining('implement backlog 42'),
      signalType: 'goal_complete',
      generation: 1,
      executionMode: 'batch',
      runtime,
    });
    expect(subject.heartbeatRuntime).toHaveBeenCalledWith(expect.objectContaining({
      agentTransport: 'exec',
    }));
  });

  it('does not create a change request before QA verification', async () => {
    const { claim } = claimed();
    const bundle = providers(vi.fn(async () => claim));
    const subject = runner(bundle) as any;
    subject.activeBacklog = item;
    subject.primaryHandle = { branch: item.branchName, path: process.cwd(), isNewBranch: true };
    subject.pushBranch = vi.fn(async () => {});
    subject.cleanupPrimary = vi.fn(async () => {});

    await expect(subject.autoWrapup(42, process.cwd(), 'worker-a', 'main')).resolves.toEqual({ success: true });
    expect(subject.pushBranch).toHaveBeenCalledWith(process.cwd());
    expect(bundle.changes.create).not.toHaveBeenCalled();
    expect(bundle.backlog.transition).not.toHaveBeenCalled();
  });

  it('adds structured AC feedback only to a corrective implementation prompt', async () => {
    const bundle = providers(vi.fn(async () => null));
    const subject = runner(bundle) as any;
    subject.acFeedback = {
      type: 'goal_complete', kind: 'ac_verification', result: 'FAIL', summary: 'search shortcut failed',
      failedCriteria: [{ id: 'search-shortcut', expected: '/s enters search', actual: '/ does not enter search' }],
    };
    const worktree = await mkdtemp(join(tmpdir(), 'afk-step-goal-'));

    const implementation = await stepGoal(subject, { id: 'implement', prompt: '/goal implement #{iid}' }, { iid: 42 }, worktree);
    const verifier = await stepGoal(subject, { id: 'verify-ac', prompt: '/goal verify #{iid}' }, { iid: 42 }, worktree);

    expect(implementation).toContain('AC correction required');
    expect(implementation).toContain('/s enters search');
    expect(verifier).not.toContain('AC correction required');
    await rm(worktree, { recursive: true, force: true });
  });

  it('writes the backlog description into the worktree and points the goal at it', async () => {
    const bundle = providers(vi.fn(async () => null));
    const subject = runner(bundle) as any;
    subject.activeBacklog = {
      ...item,
      title: 'Add interactive JSON proof',
      description: 'Create e2e-interactive-json-proof.txt with the exact required content.',
    };
    const worktree = await mkdtemp(join(tmpdir(), 'afk-step-context-'));

    const prompt = await stepGoal(subject, { id: 'implement', prompt: '/goal implement issue #{iid}' }, { iid: 42 }, worktree);

    expect(prompt).toContain('Add interactive JSON proof');
    expect(prompt).toContain('.afk/backlog-context.md');
    // The description itself is not in the goal: the goal condition has a
    // character budget the provider enforces, and the description does not.
    expect(prompt).not.toContain('Create e2e-interactive-json-proof.txt');
    const context = await readFile(join(worktree, '.afk', 'backlog-context.md'), 'utf-8');
    expect(context).toContain('Create e2e-interactive-json-proof.txt');
    expect(context).toContain('Add interactive JSON proof');
    await rm(worktree, { recursive: true, force: true });
  });

  it('injects the active QA rework record into the next implementation prompt', async () => {
    const bundle = providers(vi.fn(async () => null));
    const subject = runner(bundle) as any;
    subject.activeRework = {
      id: 'r1-2', cycle: 1, attempt: 2, source: 'qa', status: 'open', createdAt: '2026-08-05T00:00:00.000Z',
      summary: 'integration QA found a shortcut regression',
      failedCriteria: [{ id: 'search-shortcut', expected: '/s enters search', actual: '/s is ignored' }],
      requiredChecks: [{ command: 'pnpm vitest run', expected: 'passes' }],
    };
    const worktree = await mkdtemp(join(tmpdir(), 'afk-step-rework-'));

    const prompt = await stepGoal(subject, { id: 'implement', prompt: '/goal implement #{iid}' }, { iid: 42 }, worktree);

    expect(prompt).toContain('open QA rework record (r1-2, cycle 1, attempt 2)');
    expect(prompt).toContain('/s enters search');
    expect(prompt).toContain('pnpm vitest run');
    await rm(worktree, { recursive: true, force: true });
  });

  it('reads the corrected statement to the agent, not the frozen one', async () => {
    const bundle = providers(vi.fn(async () => null));
    const subject = runner(bundle) as any;
    // The record as it reads after a correction: the statement about the
    // current situation is the new one, the evidence is the old one.
    subject.activeRework = planReworkRevision({
      id: 'r1-2', version: 1, cycle: 1, attempt: 2, source: 'qa', status: 'open', createdAt: '2026-08-05T00:00:00.000Z',
      summary: 'integration QA found a shortcut regression',
      failedCriteria: [{ id: 'search-shortcut', expected: '/s enters search', actual: '/s is ignored' }],
      requiredChecks: [{ command: 'pnpm vitest run', expected: 'passes' }],
    }, {
      summary: 'The dependency produced its change request; it is ready and awaits a person.',
      actor: 'shenggangshu@w.src.corp.qihoo.net',
      at: '2026-11-06T03:00:00.000Z',
    });
    const worktree = await mkdtemp(join(tmpdir(), 'afk-step-rework-corrected-'));

    const prompt = await stepGoal(subject, { id: 'implement', prompt: '/goal implement #{iid}' }, { iid: 42 }, worktree);

    expect(prompt).toContain('The dependency produced its change request; it is ready and awaits a person.');
    expect(prompt).not.toContain('integration QA found a shortcut regression');
    // The evidence the verification produced is still read to the agent.
    expect(prompt).toContain('/s enters search');
    await rm(worktree, { recursive: true, force: true });
  });

  it('closes an interactive phase sandbox before returning even when a resource scope owns it', async () => {
    const bundle = providers(vi.fn(async () => null));
    const subject = runner(bundle) as any;
    const primarySandbox = { id: 'primary', startAgent: vi.fn(), close: vi.fn() };
    const phaseSandbox = { id: 'verify', startAgent: vi.fn(), close: vi.fn() };
    const create = vi.fn(async () => phaseSandbox);
    subject.activeBacklog = item;
    subject.observationContext = {
      traceId: 'run-42', runId: 'run-42', workItemId: item.id, profileId: 'test', attempt: 1,
      actor: { kind: 'system', id: 'test' },
    };
    subject.sandbox = primarySandbox;
    subject.resourceScope = { registerSandbox: vi.fn() };
    subject.sandboxProvider = { create };
    subject.heartbeatRuntime = vi.fn(async () => {});
    subject.runPhase = vi.fn(async () => ({
      completed: true,
      output: { type: 'goal_complete', kind: 'ac_verification', result: 'PASS', summary: 'verified' },
    }));

    await subject.runStep(
      { id: 'verify-ac', prompt: '/goal verify', branch: { type: 'issue', iid: 0 } },
      {
        iid: 42, session: 'afk-42-verify-ac', primaryWtPath: process.cwd(), primaryBranch: 'afk/backlog-42',
        baseBranch: 'main', hardTimeoutMs: 1_000, completionTimeoutMs: 1_000, contextHighTokens: 1_000,
        budget: {}, executionMode: 'interactive',
      },
    );

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      worktreePath: process.cwd(), session: 'afk-42-verify-ac', executionMode: 'interactive',
    }));
    expect(subject.runPhase).toHaveBeenCalledWith(expect.objectContaining({ sandbox: phaseSandbox, completionKind: 'ac' }));
    expect(phaseSandbox.close).toHaveBeenCalledTimes(1);
    expect(primarySandbox.close).not.toHaveBeenCalled();
  });

  it('uses the explicit step branch while the backlog branch is checked out', async () => {
    const subject = runner(providers(vi.fn(async () => null))) as any;
    const repoRoot = await mkdtemp(join(tmpdir(), 'afk-named-step-'));
    const scope = new RunResourceScope({ repoRoot, baseBranch: 'main' });
    try {
      const git = simpleGit(repoRoot);
      await git.raw(['init', '-b', 'main']);
      await git.raw(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'seed']);
      await git.checkoutLocalBranch(item.branchName);
      subject.repoRoot = repoRoot;
      subject.activeBacklog = item;
      subject.resourceScope = scope;
      subject.observationContext = { traceId: 'test', runId: 'test', workItemId: item.id, profileId: 'test', attempt: 1,
        actor: { kind: 'system', id: 'test' } };
      subject.sandboxProvider = { create: vi.fn(async () => ({ close: async () => {} })) };
      subject.heartbeatRuntime = vi.fn(async () => {});
      subject.runPhase = vi.fn(async () => ({ completed: true }));

      const step = await subject.runStep({ id: 'plan', prompt: 'Plan', branch: { type: 'named', branch: 'plan-step' } }, {
        iid: 42, session: 'plan', primaryWtPath: repoRoot, primaryBranch: item.branchName, baseBranch: 'main',
        hardTimeoutMs: 1_000, completionTimeoutMs: 1_000, contextHighTokens: 1_000, budget: {}, executionMode: 'batch',
      });

      expect(step).toMatchObject({ status: 'completed', branch: 'plan-step' });
      await expect(simpleGit(step.worktreePath).revparse(['--abbrev-ref', 'HEAD'])).resolves.toBe('plan-step');
      await expect(git.revparse(['--abbrev-ref', 'HEAD'])).resolves.toBe(item.branchName);
      await scope.finish({ status: 'success' });
      expect((await git.branchLocal()).all).not.toContain('plan-step');
    } finally {
      await scope.finish({ status: 'failed' });
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('uses the template default for the whole run and rejects unknown sandboxes', async () => {
    const subject = runner(providers(vi.fn(async () => claimed().claim))) as any;
    subject.template = { name: 'demo', version: 1, defaults: { sandbox: 'sandbox.docker' },
      steps: [{ id: 'implement', role: 'agent', prompt: 'Work' }] };
    subject.runBody = vi.fn(async () => ({ success: true }));
    const options = { backlogId: '42', session: 'worker', targetBranch: 'main', sandboxProvider: 'local' };
    await subject.run(options);
    expect(subject.sandboxProvider.name).toBe('docker');
    expect(subject.sandboxProviderName).toBe('docker');
    subject.template.defaults.sandbox = 'sandbox.unknown';
    await expect(subject.run(options)).rejects.toThrow(/unknown sandbox provider/);
    expect(subject.runBody).toHaveBeenCalledTimes(1);
  });

  it('retries a diagnosable AC failure in the same implementation branch', async () => {
    const bundle = providers(vi.fn(async () => null));
    const subject = runner(bundle) as any;
    subject.config = { ...subject.config, maxSelfIterations: 2 };
    const initial = {
      stepId: 'verify-ac', status: 'failed', output: {
        type: 'goal_complete', kind: 'ac_verification', result: 'FAIL', summary: 'shortcut is missing',
        failedCriteria: [{ id: 'search-shortcut', expected: '/s enters search', actual: '/s is ignored' }],
      }, startedAt: '', completedAt: '',
    };
    const results: Record<string, any> = { 'verify-ac': initial };
    subject.runStep = vi.fn()
      .mockResolvedValueOnce({ stepId: 'implement', status: 'completed', startedAt: '', completedAt: '' })
      .mockResolvedValueOnce({ stepId: 'verify-ac', status: 'completed', startedAt: '', completedAt: '' });
    subject.heartbeatRuntime = vi.fn(async () => {});
    const evaluate = vi.fn(async () => ({ allowed: true }));
    const plugins = new PluginRuntime();
    subject.plugins = plugins;
    await plugins.activate({
      manifest: { id: 'policy.retry', version: '1.0.0', apiVersion: 1, provides: ['policy.provider'], trusted: true },
      activate(ctx) {
        ctx.registerPolicyProvider('retry', { id: 'retry', capabilities: { 'pre-execution': true, 'post-execution': true, 'static-review': false }, evaluate });
      },
    });
    const gate = [{ provider: 'policy.retry' }];
    const template = {
      name: 'demo', steps: [
        { id: 'implement', prompt: '/goal implement', executionMode: 'interactive', hooks: { before: gate } },
        { id: 'verify-ac', prompt: '/goal verify', hooks: { after: gate } },
      ],
    };

    const ctx = {
      iid: 42, session: 'worker', primaryWtPath: process.cwd(), primaryBranch: 'afk/backlog-42', baseBranch: 'main',
      hardTimeoutMs: 1_000, completionTimeoutMs: 1_000, contextHighTokens: 1_000, budget: {}, executionMode: 'batch',
    };
    await expect(subject.retryFailedAcVerification(template, ctx, initial, results)).resolves.toBe(true);

    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(subject.runStep).toHaveBeenNthCalledWith(1, template.steps[0], expect.objectContaining({
      primaryBranch: 'afk/backlog-42', executionMode: 'interactive', session: 'worker-implement',
    }));
    expect(subject.runStep).toHaveBeenNthCalledWith(2, template.steps[1], expect.objectContaining({
      primaryBranch: 'afk/backlog-42', executionMode: 'batch', session: 'worker-verify-ac',
    }));
    expect(results['verify-ac'].status).toBe('completed');
    expect(subject.acFeedback).toBeUndefined();

    evaluate.mockResolvedValueOnce({ allowed: false });
    await expect(subject.retryFailedAcVerification(template, ctx, initial, results)).rejects.toThrow('策略检查未通过');
    expect(subject.runStep).toHaveBeenCalledTimes(2);
    expect(subject.acFeedback).toBeUndefined();
  });

  it('does not retry an AC failure without a complete diagnosis', async () => {
    const bundle = providers(vi.fn(async () => null));
    const subject = runner(bundle) as any;
    const initial = { stepId: 'verify-ac', status: 'failed', output: { type: 'goal_complete', kind: 'ac_verification', result: 'FAIL' }, startedAt: '', completedAt: '' };
    subject.runStep = vi.fn();

    await expect(subject.retryFailedAcVerification({ steps: [{ id: 'implement' }, { id: 'verify-ac' }] }, {
      iid: 42, session: 'worker', primaryWtPath: process.cwd(), primaryBranch: 'afk/backlog-42', baseBranch: 'main',
      hardTimeoutMs: 1_000, completionTimeoutMs: 1_000, contextHighTokens: 1_000, budget: {}, executionMode: 'batch',
    }, initial, {})).resolves.toBe(false);
    expect(subject.runStep).not.toHaveBeenCalled();
  });

  it('keeps implementation in progress until the runner has released its resources', async () => {
    const { claim: backlogClaim, release } = claimed();
    const claim = vi.fn(async () => backlogClaim);
    const bundle = providers(claim);
    const subject = runner(bundle) as any;
    subject.runBody = vi.fn(async () => ({ success: true, url: 'https://change/1' }));

    const releasing = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    vi.mocked(release).mockImplementationOnce(async () => {
      releasing.resolve();
      await released.promise;
    });
    const running = subject.run({ iid: 42, backlogId: '42', session: 'worker-a', targetBranch: 'main', baseBranch: 'main' });
    try {
      await Promise.race([releasing.promise, running]);
      expect(release).toHaveBeenCalledTimes(1);
      expect(bundle.backlog.transition).not.toHaveBeenCalledWith('42', 'verification', undefined);
    } finally {
      released.resolve();
      await running;
    }
    await expect(running).resolves.toMatchObject({ success: true });
    expect(claim).toHaveBeenCalledWith('42', 'worker-a');
    expect(bundle.backlog.transition).toHaveBeenCalledWith('42', 'verification', undefined);
    expect(subject.activeBacklog).toBe(item);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('blocks the backlog if the post-cleanup QA handoff fails', async () => {
    const { claim, release } = claimed();
    const bundle = providers(vi.fn(async () => claim));
    const subject = runner(bundle) as any;
    subject.runBody = vi.fn(async () => ({ success: true }));
    const error = new Error('verification transition failed');
    bundle.backlog.transition.mockRejectedValueOnce(error);

    await expect(subject.run({ iid: 42, backlogId: '42', session: 'worker-a', targetBranch: 'main', baseBranch: 'main' })).rejects.toBe(error);
    expect(release).toHaveBeenCalledTimes(1);
    expect(bundle.backlog.transition).toHaveBeenLastCalledWith('42', 'blocked', { reason: 'workflow crashed: verification transition failed' });
  });

  it('commits the agent work before the branch is published', async () => {
    const bundle = providers(vi.fn(async () => null));
    const subject = runner(bundle) as any;
    subject.activeBacklog = item;
    const checkout = await mkdtemp(join(tmpdir(), 'wrapup-'));
    try {
      const git = simpleGit(checkout);
      await git.raw(['init', '-b', 'implementation']);
      await git.raw(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'seed']);
      await subject.autoWrapup(42, checkout, 'worker', 'main');
      expect(bundle.branches.commit).toHaveBeenCalledWith(checkout, expect.stringContaining('backlog 42'));
      expect(bundle.branches.push).toHaveBeenCalledWith('implementation', checkout);
      expect(vi.mocked(bundle.branches.commit).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(bundle.branches.push).mock.invocationCallOrder[0]);
    } finally {
      await rm(checkout, { recursive: true, force: true });
    }
  });

  it('skips a backlog that was not atomically claimed', async () => {
    const bundle = providers(vi.fn(async () => null));
    const subject = runner(bundle) as any;
    subject.runBody = vi.fn();

    await expect(subject.run({ iid: 42, backlogId: '42', session: 'worker-a', targetBranch: 'main', baseBranch: 'main' })).resolves.toEqual({ success: false, skipped: 'not_claimed' });
    expect(subject.runBody).not.toHaveBeenCalled();
  });

  it('marks an unsuccessful run blocked and hitl', async () => {
    const { claim, release } = claimed();
    const bundle = providers(vi.fn(async () => claim));
    const subject = runner(bundle) as any;
    subject.runBody = vi.fn(async () => ({ success: false }));

    await subject.run({ iid: 42, backlogId: '42', session: 'worker-a', targetBranch: 'main', baseBranch: 'main' });
    expect(bundle.backlog.transition).toHaveBeenCalledWith('42', 'blocked', { reason: 'workflow execution failed' });
    expect(bundle.backlog.setExecutionMode).toHaveBeenCalledWith('42', 'hitl');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('publishes a runtime record independently of backlog state', async () => {
    const { claim } = claimed();
    const bundle = providers(vi.fn(async () => claim));
    const runtime = {
      start: vi.fn(async () => {}),
      heartbeat: vi.fn(async () => ({})),
      finish: vi.fn(async () => ({})),
    };
    const agent = { name: 'claude-code', capabilities: new Set(), createExecution: async () => { throw new Error('not used'); } } as unknown as AgentProvider;
    const subject = new WorkflowRunner(bundle, { agentProvider: agent, runtimeManager: runtime as any, observer }) as any;
    subject.runBody = vi.fn(async () => ({ success: false }));

    await subject.run({ iid: 42, backlogId: '42', session: 'worker-a', targetBranch: 'main', baseBranch: 'main', executionMode: 'batch' });
    expect(runtime.start).toHaveBeenCalledWith(expect.objectContaining({
      backlogId: '42', workspace: process.cwd(), providerRef: 'github:org/repo#42',
      phase: 'implementing', executionMode: 'batch', status: 'running',
    }));
    expect(runtime.finish).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ status: 'blocked' }));
  });

  it('releases a claimed lease exactly once when cleanup and the run terminalizer race', async () => {
    const { claim, release } = claimed();
    const bundle = providers(vi.fn(async () => claim));
    const subject = runner(bundle) as any;
    subject.runBody = vi.fn(async () => {
      await Promise.all([
        subject.resourceScope.finish({ status: 'failed' }),
        subject.resourceScope.finish({ status: 'crashed' }),
      ]);
      return { success: false };
    });

    await subject.run({ iid: 42, backlogId: '42', session: 'worker-a', targetBranch: 'main', baseBranch: 'main' });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('releases a claim when setup fails after acquisition', async () => {
    const { claim, release } = claimed();
    const bundle = providers(vi.fn(async () => claim));
    const subject = runner(bundle) as any;
    subject.sandboxProviderByName = vi.fn(() => { throw new Error('sandbox setup failed'); });

    await expect(subject.run({ iid: 42, backlogId: '42', session: 'worker-a', targetBranch: 'main', baseBranch: 'main' })).rejects.toThrow('sandbox setup failed');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('archives a claimed runtime when setup fails before a worktree exists', async () => {
    const { claim } = claimed();
    const bundle = providers(vi.fn(async () => claim));
    const runtime = { start: vi.fn(async () => {}), heartbeat: vi.fn(async () => ({})), finish: vi.fn(async () => ({})) };
    const agent = { name: 'claude-code', capabilities: new Set(), createExecution: async () => { throw new Error('not used'); } } as unknown as AgentProvider;
    const subject = new WorkflowRunner(bundle, { agentProvider: agent, runtimeManager: runtime as any, observer }) as any;
    subject.sandboxProviderByName = vi.fn(() => { throw new Error('sandbox setup failed'); });

    await expect(subject.run({ iid: 42, backlogId: '42', session: 'worker-a', targetBranch: 'main', baseBranch: 'main' })).rejects.toThrow('sandbox setup failed');
    expect(runtime.start).toHaveBeenCalledWith(expect.objectContaining({ backlogId: '42', progress: 'claimed' }));
    expect(runtime.finish).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      status: 'blocked', errorSummary: expect.stringContaining('workflow setup failed'),
    }));
  });

  it('does not transition a successful run to verification after lease heartbeat loss', async () => {
    vi.useFakeTimers();
    try {
      const { claim, release } = claimed();
      const leaseError = new Error('lease lost');
      claim.heartbeat = vi.fn(async () => { throw leaseError; });
      const bundle = providers(vi.fn(async () => claim));
      const subject = runner(bundle) as any;
      subject.runBody = vi.fn(async () => {
        await vi.advanceTimersByTimeAsync(1);
        return { success: true };
      });

      await expect(subject.run({ iid: 42, backlogId: '42', session: 'worker-a', targetBranch: 'main', baseBranch: 'main', claimHeartbeatIntervalMs: 1 })).rejects.toBe(leaseError);
      expect(bundle.backlog.transition).toHaveBeenCalledWith('42', 'blocked', expect.anything());
      expect(bundle.backlog.transition).toHaveBeenCalledWith('42', 'blocked', { reason: 'claim heartbeat failed: lease lost' });
      expect(bundle.backlog.setExecutionMode).toHaveBeenCalledWith('42', 'hitl');
      expect(bundle.backlog.transition).not.toHaveBeenCalledWith('42', 'verification', undefined);
      expect(release).toHaveBeenCalledTimes(1);
      expect(subject.resourceScope.ownershipClaims).toEqual([]);
      expect(subject.implementationHandedOff).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases a claim when heartbeat interval setup is invalid', async () => {
    const { claim, release } = claimed();
    const bundle = providers(vi.fn(async () => claim));
    const subject = runner(bundle) as any;

    await expect(subject.run({ iid: 42, backlogId: '42', session: 'worker-a', targetBranch: 'main', baseBranch: 'main', claimHeartbeatIntervalMs: 0 })).rejects.toThrow('heartbeat interval');
    expect(release).toHaveBeenCalledTimes(1);
  });
});
