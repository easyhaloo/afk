/**
 * Batch-mode agent execution — streams and parses stdout for structured output.
 *
 * Per ADR-0014, batch mode uses `--print --output-format stream-json` and parses
 * the stdout event stream directly, rather than relying on tmux + signal file polling.
 *
 * The execution:
 * 1. Spawns the agent as a detached child process (no tmux)
 * 2. Collects and parses stdout line-by-line as stream-json events
 * 3. Emits ExecutionEvents for usage/result/error as they arrive
 * 4. Returns ExecutionResult when goal_complete is detected
 *
 * Unlike LocalAgentExecution (interactive mode), this class does NOT use tmux
 * or signal files — completion is detected purely via the stream-json output.
 */

import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { randomUUID } from 'crypto';
import { StringDecoder } from 'node:string_decoder';
import type { AgentToolCallSummary } from '@afk/core';
import type {
  AgentCommand,
  AgentEvent,
  AgentExecutionMetadata,
  TokenUsage,
  SessionSnapshot,
} from '../../../domain/agents/types.js';
import type {
  AgentExecution,
  ExecutionEvent,
  ExecutionResult,
  InterruptReason,
  CaptureOptions,
  ResumeOptions,
} from '../types.js';
import { extractGoalComplete } from '../../../shared/goal-complete.js';
import { collectAgentToolEvent } from '../../../domain/agents/tool-telemetry.js';
import { toTokenUsage } from '../../../domain/agents/claude-code.js';
import { HANDOFF_REQUEST, extractHandoffSummary } from '../../../domain/agents/handoff-message.js';
import { ActivityWatch } from '../../../domain/agents/activity.js';
import { claudeTranscriptPath } from '../../../shared/agent-transcript-path.js';
import { spawnGuardedAnalysis } from './analysis-process-guard.js';
import { createCopilotUsageReport } from './copilot-usage.js';

const OUTPUT_DRAIN_TIMEOUT_MS = 1000;

export class StreamingAgentExecution implements AgentExecution {
  readonly id: string;
  readonly sessionId?: string;
  readonly metadata: AgentExecutionMetadata;

  private readonly command: AgentCommand;
  private readonly prompt: string;
  private readonly signalType: 'goal_complete';
  private readonly worktreePath: string;
  private readonly parseLine?: (line: string) => AgentEvent[];
  private readonly analysisSessionId?: string;
  /** Mutable metadata so providers can update fields (e.g. threadId) after start. */
  private _mutableMetadata: AgentExecutionMetadata;

  private proc: ChildProcess | null = null;
  private copilotReport?: ReturnType<typeof createCopilotUsageReport>;
  private readonly processOwner = randomUUID();
  private done = false;
  private closedCleanly = false;
  private stopping?: Promise<void>;
  private readonly signalledDescendants = new Map<number, string>();
  private interruptAcked = false;
  private exitCode: number | undefined;
  private error: ExecutionResult['error'] | undefined;
  private structuredOutput: unknown;
  private usage: TokenUsage | undefined;
  private contextTokens?: number;
  private completedTurnUsage?: TokenUsage;
  private readonly tools = new Map<string, AgentToolCallSummary>();
  private readonly stdoutDecoder = new StringDecoder('utf8');
  private readonly stderrDecoder = new StringDecoder('utf8');
  private stdoutBuffer = '';
  private parsedStdoutLine?: string;
  private stdoutTail = '';
  private stderrBuffer = '';
  private outputSequence = 0;
  private lastResultOutput = '';
  private outputDrainTimer?: ReturnType<typeof setTimeout>;
  private readonly claudeStreamInput: boolean;
  private contextHighTokens = Infinity;
  private handoffTimeoutMs = 60_000;
  private handoffDeadline?: number;
  private handoffSummary?: string;
  private liveUsage?: TokenUsage;
  private currentUsage?: TokenUsage;

  constructor(opts: {
    command: AgentCommand;
    prompt: string;
    signalType: 'goal_complete';
    worktreePath: string;
    sessionId?: string;
    metadata: AgentExecutionMetadata;
    parseLine?: (line: string) => AgentEvent[];
    analysisSessionId?: string;
  }) {
    this.id = randomUUID();
    this.sessionId = opts.sessionId;
    this._mutableMetadata = opts.metadata;
    this.metadata = this._mutableMetadata;
    this.command = opts.command;
    this.prompt = opts.prompt;
    this.signalType = opts.signalType;
    this.worktreePath = opts.worktreePath;
    this.parseLine = opts.parseLine;
    this.analysisSessionId = opts.analysisSessionId;
    this.claudeStreamInput = opts.analysisSessionId === undefined && opts.metadata.provider === 'claude-code' && opts.command.argv.includes('--print');
  }

  /**
   * Spawn the agent process and start streaming stdout.
   * Called by Sandbox.startAgent(); do not call twice.
   */
  start(): void {
    if (this.proc) return;

    // prompt already contains the `/goal ` prefix (from the template).
    const argv = [...this.command.argv];
    if (this.metadata.provider === 'copilot' && argv[0] === 'copilot') {
      this.copilotReport = createCopilotUsageReport();
      argv.push('--usage-output-file', this.copilotReport.path);
    }

    if (this.claudeStreamInput) argv.push('--input-format', 'stream-json', '--include-partial-messages');

    const cwd = this.command.cwd ?? this.worktreePath;
    const spawnOptions: SpawnOptions = {
      cwd,
      env: { ...process.env, ...this.command.env, PWD: cwd, AFK_EXECUTION_OWNER: this.processOwner },
      stdio: ['pipe', 'pipe', 'pipe'],
      // A provider command may be a shell wrapper (Claude's macOS shim is one)
      // and can spawn a real agent child. Put the whole tree in one process
      // group so timeout/interrupt cleanup cannot leave the agent orphaned.
      detached: process.platform !== 'win32',
    };
    this.proc = this.analysisSessionId !== undefined
      ? spawnGuardedAnalysis(argv, spawnOptions)
      : spawn(argv[0]!, argv.slice(1), spawnOptions);

    // Send prompt via stdin
    if (this.proc.stdin) {
      this.proc.stdin.on('error', () => {
        if (this.claudeStreamInput && this.handoffDeadline !== undefined) return;
        this.error ??= { code: 'STDIN_ERROR', message: 'Agent input pipe closed before prompt delivery' };
        this.done = true;
        this.terminateProcess();
      });
      if (this.claudeStreamInput) this.sendUserMessage(this.prompt);
      else this.proc.stdin.end(`${this.prompt}\n`);
    }

    if (this.proc.stdout) {
      this.proc.stdout.on('data', (chunk: Buffer) => {
        this.outputSequence++;
        const text = this.stdoutDecoder.write(chunk);
        this.stdoutBuffer += text;
        this.stdoutTail = (this.stdoutTail + text).slice(-4000);
        this.drainStdoutLines();
        if (this.analysisSessionId === undefined) this.completeFromBufferedSignal();
      });
    }

    if (this.proc.stderr) {
      this.proc.stderr.on('data', (chunk: Buffer) => {
        this.outputSequence++;
        // Stream-json errors may appear on stderr; treat as text events
        this.stderrBuffer += this.stderrDecoder.write(chunk);
      });
    }

    this.proc.on('exit', code => {
      this.exitCode = code ?? undefined;
      this.updateExitError();
      if (!this.done) {
        this.outputDrainTimer = setTimeout(() => this.finishOutput(), OUTPUT_DRAIN_TIMEOUT_MS);
        this.outputDrainTimer.unref();
      }
    });

    const child = this.proc;
    child.on('close', (code, signal) => {
      this.closedCleanly = !this.done && code === 0 && signal === null
        && child.stdout?.readableEnded === true && child.stderr?.readableEnded === true;
      this.finishOutput();
    });

    this.proc.on('error', (err: Error) => {
      this.error = { code: 'SPAWN_ERROR', message: err.message };
      this.done = true;
      this.closeOutput();
    });
  }

  /**
   * Parse a single line of stream-json output.
   *
   * Delegates to the provider-neutral parser for generic events.
   * Only the AFK-specific signal wrapping (<goal_complete>...</goal_complete>) is handled
   * locally, keeping the provider free of AFK protocol knowledge.
   */
  private handleLine(line: string): void {
    if (this.metadata.provider === 'claude-code' || this.metadata.provider === 'codex') {
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        event = undefined;
      }
      collectAgentToolEvent(this.metadata.provider, event, this.tools);
      if (this.claudeStreamInput && !this.done) this.observeClaudeStream(event);
    }
    if (this.done) return;

    if (this.parseLine) {
      const events = this.parseLine(line);
      for (const event of events) {
        switch (event.type) {
          case 'usage':
            this.usage = event.usage;
            this.contextTokens = event.contextTokens;
            break;
          case 'error':
            this.error = {
              code: 'AGENT_ERROR',
              message: event.error.message,
            };
            break;
          case 'result': {
            this.completedTurnUsage = event.completedTurnUsage;
            if (this.analysisSessionId !== undefined) {
              this.structuredOutput = undefined;
              const nativeSession = events.find(candidate => candidate.type === 'session');
              if (nativeSession?.sessionId !== this.analysisSessionId) {
                this.error ??= { code: 'ANALYSIS_SESSION_MISMATCH', message: 'Guarded result did not confirm the requested session' };
                break;
              }
            }
            // result field contains raw output: <goal_complete>{"summary":"..."}</goal_complete>
            const raw = String(event.result ?? '');
            this.lastResultOutput = raw.trim().slice(-4000);
            const extracted = this.extractSignal(raw);
            if (extracted && !this.hasExpectedSignal()) {
              this.structuredOutput = extracted;
              if (!this.claudeStreamInput && this.analysisSessionId === undefined && !this.copilotReport && this.metadata.provider !== 'opencode' && this.hasExpectedSignal()) this.done = true;
            }
            break;
          }
          case 'text':
            // progress text — ignored
            break;
          case 'session':
            // Providers (e.g. Codex) emit the runtime thread/session id once discovered.
            if (event.sessionId && (this.analysisSessionId === undefined || event.sessionId === this.analysisSessionId)) {
              this._mutableMetadata.threadId = event.sessionId;
            }
            break;
          default:
            break;
        }
      }
      return;
    }

    if (this.analysisSessionId !== undefined) return;

    // Fallback: inline parsing if provider has no parseLine
    let parsed: { type: string; [key: string]: unknown };
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }

    switch (parsed.type) {
      case 'usage':
        this.usage = parsed.usage as TokenUsage;
        break;
      case 'result': {
        const raw = String(parsed.result ?? '');
        this.lastResultOutput = raw.trim().slice(-4000);
        const extracted = this.extractSignal(raw);
        if (extracted && !this.hasExpectedSignal()) {
          this.structuredOutput = extracted;
          if (this.handoffDeadline === undefined && this.hasExpectedSignal()) this.done = true;
        }
        break;
      }
      case 'error':
        this.error = {
          code: String(parsed.code ?? 'UNKNOWN'),
          message: String(parsed.message ?? parsed.error ?? 'Unknown error'),
        };
        break;
      case 'session':
        if (parsed.sessionId) this._mutableMetadata.threadId = String(parsed.sessionId);
        break;
      default:
        break;
    }
  }

  /**
   * Extract signal from raw result text.
   * Handles both wrapped format: <goal_complete>{...}</goal_complete>
   * and bare JSON for handoff_ready.
   *
   * The canonical signal type comes from the JSON payload's "type" field.
   * The wrapping tag is used only as a delimiter; if JSON parsing fails
   * the raw trimmed text is returned as a bare result.
   */
  private extractSignal(raw: string): unknown {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (this.analysisSessionId !== undefined && trimmed.startsWith('```')) {
      const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]+)\r?\n```$/i.exec(trimmed);
      if (!fenced) return undefined;
      try { return JSON.parse(fenced[1]!); } catch { return undefined; }
    }
    const completion = extractGoalComplete(trimmed);
    if (completion) return completion;

    // Try bare JSON (e.g., handoff_ready)
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  private hasExpectedSignal(output: unknown = this.structuredOutput): boolean {
    return !!output && typeof output === 'object' && (output as { type?: unknown }).type === this.signalType;
  }

  async waitForEvent(): Promise<ExecutionEvent | null> {
    // StreamingAgentExecution is single-shot; events are consumed inline via handleLine.
    // This method returns null since the stream is not exposed as an async iterator.
    return null;
  }

  async waitForResult(options?: {
    completionTimeoutMs?: number;
    contextHighTokens?: number;
    idleTimeoutMs?: number;
    handoffTimeoutMs?: number;
  }): Promise<ExecutionResult> {
    this.contextHighTokens = options?.contextHighTokens ?? Infinity;
    this.handoffTimeoutMs = options?.handoffTimeoutMs ?? this.handoffTimeoutMs;
    this.maybeRequestHandoff();
    const completionTimeoutMs = options?.completionTimeoutMs ?? 600_000;
    const contextHighTokens = options?.contextHighTokens ?? Infinity;
    const idleTimeoutMs = options?.idleTimeoutMs;
    const start = Date.now();
    const activity = new ActivityWatch();

    // eslint-disable-next-line no-constant-condition
    while (true) {
      if (this.done) break;
      if (this.handoffDeadline !== undefined) {
        if (Date.now() >= this.handoffDeadline) break;
        await this.sleep(100);
        continue;
      }
      if (Date.now() - start >= completionTimeoutMs) {
        await this.kill();
        return {
          version: 1,
          runId: this.id,
          status: 'timed_out',
          provider: 'batch',
          sessionId: this.sessionId,
          tools: this.tools.size ? [...this.tools.values()] : undefined,
          commits: [],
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
      if (!this.error && !this.completedTurnUsage && this.exitCode === undefined
        && this.usage && (this.contextTokens ?? this.usage.totalTokens) >= contextHighTokens) {
        return {
          version: 1,
          runId: this.id,
          status: 'context_high',
          provider: 'batch',
          sessionId: this.sessionId,
          usage: this.usage,
          tools: this.tools.size ? [...this.tools.values()] : undefined,
          commits: [],
        };
      }
      // The idle watchdog: a process that is alive but says nothing is not
      // working, and its output is what it says it with.
      if (idleTimeoutMs !== undefined && idleTimeoutMs > 0) {
        activity.observe(String(this.outputSequence));
        if (activity.idleMs() >= idleTimeoutMs) {
          await this.kill();
          return {
            version: 1,
            runId: this.id,
            status: 'timed_out',
            provider: 'batch',
            sessionId: this.sessionId,
            tools: this.tools.size ? [...this.tools.values()] : undefined,
            commits: [],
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
      await this.sleep(500);
    }

    this.updateExitError();

    // Determine final status
    if (this.interruptAcked) {
      return {
        version: 1,
        runId: this.id,
        status: 'aborted',
        provider: 'batch',
        sessionId: this.sessionId,
        usage: this.usage,
        tools: this.tools.size ? [...this.tools.values()] : undefined,
        commits: [],
      };
    }

    if (this.handoffDeadline !== undefined) await this.kill();
    if (this.handoffDeadline !== undefined && !this.hasExpectedSignal()) {
      const observed = this.observedUsage();
      const usage = this.usage && this.usage.totalTokens >= observed.totalTokens ? this.usage : observed;
      return {
        version: 1, runId: this.id, status: 'context_high', provider: 'batch',
        sessionId: this.sessionId, commits: [], usage, handoffSummary: this.handoffSummary,
        tools: this.tools.size ? [...this.tools.values()] : undefined,
      };
    }

    const error = this.error ?? (this.analysisSessionId !== undefined && !this.closedCleanly
      ? { code: 'ANALYSIS_CLOSE_UNCONFIRMED', message: 'Guarded analysis did not close after draining both output streams' }
      : undefined);
    if (error || (this.exitCode !== undefined && this.exitCode !== 0)) {
      return {
        version: 1,
        runId: this.id,
        status: 'failed',
        provider: 'batch',
        sessionId: this.sessionId,
        exitCode: this.exitCode,
        error,
        usage: this.usage,
        tools: this.tools.size ? [...this.tools.values()] : undefined,
        commits: [],
      };
    }

    if (!this.structuredOutput || !this.hasExpectedSignal()) {
      const usage = this.completedTurnUsage;
      if (this.analysisSessionId === undefined && this.closedCleanly && usage && usage.totalTokens >= contextHighTokens) {
        return {
          version: 1,
          runId: this.id,
          status: 'context_high',
          provider: 'batch',
          sessionId: this.sessionId,
          exitCode: this.exitCode,
          usage,
          tools: this.tools.size ? [...this.tools.values()] : undefined,
          commits: [],
        };
      }
      return {
        version: 1,
        runId: this.id,
        status: 'failed',
        provider: 'batch',
        sessionId: this.sessionId,
        exitCode: this.exitCode,
        error: {
          code: 'MISSING_RESULT',
          message: `batch execution ended without ${this.signalType} result${this.lastResultOutput ? `; lastResult=${this.lastResultOutput}` : ''}`,
        },
        usage: this.usage,
        tools: this.tools.size ? [...this.tools.values()] : undefined,
        commits: [],
      };
    }

    const observed = this.observedUsage();
    const finalUsage = observed.totalTokens > (this.usage?.totalTokens ?? 0) ? observed : this.usage;
    const completed: ExecutionResult = {
      version: 1,
      runId: this.id,
      status: 'completed',
      provider: 'batch',
      sessionId: this.sessionId,
      exitCode: this.exitCode,
      structuredOutput: this.structuredOutput,
      usage: finalUsage,
      tools: this.tools.size ? [...this.tools.values()] : undefined,
      commits: [],
    };
    await this.kill();
    return completed;
  }

  async interrupt(_reason: InterruptReason): Promise<void> {
    if (this.done) return;
    try {
      this.signalProcess('SIGINT');
      this.interruptAcked = true;
      this.done = true;
    } catch {
      this.interruptAcked = true;
      this.done = true;
    }
    this.closeOutput();
  }

  async kill(): Promise<void> {
    if (!this.proc) return;
    if (this.stopping) return this.stopping;
    const child = this.proc;
    this.done = true;
    this.stopping = (async () => {
      const deadline = Date.now() + 1000;
      this.signalProcess('SIGKILL');
      this.closeOutput();
      const signalled = new Set(this.signalledDescendants.keys());
      while (true) {
        const running = child.pid !== undefined && child.exitCode === null && child.signalCode === null;
        const descendants = this.findDescendantPids(running ? child.pid : undefined);
        if (!running && descendants.length === 0) return;
        if (descendants.some(pid => !signalled.has(pid))) {
          this.signalProcess('SIGKILL');
          for (const pid of descendants) signalled.add(pid);
        }
        if (Date.now() >= deadline) throw new Error('Agent process family did not exit after SIGKILL');
        await this.sleep(20);
      }
    })().catch(error => {
      this.stopping = undefined;
      throw error;
    });
    return this.stopping;
  }

  async captureOutput(_options?: CaptureOptions): Promise<string> {
    // Keep the bounded stream tail available to the runtime diagnostics store.
    return [this.stdoutTail, this.stderrBuffer].filter(Boolean).join('\n');
  }

  async captureSession(): Promise<SessionSnapshot | undefined> {
    return undefined;
  }

  async resume(_options: ResumeOptions): Promise<AgentExecution> {
    throw new Error('StreamingAgentExecution.resume not yet implemented');
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Path to the Claude Code transcript for this session.
   * batch mode uses the same session lifecycle as interactive (tmux sessionName
   * is the sessionId), so the transcript path formula is identical.
   * Returns undefined if sessionId is not set.
   */
  get telemetryPath(): string | undefined {
    // Prefer the id the harness assigned at runtime. The constructor sessionId is
    // AFK's own — Claude Code writes the transcript under its own session_id, so
    // using ours yields a path that never exists.
    const harnessSessionId = this._mutableMetadata.threadId ?? this.sessionId;
    return harnessSessionId
      ? claudeTranscriptPath(this.command.cwd ?? this.worktreePath, harnessSessionId, { ...process.env, ...this.command.env })
      : undefined;
  }

  private sendUserMessage(content: string): void {
    this.proc?.stdin?.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`);
  }

  private observeClaudeStream(event: unknown): void {
    if (typeof event !== 'object' || event === null) return;
    const message = event as { type?: string; session_id?: string; result?: unknown; subtype?: string;
      event?: { type?: string; usage?: Parameters<typeof toTokenUsage>[0]; message?: { usage?: Parameters<typeof toTokenUsage>[0] } } };
    if (message.type === 'system' && message.subtype === 'init' && message.session_id) {
      this._mutableMetadata.threadId = message.session_id;
    }
    if (message.type === 'stream_event') {
      const stream = message.event;
      if (stream?.type === 'message_start' && stream.message?.usage) this.currentUsage = toTokenUsage(stream.message.usage);
      if (stream?.type === 'message_delta' && stream.usage) {
        const usage = toTokenUsage(stream.usage);
        this.currentUsage = {
          inputTokens: usage.inputTokens || this.currentUsage?.inputTokens || 0,
          outputTokens: usage.outputTokens,
          totalTokens: (usage.inputTokens || this.currentUsage?.inputTokens || 0) + usage.outputTokens,
        };
      }
      this.maybeRequestHandoff();
      if (stream?.type === 'message_stop' && this.currentUsage) {
        this.liveUsage = this.observedUsage();
        this.currentUsage = undefined;
      }
    }
    if (message.type === 'result') {
      if (this.handoffDeadline === undefined) this.proc?.stdin?.end();
      else if (typeof message.result === 'string') {
        this.handoffSummary = extractHandoffSummary(message.result) ?? this.handoffSummary;
        if (this.handoffSummary || this.hasExpectedSignal(this.extractSignal(message.result))) this.proc?.stdin?.end();
      }
    }
  }

  private observedUsage(): TokenUsage {
    const inputTokens = (this.liveUsage?.inputTokens ?? 0) + (this.currentUsage?.inputTokens ?? 0);
    const outputTokens = (this.liveUsage?.outputTokens ?? 0) + (this.currentUsage?.outputTokens ?? 0);
    return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
  }

  private maybeRequestHandoff(): void {
    if (!this.claudeStreamInput || this.done || this.handoffDeadline !== undefined) return;
    if (this.observedUsage().totalTokens < this.contextHighTokens) return;
    this.handoffDeadline = Date.now() + this.handoffTimeoutMs;
    this.sendUserMessage(HANDOFF_REQUEST);
  }

  private drainStdoutLines(): void {
    let newline: number;
    while ((newline = this.stdoutBuffer.indexOf('\n')) >= 0) {
      const line = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      const parsed = this.parsedStdoutLine;
      this.parsedStdoutLine = undefined;
      if (line.trim() && line.trimEnd() !== parsed) this.handleLine(line);
    }
  }

  private updateExitError(): void {
    const signal = this.proc?.signalCode;
    if (signal) {
      this.error = { code: signal, message: `Process killed by ${signal}` };
    } else if (this.exitCode !== undefined && this.exitCode !== 0) {
      this.error = { code: 'NON_ZERO_EXIT',
        message: this.stderrBuffer.trim() || this.stdoutTail.trim() || `Process exited with code ${this.exitCode}` };
    }
  }

  private finishOutput(): void {
    const text = this.stdoutDecoder.end();
    this.stdoutBuffer += text;
    this.stdoutTail = (this.stdoutTail + text).slice(-4000);
    this.stderrBuffer += this.stderrDecoder.end();
    if (this.stdoutBuffer.trim() && this.stdoutBuffer.trimEnd() !== this.parsedStdoutLine) this.handleLine(this.stdoutBuffer);
    this.stdoutBuffer = '';
    this.parsedStdoutLine = undefined;
    this.updateExitError();
    this.done = true;
    this.closeOutput();
  }

  private closeOutput(): void {
    if (this.copilotReport) {
      this.usage = this.copilotReport.finish();
      this.copilotReport = undefined;
    }
    clearTimeout(this.outputDrainTimer);
    this.outputDrainTimer = undefined;
    this.proc?.stdout?.destroy();
    this.proc?.stderr?.destroy();
  }

  private completeFromBufferedSignal(): void {
    if (this.done) return;
    const line = this.stdoutBuffer.trimEnd();
    if (line === this.parsedStdoutLine) return;
    try {
      JSON.parse(line);
      this.parsedStdoutLine = line;
      this.handleLine(line);
      return;
    } catch {
      // The buffer may instead contain a provider's raw completion marker.
    }
    if (this.handoffDeadline !== undefined || this.metadata.provider === 'copilot' || this.metadata.provider === 'opencode' || /^\s*[{["]/.test(this.stdoutBuffer)) return;
    const extracted = extractGoalComplete(this.stdoutBuffer);
    if (!extracted) return;
    this.structuredOutput = extracted;
    if (this.handoffDeadline === undefined && this.hasExpectedSignal()) this.done = true;
  }

  private terminateProcess(): void {
    void this.kill().catch(() => {
      this.error ??= { code: 'PROCESS_STOP_FAILED', message: 'Agent process termination could not be confirmed' };
    });
  }

  private signalProcess(signal: NodeJS.Signals): void {
    const pid = this.proc?.pid;
    if (!pid) return;

    // Claude may start shell commands in their own process groups. Capture
    // descendants before signalling the agent group so they cannot be orphaned.
    const parentRunning = this.proc?.exitCode === null && this.proc.signalCode === null;
    const descendants = this.findDescendantPids(parentRunning ? pid : undefined);
    for (const descendant of descendants) {
      try {
        process.kill(descendant, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw new Error('Agent descendant could not be stopped');
      }
    }
    if (process.platform !== 'win32' && parentRunning) {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // Fall back to the direct child when the group has already exited.
      }
    }
    if (parentRunning) this.proc?.kill(signal);
  }

  private findDescendantPids(rootPid: number | undefined): number[] {
    if (process.platform === 'win32') return [];

    try {
      const output = execFileSync('ps', ['eww', '-U', String(process.getuid!()), '-o', 'pid=,ppid=,lstart=,stat=,command='],
        { encoding: 'utf8', timeout: 1000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
      const children = new Map<number, number[]>();
      const starts = new Map<number, string>();
      const tagged = new Set<number>();
      const owner = `AFK_EXECUTION_OWNER=${this.processOwner}`;
      for (const line of output.split('\n')) {
        const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\S+)\s+(.*)$/);
        if (!match) continue;
        const pid = Number(match[1]);
        const parent = Number(match[2]);
        if (match[4]!.startsWith('Z')) continue;
        starts.set(pid, match[3]!);
        if (match[5]!.split(/\s+/).includes(owner)) tagged.add(pid);
        const siblings = children.get(parent) ?? [];
        siblings.push(pid);
        children.set(parent, siblings);
      }
      if (!starts.has(process.pid)) throw new Error('Incomplete process ownership observation');

      const descendants: number[] = [];
      const visit = (parent: number): void => {
        for (const child of children.get(parent) ?? []) {
          if (descendants.includes(child)) continue;
          descendants.push(child);
          visit(child);
        }
      };
      if (rootPid !== undefined) visit(rootPid);
      for (const [pid, start] of this.signalledDescendants) {
        if (starts.get(pid) === start) tagged.add(pid);
      }
      for (const pid of tagged) {
        if (pid === this.proc?.pid) continue;
        if (!descendants.includes(pid)) descendants.push(pid);
        visit(pid);
      }
      for (const pid of descendants) this.signalledDescendants.set(pid, starts.get(pid)!);
      return descendants;
    } catch {
      throw new Error('Agent process ownership could not be inspected');
    }
  }
}
