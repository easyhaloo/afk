import { randomUUID } from 'node:crypto';
import type { AgentToolCallSummary } from '@afk/core';
import type {
  AgentExecution,
  AgentExecutionMetadata,
  AgentExecutionOptions,
  CaptureOptions,
  CodexRuntimeSelection,
  ExecutionEvent,
  ExecutionResult,
  InterruptReason,
  ResumeOptions,
  SessionSnapshot,
} from '../types.js';
import { extractGoalComplete, type GoalCompletePayload } from '../../../shared/goal-complete.js';
import { AppServerClient } from './client.js';
import { normalizeAppServerNotification } from './events.js';
import { HANDOFF_REQUEST, extractHandoffSummary } from '../handoff-message.js';
import { collectAgentToolEvent } from '../tool-telemetry.js';
import { createAppServerTransport, type AppServerTransport } from './transport.js';

type TransportFactory = (
  runtime: CodexRuntimeSelection,
) => AppServerTransport | Promise<AppServerTransport>;

export class CodexAppServerExecution implements AgentExecution {
  readonly id = randomUUID();
  readonly sessionId?: string;
  readonly metadata: AgentExecutionMetadata;

  private readonly client: AppServerClient;
  private readonly output: string[] = [];
  private readonly events: ExecutionEvent[] = [];
  private readonly eventReaders: Array<(result: IteratorResult<ExecutionEvent>) => void> = [];
  private result?: ExecutionResult;
  private finishPromise?: Promise<void>;
  private resolveResult!: (result: ExecutionResult) => void;
  private readonly resultPromise: Promise<ExecutionResult>;
  private structuredOutput?: GoalCompletePayload;
  private usage?: ExecutionResult['usage'];
  private readonly tools = new Map<string, AgentToolCallSummary>();
  private threadId?: string;
  private turnId?: string;
  private contextHighTokens = Infinity;
  private handoffTimeoutMs = 60_000;
  private handoffTimer?: NodeJS.Timeout;
  private handoffSummary?: string;
  /** Re-arms the idle watchdog whenever the agent says something. */
  private onActivity?: () => void;
  /** When the agent last said something. */
  private lastActivityAt?: string;

  private constructor(
    private readonly options: AgentExecutionOptions,
    private readonly runtime: CodexRuntimeSelection,
    transport: AppServerTransport,
  ) {
    this.sessionId = options.sessionId;
    this.metadata = {
      provider: 'codex',
      transport: 'app-server',
      auth: runtime.auth,
      ...(runtime.provider !== 'auto' ? { modelProvider: runtime.provider } : {}),
      endpointKind: transport.endpointKind,
    };
    this.client = new AppServerClient(transport);
    this.resultPromise = new Promise(resolve => { this.resolveResult = resolve; });
  }

  static async start(
    options: AgentExecutionOptions,
    runtime: CodexRuntimeSelection,
    createTransport: TransportFactory = createAppServerTransport,
  ): Promise<CodexAppServerExecution> {
    const endpoint = runtime.endpoint ?? 'stdio://';
    if (endpoint === 'stdio://' && options.sandbox.workspacePath !== options.sandbox.worktreePath) {
      throw new Error('Spawned Codex app-server is not supported inside a container sandbox');
    }
    const transport = await createTransport(runtime);
    const execution = new CodexAppServerExecution(options, runtime, transport);
    execution.client.start();
    void execution.consumeNotifications().catch(() => {
      void execution.finish(execution.buildResult('failed', {
        code: 'APP_SERVER_FAILURE', message: 'Codex app-server notification handling failed',
      }));
    });
    try {
      await withTimeout(execution.initialize(), runtime.startupTimeoutMs);
      return execution;
    } catch {
      await execution.client.close().catch(() => {});
      throw new Error('Codex app-server startup failed');
    }
  }

  async waitForEvent(): Promise<ExecutionEvent | null> {
    const event = this.events.shift();
    if (event) return event;
    if (this.result) return null;
    const next = await new Promise<IteratorResult<ExecutionEvent>>(resolve => this.eventReaders.push(resolve));
    return next.done ? null : next.value;
  }

  async waitForResult(options?: { completionTimeoutMs?: number; contextHighTokens?: number; idleTimeoutMs?: number; handoffTimeoutMs?: number }): Promise<ExecutionResult> {
    this.contextHighTokens = options?.contextHighTokens ?? Infinity;
    this.handoffTimeoutMs = options?.handoffTimeoutMs ?? this.handoffTimeoutMs;
    this.maybeRequestHandoff();
    const timeoutMs = options?.completionTimeoutMs ?? 600_000;
    const idleTimeoutMs = options?.idleTimeoutMs;
    const timer = setTimeout(() => {
      if (this.handoffTimer) return;
      void this.finish(this.buildResult('timed_out', undefined, {
        timeout: {
          kind: 'completion',
          budgetMs: timeoutMs,
          lastActivityAt: this.lastActivityAt,
        },
      }));
    }, timeoutMs);
    // The idle watchdog: a turn that says nothing for too long is not
    // working. The app-server reports every turn event as a notification,
    // so the last one says when the agent was last alive.
    let idleTimer: NodeJS.Timeout | undefined;
    if (idleTimeoutMs !== undefined && idleTimeoutMs > 0) {
      const arm = (): void => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (this.handoffTimer) return;
          void this.finish(this.buildResult('timed_out', {
            code: 'AGENT_IDLE',
            message: `the agent produced no output for ${Math.round(idleTimeoutMs / 1000)}s`,
          }, {
            timeout: {
              kind: 'idle',
              budgetMs: idleTimeoutMs,
              idleMs: idleTimeoutMs,
              lastActivityAt: this.lastActivityAt,
            },
          }));
        }, idleTimeoutMs);
      };
      arm();
      this.onActivity = arm;
    }
    try {
      return await this.resultPromise;
    } finally {
      clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
    }
  }

  async interrupt(_reason: InterruptReason): Promise<void> {
    if (this.result) return;
    if (this.threadId && this.turnId) {
      await this.client.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId });
    }
    await this.finish(this.buildResult('aborted'));
  }

  async kill(): Promise<void> {
    if (!this.result) await this.finish(this.buildResult('aborted'));
    else await (this.finishPromise ?? this.client.close());
  }

  async captureOutput(_options?: CaptureOptions): Promise<string> {
    return this.output.join('\n').slice(-4_000);
  }

  async captureSession(): Promise<SessionSnapshot | undefined> {
    return undefined;
  }

  async resume(_options: ResumeOptions): Promise<AgentExecution> {
    throw new Error('Codex app-server execution does not support resume');
  }

  private async initialize(): Promise<void> {
    await this.client.request('initialize', {
      clientInfo: { name: 'afk', title: 'AFK', version: '0.1.0' },
    });
    await this.client.notify('initialized');
    const started = await this.client.request<{ thread: { id: string } }>('thread/start', {
      cwd: this.options.worktreePath,
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      ...(this.runtime.provider !== 'auto' ? { modelProvider: this.runtime.provider } : {}),
    });
    this.threadId = started.thread.id;
    this.metadata.threadId = this.threadId;
    const turn = await this.client.request<{ turn: { id: string } }>('turn/start', {
      threadId: this.threadId,
      input: [{ type: 'text', text: this.options.prompt, text_elements: [] }],
    });
    this.turnId = turn.turn.id;
  }

  private async consumeNotifications(): Promise<void> {
    for await (const notification of this.client.notifications()) {
      // The agent just said something, whatever it was.
      this.lastActivityAt = new Date().toISOString();
      this.onActivity?.();
      collectAgentToolEvent('codex', notification, this.tools);
      for (const event of normalizeAppServerNotification(notification)) {
        if (event.type === 'result') {
          this.output.push(event.text);
          if (this.handoffTimer) this.handoffSummary = extractHandoffSummary(event.text) ?? this.handoffSummary;
          this.structuredOutput ??= extractGoalComplete(event.text);
          this.emit({ type: 'text', text: event.text });
        } else if (event.type === 'usage') {
          this.usage = event.usage;
          this.emit({ type: 'usage', usage: event.usage });
          this.maybeRequestHandoff();
        } else if (event.type === 'error') {
          this.emit({ type: 'error', error: event.error });
          if (this.handoffTimer && notification.method !== 'turn/completed') continue;
          await this.finish(this.buildResult(this.handoffTimer ? 'context_high' : 'failed', { code: 'AGENT_ERROR', message: event.error.message }));
          return;
        } else if (event.type === 'completed') {
          this.structuredOutput ??= extractGoalComplete(this.output.join(''));
          if (event.status === 'completed' && this.structuredOutput?.type === this.options.signalType) {
            await this.finish(this.buildResult('completed'));
          } else if (this.handoffTimer) {
            await this.finish(this.buildResult('context_high'));
          } else {
            await this.finish(this.buildResult('failed', {
              code: 'MISSING_RESULT',
              message: `app-server execution ended without ${this.options.signalType} result`,
            }));
          }
          return;
        }
      }
    }
    if (!this.result) {
      await this.finish(this.buildResult('failed', {
        code: 'TRANSPORT_CLOSED', message: 'Codex app-server transport closed before completion',
      }));
    }
  }

  private maybeRequestHandoff(): void {
    const { threadId, turnId } = this;
    if (this.result || this.handoffTimer || !threadId || !turnId || !this.usage) return;
    if (this.usage.totalTokens < this.contextHighTokens) return;
    this.handoffTimer = setTimeout(() => {
      this.handoffTimer = setTimeout(() => {
        void this.finish(this.buildResult('failed', {
          code: 'HANDOFF_INTERRUPT_FAILED', message: 'Codex app-server did not confirm the old turn ended',
        }));
      }, this.runtime.startupTimeoutMs);
      // The RPC response is not a turn/completed notification. In particular,
      // a remote thread must be confirmed stopped before the worktree is reused.
      void this.client.request('turn/interrupt', { threadId, turnId }).catch(() => {});
    }, this.handoffTimeoutMs);
    // If the turn ended just before steering, the completion notification
    // still closes the old execution and the captured output is the checkpoint.
    void this.client.request('turn/steer', {
      threadId,
      expectedTurnId: turnId,
      input: [{ type: 'text', text: HANDOFF_REQUEST, text_elements: [] }],
    }).catch(() => {});
  }

  private buildResult(status: ExecutionResult['status'], error?: ExecutionResult['error'], diagnostics?: ExecutionResult['diagnostics']): ExecutionResult {
    return {
      version: 1,
      runId: this.id,
      status,
      provider: 'app-server',
      sessionId: this.sessionId,
      ...(status === 'completed' ? { structuredOutput: this.structuredOutput } : {}),
      ...(this.usage ? { usage: this.usage } : {}),
      ...(status === 'context_high' && this.handoffSummary ? { handoffSummary: this.handoffSummary } : {}),
      ...(this.tools.size ? { tools: [...this.tools.values()] } : {}),
      ...(error ? { error } : {}),
      ...(diagnostics ? { diagnostics } : {}),
      commits: [],
    };
  }

  private finish(result: ExecutionResult): Promise<void> {
    if (this.finishPromise) return this.finishPromise;
    if (this.handoffTimer) clearTimeout(this.handoffTimer);
    this.result = result;
    for (const reader of this.eventReaders.splice(0)) reader({ done: true, value: undefined });
    this.finishPromise = (async () => {
      let finalResult = result;
      try {
        await this.client.close();
      } catch {
        finalResult = this.buildResult('failed', {
          code: 'TRANSPORT_CLOSE_FAILED', message: 'Codex app-server cleanup failed',
        });
      }
      this.result = finalResult;
      this.resolveResult(finalResult);
    })();
    return this.finishPromise;
  }

  private emit(event: ExecutionEvent): void {
    const reader = this.eventReaders.shift();
    if (reader) reader({ done: false, value: event });
    else this.events.push(event);
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Codex app-server startup timed out')), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
