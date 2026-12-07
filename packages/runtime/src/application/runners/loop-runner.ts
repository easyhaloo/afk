import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { logger } from '../../infrastructure/io/index.js';
import { DEFAULT_LOOP_RUN_TAG, loopPidFilePath, loopStatusFilePath } from '../../infrastructure/process/pid-file.js';
import type { ProviderBundle } from '../../infrastructure/provider/providers.js';
import { parseWorkItemId, type BacklogItem } from '../../domain/backlog/index.js';
import { describeRunnability } from '../../domain/backlog/runnability.js';
import { reconcileMergedBacklog, resolveExpectedTargetBranch } from '../../domain/backlog/commands.js';
import { readExecutionManifest } from '../workflows/execution-manifest.js';
import { executeWorkItem } from '../workflows/execute-work-item.js';
import type { PluginRuntime } from '../plugins/runtime.js';
import type { AgentProviderRegistry } from '../../domain/agents/index.js';
import { isEffectAuditError, RunCoordinator, type EffectObservation, type RunEffect } from '../../coordinator/run-coordinator.js';
import { createOrchestrationObserver } from '../plugins/observability.js';

export interface LoopRunnerOptions {
  plugins?: PluginRuntime;
  agentProviderRegistry?: AgentProviderRegistry;
  /** Backlog polling interval in ms. */
  pollIntervalMs: number;
  /** Periodic status print interval in ms. */
  statusIntervalMs: number;
  /** Max wait for in-flight work on SIGTERM, in ms. */
  shutdownTimeoutMs: number;
  /** If set, the runner stops itself after this many successful completions. */
  maxIterations?: number;
  /** Exact backlog scope for the manifest-bound work item. */
  backlogIds: readonly string[];
  /** Workflow template passed to each execution. */
  template?: string;
  managedExecution: { workItemId: string; manifestPath?: string };
  readManifest?: typeof readExecutionManifest;
  executeManagedWorkItem?: typeof executeWorkItem;
  recordAudit?: (context: EffectObservation['context'], ...args: Parameters<EffectObservation['record']>) => Promise<unknown>;
  /**
   * The run directory this loop is filed under: `~/.afk/loop-runs/<runTag>/`.
   *
   * One loop per work item is one tag per work item. The pid and status files
   * follow from the tag; they are never configured as independent paths.
   */
  runTag?: string;
  /** Explicit pid path, for a caller that keeps the run outside the runs directory. */
  pidFilePath?: string;
  /** Explicit status path, for a caller that keeps the run outside the runs directory. */
  statusFilePath?: string;
  /** Target branch the merged change must have targeted. */
  targetBranch?: string;
}

export interface ChainContext {
  iid: string;
  session: string;
  startedAt: number;
}

export interface LoopStatus {
  execution: { active: number; ids: string[] };
  totals: { completed: number; failed: number; started: number };
  uptimeMs: number;
  lastError: Record<string, string>;
  infrastructureError?: string;
}

interface InternalOptions {
  pollIntervalMs: number;
  statusIntervalMs: number;
  shutdownTimeoutMs: number;
  maxIterations: number | undefined;
  backlogIds: ReadonlySet<string>;
  template: string | undefined;
  managedExecution: { backlogId: string; workItemId: string; manifestPath?: string; providerRef?: string };
  readManifest: typeof readExecutionManifest;
  executeManagedWorkItem: typeof executeWorkItem;
  pidFilePath: string;
  statusFilePath: string;
  runTag: string;
  targetBranch: string;
}

const DEFAULTS = {
  pollIntervalMs: 60_000,
  statusIntervalMs: 30_000,
  shutdownTimeoutMs: 300_000,
  maxIterations: undefined as number | undefined,
  targetBranch: 'main',
};

const POLL_RETRY_DELAY_MS = 5_000;

/**
 * LoopRunner schedules one manifest-bound ready/rework work item continuously.
 * Each attempt delegates the full lifecycle to executeWorkItem.
 *
 * Provider state remains the SSOT: the in-memory `inFlight` set is per-process
 * and rebuilt on restart. A reservation is held from poll until the chain
 * finishes, so poll cannot double-start an attempt.
 */
export class LoopRunner {
  private readonly opts: InternalOptions;
  private readonly effect: RunEffect;
  private statusWrite?: Promise<void>;
  private starting = false;
  private pidWrite?: Promise<void>;
  private ownsPid = false;
  private inExecution = new Map<string, ChainContext>();

  // Dedup + counters
  private inFlight = new Set<string>();
  private polling = false; // true while a poll() tick is in flight
  private completed = 0;
  private failed = 0;
  private started = 0;
  private lastError = new Map<string, string>();
  private startTime = 0;
  private infrastructureError?: string;

  // Lifecycle
  private running = false;
  private stopping = false;
  private stopResolve: (() => void) | null = null;
  private stopPromise?: Promise<void>;

  // Timers
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private statusTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly providers: ProviderBundle, options: Partial<LoopRunnerOptions> = {}) {
    if (options.backlogIds?.length !== 1 || !options.managedExecution?.workItemId) {
      throw new Error('loop execution requires exactly one backlog ID and one work item ID');
    }
    const managedExecution = {
      backlogId: String(options.backlogIds![0]),
      workItemId: parseWorkItemId(options.managedExecution.workItemId).id,
      manifestPath: options.managedExecution.manifestPath,
    };
    const runId = randomUUID();
    const context: EffectObservation['context'] = {
      traceId: runId, runId, workItemId: managedExecution.workItemId, attempt: 1,
      profileId: process.env.AFK_PROFILE ?? 'default', actor: { kind: 'loop', id: 'loop' },
    };
    const observer = options.recordAudit ? undefined : createOrchestrationObserver(options.plugins);
    this.effect = RunCoordinator.bind({ context, record: (data, auditOptions) =>
      options.recordAudit ? options.recordAudit(context, data, auditOptions) : observer!.record(context, data, auditOptions) });
    this.opts = {
      pollIntervalMs: options.pollIntervalMs ?? DEFAULTS.pollIntervalMs,
      statusIntervalMs: options.statusIntervalMs ?? DEFAULTS.statusIntervalMs,
      shutdownTimeoutMs: options.shutdownTimeoutMs ?? DEFAULTS.shutdownTimeoutMs,
      maxIterations: options.maxIterations,
      backlogIds: new Set(options.backlogIds.map(String)),
      template: options.template,
      managedExecution,
      readManifest: options.readManifest ?? readExecutionManifest,
      executeManagedWorkItem: options.executeManagedWorkItem ?? (input => executeWorkItem(input, {
        plugins: options.plugins, agentProviderRegistry: options.agentProviderRegistry,
      })),
      pidFilePath: options.pidFilePath ?? loopPidFilePath(options.runTag),
      statusFilePath: options.statusFilePath ?? loopStatusFilePath(options.runTag),
      runTag: options.runTag ?? DEFAULT_LOOP_RUN_TAG,
      targetBranch: options.targetBranch ?? DEFAULTS.targetBranch,
    };
  }

  /**
   * Start the loop: initial poll, then arm polling and status timers.
   * Resolves when the loop exits (--max-iterations reached or stop() called).
   */
  async start(): Promise<void> {
    if (this.starting || this.running || this.stopPromise) {
      throw new Error('LoopRunner already started');
    }
    this.starting = true;
    this.infrastructureError = undefined;
    try {
      await this.validateManagedExecution();
    } catch (error) {
      this.infrastructureError = (error as Error).message;
      logger.error({ error: this.infrastructureError }, 'loop startup precondition failed');
      throw error;
    } finally {
      this.starting = false;
    }
    if (this.stopping) return;
    this.startTime = Date.now();
    this.starting = true;
    this.pidWrite = this.effect('loop.pid', () => {
      if (this.stopping) return;
      this.writePidFile();
      this.ownsPid = true;
    });
    try {
      await this.pidWrite;
    } catch (error) {
      await this.stopAfterFailure(error);
    } finally {
      this.starting = false;
    }
    if (this.stopping) return this.stopPromise;
    this.running = true;

    this.emitEvent(`started (poll=${this.opts.pollIntervalMs}ms, status=${this.opts.statusIntervalMs}ms)`);
    logger.info(
      {
        pollIntervalMs: this.opts.pollIntervalMs,
        pid: process.pid,
        pidFile: this.opts.pidFilePath,
      },
      'loop started'
    );

    // A claim outlives the process that took it. A loop that restarts finds
    // its item still marked in progress, with nothing executing it any more:
    // the previous process died holding the claim. The poll only looks for
    // work that has not started, so such an item would never move again.
    try {
      await this.recoverOrphanedClaims();
    } catch (error) {
      await this.stopAfterFailure(error);
    }

    if (!this.running) return this.stopPromise;

    // Initial poll — don't wait a full interval to notice the first issue
    void this.poll();

    this.pollTimer = setInterval(() => void this.poll(), this.opts.pollIntervalMs);
    this.statusTimer = setInterval(() => this.printStatus(), this.opts.statusIntervalMs);

    // Wait until stop() resolves
    await new Promise<void>(resolve => {
      this.stopResolve = resolve;
    });
    await this.stopPromise;
  }

  private async stopAfterFailure(error: unknown): Promise<never> {
    try { await this.stop(); }
    catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Loop failed and PID cleanup was not confirmed', { cause: error });
    }
    throw error;
  }

  private async validateManagedExecution(): Promise<void> {
    const managed = this.opts.managedExecution;
    const identity = parseWorkItemId(managed.workItemId);
    if (!managed.manifestPath) {
      // Without a manifest the execution derives one from the work item: the
      // repository it lives in, the ref its body declares, and the branch AFK
      // works on.
      managed.providerRef = `${identity.platform}:${identity.projectKey}#${identity.issueNumber}`;
      return;
    }
    const manifest = await this.readManagedManifest(managed);
    if (manifest.workItemId !== managed.workItemId || manifest.providerBacklogId !== managed.backlogId
      || Number(managed.backlogId) !== identity.issueNumber
      || manifest.tracker.platform !== identity.platform || manifest.tracker.projectKey !== identity.projectKey) {
      throw new Error(`execution manifest identity does not match work item ${managed.workItemId} and backlog ${managed.backlogId}`);
    }
    managed.providerRef = `${identity.platform}:${manifest.tracker.providerProjectId ?? identity.projectKey}#${identity.issueNumber}`;
  }

  /** The manifest of the managed execution. */
  private async readManagedManifest(
    managed: { manifestPath?: string; workItemId: string },
  ): Promise<Awaited<ReturnType<typeof readExecutionManifest>>> {
    if (!managed.manifestPath) throw new Error('execution manifest path is required');
    return this.opts.readManifest(managed.manifestPath, managed.workItemId);
  }

  /**
   * Stop the loop: flip running=false, clear timers, drain in-flight up to
   * shutdownTimeoutMs, then resolve.
   */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.stopPromise = this.drain();
    return this.stopPromise;
  }

  private async drain(): Promise<void> {
    if (!this.running) {
      await this.pidWrite?.catch(() => undefined);
      await this.releasePidFile();
      return;
    }
    this.running = false;
    this.emitEvent('stopping: clearing timers and draining...');

    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    if (this.statusTimer) { clearInterval(this.statusTimer); this.statusTimer = null; }

    const controller = new AbortController();
    const drain = this.waitForDrain(controller.signal);
    // Race with a typed timeout. The timer must be cleared after the race:
    // otherwise a clean drain leaves the event loop alive for
    // shutdownTimeoutMs (300s default), and a direct stop() caller hangs.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), this.opts.shutdownTimeoutMs);
    });
    let winner: 'drained' | 'timeout';
    try {
      winner = await Promise.race([drain, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
    }

    if (winner === 'timeout') {
      logger.warn(
        {
          active: this.inExecution.size,
        },
        'shutdown timeout — force exit'
      );
      this.emitEvent(
        `shutdown timeout: execution=${this.inExecution.size} (force exit)`
      );
    } else {
      this.emitEvent('stopped: all in-flight drained');
    }

    try {
      await this.statusWrite;
      await this.releasePidFile();
    } finally {
      this.stopResolve?.();
    }
  }

  private async releasePidFile(): Promise<void> {
    if (!this.ownsPid) return;
    await this.effect('loop.pid', () => {
      this.deletePidFile();
      this.ownsPid = false;
    });
  }

  /**
   * Snapshot of current state — for status output and external queries.
   */
  getStatus(): LoopStatus {
    return {
      execution: {
        active: this.inExecution.size,
        ids: [...this.inExecution.keys()],
      },
      totals: {
        completed: this.completed,
        failed: this.failed,
        started: this.started,
      },
      uptimeMs: this.startTime ? Date.now() - this.startTime : 0,
      lastError: Object.fromEntries(this.lastError),
      ...(this.infrastructureError ? { infrastructureError: this.infrastructureError } : {}),
    };
  }

  // ── Private: pool drains ───────────────────────────────────────────────────

  private async waitForDrain(signal: AbortSignal): Promise<'drained'> {
    const drained = () => this.inExecution.size === 0;
    if (drained()) return 'drained';
    return new Promise<'drained'>(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve('drained');
      };
      const check = () => {
        if (drained() || signal.aborted) finish();
        else timer = setTimeout(check, 100);
      };
      signal.addEventListener('abort', finish, { once: true });
      check();
    });
  }

  /**
   * The poll scope is the manifest-bound work item.
   *
   * A provider lists every backlog item under its canonical global id, while
   * the scope carries the provider backlog id, so the canonical id of the
   * managed work item is the match that holds for every provider.
   */
  private isInScope(issue: BacklogItem): boolean {
    return this.opts.backlogIds.has(String(issue.id)) || issue.id === this.opts.managedExecution.workItemId;
  }

  /**
   * Pull the runnable work item from the provider and start its execution.
   * Tracker errors are logged and swallowed — the loop never dies from a
   * single bad poll.
   */
  private async poll(): Promise<void> {
    if (!this.running) return;
    // Re-entrancy guard: a tick can outlive the interval (slow listIssues +
    // per-candidate precondition calls), and two overlapping ticks would both
    // see inFlight miss the same id and double-start the issue.
    if (this.polling) return;
    this.polling = true;
    logger.info({ tickIntervalMs: this.opts.pollIntervalMs }, 'poll tick begin');
    try {
      // Rework is a runnable AFK state too. Keep the provider state explicit
      // instead of making rework look like ready: the active rework record
      // remains the source of implementation feedback, while the loop owns
      // the same claim/execute lifecycle for both states.
      const [readyIssues, reworkIssues] = await Promise.all([
        this.providers.backlog.list({ state: 'ready', executionMode: 'afk' }),
        this.providers.backlog.list({ state: 'rework', executionMode: 'afk' }),
      ]);
      const issues = [...readyIssues, ...reworkIssues]
        .filter((issue, index, all) => all.findIndex(candidate => candidate.id === issue.id) === index)
        .filter(issue => this.isInScope(issue));
      logger.info({ candidates: issues.length, candidateIds: issues.map(i => i.id) }, 'poll candidates listed');

      let enqueued = 0;
      let skipped = 0;

      for (const issue of issues) {
        const issueId = String(issue.id);
        if (!this.running) break;

        if (this.inFlight.has(issueId)) {
          // The reason is written down here too. A skip that says nothing is
          // the one shape a deadlock can hide in: the item is reserved, so
          // every poll passes over it, and nothing in the log says why.
          logger.info({ iid: issueId }, 'issue skipped: already reserved');
          skipped++;
          continue;
        }

        // Reserve BEFORE any await so overlapping ticks cannot double-start.
        this.inFlight.add(issueId);
        const runnability = await this.providers.backlog.explainRunnability(issue).catch((error: unknown) => {
          // A provider that cannot answer must not wedge the work item. The
          // reservation is released, or the item stays reserved for the rest
          // of the process's life and is never run again — silently, because
          // the skip that finds it reserved says nothing.
          this.inFlight.delete(issueId);
          throw error;
        });
        if (!runnability.runnable) {
          this.inFlight.delete(issueId);
          // The reason is the whole point of the skip: without it a log full
          // of "skipped" cannot tell a queue from a deadlock.
          logger.info(
            { iid: issueId, reason: runnability.reason, blockedBy: runnability.blockedBy },
            'issue skipped by preconditions',
          );
          skipped++;
          continue;
        }

        this.inExecution.set(issueId, { iid: issueId, session: '', startedAt: 0 });
        this.started++;
        enqueued++;
        logger.info({ iid: issueId, active: this.inExecution.size }, 'backlog enqueued for execution');
        void this.runManagedChain(issueId);
      }

      logger.info({ found: issues.length, enqueued, skipped }, 'poll complete');
      await this.reconcileMergedChanges();
    } catch (error) {
      logger.error({ err: error }, 'poll error');
      this.emitEvent(`poll error: ${(error as Error).message}`);
      // Brief backoff so we don't hammer a failing API
      await new Promise(r => setTimeout(r, POLL_RETRY_DELAY_MS));
    } finally {
      this.polling = false;
    }
  }

  /**
   * A human merges the change on the provider. The backlog state is then
   * bookkeeping, and this loop brings it in line — it never merges anything.
   */
  private async reconcileMergedChanges(): Promise<void> {
    // A root waits for its human merge as "merge pending"; a child whose
    // merge AFK could not perform is blocked instead. Both are the same
    // situation — the work is verified and only the merge is left — so both
    // are read here.
    const [mergeReady, blocked] = await Promise.all([
      this.providers.backlog.list({ state: 'merge_ready', executionMode: 'hitl' }),
      this.providers.backlog.list({ state: 'blocked', executionMode: 'hitl' }),
    ]);
    const candidates = [...mergeReady, ...blocked]
      .filter((candidate, index, all) => all.findIndex(other => String(other.id) === String(candidate.id)) === index);
    for (const candidate of candidates) {
      const id = String(candidate.id);
      if (!this.opts.backlogIds.has(id)) continue;
      try {
        const expectedTargetBranch = await resolveExpectedTargetBranch(this.providers.backlog, candidate, this.opts.targetBranch);
        const outcome = await this.effect('loop.reconcile', () => reconcileMergedBacklog(
          this.providers.backlog,
          this.providers.changes,
          id,
          expectedTargetBranch,
        ));
        if (outcome.reconciled) {
          this.emitEvent(`${id} reconciled to done: ${outcome.reason}`);
          logger.info({ iid: id, reason: outcome.reason }, 'merged backlog reconciled to done');
        }
      } catch (error) {
        logger.warn({ iid: id, error }, 'failed to reconcile a merged backlog');
      }
    }
  }

  /**
   * Return a claim the previous process left behind to the queue.
   *
   * Only the items this loop owns are touched: another loop's claim is
   * another loop's work. An item that already has an open change request
   * goes back to `rework`, because that is the position whose execution
   * reuses the change request instead of refusing to open a second one.
   */
  private async recoverOrphanedClaims(): Promise<void> {
    let claimed: BacklogItem[];
    let interrupted: BacklogItem[];
    try {
      // An item that waits for a QA run nobody will ever run is orphaned in
      // the same way a claim is: the process that owned it is gone. It has to
      // come back too, or it waits for a verification that never happens.
      [claimed, interrupted] = await Promise.all([
        this.providers.backlog.list({ state: 'in_progress', executionMode: 'afk' }),
        this.providers.backlog.list({ state: 'verification', executionMode: 'afk' }),
      ]);
    } catch (error) {
      // A provider that cannot be read leaves the claims where they are. That
      // is no worse than not looking, and the poll still runs.
      logger.warn({ err: error }, 'failed to read the claims left behind by a previous run');
      return;
    }
    for (const issue of [...claimed, ...interrupted]) {
      const issueId = String(issue.id);
      if (!this.isInScope(issue)) continue;
      const existing = await this.findChangeRequest(issue);
      const state = existing?.state === 'open' ? 'rework' : 'ready';
      logger.warn({ iid: issueId, state, changeRequest: existing?.id }, 'recovering a claim left behind by a previous run');
      await this.effect('loop.recover_claim', () => this.providers.backlog.transition(issueId, state));
      this.emitEvent(`${issueId} recovered from a previous run — returned to the queue as ${state}`);
    }
  }

  /**
   * The change request an item already has, if the provider can tell.
   *
   * A provider that cannot answer leaves the recovery on the safe side: the
   * item goes back to `ready`, and the execution that follows reports an open
   * change request rather than opening a second one.
   */
  private async findChangeRequest(item: BacklogItem): Promise<{ id?: string; state?: string } | null> {
    try {
      return await this.providers.changes.findForBacklog(item);
    } catch {
      return null;
    }
  }

  private async runManagedChain(iid: string): Promise<void> {
    const managed = this.opts.managedExecution!;
    const startedAt = Date.now();
    this.inExecution.set(iid, { iid, session: managed.workItemId, startedAt });
    this.emitEvent(`${iid} execution started (workItemId=${managed.workItemId})`);
    try {
      const item = await this.providers.backlog.get(iid);
      const identity = parseWorkItemId(managed.workItemId);
      if (!managed.providerRef || (item.providerRef !== managed.workItemId && item.providerRef !== managed.providerRef)
        || (item.workItemId && item.workItemId !== managed.workItemId)
        || (item.project && (item.project.platform !== identity.platform || item.project.projectKey !== identity.projectKey))) {
        throw new Error(`backlog ${iid} work item identity does not match ${managed.workItemId}`);
      }
      const result = await this.effect('loop.execute', () => this.opts.executeManagedWorkItem({
        workItemId: managed.workItemId,
        ...(managed.manifestPath ? { manifestPath: managed.manifestPath } : {}),
        template: this.opts.template,
      }));
      const elapsed = formatDuration(Date.now() - startedAt);
      if (result.status === 'merge_ready' || result.status === 'done') {
        this.completed++;
        this.lastError.delete(iid);
        this.emitEvent(`${iid} execution completed → ${result.status} (${elapsed})${result.changeUrl ? ` change=${result.changeUrl}` : ''}`);
      } else if (result.status === 'rework') {
        this.lastError.delete(iid);
        this.emitEvent(`${iid} execution requested rework/afk (${elapsed})`);
      } else if (result.status === 'not_claimed') {
        this.emitEvent(`${iid} execution skipped (claim unavailable)`);
      } else {
        this.failed++;
        this.lastError.set(iid, 'execution-blocked');
        this.emitEvent(`${iid} execution failed → blocked/hitl (${elapsed})`);
      }
    } catch (error) {
      const message = (error as Error).message;
      this.failed++;
      this.lastError.set(iid, `execution: ${message}`);
      if (isEffectAuditError(error)) this.infrastructureError = message;
      this.emitEvent(`${iid} execution failed: ${message}`);
      logger.error({ iid, err: error }, 'execution failed');
    } finally {
      this.inExecution.delete(iid);
      this.inFlight.delete(iid);
      if (this.opts.maxIterations !== undefined && this.completed >= this.opts.maxIterations) {
        void this.stop().catch(error => logger.error({ error }, 'loop shutdown failed'));
      }
    }
  }

  // ── Private: output ────────────────────────────────────────────────────────

  /**
   * Write a timestamped, parseable line to stdout + log to file.
   * Format: `[HH:MM:SS] loop  <message>`
   */
  private emitEvent(message: string): void {
    const ts = formatTimestamp();
    const line = `[${ts}] loop  ${message}\n`;
    process.stdout.write(line);
    logger.info({ event: message }, 'loop event');
    // Event-driven status refresh: keep `afk loop status` near-real-time
    // instead of only updating on the (slower) status heartbeat.
    this.writeStatusFile();
  }

  /**
   * Print a TUI-parseable status line.
   * Format: `[HH:MM:SS] loop  --- status: execution=N [ids] done=N failed=N uptime=Hh Mm`
   */
  private printStatus(): void {
    const s = this.getStatus();
    const ts = formatTimestamp();
    const activeIds = s.execution.ids.length ? `[${s.execution.ids.join(',')}]` : '[]';
    const uptime = formatDuration(s.uptimeMs);
    const line = `[${ts}] loop  --- status: execution=${s.execution.active} ${activeIds} done=${s.totals.completed} failed=${s.totals.failed} uptime=${uptime}\n`;
    process.stdout.write(line);
    this.writeStatusFile();
  }

  // ── Private: pid / status file I/O ─────────────────────────────────────────

  /**
   * Write `process.pid` to the pid file so `afk loop stop` can find us.
   * Uses O_EXCL ('wx') for atomic single-instance enforcement: if the file
   * exists and its pid is alive, another runner owns it — refuse to start.
   * A stale file (dead pid) is overwritten.
   */
  private writePidFile(): void {
    try {
      fs.mkdirSync(path.dirname(this.opts.pidFilePath), { recursive: true });
      let fd: number;
      try {
        fd = fs.openSync(this.opts.pidFilePath, 'wx');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        const existing = readPidFile(this.opts.pidFilePath);
        if (existing !== null && isProcessAlive(existing)) {
          throw new Error(`another loop is already running (pid=${existing})`);
        }
        // Stale file from a previous crash — take it over
        fd = fs.openSync(this.opts.pidFilePath, 'w');
      }
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
    } catch (err) {
      // Propagate: a live single-instance conflict or unwritable pid file must
      // abort startup (no pid file means stop/status can't find us).
      logger.warn(
        { err, path: this.opts.pidFilePath },
        'failed to write pid file'
      );
      throw err;
    }
  }

  /** Remove the pid file on graceful stop. Idempotent. */
  private deletePidFile(): void {
    try {
      fs.unlinkSync(this.opts.pidFilePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  /**
   * Write status JSON for `afk loop status` to consume. Same content as
   * `getStatus()` plus pid and startedAt for human display.
   */
  private writeStatusFile(): void {
    const persist = () => this.effect('loop.status', () => {
      fs.mkdirSync(path.dirname(this.opts.statusFilePath), { recursive: true });
      const status = this.getStatus();
      fs.writeFileSync(
        this.opts.statusFilePath,
        JSON.stringify(
          { ...status, pid: process.pid, startedAt: this.startTime, lastUpdateAt: Date.now() },
          null,
          2
        )
      );
    });
    this.statusWrite = (this.statusWrite ?? Promise.resolve()).then(persist).catch(err => {
      logger.warn(
        { err, path: this.opts.statusFilePath },
        'failed to write status file'
      );
    });
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Read a pid from a pid file; null if missing/invalid. */
function readPidFile(filePath: string): number | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8').trim();
    const pid = parseInt(raw, 10);
    if (!Number.isFinite(pid) || pid <= 0) return null;
    return pid;
  } catch {
    return null;
  }
}

/** True if a process with this pid exists (signal 0 probe). */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = process exists but not ours; still alive
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function formatTimestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rs = s % 60;
  if (m < 60) return `${m}m ${rs}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}
