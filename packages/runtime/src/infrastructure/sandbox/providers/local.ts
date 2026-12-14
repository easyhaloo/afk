import { workspaceDataDirectory } from '../../workspace.js';
/**
 * Local sandbox provider — wraps git worktree + tmux as a unified Sandbox.
 *
 * Implements the SandboxProvider interface using existing WorktreeManager and
 * TmuxClient components without changing their behavior.
 *
 * Responsibilities:
 * - SandboxProvider.createWorktree() → creates git worktree via WorktreeManager
 * - SandboxProvider.create() → creates tmux session in existing worktree
 * - Sandbox.startAgent() → launches agent via tmux.sendPrompt
 * - AgentExecution → wraps tmux session lifecycle with ExecutionResult
 *
 * Does NOT manage lifecycle modules (isolate, etc.) — those are runner-owned.
 */

import { randomUUID } from 'crypto';
import { promises as fs, realpathSync } from 'fs';
import { isAbsolute, join } from 'path';
import { simpleGit } from 'simple-git';
import { WorktreeManager } from '../../git/index.js';
import { TmuxClient } from '../../tmux/tmux.js';
import { clearSignal, configureStatusline, extractTokenUsage, readClaudeStatus, readSignal, preacceptClaudeProjectTrust, isClaudeCodeArgv, logger } from '../../io/index.js';
import { StreamingAgentExecution } from './streaming.js';
import { normalizeTmuxSessionName } from '../../tmux/session-name.js';
import {
  type SandboxProvider,
  type Sandbox,
  type SandboxOptions,
  type SandboxCapability,
  type AgentStartOptions,
  type AgentExecution,
  type ExecutionEvent,
  type ExecutionResult,
  type InterruptReason,
  type CaptureOptions,
  type ResumeOptions,
  type SandboxProviderName,
  type IsolationLevel,
  type WorktreeInfo,
} from '../types.js';
import type { AgentCommand, AgentExecutionMetadata, SessionSnapshot, TokenUsage } from '../../../domain/agents/types.js';
import { ActivityWatch } from '../../../domain/agents/activity.js';
import { readAgentTelemetry } from '../../observability/agent-telemetry.js';
import { CodexTurnWatcher } from '../../../infrastructure/codex/turn-failure.js';
import { ClaudeTurnWatcher } from '../../../infrastructure/claude/turn-watcher.js';
import type { AgentTurnWatcher } from '../../../domain/agents/types.js';
import { getAfkResourceRegistry, workspaceRootForWorktree } from '../../runtime/resource-registry.js';
import { claudeTranscriptPath } from '../../../shared/agent-transcript-path.js';
import { repositoryClaimIds } from '../../git/repository-lease.js';

const SANDBOX_CAPABILITIES: ReadonlySet<SandboxCapability> = new Set([
  'streaming-exec',
  'interrupt-process',
  'kill-process',
  'persistent-filesystem',
  'copy-files',
  'session-transfer',
] as const);

const ISOLATION_LEVEL: IsolationLevel = 'workspace';

/**
 * How often the idle watchdog reads the terminal.
 *
 * Reading the pane is a tmux round trip, and the watchdog only needs to
 * know whether anything changed — not how often it changed.
 */
const IDLE_PANE_INTERVAL_MS = 5_000;

/**
 * How often the completion loop polls for the signal file.
 */
const POLL_INTERVAL_MS = 2_000;

/**
 * How long AFK waits for a nudged agent to report its result.
 *
 * The agent's turn is over and it wrote no completion signal. The work may
 * well be done — the report is what is missing — so AFK asks once before it
 * calls the run a failure. The grace stays well inside the two minutes an
 * operator is willing to wait for a verdict.
 */
const NUDGE_GRACE_MS = 60_000;

/**
 * What AFK says when it asks a finished agent to report its result.
 */
const NUDGE_TEXT = [
  'AFK has not received a completion signal for this task.',
  'Write .afk-signal.json now: result PASS with a summary when the work is done,',
  'or result FAIL with a summary that says what blocked you.',
].join(' ');

/**
 * Local sandbox backed by git worktree + tmux.
 *
 * Wraps WorktreeManager and TmuxClient. Does NOT own the WorktreeManager
 * lifecycle (that is runner-owned via lifecycle hooks) — only manages
 * the tmux session within an existing worktree.
 */
export class LocalSandbox implements Sandbox {
  get localProcessWorkspace(): boolean { return !this.analysis; }
  readonly id: string;
  readonly worktreePath: string;
  readonly workspacePath: string;
  private readonly tmux: TmuxClient;
  private readonly sessionName: string;
  private readonly processOwner = randomUUID();
  private readonly branch?: string;
  private readonly workspaceRoot: string;
  private readonly runtimeRunId?: string;
  private readonly analysis?: { executable: string; sessionId: string; verifyExecutable(): void };
  private _closed = false;
  private sessionCreation?: Promise<void>;
  private sessionCreationAttempted = false;
  private closing?: Promise<void>;

  constructor(opts: {
    id: string;
    worktreePath: string;
    sessionName: string;
    branch?: string;
    tmux?: TmuxClient;
    workspaceRoot?: string;
    runtimeRunId?: string;
    analysis?: LocalSandbox['analysis'];
  }) {
    this.id = opts.id;
    this.worktreePath = opts.worktreePath;
    this.workspacePath = opts.worktreePath; // local: workspace == worktree
    this.tmux = opts.tmux as TmuxClient;
    this.sessionName = normalizeTmuxSessionName(opts.sessionName);
    this.branch = opts.branch;
    this.workspaceRoot = opts.workspaceRoot ?? workspaceRootForWorktree(opts.worktreePath);
    this.runtimeRunId = opts.runtimeRunId;
    this.analysis = opts.analysis;
  }

  async startAgent(options: AgentStartOptions): Promise<AgentExecution> {
    if (this._closed) throw new Error('sandbox already closed');
    const analysis = this.analysis;
    if (analysis && (!isAbsolute(analysis.executable)
      || options.executionMode !== 'batch' || options.command.argv[0] !== 'claude')) throw new Error('analysis_unsupported');

    // Batch mode: spawn child process directly, parse stream-json stdout.
    // No tmux involvement; StreamingAgentExecution manages its own process.
    if (options.executionMode === 'batch') {
      const execution = new StreamingAgentExecution({
        command: analysis ? { ...options.command, argv: [analysis.executable, ...options.command.argv.slice(1)] } : options.command,
        prompt: options.prompt,
        signalType: options.signalType,
        worktreePath: this.worktreePath,
        sessionId: this.sessionName,
        metadata: options.metadata,
        parseLine: options.parseLine,
        analysisSessionId: analysis?.sessionId,
      });
      analysis?.verifyExecutable();
      execution.start();
      return execution;
    }

    if (options.executionMode !== 'interactive') throw new Error('execution mode is required');
    if (!this.tmux) throw new Error('interactive local execution requires tmux');
    await clearSignal(this.worktreePath);
    if (this._closed) throw new Error('sandbox already closed');
    this.sessionCreation ??= this.createInteractiveSession(options);
    const creation = this.sessionCreation;
    await creation;
    if (this._closed) throw new Error('sandbox already closed');

    // Interactive mode (default): use tmux session to drive the agent.
    const execution = new LocalAgentExecution({
      worktreePath: this.worktreePath,
      sessionName: this.sessionName,
      processOwner: this.processOwner,
      onStop: () => { if (this.sessionCreation === creation) this.sessionCreation = undefined; },
      command: options.command,
      generation: options.generation,
      prompt: options.prompt,
      signalType: options.signalType,
      metadata: options.metadata,
      tmux: this.tmux,
    });
    await execution.sendPrompt();
    return execution;
  }

  private async createInteractiveSession(options: AgentStartOptions): Promise<void> {
    const isClaude = isClaudeCodeArgv(options.command.argv);
    if (isClaude) await configureStatusline(this.worktreePath);
    // The marker belongs to a Claude process, not the worktree. A prior
    // phase's file must not make a freshly-created tmux session look ready.
    await fs.unlink(join(workspaceDataDirectory(this.worktreePath), 'claude-status.json')).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
    // Claude Code blocks on a "Quick safety check" dialog in any directory it
    // has never seen — which is every fresh worktree. The dialog stops the
    // statusline from rendering and turns the run into a false
    // `blocked/hitl`. Persist the trust answer before the process starts.
    if (isClaude) {
      const trust = await preacceptClaudeProjectTrust(this.worktreePath);
      if (!trust.trusted) {
        logger.warn(
          { worktree: this.worktreePath, configFilePath: trust.configFilePath },
          'claude workspace trust could not be pre-accepted',
        );
      }
    }
    if (this._closed) throw new Error('sandbox already closed');
    const repositoryClaims = repositoryClaimIds();
    if (repositoryClaims.length) getAfkResourceRegistry().register({
      workspacePath: this.workspaceRoot, runId: this.runtimeRunId, worktreePath: this.worktreePath,
      kind: 'tmux', origin: 'local-sandbox', name: this.sessionName, metadata: { repositoryClaims, processOwner: this.processOwner },
    });
    this.sessionCreationAttempted = true;
    const created = await this.tmux.createSession(this.sessionName, this.worktreePath, options.command.argv.map(shellQuote).join(' '), this.processOwner);
    if (repositoryClaims.length) await this.tmux.setSessionOwnership(this.sessionName, repositoryClaims.join(','));
    const paneId = created.paneId
      ?? await this.tmux.firstPaneId?.(created.name, created.window).catch(() => undefined);
    getAfkResourceRegistry().register({
      workspacePath: this.workspaceRoot,
      runId: this.runtimeRunId,
      worktreePath: this.worktreePath,
      kind: 'tmux',
      origin: 'local-sandbox',
      name: this.sessionName,
      detail: 'interactive tmux session',
      metadata: {
        repositoryClaims,
        processOwner: this.processOwner,
        branch: this.branch,
        generation: options.generation,
        ...(paneId
          ? { tmuxSession: created.name, tmuxWindowName: created.window, tmuxPaneId: paneId }
          : {}),
      },
    });
  }

  close(): Promise<void> {
    this._closed = true;
    return this.closing ??= this.closeInteractiveSession().catch(error => {
      this.closing = undefined;
      throw error;
    });
  }

  private async closeInteractiveSession(): Promise<void> {
    await this.sessionCreation?.catch(() => undefined);
    if (!this.sessionCreationAttempted) return;
    await this.tmux.killSession(this.sessionName, this.processOwner);
    getAfkResourceRegistry().markClosed({
      workspacePath: this.workspaceRoot,
      worktreePath: this.worktreePath,
      kind: 'tmux',
      origin: 'local-sandbox',
      name: this.sessionName,
    });
    this.tmux.closeSession();
  }
}

/**
 * Execution inside a LocalSandbox — wraps tmux session operations.
 *
 * Sends prompt via tmux.sendPrompt(), then waits for result by polling:
 * - Signal file (goal_complete) → status: completed
 * - Token threshold reached → status: context_high
 * - Hard timeout → status: timed_out
 * - interrupt() called → status: aborted
 *
 * interrupt() sends Ctrl-C to tmux; kill() force-terminates the session.
 */
export class LocalAgentExecution implements AgentExecution {
  readonly id: string;
  readonly sessionId?: string;
  readonly metadata: AgentExecutionMetadata;
  private readonly worktreePath: string;
  private readonly sessionName: string;
  private readonly processOwner?: string;
  private readonly tmux: TmuxClient;
  private readonly generation: number;
  private readonly prompt: string;
  private readonly signalType: 'goal_complete';
  private readonly paneIntervalMs: number;
  private readonly pollIntervalMs: number;
  /**
   * The agent says in its own records when a turn ended or died. The terminal
   * stays open after that, so nothing about the process would tell us the
   * turn is over.
   */
  private readonly turnWatcher: AgentTurnWatcher | undefined;
  /**
   * The commit the worktree was at when the run started.
   *
   * A commit that was not there then is the agent's work, and it is what
   * separates "the agent did nothing" from "the agent did the work and
   * forgot to report it".
   */
  private readonly startHead: Promise<string | undefined>;
  /** How long a nudged agent may take to report its result. */
  private readonly nudgeGraceMs: number;
  /** True once AFK has asked the agent to report its result. */
  private nudged = false;
  /** When the nudge's grace period ends. */
  private nudgeDeadline = 0;
  private promptStartedAt?: number;
  private done = false;
  private stopping?: Promise<void>;
  private readonly onStop?: () => void;
  private interruptAcked = false;

  constructor(opts: {
    worktreePath: string;
    sessionName: string;
    processOwner?: string;
    onStop?: () => void;
    command: AgentCommand;
    generation: number;
    prompt: string;
    signalType: 'goal_complete';
    metadata: AgentExecutionMetadata;
    tmux: TmuxClient;
    /** How often the idle watchdog reads the terminal. */
    paneIntervalMs?: number;
    /** How often the completion loop polls for the signal file. */
    pollIntervalMs?: number;
    /** How to tell that the agent's turn ended or died. */
    turnWatcher?: AgentTurnWatcher;
    /** How long a nudged agent may take to report its result. */
    nudgeGraceMs?: number;
  }) {
    this.id = randomUUID();
    this.worktreePath = opts.worktreePath;
    this.sessionName = opts.sessionName;
    this.processOwner = opts.processOwner;
    this.onStop = opts.onStop;
    this.tmux = opts.tmux;
    this.generation = opts.generation;
    this.prompt = opts.prompt;
    this.signalType = opts.signalType;
    this.sessionId = opts.sessionName;
    this.metadata = opts.metadata;
    this.paneIntervalMs = opts.paneIntervalMs ?? IDLE_PANE_INTERVAL_MS;
    this.pollIntervalMs = opts.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.turnWatcher = opts.turnWatcher ?? defaultTurnWatcher(opts.metadata?.provider);
    this.nudgeGraceMs = opts.nudgeGraceMs ?? NUDGE_GRACE_MS;
    this.startHead = readHeadSha(opts.worktreePath);
  }

  /** Send the goal to the tmux session — called by LocalSandbox.startAgent(). */
  async sendPrompt(): Promise<void> {
    if (this.metadata?.provider === 'opencode') return;

    // The baseline has to be taken before the agent can commit anything.
    await this.startHead;
    this.promptStartedAt = Date.now();

    // `sendGoal` is retained as a narrow compatibility seam for injected
    // legacy tmux fakes and older embedders; production TmuxClient exposes
    // sendPrompt as the canonical operation.
    if (typeof (this.tmux as any).sendPrompt === 'function') {
      await this.tmux.sendPrompt(this.worktreePath, this.sessionName, 'main', this.prompt, this.signalType, this.metadata?.provider ?? 'claude-code');
    } else if (typeof (this.tmux as any).sendGoal === 'function') {
      await (this.tmux as any).sendGoal(this.worktreePath, this.sessionName, 'main', this.prompt, this.signalType);
    } else {
      throw new Error('tmux client does not support prompt dispatch');
    }
  }

  async waitForEvent(): Promise<ExecutionEvent | null> {
    // Local tmux does not have a streaming event API — this is a placeholder
    // for provider-specific streaming (Phase 3). Returns null until implemented.
    return null;
  }

  async waitForResult(options?: {
    completionTimeoutMs?: number;
    contextHighTokens?: number;
    handoffTimeoutMs?: number;
    idleTimeoutMs?: number;
  }): Promise<ExecutionResult> {
    const completionTimeoutMs = options?.completionTimeoutMs ?? 600_000;
    const contextHighTokens = options?.contextHighTokens ?? Infinity;
    const idleTimeoutMs = options?.idleTimeoutMs;
    const start = Date.now();
    const activity = new ActivityWatch();
    let lastPaneRead = 0;

    // eslint-disable-next-line no-constant-condition
    while (true) {
      // Check for interrupt-acked flag set by interrupt()
      if (this.interruptAcked) {
        this.interruptAcked = false;
        return {
          version: 1,
          runId: this.id,
          status: 'aborted',
          provider: 'local',
          sessionId: this.sessionId,
          commits: [],
          branch: this.sessionName,
        };
      }

      // Check hard timeout
      if (Date.now() - start >= completionTimeoutMs) {
        this.done = true;
        return {
          version: 1,
          runId: this.id,
          status: 'timed_out',
          provider: 'local',
          sessionId: this.sessionId,
          commits: [],
          branch: this.sessionName,
          diagnostics: {
            timeout: {
              kind: 'completion',
              budgetMs: completionTimeoutMs,
              idleMs: activity.idleMs(),
              lastActivityAt: activity.lastActivityAt(),
            },
          },
        };
      }

      // Check for completion signal first (agent writes .afk-signal.json on goal_complete).
      // Completion must take priority over context_high: if goal is done, return immediately.
      try {
        const sig = await readSignal(this.worktreePath);
        if (sig?.type === 'goal_complete') {
          const usage = await this.finalUsage();
          this.done = true;
          return {
            version: 1,
            runId: this.id,
            status: 'completed',
            provider: 'local',
            sessionId: this.metadata.threadId ?? this.id,
            commits: [],
            branch: this.sessionName,
            structuredOutput: sig,
            usage,
          };
        }
      } catch { /* ignore */ }

      const verdict = await this.turnWatcher?.check(this.worktreePath, this.promptStartedAt ?? start);
      if (verdict && !verdict.ended) {
        this.done = true;
        return {
          version: 1,
          runId: this.id,
          status: 'failed',
          provider: 'local',
          sessionId: this.sessionId,
          commits: [],
          branch: this.sessionName,
          error: {
            code: 'AGENT_TURN_FAILED',
            message: verdict.message,
          },
        };
      }

      // The agent lives in a tmux session, and the session goes when the
      // agent exits — a crashed TUI, a disconnected stream. A session that
      // is gone will never write a completion signal, so waiting for one
      // waits until the hard timeout.
      //
      // This runs *after* the signal check on purpose: an agent that
      // finished and quit leaves both a signal and no session, and that
      // run is a success, not a corpse.
      if (typeof this.tmux.hasSession === 'function' && !(await this.tmux.hasSession(this.sessionName))) {
        this.done = true;
        return {
          version: 1,
          runId: this.id,
          status: 'failed',
          provider: 'local',
          sessionId: this.sessionId,
          commits: [],
          branch: this.sessionName,
          error: {
            code: 'AGENT_GONE',
            message: `the agent session ${this.sessionName} ended before it reported completion`,
          },
        };
      }

      const usage = await this.readUsage();
      if (usage && usage.totalTokens >= contextHighTokens) {
        const request = 'AFK Token 阈值已达到。请立即停止新增工作并保存进度。已完成则提交原定完成信号，否则运行 afk dev signal handoff-ready --summary "已完成事项、未完成事项、下一步"（替换为实际进度）。';
        let signal: Awaited<ReturnType<TmuxClient['waitForAnySignal']>> = null;
        try {
          await this.tmux.sendPrompt(this.worktreePath, this.sessionName, 'main', request, 'handoff_ready', this.metadata.provider);
          signal = await this.tmux.waitForAnySignal(this.sessionName, 'main', ['goal_complete', 'handoff_ready'], this.worktreePath, options?.handoffTimeoutMs ?? 60_000);
        } catch (error) {
          logger.warn({ session: this.sessionName, error }, 'agent did not acknowledge handoff');
        }
        signal = await readSignal(this.worktreePath).catch(() => null) ?? signal;
        const finalUsage = await this.finalUsage(usage);
        return {
          version: 1,
          runId: this.id,
          status: signal?.type === 'goal_complete' ? 'completed' : 'context_high',
          provider: 'local',
          sessionId: this.metadata.threadId ?? this.id,
          usage: finalUsage,
          commits: [],
          branch: this.sessionName,
          ...(signal?.type === 'goal_complete' ? { structuredOutput: signal } : {}),
          ...(signal?.type === 'handoff_ready' ? { handoffSummary: signal.summary } : {}),
        };
      }

      if (verdict?.ended) {
        // The agent handed the turn back and reported nothing. The work
        // may be done, so AFK asks once before it calls the run a failure.
        if (!this.nudged) {
          this.nudged = true;
          this.nudgeDeadline = Date.now() + this.nudgeGraceMs;
          await this.nudgeForSignal();
          await this.sleep(this.pollIntervalMs);
          continue;
        }
        if (Date.now() < this.nudgeDeadline) {
          await this.sleep(this.pollIntervalMs);
          continue;
        }
        this.done = true;
        return await this.missingResult(verdict.message);
      }

      // The idle watchdog: an agent that says nothing for too long is not
      // working, and the pane is what it says it with.
      if (idleTimeoutMs !== undefined && idleTimeoutMs > 0) {
        const now = Date.now();
        if (now - lastPaneRead >= this.paneIntervalMs) {
          lastPaneRead = now;
          let pane = '';
          try {
            pane = await this.tmux.capturePane(this.sessionName, 'main', { lines: 50, history: 100 });
          } catch { /* an unreadable pane is not evidence of an idle agent */ }
          activity.observe(pane);
          if (activity.idleMs() >= idleTimeoutMs) {
            this.done = true;
            return {
              version: 1,
              runId: this.id,
              status: 'timed_out',
              provider: 'local',
              sessionId: this.sessionId,
              commits: [],
              branch: this.sessionName,
              error: {
                code: 'AGENT_IDLE',
                message: `the agent produced no output for ${Math.round(idleTimeoutMs / 1000)}s`,
              },
              diagnostics: {
                timeout: {
                  kind: 'idle',
                  budgetMs: idleTimeoutMs,
                  idleMs: activity.idleMs(),
                  lastActivityAt: activity.lastActivityAt(),
                },
              },
            };
          }
        }
      }

      await this.sleep(this.pollIntervalMs);
    }
  }

  /**
   * Ask the agent to report its result.
   *
   * The agent's turn is over and it wrote no completion signal. The work may
   * well be done — the report is what is missing — so AFK asks once before
   * it calls the run a failure.
   */
  private async nudgeForSignal(): Promise<void> {
    try {
      await (this.tmux as any).sendText?.(this.sessionName, 'main', NUDGE_TEXT);
    } catch (error) {
      logger.warn({ session: this.sessionName, error }, 'could not ask the agent to report its result');
    }
  }

  /**
   * The run ended without a completion signal.
   *
   * A commit the agent made is work a person can look at, so the run stops
   * in the state that waits for a person instead of throwing the work away.
   */
  private async missingResult(message: string): Promise<ExecutionResult> {
    const committed = await this.hasAgentCommit();
    const usage = await this.finalUsage();
    return {
      version: 1,
      runId: this.id,
      status: committed ? 'blocked' : 'failed',
      provider: 'local',
      sessionId: this.metadata.threadId ?? this.sessionId,
      usage,
      commits: [],
      branch: this.sessionName,
      error: { code: 'MISSING_RESULT', message },
    };
  }

  /** True when the agent committed work the run started without. */
  private async hasAgentCommit(): Promise<boolean> {
    const start = await this.startHead;
    if (!start) return false;
    const now = await readHeadSha(this.worktreePath);
    return now !== undefined && now !== start;
  }

  async interrupt(_reason: InterruptReason): Promise<void> {
    if (this.done) return;
    try {
      await this.tmux.sendKeys(this.sessionName, 'main', 'C-c');
      this.interruptAcked = true;
    } catch {
      // Session gone → treat as dead
      this.interruptAcked = true;
      this.done = true;
    }
  }

  async kill(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.done) return;
    this.stopping = this.tmux.killSession(this.sessionName, this.processOwner).then(() => {
      this.done = true;
      this.onStop?.();
    }).finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  async captureOutput(options?: CaptureOptions): Promise<string> {
    const { lines = 50, history = 100 } = options ?? {};
    return this.tmux.capturePane(this.sessionName, 'main', { lines, history });
  }

  private async readUsage(): Promise<TokenUsage | undefined> {
    if (this.metadata.provider !== 'claude-code') return undefined;
    const status = await readClaudeStatus(this.worktreePath);
    if (status?.session_id) this.metadata.threadId = status.session_id;
    if (!status?.context_window?.current_usage) return undefined;
    const { input, output, cacheCreation, cacheRead, total } = extractTokenUsage(status);
    return { inputTokens: input + cacheCreation + cacheRead, outputTokens: output, totalTokens: total };
  }

  private async finalUsage(previous?: TokenUsage): Promise<TokenUsage | undefined> {
    const statusUsage = await this.readUsage() ?? previous;
    const transcriptPath = this.metadata.provider === 'claude-code' && this.metadata.threadId ? await this.telemetryPath : undefined;
    if (!transcriptPath) return statusUsage;
    const usage = await readAgentTelemetry({ provider: 'claude-code', transcriptPath, sandboxKind: 'local' });
    return usage && usage.totalTokens >= (statusUsage?.totalTokens ?? 0) ? usage : statusUsage;
  }

  async captureSession(): Promise<SessionSnapshot | undefined> {
    try {
      const output = await this.tmux.capturePane(this.sessionName, 'main', {
        lines: 200,
        history: 500,
      });
      const usage = await this.readUsage();
      return {
        sessionId: this.metadata.threadId ?? this.sessionId ?? this.id,
        generation: this.generation,
        checkpoint: null, // tmux does not support native session checkpoint
        summary: output,
        usage: usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        capturedAt: new Date().toISOString(),
      };
    } catch {
      return undefined;
    }
  }

  async resume(_options: ResumeOptions): Promise<AgentExecution> {
    // Resume logic (reading handoff doc, rebuilding prompt) is runner-owned.
    // This throws until Phase 3/4 implements native session restore.
    throw new Error(
      'LocalAgentExecution.resume not yet implemented — runner must inject handoff text',
    );
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  get telemetryPath(): Promise<string | undefined> {
    return readClaudeStatus(this.worktreePath).then(status => {
      const sessionId = this.metadata.threadId ?? status?.session_id ?? this.sessionId;
      return sessionId ? claudeTranscriptPath(this.worktreePath, sessionId) : undefined;
    });
  }
}

/**
 * Options for LocalSandboxProvider.createWorktree()
 */
export interface LocalWorktreeOptions {
  iid: number;
  baseBranch: string;
  baseDir?: string;
}

/**
 * Local sandbox provider — creates LocalSandbox instances backed by
 * WorktreeManager + TmuxClient.
 *
 * Worktree lifecycle: runner calls createWorktree() before lifecycle hooks,
 * then create() to set up tmux after lifecycle hooks run.
 * This ordering allows modules (e.g., isolate) to run between worktree
 * creation and tmux session creation.
 */
export class LocalSandboxProvider implements SandboxProvider {
  readonly name: SandboxProviderName = 'local';
  readonly isolation: IsolationLevel = ISOLATION_LEVEL;
  readonly capabilities: ReadonlySet<SandboxCapability> = SANDBOX_CAPABILITIES;

  private readonly worktreeManager: WorktreeManager;

  constructor(worktreeManager: WorktreeManager = new WorktreeManager()) {
    this.worktreeManager = worktreeManager;
  }

  /**
   * Create a git worktree for the given issue.
   * Call this BEFORE lifecycle modules run; call create() AFTER.
   */
  async createWorktree(options: LocalWorktreeOptions): Promise<WorktreeInfo> {
    const wt = await this.worktreeManager.create(
      options.iid,
      options.baseBranch,
      options.baseDir,
    );
    return { iid: wt.iid, path: wt.path, branch: wt.branch };
  }

  /**
   * Provision a sandbox in an existing worktree. Agent launch is deferred to
   * LocalSandbox.startAgent so batch execution never touches tmux.
   * The worktree must already exist (created by createWorktree() or runner).
   *
   * Note: the TmuxClient passed in SandboxOptions must be the same instance
   * the HandoffCoordinator uses, so session lifecycle is coherent.
   */
  async create(options: SandboxOptions): Promise<Sandbox> {
    const { worktreePath, session, branch, tmux } = options;

    // Verify worktree exists
    try {
      await fs.access(worktreePath);
    } catch {
      throw new Error(
        `LocalSandboxProvider: worktree does not exist at ${worktreePath}`,
      );
    }

    return new LocalSandbox({
      id: randomUUID(),
      worktreePath,
      sessionName: session,
      branch,
      tmux,
      workspaceRoot: options.workspaceRoot,
      runtimeRunId: options.runtimeRunId,
    });
  }
}

/**
 * The watcher that reads an agent's own record of its turn.
 *
 * Each agent writes that record somewhere different, and only the agents AFK
 * can read get a watcher: a provider whose record AFK cannot read keeps its
 * previous behaviour.
 */
function defaultTurnWatcher(provider: string | undefined): AgentTurnWatcher | undefined {
  if (provider === 'codex') return new CodexTurnWatcher();
  if (provider === 'claude-code') return new ClaudeTurnWatcher();
  return undefined;
}

/**
 * The commit a worktree is at.
 *
 * Undefined when the worktree is not a git repository — the run then has no
 * commits of its own to tell apart.
 */
async function readHeadSha(worktreePath: string): Promise<string | undefined> {
  try {
    const head = await simpleGit(worktreePath).revparse(['HEAD']);
    return head.trim() || undefined;
  } catch {
    return undefined;
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
