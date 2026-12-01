import { workspaceDataDirectory } from '../workspace.js';
import { execFileSync, spawn } from 'child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { Signal } from '../../domain/schemas.js';
import { readSignal, readSignalSync } from '../io/signal.js';
import { isClaudeTrustPreseedEnabled } from '../io/claude-trust.js';
import { TIMEOUTS } from '../../shared/constants.js';
import { ControlModeConnection } from './control-mode.js';
import { normalizeTmuxSessionName } from './session-name.js';
import { agentModalInPane, composerIsEmpty, supportsComposerState } from './agent-composer.js';
import type { AgentModal } from './agent-composer.js';
import { logger } from '../io/logger.js';

export { normalizeTmuxSessionName };

/** How often AFK re-checks whether the agent accepted the goal. */
const PROMPT_SUBMIT_POLL_MS = 1500;

/**
 * How many extra Enter presses AFK may spend on a goal that was not accepted.
 *
 * The window has to outlast a modal that *restarts* the agent TUI. Codex
 * asks whether it may trust a directory it has not seen before, and that
 * question appears exactly when AFK runs an agent in a fresh worktree. The
 * Enter that accepts the question is swallowed by the modal, and the agent
 * restarts — so the goal is still in the composer and needs another Enter.
 * Three presses were enough for a modal that merely holds the keyboard, but
 * not for one that restarts the TUI: the presses were spent on the modal and
 * its aftermath, and the goal was never submitted.
 */
const PROMPT_SUBMIT_ATTEMPTS = 20;

export interface TmuxSession {
  name: string;
  window: string;
  dir: string;
  status?: string;
  created?: string;
  /** tmux-native pane id (e.g. %0) when known — exact ADR-0019 target. */
  paneId?: string;
}

export interface TmuxCaptureOptions {
  lines?: number;
  history?: number;
}

type SignalReaders = { readSignal: typeof readSignal; readSignalSync: typeof readSignalSync };

function isMissingTmuxSession(error: unknown): boolean {
  const message = String(error).trimEnd();
  return message === 'Error: tmux command failed: no current target'
    || /can't find session|no server running|error connecting to .*No such file or directory/i.test(message);
}

const PROCESS_OWNER_ENV = 'AFK_TMUX_EXECUTION_OWNER';
const PROCESS_OWNER_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function stopPaneProcesses(panes: ReadonlyMap<number, number>, protectedPanes: ReadonlySet<number>, owner?: string): Promise<void> {
  if ((!panes.size && !owner) || process.getuid === undefined) return;
  const args = [...(owner ? ['eww'] : []), '-U', String(process.getuid()), '-o',
    owner ? 'pid=,ppid=,lstart=,stat=,command=' : 'pid=,ppid=,lstart=,stat='];
  const signalled = new Map<number, string>();
  const deadline = Date.now() + 1000;
  while (true) {
    let output: string;
    try {
      output = execFileSync('ps', args, {
        encoding: 'utf8', timeout: 1000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' },
      });
    } catch {
      throw new Error('Tmux process ownership could not be inspected');
    }
    const children = new Map<number, number[]>();
    const starts = new Map<number, string>();
    const owned = new Set<number>();
    const tagged = new Set<number>();
    for (const line of output.split('\n')) {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\S+)(?:\s+(.*))?$/);
      if (!match || match[4]!.startsWith('Z')) continue;
      const pid = Number(match[1]);
      const parentPid = Number(match[2]);
      const start = match[3]!;
      starts.set(pid, start);
      const siblings = children.get(parentPid) ?? [];
      siblings.push(pid);
      children.set(parentPid, siblings);
      if (panes.get(pid) === parentPid || signalled.get(pid) === start) owned.add(pid);
      if (owner && match[5]?.split(/\s+/).includes(`${PROCESS_OWNER_ENV}=${owner}`)) tagged.add(pid);
    }
    if (!starts.has(process.pid)) throw new Error('Incomplete tmux process ownership observation');
    if (![...protectedPanes].some(pid => tagged.has(pid))) {
      for (const pid of tagged) owned.add(pid);
    }
    for (const pid of owned) {
      for (const child of children.get(pid) ?? []) owned.add(child);
    }
    if (!owned.size) return;
    for (const pid of owned) {
      const start = starts.get(pid)!;
      if (signalled.get(pid) === start) continue;
      try { process.kill(pid, 'SIGKILL'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      signalled.set(pid, start);
    }
    if (Date.now() >= deadline) throw new Error('Tmux process family did not exit after SIGKILL');
    await delay(20);
  }
}

/**
 * Tmux client wrapper for session management.
 *
 * Uses Control Mode (`tmux -C`) for interactive operations (sendKeys, waitForSignal)
 * to receive real-time events, and plain `exec()` for one-shot commands.
 */
export class TmuxClient {
  private controlMode: ControlModeConnection | null = null;
  private currentSession: string | null = null;

  constructor(private readonly signalReaders: SignalReaders = { readSignal, readSignalSync }) {}

  /**
   * Open a Control Mode connection to a session.
   * Subsequent sendKeys will use this connection for event-driven output.
   */
  async openSession(session: string): Promise<void> {
    this.closeSession();
    const normalized = normalizeTmuxSessionName(session);
    this.controlMode = new ControlModeConnection({ session: normalized, pauseAfter: 1 });
    this.currentSession = normalized;
  }

  /**
   * Close the Control Mode connection.
   */
  closeSession(): void {
    if (this.controlMode) {
      this.controlMode.close();
      this.controlMode = null;
      this.currentSession = null;
    }
  }

  /**
   * Check if tmux is available
   */
  static isAvailable(): boolean {
    try {
      const result = spawn('tmux', ['-V'], { stdio: 'pipe' });
      return result.pid !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * Create new tmux session, replacing any existing session with the same name.
   */
  async createSession(name: string, dir: string, command: string = 'claude --dangerously-skip-permissions', processOwner?: string): Promise<TmuxSession> {
    if (processOwner !== undefined && !PROCESS_OWNER_PATTERN.test(processOwner)) throw new Error('Invalid tmux process owner');
    const window = 'main';
    const session = normalizeTmuxSessionName(name);
    // Kill any existing session first to avoid "duplicate session" errors.
    await this.killSession(session).catch(() => { /* ignore if not exists */ });
    await this.exec([
      'new-session',
      '-d',
      '-s', session,
      '-n', window,
      '-c', dir,
      ...(processOwner ? ['-e', `${PROCESS_OWNER_ENV}=${processOwner}`] : []),
      command,
    ]);
    const paneId = await this.firstPaneId(session, window).catch(() => undefined);
    return { name: session, window, dir, ...(paneId ? { paneId } : {}) };
  }

  /**
   * First pane id of a window — the exact ADR-0019 control target component.
   * `#{pane_id}` (e.g. %0) survives window renames and never collides across
   * sessions in the same tmux server.
   */
  async firstPaneId(session: string, window: string): Promise<string | undefined> {
    try {
      const output = await this.exec(['list-panes', '-t', `${normalizeTmuxSessionName(session)}:${window}`, '-F', '#{pane_id}']);
      return output.split('\n').map(line => line.trim()).filter(Boolean)[0];
    } catch {
      return undefined;
    }
  }

  /**
   * Check if session exists
   */
  async hasSession(name: string): Promise<boolean> {
    try {
      await this.exec(['has-session', '-t', `=${normalizeTmuxSessionName(name)}`]);
      return true;
    } catch {
      return false;
    }
  }

  async sessionStatus(name: string): Promise<'present' | 'missing' | 'unknown'> {
    try {
      await this.exec(['has-session', '-t', `=${normalizeTmuxSessionName(name)}`]);
      return 'present';
    } catch (error) {
      return isMissingTmuxSession(error) ? 'missing' : 'unknown';
    }
  }

  async setSessionOwnership(name: string, token: string): Promise<void> {
    await this.exec(['set-option', '-t', normalizeTmuxSessionName(name), '@afk_repository_claims', token]);
  }

  async sessionOwnership(name: string): Promise<string | undefined> {
    try { return await this.exec(['show-options', '-qv', '-t', normalizeTmuxSessionName(name), '@afk_repository_claims']); }
    catch { return undefined; }
  }

  /**
   * List all tmux sessions
   */
  async listSessions(): Promise<TmuxSession[]> {
    try {
      const output = await this.exec(['list-sessions', '-F', '#{session_name}:#{window_name}:#{session_dir}:#{session_status}:#{session_created}']);
      if (!output) return [];
      return output.split('\n').filter(Boolean).map(line => {
        const [name, window, dir, status, created] = line.split(':');
        return { name, window, dir, status, created };
      });
    } catch {
      return [];
    }
  }

  /**
   * Stop the processes in unshared windows before removing the session.
   */
  async killSession(name: string, expectedOwner?: string): Promise<void> {
    if (expectedOwner !== undefined && !PROCESS_OWNER_PATTERN.test(expectedOwner)) throw new Error('Invalid tmux process owner');
    const session = normalizeTmuxSessionName(name);
    let panes: string;
    try {
      panes = await this.exec(['list-panes', '-a', '-F', `#{session_id} #{pid} #{pane_pid} #{window_linked} #{pane_dead} #{${PROCESS_OWNER_ENV}} #{session_name}`]);
    } catch (error) {
      if (!isMissingTmuxSession(error)) throw error;
      panes = '';
    }
    const processes = new Map<number, number>();
    const protectedPanes = new Set<number>();
    let sessionId: string | undefined;
    let owner = expectedOwner;
    for (const row of panes.split('\n')) {
      const match = row.match(/^(\$\d+) (\d+) (\d+) ([01]) ([01]) (\S*) (.*)$/);
      if (!match) continue;
      const panePid = Number(match[3]);
      const target = match[7] === session && (!expectedOwner || match[6] === expectedOwner);
      if (match[5] === '0' && (!target || match[4] === '1')) protectedPanes.add(panePid);
      if (!target) continue;
      sessionId = match[1];
      if (PROCESS_OWNER_PATTERN.test(match[6]!)) owner = match[6];
      if (match[4] === '0' && match[5] === '0') processes.set(panePid, Number(match[2]));
    }
    await stopPaneProcesses(processes, protectedPanes, owner);
    if (!sessionId) return;
    try {
      await this.exec(['kill-session', '-t', sessionId]);
    } catch (error) {
      if (!isMissingTmuxSession(error)) throw error;
    }
  }

  /**
   * Create a new window in an existing session with a command
   */
  async newWindow(session: string, command: string): Promise<void> {
    await this.exec(['new-window', '-t', normalizeTmuxSessionName(session), '-d', command]);
  }

  /**
   * List windows in a session
   */
  async listWindows(session: string): Promise<string[]> {
    try {
      const output = await this.exec(['list-windows', '-t', normalizeTmuxSessionName(session), '-F', '#{window_name}']);
      if (!output) return [];
      return output.split('\n').filter(Boolean);
    } catch {
      return [];
    }
  }

  /**
   * Check if we're running inside a tmux client
   */
  isInsideTmux(): boolean {
    return !!process.env.TMUX;
  }

  /**
   * Attach to a tmux session.
   * - Inside tmux: creates a new window in the target session (avoids duplicate)
   * - Outside tmux: switches client to the target session
   * Returns true if session exists and attach was initiated.
   */
  async attach(session: string): Promise<boolean> {
    if (!await this.hasSession(session)) return false;
    const windows = await this.listWindows(session);
    if (windows.length === 0) return false;

    if (this.isInsideTmux()) {
      // Inside tmux: create a new window in the target session (no duplicate attach)
      await this.newWindow(session, `tmux attach -t ${normalizeTmuxSessionName(session)}`);
    } else {
      // Outside tmux: switch to the session
      await this.exec(['switch-client', '-t', `${normalizeTmuxSessionName(session)}:${windows[0]}`]);
    }
    return true;
  }

  /**
   * Send keys to session.
   * Uses Control Mode connection if open, otherwise falls back to exec.
   * Auto-opens Control Mode on first use if not already connected.
   */
  async sendKeys(session: string, window: string, keys: string | string[]): Promise<void> {
    const target = `${normalizeTmuxSessionName(session)}:${window}`;
    const keyArray = Array.isArray(keys) ? keys : [keys];

    // Auto-open Control Mode if not connected
    const normalized = normalizeTmuxSessionName(session);
    if (!this.controlMode || this.currentSession !== normalized) {
      await this.openSession(normalized);
    }

    // Use Control Mode for batched command sending
    for (const key of keyArray) {
      this.controlMode!.sendRawCommand(`send-keys -t ${target} -- ${key}`);
      this.controlMode!.sendRawCommand('send-keys -t ' + target + ' C-m');
      await this.sleep(100);
    }
  }

  /**
   * Capture pane content
   */
  async capturePane(session: string, window: string, options: TmuxCaptureOptions = {}): Promise<string> {
    const { lines = 50, history = 100 } = options;
    const target = `${normalizeTmuxSessionName(session)}:${window}`;
    try {
      const output = await this.exec([
        'capture-pane', '-t', target, '-p', '-S', `-${history}`,
      ]);
      const allLines = output.split('\n');
      return allLines.slice(-lines).join('\n');
    } catch {
      return '(capture failed)';
    }
  }

  /**
   * Wait for an interactive provider to be ready for input.
   *
   * A modal that is up when the goal is about to be typed takes the keyboard
   * with it: the goal would be typed into the modal and lost with it. AFK
   * answers the modal instead of waiting the timeout out.
   */
  async waitForPrompt(
    worktreeDir: string,
    timeout: number = 30000,
    provider: string = 'claude-code',
    session?: string,
    window: string = 'main',
  ): Promise<boolean> {
    const { promises: fs } = await import('fs');
    const { join } = await import('path');
    const statusPath = join(workspaceDataDirectory(worktreeDir), 'claude-status.json');
    const start = Date.now();
    let sessionSeen = false;
    let answered: string | undefined;

    while (Date.now() - start < timeout) {
      if (session) {
        if (!sessionSeen && await this.hasSession(session)) sessionSeen = true;
        if (sessionSeen) {
          // The visible screen only: an answered dialog scrolls into tmux
          // history, and matching its text there would make AFK answer the
          // same question forever while the goal waits behind it.
          const pane = await this.capturePane(session, window, { history: 0 });
          // A modal covers the composer, so the composer never looks ready
          // and the keyboard belongs to the modal. Answer it first.
          const modal = agentModalInPane(provider, pane);
          if (modal) {
            await this.answerModal(session, window, provider, modal, answered === modal.name);
            answered = modal.name;
            await this.sleep(500);
            continue;
          }
          if (provider !== 'claude-code') {
            if (!supportsComposerState(provider)) {
              await this.sleep(500);
              return true;
            }
            // The session exists, but the TUI may still be starting up.
            // Sending the goal before the composer exists loses the keystrokes.
            if (composerIsEmpty(provider, pane)) return true;
          }
        }
      }
      if (provider === 'claude-code') {
        // Claude Code's statusline renders only once its TUI is up; a modal
        // in the way keeps it from rendering at all.
        try {
          await fs.access(statusPath);
          return true;
        } catch {
          /* the statusline has not rendered yet */
        }
      }
      await this.sleep(500);
    }
    // A provider whose composer marker AFK cannot read must not fail the
    // run: the session exists and the goal can still be submitted.
    return provider === 'claude-code' ? false : sessionSeen;
  }

  /**
   * Answer a modal the agent TUI opened.
   *
   * The first answer selects the option AFK wants and confirms it. A retry
   * only confirms: the selection has already moved, and moving it again
   * wraps around to the option AFK does not want — Claude Code's trust
   * question highlights "No, exit" by default.
   */
  private async answerModal(
    session: string,
    window: string,
    provider: string,
    modal: AgentModal,
    retry: boolean,
  ): Promise<void> {
    if (provider === 'claude-code' && !isClaudeTrustPreseedEnabled()) return;
    const target = `${normalizeTmuxSessionName(session)}:${window}`;
    const keys = retry ? [modal.confirm] : [...modal.select, modal.confirm];
    logger.info({ session, window, provider, modal: modal.name, keys }, 'agent TUI opened a modal; answering it');
    for (const key of keys) {
      await this.exec(['send-keys', '-t', target, key]);
      await this.sleep(100);
    }
  }

  /**
   * Send /goal command with text, followed by instructions to write signal.
   * @param signalType - The signal type to write on completion (default: 'goal_complete')
   */
  async sendPrompt(
    worktreeDir: string,
    session: string,
    window: string,
    prompt: string,
    signalType: string = 'goal_complete',
    provider: string = 'claude-code',
  ): Promise<void> {
    const hasPrompt = await this.waitForPrompt(worktreeDir, 30000, provider, session, window);
    if (!hasPrompt) throw new Error(`Timeout waiting for ${provider} prompt`);

    const target = `${normalizeTmuxSessionName(session)}:${window}`;
    // Type the prompt text directly (which already contains `/goal ` prefix).
    //
    // The prompt may contain newlines: the goal is built from several
    // pieces, and the backlog criteria live in a file the agent reads. tmux
    // sends an embedded newline as a line feed (0x0A), not as a carriage
    // return (0x0D) — verified against a raw-mode pane — and the composer
    // submits on the carriage return that `C-m` sends below. A newline in
    // the prompt therefore reaches the composer as text instead of
    // submitting the goal half-way through.
    await this.exec(['send-keys', '-t', target, '--', prompt]);
    await this.sleep(500);

    // After the agent completes the goal, it reports completion via
    // ExecutionResult (structured output).
    //
    // Double-tap C-m to submit: the first Enter can be lost if the TUI is
    // mid-redraw on a long wrapped line; the second is a harmless no-op.
    await this.exec(['send-keys', '-t', target, 'C-m']);
    await this.sleep(300);
    await this.exec(['send-keys', '-t', target, 'C-m']);

    if (!supportsComposerState(provider)) return;
    await this.confirmPromptSubmitted(session, window, provider);
  }

  /**
   * Type text into the agent's composer and submit it.
   *
   * Used to ask an agent that finished its turn to report its result: the
   * goal is already in the TUI, only the report is missing.
   */
  async sendText(session: string, window: string, text: string): Promise<void> {
    const target = `${normalizeTmuxSessionName(session)}:${window}`;
    await this.exec(['send-keys', '-t', target, '--', text]);
    await this.sleep(300);
    await this.exec(['send-keys', '-t', target, 'C-m']);
  }

  /**
   * Make sure the goal actually reached the agent.
   *
   * An agent TUI can open a modal of its own — Codex shows "Update available"
   * when a newer version is installed — and such a modal grabs the keyboard.
   * The Enter presses that submit the goal are then swallowed, the goal stays
   * in the composer, and the run waits for a signal that will never arrive.
   * Pressing Enter again submits it.
   */
  private async confirmPromptSubmitted(
    session: string,
    window: string,
    provider: string,
  ): Promise<void> {
    const target = `${normalizeTmuxSessionName(session)}:${window}`;
    let answered: string | undefined;
    for (let attempt = 0; attempt < PROMPT_SUBMIT_ATTEMPTS; attempt += 1) {
      await this.sleep(PROMPT_SUBMIT_POLL_MS);
      const pane = await this.capturePane(session, window, { history: 0 });
      if (composerIsEmpty(provider, pane)) return;
      // A modal takes the keyboard: the Enter that submits the goal is
      // swallowed by it, and the modal has to be answered the way it wants.
      const modal = agentModalInPane(provider, pane);
      if (modal) {
        await this.answerModal(session, window, provider, modal, answered === modal.name);
        answered = modal.name;
        continue;
      }
      await this.exec(['send-keys', '-t', target, 'C-m']);
    }
    const pane = await this.capturePane(session, window, { history: 0 });
    if (composerIsEmpty(provider, pane)) return;
    logger.warn(
      { session, window, provider, modal: answered },
      'agent composer still holds the goal after repeated submit attempts',
    );
  }

  /**
   * Wait for signal file to appear.
   * Uses Control Mode output events when connected, falls back to polling.
   */
  async waitForSignal(
    session: string,
    window: string,
    signalType: Signal['type'],
    worktreeDir: string,
    timeout: number = 300000
  ): Promise<Signal | null> {
    // Try Control Mode first if connected to this session
    if (this.controlMode && this.currentSession === normalizeTmuxSessionName(session)) {
      return new Promise<Signal | null>((resolve) => {
        const outputHandler = (_pane: string, text: string) => {
          // When we see the signal file written, resolve
          const signal = this.signalReaders.readSignalSync(worktreeDir);
          if (signal && signal.type === signalType) {
            this.controlMode!.offOutput(outputHandler);
            resolve(signal);
          }
        };
        this.controlMode!.onOutput(outputHandler);

        // Timeout fallback
        const timer = setTimeout(() => {
          this.controlMode!.offOutput(outputHandler);
          resolve(null);
        }, timeout);
      });
    }

    // Fallback: filesystem polling
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const signal = await this.signalReaders.readSignal(worktreeDir);
      if (signal && signal.type === signalType) return signal;
      await this.sleep(2000);
    }
    return null;
  }

  /**
   * Wait for ANY of several signal types
   */
  async waitForAnySignal(
    session: string,
    window: string,
    signalTypes: Signal['type'][],
    worktreeDir: string,
    timeout: number = TIMEOUTS.TMUX_SESSION_TIMEOUT
  ): Promise<Signal | null> {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const signal = await this.signalReaders.readSignal(worktreeDir);
      if (signal && signalTypes.includes(signal.type)) return signal;
      await this.sleep(2000);
    }
    return null;
  }

  /**
   * Wait for tmux session to exit
   */
  async waitSessionExit(session: string, timeout: number = TIMEOUTS.TMUX_SESSION_TIMEOUT): Promise<number> {
    return new Promise((resolve, reject) => {
      const proc = spawn('bash', ['-c', `
        while tmux has-session -t "${normalizeTmuxSessionName(session)}" 2>/dev/null; do sleep 2; done
        echo "SESSION_EXITED"
      `], { stdio: 'pipe' });
      let stdout = '';
      proc.stdout?.on('data', (data) => { stdout += data.toString(); });
      const timer = setTimeout(() => { proc.kill(); reject(new Error(`timeout after ${timeout}ms`)); }, timeout);
      proc.on('close', (code) => { clearTimeout(timer); resolve(code ?? 0); });
      proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    });
  }

  private async exec(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const proc = spawn('tmux', args, { stdio: 'pipe' });
      let stdout = '';
      let stderr = '';
      proc.stdout?.on('data', (data) => { stdout += data.toString(); });
      proc.stderr?.on('data', (data) => { stderr += data.toString(); });
      proc.on('close', (code) => {
        if (code === 0) resolve(stdout.trim());
        else reject(new Error(`tmux command failed: ${stderr || stdout}`));
      });
      proc.on('error', reject);
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}
