import { workspaceDataDirectory } from '../../workspace.js';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';
import { simpleGit } from 'simple-git';
import { SignalSchema } from '../../../domain/schemas.js';
import type { AgentTurnWatcher } from '../../../domain/agents/types.js';
import { LocalAgentExecution, LocalSandboxProvider } from './local.js';
import { ClaudeCodeProvider } from '../../../domain/agents/claude-code.js';
import { claudeStatuslineSettingsPath } from '../../../shared/workspace-paths.js';
import { getAfkResourceRegistry } from '../../runtime/resource-registry.js';
import { collectAgentTelemetry } from '../../observability/agent-telemetry.js';

describe('LocalSandboxProvider', () => {
  const metadata = { provider: 'claude-code', transport: 'process' } as const;
  it('provisions a batch sandbox without creating a tmux session', async () => {
    const tmux = { createSession: vi.fn(), waitForPrompt: vi.fn(), killSession: vi.fn() };
    const provider = new LocalSandboxProvider();

    const sandbox = await provider.create({
      worktreePath: process.cwd(),
      session: 'batch-test',
      executionMode: 'batch',
      tmux: tmux as never,
    });

    await sandbox.close();
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(tmux.waitForPrompt).not.toHaveBeenCalled();
    expect(tmux.killSession).not.toHaveBeenCalled();
  });

  it('waits for a session in flight and retains its registry entry until close succeeds', async () => {
    const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-close-'));
    const registry = getAfkResourceRegistry();
    const failure = new Error('tmux termination failed');
    const creation = Promise.withResolvers<{ name: string; window: string }>();
    const tmux = {
      createSession: vi.fn(() => creation.promise),
      sendPrompt: vi.fn(),
      killSession: vi.fn(async () => {}).mockRejectedValueOnce(failure),
      closeSession: vi.fn(),
    };
    const sandbox = await new LocalSandboxProvider().create({
      worktreePath, session: 'interactive-close-test', executionMode: 'interactive', tmux: tmux as never,
    });
    try {
      const start = expect(sandbox.startAgent({
        command: { argv: ['agent'], cwd: worktreePath }, prompt: 'fixture', generation: 1,
        signalType: 'goal_complete', executionMode: 'interactive', metadata,
      })).rejects.toThrow('sandbox already closed');
      await vi.waitFor(() => expect(tmux.createSession).toHaveBeenCalledOnce());
      const closing = sandbox.close();
      expect(sandbox.close()).toBe(closing);
      expect(tmux.killSession).not.toHaveBeenCalled();
      creation.resolve({ name: 'interactive-close-test', window: 'main' });
      await expect(closing).rejects.toBe(failure);
      await start;
      expect(tmux.sendPrompt).not.toHaveBeenCalled();
      expect(registry.listActive(worktreePath)).toHaveLength(1);

      await sandbox.close();
      await sandbox.close();
      expect(tmux.killSession).toHaveBeenCalledTimes(2);
      expect(registry.listActive(worktreePath)).toHaveLength(0);
    } finally {
      creation.resolve({ name: 'interactive-close-test', window: 'main' });
      await sandbox.close();
      await rm(worktreePath, { recursive: true, force: true });
    }
  });

  it('starts interactive work with the provider-built command and tmux prompt', async () => {
    const tmux = {
      createSession: vi.fn(async () => ({})),
      sendPrompt: vi.fn(async () => {}),
      killSession: vi.fn(async () => {}),
      closeSession: vi.fn(),
    };
    const provider = new LocalSandboxProvider();
    const sandbox = await provider.create({
      worktreePath: process.cwd(),
      session: 'interactive-test',
      executionMode: 'interactive',
      metadata,
      tmux: tmux as never,
    });

    await sandbox.startAgent({
      command: { argv: ['agent', '--interactive'], cwd: process.cwd() },
      prompt: 'goal',
      generation: 1,
      signalType: 'goal_complete',
      executionMode: 'interactive',
      metadata,
    });

    expect(tmux.createSession).toHaveBeenCalledWith(
      'interactive-test', process.cwd(), "'agent' '--interactive'", expect.any(String),
    );
    expect(tmux.sendPrompt).toHaveBeenCalledWith(
      process.cwd(), 'interactive-test', 'main', 'goal', 'goal_complete', 'claude-code',
    );
  });

  it('prepares settings for the actual checkout before an interactive Claude step starts', async () => {
    const worktreePath = await mkdtemp(join(tmpdir(), 'afk-interactive-step-'));
    const settingsPath = claudeStatuslineSettingsPath(worktreePath);
    const markerPath = join(workspaceDataDirectory(worktreePath), 'claude-status.json');
    vi.stubEnv('CLAUDE_CONFIG_DIR', await mkdtemp(join(tmpdir(), 'afk-step-config-')));
    try {
      const tmux = {
        createSession: vi.fn(async (_session: string, cwd: string, command: string) => {
          expect(cwd).toBe(worktreePath);
          expect(command).toContain(`'--settings' '${settingsPath}'`);
          expect(JSON.parse(await readFile(settingsPath, 'utf8')).statusLine.command).toContain(markerPath);
          await expect(access(markerPath)).rejects.toMatchObject({ code: 'ENOENT' });
          return {};
        }),
        sendPrompt: vi.fn(),
      };
      const sandbox = await new LocalSandboxProvider().create({ worktreePath, session: 'interactive-step', tmux: tmux as never });
      await new ClaudeCodeProvider().createExecution({ sandbox, worktreePath, executionMode: 'interactive',
        generation: 1, prompt: 'fixture', signalType: 'goal_complete' });
      expect(tmux.createSession).toHaveBeenCalledOnce();
      await expect(access(join(worktreePath, '.claude'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not submit the launch prompt twice for OpenCode', async () => {
    const tmux = {
      createSession: vi.fn(async () => ({})),
      sendPrompt: vi.fn(async () => {}),
      killSession: vi.fn(async () => {}),
      closeSession: vi.fn(),
    };
    const provider = new LocalSandboxProvider();
    const sandbox = await provider.create({
      worktreePath: process.cwd(),
      session: 'opencode-test',
      executionMode: 'interactive',
      tmux: tmux as never,
    });

    await sandbox.startAgent({
      command: { argv: ['opencode', '--auto'], cwd: process.cwd() },
      prompt: 'goal the runner must NOT type',
      generation: 1,
      signalType: 'goal_complete',
      executionMode: 'interactive',
      metadata: { provider: 'opencode', transport: 'process' },
    });

    expect(tmux.createSession).toHaveBeenCalled();
    expect(tmux.sendPrompt).not.toHaveBeenCalled();
  });

  it('still starts interactive flag-fed providers when the tmux client lacks the stability probe', async () => {
    const tmux = {
      createSession: vi.fn(async () => ({})),
      sendPrompt: vi.fn(async () => {}),
      killSession: vi.fn(async () => {}),
      closeSession: vi.fn(),
    };
    const provider = new LocalSandboxProvider();
    const sandbox = await provider.create({
      worktreePath: process.cwd(),
      session: 'opencode-legacy',
      executionMode: 'interactive',
      tmux: tmux as never,
    });

    await expect(sandbox.startAgent({
      command: { argv: ['opencode', '--auto'], cwd: process.cwd() },
      prompt: 'goal',
      generation: 1,
      signalType: 'goal_complete',
      executionMode: 'interactive',
      metadata: { provider: 'opencode', transport: 'process' },
    })).resolves.toBeDefined();
    expect(tmux.sendPrompt).not.toHaveBeenCalled();
  });

  it('persists the Claude Code workspace trust before the agent process starts', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'afk-claude-config-'));
    const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-sandbox-'));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      let trustedAtLaunch = false;
      const tmux = {
        createSession: vi.fn(async () => {
          const config = JSON.parse(await readFile(join(configDir, '.claude.json'), 'utf8')) as {
            projects?: { [key: string]: { hasTrustDialogAccepted?: boolean } };
          };
          trustedAtLaunch = config.projects?.[worktreePath]?.hasTrustDialogAccepted === true;
          return {};
        }),
        sendPrompt: vi.fn(async () => {}),
        killSession: vi.fn(async () => {}),
        closeSession: vi.fn(),
      };
      const provider = new LocalSandboxProvider();
      const sandbox = await provider.create({
        worktreePath,
        session: 'claude-trust-test',
        executionMode: 'interactive',
        metadata,
        tmux: tmux as never,
      });

      await sandbox.startAgent({
        command: { argv: ['claude', '--dangerously-skip-permissions'], cwd: worktreePath },
        prompt: 'goal',
        generation: 1,
        signalType: 'goal_complete',
        executionMode: 'interactive',
        metadata,
      });

      expect(trustedAtLaunch).toBe(true);
    } finally {
      if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    }
  });

  it('does not touch the Claude Code config for other agents', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'afk-claude-config-'));
    const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-sandbox-'));
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      const tmux = {
        createSession: vi.fn(async () => ({})),
        sendPrompt: vi.fn(async () => {}),
        killSession: vi.fn(async () => {}),
        closeSession: vi.fn(),
      };
      const provider = new LocalSandboxProvider();
      const sandbox = await provider.create({
        worktreePath,
        session: 'codex-trust-test',
        executionMode: 'interactive',
        metadata: { provider: 'codex', transport: 'process' },
        tmux: tmux as never,
      });

      await sandbox.startAgent({
        command: { argv: ['codex', 'exec'], cwd: worktreePath },
        prompt: 'goal',
        generation: 1,
        signalType: 'goal_complete',
        executionMode: 'interactive',
        metadata: { provider: 'codex', transport: 'process' },
      });

      await expect(readFile(join(configDir, '.claude.json'), 'utf8')).rejects.toThrow();
    } finally {
      if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
    }
  });

  it('clears a prior completion signal before starting the next interactive phase', async () => {
    const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-sandbox-'));
    await writeFile(
      join(worktreePath, '.afk-signal.json'),
      JSON.stringify({
        type: 'goal_complete',
        timestamp: new Date().toISOString(),
        kind: 'task',
        summary: 'previous phase completed',
      }),
    );
    const tmux = {
      createSession: vi.fn(async () => ({})),
      sendPrompt: vi.fn(async () => {}),
      killSession: vi.fn(async () => {}),
      closeSession: vi.fn(),
    };
    const provider = new LocalSandboxProvider();
    const sandbox = await provider.create({
      worktreePath,
      session: 'interactive-test',
      executionMode: 'interactive',
      tmux: tmux as never,
    });

    await sandbox.startAgent({
      command: { argv: ['agent', '--interactive'], cwd: worktreePath },
      prompt: 'verify acceptance criteria',
      generation: 2,
      signalType: 'goal_complete',
      executionMode: 'interactive',
    });

    await expect(import('../../io/index.js').then(({ readSignal }) => readSignal(worktreePath))).resolves.toBeNull();
  });

  it('clears a stale status marker before launching an interactive session', async () => {
    const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-status-'));
    const statusPath = join(workspaceDataDirectory(worktreePath), 'claude-status.json');
    await mkdir(workspaceDataDirectory(worktreePath), { recursive: true });
    await writeFile(statusPath, '{"stale":true}');
    const tmux = {
      createSession: vi.fn(async () => ({})),
      sendPrompt: vi.fn(async () => {}),
      killSession: vi.fn(async () => {}),
      closeSession: vi.fn(),
    };
    const provider = new LocalSandboxProvider();
    const sandbox = await provider.create({
      worktreePath, session: 'fresh-session', executionMode: 'interactive', tmux: tmux as never,
    });

    await sandbox.startAgent({
      command: { argv: ['agent'], cwd: worktreePath }, prompt: 'goal', generation: 1,
      signalType: 'goal_complete', executionMode: 'interactive',
      metadata,
    });

    await expect(access(statusPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('records the interactive Claude session from the status marker and its shortened transcript', async () => {
    const root = await mkdtemp(join(tmpdir(), 'afk-interactive-transcript-'));
    const previousConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(root, 'config');
    try {
      const worktreePath = join(root, 'project'.repeat(25), 'worktree-branch');
      await mkdir(worktreePath, { recursive: true });
      const statusDir = workspaceDataDirectory(worktreePath);
      await mkdir(statusDir, { recursive: true });
      const cwd = await realpath(worktreePath);
      const sessionId = 'c0ffee11-2222-3333-4444-555566667777';
      const project = join(process.env.CLAUDE_CONFIG_DIR, 'projects', `${cwd.replace(/[/.]/g, '-').slice(0, 200)}-suffix`);
      await mkdir(project, { recursive: true });
      const transcriptPath = join(project, `${sessionId}.jsonl`);
      await writeFile(transcriptPath, JSON.stringify({ cwd, sessionId }));
      await writeFile(join(statusDir, 'claude-status.json'), JSON.stringify({ session_id: sessionId }));
      const execution = new LocalAgentExecution({
        worktreePath, sessionName: 'runner-session', command: { argv: ['claude'], cwd }, generation: 1,
        prompt: 'go', signalType: 'goal_complete', metadata, tmux: {} as never,
      });
      const result = { version: 1, runId: 'run', status: 'completed', provider: 'local', commits: [] } as const;
      await expect(collectAgentTelemetry(execution, { ...result, commits: [] }, 'local')).resolves.toMatchObject({ sessionId, transcriptPath });
    } finally {
      if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousConfig;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('accepts an AC verification completion signal', () => {
    expect(SignalSchema.safeParse({
      type: 'goal_complete',
      timestamp: new Date().toISOString(),
      kind: 'ac_verification',
      result: 'PASS',
      summary: 'acceptance criteria passed',
    }).success).toBe(true);
  });

  it('returns the parsed interactive signal as structured output', async () => {
    const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-execution-'));
    const signal = {
      type: 'goal_complete' as const,
      timestamp: new Date().toISOString(),
      kind: 'task' as const,
      summary: 'acceptance criteria passed',
      failedCriteria: [],
    };
    await writeFile(join(worktreePath, '.afk-signal.json'), JSON.stringify(signal));
    const execution = new LocalAgentExecution({
      worktreePath,
      sessionName: 'interactive-test',
      command: { argv: ['agent'], cwd: worktreePath },
      generation: 1,
      prompt: 'verify acceptance criteria',
      signalType: 'goal_complete',
      metadata: { provider: 'claude-code', transport: 'process' },
      tmux: {} as never,
    });

    expect(execution.metadata).toEqual({ provider: 'claude-code', transport: 'process' });

    await expect(execution.waitForResult()).resolves.toMatchObject({
      status: 'completed',
      structuredOutput: signal,
    });
  });

  describe('agent watchdogs', () => {
    const localExecution = (worktreePath: string, tmux: unknown, turnWatcher?: AgentTurnWatcher) => new LocalAgentExecution({
      worktreePath,
      sessionName: 'watchdog-session',
      command: { argv: ['agent'], cwd: worktreePath },
      generation: 1,
      prompt: 'do the work',
      signalType: 'goal_complete',
      metadata: { provider: 'claude-code', transport: 'process' },
      tmux: tmux as never,
      turnWatcher,
      paneIntervalMs: 1,
      pollIntervalMs: 1,
    });

    it('shares a concurrent kill and retries if tmux termination fails', async () => {
      const failure = new Error('tmux termination failed');
      const tmux = { killSession: vi.fn(async () => {}).mockRejectedValueOnce(failure) };
      const execution = localExecution(process.cwd(), tmux);

      await expect(Promise.allSettled([execution.kill(), execution.kill()])).resolves.toEqual([
        { status: 'rejected', reason: failure }, { status: 'rejected', reason: failure },
      ]);
      expect(tmux.killSession).toHaveBeenCalledOnce();
      await execution.kill();
      await execution.kill();
      expect(tmux.killSession).toHaveBeenCalledTimes(2);
    });

    it('prioritizes the interactive token handoff over a completed Claude turn', async () => {
      const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-handoff-'));
      const workspaceData = workspaceDataDirectory(worktreePath);
      const statusPath = join(workspaceData, 'claude-status.json');
      const reportUsage = (output_tokens: number) => writeFile(statusPath, JSON.stringify({
        session_id: 'native-claude', context_window: { current_usage: { cache_read_input_tokens: 10, output_tokens } },
      }));
      try {
        await mkdir(workspaceData, { recursive: true });
        await reportUsage(1);
        const sendPrompt = vi.fn(async () => {});
        const waitForAnySignal = vi.fn(async () => {
          await reportUsage(5);
          return { type: 'handoff_ready', summary: 'next step' };
        });
        const sendText = vi.fn();
        const execution = localExecution(worktreePath, { sendPrompt, waitForAnySignal, sendText }, {
          check: async () => ({ ended: true, message: 'turn complete' }),
        });
        await expect(execution.waitForResult({ contextHighTokens: 11, handoffTimeoutMs: 500 })).resolves.toMatchObject({
          status: 'context_high', handoffSummary: 'next step', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        });
        expect(sendPrompt).toHaveBeenCalledOnce();
        expect(sendText).not.toHaveBeenCalled();
        expect(waitForAnySignal).toHaveBeenCalledWith('watchdog-session', 'main', ['goal_complete', 'handoff_ready'], worktreePath, 500);
        expect(execution.metadata.threadId).toBe('native-claude');
      } finally {
        await rm(workspaceData, { recursive: true, force: true });
        await rm(worktreePath, { recursive: true, force: true });
      }
    });

    it('fails as soon as the agent session is gone instead of waiting for the hard timeout', async () => {
      const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-gone-'));
      const tmux = {
        hasSession: vi.fn(async () => false),
        capturePane: vi.fn(async () => ''),
        killSession: vi.fn(async () => {}),
        sendKeys: vi.fn(async () => {}),
      };

      const result = await localExecution(worktreePath, tmux)
        .waitForResult({ completionTimeoutMs: 600_000 });

      expect(result.status).toBe('failed');
      expect(result.error).toMatchObject({ code: 'AGENT_GONE' });
    });

    it('reports completion when the agent finished and then quit', async () => {
      const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-quit-'));
      await writeFile(
        join(worktreePath, '.afk-signal.json'),
        JSON.stringify({
          type: 'goal_complete',
          timestamp: new Date().toISOString(),
          kind: 'task',
          summary: 'the agent finished before it exited',
        }),
      );
      const tmux = {
        hasSession: vi.fn(async () => false),
        capturePane: vi.fn(async () => ''),
        killSession: vi.fn(async () => {}),
        sendKeys: vi.fn(async () => {}),
      };

      const result = await localExecution(worktreePath, tmux)
        .waitForResult({ completionTimeoutMs: 600_000 });

      expect(result.status).toBe('completed');
    });

    it('gives up on an agent that has stopped talking', async () => {
      const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-idle-'));
      const tmux = {
        hasSession: vi.fn(async () => true),
        capturePane: vi.fn(async () => 'the same pane, forever'),
        killSession: vi.fn(async () => {}),
        sendKeys: vi.fn(async () => {}),
      };

      const result = await localExecution(worktreePath, tmux)
        .waitForResult({ completionTimeoutMs: 600_000, idleTimeoutMs: 20 });

      expect(result.status).toBe('timed_out');
      expect(result.error).toMatchObject({ code: 'AGENT_IDLE' });
    });

    it('keeps waiting while the agent keeps talking', async () => {
      const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-talking-'));
      let pane = 0;
      const tmux = {
        hasSession: vi.fn(async () => true),
        capturePane: vi.fn(async () => `pane ${pane++}`),
        killSession: vi.fn(async () => {}),
        sendKeys: vi.fn(async () => {}),
      };

      const execution = localExecution(worktreePath, tmux);
      setTimeout(() => {
        void writeFile(
          join(worktreePath, '.afk-signal.json'),
          JSON.stringify({
            type: 'goal_complete',
            timestamp: new Date().toISOString(),
            kind: 'task',
            summary: 'the agent kept going and finished',
          }),
        );
      }, 60);

      const result = await execution.waitForResult({ completionTimeoutMs: 600_000, idleTimeoutMs: 40 });

      expect(result.status).toBe('completed');
    });

    it('ends the run when the agent reports that its turn died', async () => {
      const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-turn-failed-'));
      const tmux = {
        hasSession: vi.fn(async () => true),
        capturePane: vi.fn(async () => 'the terminal is still open'),
        killSession: vi.fn(async () => {}),
        sendKeys: vi.fn(async () => {}),
      };
      const turnWatcher = {
        check: vi.fn(async () => ({ message: 'stream disconnected before completion: error sending request' })),
      };

      const execution = new LocalAgentExecution({
        worktreePath,
        sessionName: 'turn-failed-session',
        command: { argv: ['codex'], cwd: worktreePath },
        generation: 1,
        prompt: 'do the work',
        signalType: 'goal_complete',
        metadata: { provider: 'codex', transport: 'process' },
        tmux: tmux as never,
        paneIntervalMs: 1,
        pollIntervalMs: 1,
        turnWatcher: turnWatcher as never,
      });

      const result = await execution.waitForResult({ completionTimeoutMs: 600_000 });

      expect(result.status).toBe('failed');
      expect(result.error).toMatchObject({
        code: 'AGENT_TURN_FAILED',
        message: 'stream disconnected before completion: error sending request',
      });
    });
  });

  describe('a turn that ended without a result', () => {
    /** A git worktree the agent can commit into. */
    const gitWorktree = async (): Promise<string> => {
      const dir = await mkdtemp(join(tmpdir(), 'afk-local-git-'));
      const git = simpleGit(dir);
      await git.init();
      await git.addConfig('user.email', 'afk@example.test', false, 'local');
      await git.addConfig('user.name', 'AFK Test', false, 'local');
      await writeFile(join(dir, 'README.md'), 'base\n');
      await git.add('README.md');
      await git.commit('base');
      return dir;
    };

    /** The watcher of a turn that ended, and of a turn that is still running. */
    const endedTurn = () => ({ check: vi.fn(async () => ({ message: 'the agent finished its turn', ended: true })) });

    const execution = (worktreePath: string, tmux: unknown, turnWatcher: unknown, nudgeGraceMs = 0) =>
      new LocalAgentExecution({
        worktreePath,
        sessionName: 'ended-turn-session',
        command: { argv: ['claude'], cwd: worktreePath },
        generation: 1,
        prompt: 'do the work',
        signalType: 'goal_complete',
        metadata: { provider: 'claude-code', transport: 'process' },
        tmux: tmux as never,
        paneIntervalMs: 1,
        pollIntervalMs: 1,
        turnWatcher: turnWatcher as never,
        nudgeGraceMs,
      });

    const tmuxFake = (
      sendText?: (session: string, window: string, text: string) => Promise<void>,
      capturePane?: () => string,
    ) => ({
      hasSession: vi.fn(async () => true),
      capturePane: vi.fn(async () => (capturePane ? capturePane() : 'the terminal is still open')),
      killSession: vi.fn(async () => {}),
      sendKeys: vi.fn(async () => {}),
      sendPrompt: vi.fn(async () => {}),
      sendText: vi.fn(sendText ?? (async () => {})),
    });

    it('fails with the missing-result code instead of waiting for the idle timeout', async () => {
      const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-missing-'));
      const tmux = tmuxFake();

      const result = await execution(worktreePath, tmux, endedTurn()).waitForResult({
        completionTimeoutMs: 600_000,
        idleTimeoutMs: 20,
      });

      expect(result.status).toBe('failed');
      expect(result.error).toMatchObject({ code: 'MISSING_RESULT' });
      expect(result.error?.code).not.toBe('AGENT_IDLE');
    });

    it('asks the agent to report its result before calling the run a failure', async () => {
      const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-nudge-'));
      const tmux = tmuxFake();

      await execution(worktreePath, tmux, endedTurn()).waitForResult({ completionTimeoutMs: 600_000 });

      expect(tmux.sendText).toHaveBeenCalledWith(
        'ended-turn-session',
        'main',
        expect.stringContaining('.afk-signal.json'),
      );
    });

    it('completes when the nudged agent reports its result', async () => {
      const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-nudged-'));
      const tmux = tmuxFake(async () => {
        await writeFile(
          join(worktreePath, '.afk-signal.json'),
          JSON.stringify({
            type: 'goal_complete',
            timestamp: new Date().toISOString(),
            kind: 'task',
            summary: 'the agent reported its result after the nudge',
          }),
        );
      });

      const result = await execution(worktreePath, tmux, endedTurn()).waitForResult({ completionTimeoutMs: 600_000 });

      expect(result.status).toBe('completed');
    });

    it('keeps the agent\'s commit and waits for a person when there is one', async () => {
      const worktreePath = await gitWorktree();
      const tmux = tmuxFake();
      const agent = execution(worktreePath, tmux, endedTurn());
      // The baseline is taken before the goal is sent; the agent commits
      // after it.
      await agent.sendPrompt();
      await writeFile(join(worktreePath, 'work.md'), 'done\n');
      await simpleGit(worktreePath).add('work.md');
      await simpleGit(worktreePath).commit('the agent did the work');

      const result = await agent.waitForResult({ completionTimeoutMs: 600_000 });

      expect(result.status).toBe('blocked');
      expect(result.error).toMatchObject({ code: 'MISSING_RESULT' });
      const log = await simpleGit(worktreePath).log();
      expect(log.all.map(commit => commit.message)).toContain('the agent did the work');
      await expect(readFile(join(worktreePath, 'work.md'), 'utf8')).resolves.toBe('done\n');
    });

    it('keeps waiting while the agent\'s turn is still running', async () => {
      const worktreePath = await mkdtemp(join(tmpdir(), 'afk-local-running-'));
      let pane = 0;
      const tmux = tmuxFake(undefined, () => `the agent is still working ${pane++}`);
      const watcher = { check: vi.fn(async () => undefined) };

      const agent = execution(worktreePath, tmux, watcher);
      setTimeout(() => {
        void writeFile(
          join(worktreePath, '.afk-signal.json'),
          JSON.stringify({
            type: 'goal_complete',
            timestamp: new Date().toISOString(),
            kind: 'task',
            summary: 'the agent kept working and finished',
          }),
        );
      }, 60);

      const result = await agent.waitForResult({ completionTimeoutMs: 600_000, idleTimeoutMs: 40 });

      expect(result.status).toBe('completed');
      expect(tmux.sendText).not.toHaveBeenCalled();
    });
  });
});
