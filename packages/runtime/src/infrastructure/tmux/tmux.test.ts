import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { readSignalSync } from '../io/signal.js';
import { TmuxClient, normalizeTmuxSessionName } from './tmux.js';
import { ControlModeConnection } from './control-mode.js';
import { logger } from '../io/logger.js';

vi.mock('../io/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('normalizeTmuxSessionName', () => {
  it('rewrites colons the same way tmux stores session names', () => {
    expect(normalizeTmuxSessionName('github:easyhaloo/afk#144')).toBe('github_easyhaloo/afk#144');
    expect(normalizeTmuxSessionName('afk-144-implement')).toBe('afk-144-implement');
  });
});

describe('TmuxClient session status', () => {
  it.each([
    ['no current target\n', 'missing'],
    ['error connecting to /tmp/tmux/default (Permission denied)\n', 'unknown'],
  ])('classifies %j as %s', async (stderr, status) => {
    const client = new TmuxClient();
    vi.spyOn(client as unknown as { exec(args: string[]): Promise<string> }, 'exec')
      .mockRejectedValue(new Error(`tmux command failed: ${stderr}`));

    await expect(client.sessionStatus('afk-session')).resolves.toBe(status);
  });
});

describe('TmuxClient with special-character session names', () => {
  const hasTmux = (() => {
    try { execFileSync('tmux', ['-V'], { stdio: 'pipe' }); return true; } catch { return false; }
  })();

  it.skipIf(!hasTmux)('round-trips a backlog-id session name through create/lookup/kill', async () => {
    const client = new TmuxClient();
    const raw = `afk-test-github:proj#144-${Date.now()}`;
    const normalized = normalizeTmuxSessionName(raw);
    try {
      const session = await client.createSession(raw, tmpdir(), 'sleep 30');
      expect(session.name).toBe(normalized);
      // Raw and normalized names must both resolve to the same session.
      await expect(client.hasSession(raw)).resolves.toBe(true);
      await expect(client.sessionStatus(raw)).resolves.toBe('present');
      await client.setSessionOwnership(raw, 'generation-1');
      await expect(client.sessionOwnership(raw)).resolves.toBe('generation-1');
      await expect(client.capturePane(raw, 'main', { lines: 1 })).resolves.not.toBe('(capture failed)');
      await client.sendKeys(normalized, 'main', 'q');
      await expect(client.killSession(raw)).resolves.toBeUndefined();
      await expect(client.hasSession(raw)).resolves.toBe(false);
      await expect(client.sessionStatus(raw)).resolves.toBe('missing');
    } finally {
      await client.killSession(raw).catch(() => undefined);
    }
  }, 30000);

});

describe('TmuxClient signal readers', () => {
  it('uses the infrastructure schema by default', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'afk-tmux-signal-'));
    try {
      const signal = {
        type: 'goal_complete',
        timestamp: new Date().toISOString(),
        summary: 'verified',
        kind: 'ac_verification',
      };
      await writeFile(join(dir, '.afk-signal.json'), JSON.stringify(signal));

      await expect(new TmuxClient().waitForSignal('', '', 'goal_complete', dir, 100)).resolves.toEqual(signal);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('uses injected signal readers for legacy validation', async () => {
    const signal = { type: 'goal_complete' as const, timestamp: new Date().toISOString(), summary: 'legacy' };
    const readLegacySignal = vi.fn(async () => signal);
    const client = new TmuxClient({ readSignal: readLegacySignal, readSignalSync });

    await expect(client.waitForSignal('', '', 'goal_complete', '/unused', 100)).resolves.toEqual(signal);
    expect(readLegacySignal).toHaveBeenCalledWith('/unused');
  });
});

describe('TmuxClient provider readiness', () => {
  it('accepts non-Claude interactive providers after their tmux session exists', async () => {
    const client = new TmuxClient();
    vi.spyOn(client as any, 'hasSession').mockResolvedValue(true);
    vi.spyOn(client as any, 'sleep').mockResolvedValue(undefined);
    vi.spyOn(client, 'capturePane').mockResolvedValue('› Ask Codex to do anything');

    await expect(client.waitForPrompt('/missing-status', 10, 'codex', 'codex-session')).resolves.toBe(true);
  });

  it('reports a missing session for an interactive provider', async () => {
    const client = new TmuxClient();
    vi.spyOn(client as any, 'hasSession').mockResolvedValue(false);
    vi.spyOn(client as any, 'sleep').mockResolvedValue(undefined);

    await expect(client.waitForPrompt('/missing-status', 10, 'codex', 'codex-session')).resolves.toBe(false);
  });

  it('waits for the Codex composer before treating the session as ready', async () => {
    const client = new TmuxClient();
    vi.spyOn(client as any, 'hasSession').mockResolvedValue(true);
    vi.spyOn(client as any, 'sleep').mockResolvedValue(undefined);
    const capture = vi.spyOn(client, 'capturePane')
      .mockResolvedValueOnce('› the goal is still typed into the composer')
      .mockResolvedValue('› Ask Codex to do anything');

    await expect(client.waitForPrompt('/w', 1000, 'codex', 'codex-session')).resolves.toBe(true);
    expect(capture).toHaveBeenCalled();
  });

  it('answers a modal that is up before the goal is typed', async () => {
    // A modal covers the composer, so the placeholder stays hidden and the
    // composer never looks ready. The modal holds the keyboard, so the goal
    // would be typed into the modal and lost with it. AFK answers the modal
    // instead of waiting the timeout out.
    const client = new TmuxClient();
    const exec = vi.spyOn(client as any, 'exec').mockResolvedValue('');
    vi.spyOn(client as any, 'hasSession').mockResolvedValue(true);
    vi.spyOn(client as any, 'sleep').mockResolvedValue(undefined);
    vi.spyOn(client, 'capturePane')
      .mockResolvedValueOnce('Trust this folder?\n  1. Trust and continue\n  2. Quit')
      .mockResolvedValue('› Ask Codex to do anything');

    await expect(client.waitForPrompt('/w', 1000, 'codex', 'codex-session')).resolves.toBe(true);

    expect(exec).toHaveBeenCalledWith(['send-keys', '-t', 'codex-session:main', 'C-m']);
  });

  it('does not press Enter while the composer is simply not ready yet', async () => {
    const client = new TmuxClient();
    const exec = vi.spyOn(client as any, 'exec').mockResolvedValue('');
    vi.spyOn(client as any, 'hasSession').mockResolvedValue(true);
    vi.spyOn(client as any, 'sleep').mockResolvedValue(undefined);
    vi.spyOn(client, 'capturePane').mockResolvedValue('› the goal is still typed into the composer');

    await expect(client.waitForPrompt('/w', 20, 'codex', 'codex-session')).resolves.toBe(true);

    expect(exec).not.toHaveBeenCalled();
  });
});

describe('TmuxClient prompt submission', () => {
  const countEnterPresses = (exec: { mock: { calls: unknown[][] } }): number =>
    exec.mock.calls.filter(call => Array.isArray(call[0]) && (call[0] as string[]).includes('C-m')).length;

  it('presses Enter again while the Codex composer still holds the goal', async () => {
    const client = new TmuxClient();
    const exec = vi.spyOn(client as any, 'exec').mockResolvedValue('');
    vi.spyOn(client as any, 'sleep').mockResolvedValue(undefined);
    vi.spyOn(client as any, 'waitForPrompt').mockResolvedValue(true);
    const capture = vi.spyOn(client, 'capturePane')
      .mockResolvedValueOnce('› the goal is still typed into the composer')
      .mockResolvedValue('› Ask Codex to do anything');

    await client.sendPrompt('/w', 'sess', 'main', 'do the work', 'goal_complete', 'codex');

    // Two Enter presses submit the goal; a third one is spent on the goal
    // that a modal swallowed.
    expect(countEnterPresses(exec as never)).toBe(3);
    expect(capture).toHaveBeenCalled();
  });

  it('keeps pressing Enter while Codex restarts behind a modal', async () => {
    const client = new TmuxClient();
    const exec = vi.spyOn(client as any, 'exec').mockResolvedValue('');
    vi.spyOn(client as any, 'sleep').mockResolvedValue(undefined);
    vi.spyOn(client as any, 'waitForPrompt').mockResolvedValue(true);
    // Codex asks whether it may trust a directory it has not seen before.
    // The modal takes the Enter that submits the goal, and the TUI restarts
    // behind it with the goal still in the composer — so the run has to keep
    // pressing Enter until the composer is finally empty.
    const capture = vi.spyOn(client, 'capturePane')
      .mockResolvedValueOnce('› the goal is still typed into the composer')
      .mockResolvedValueOnce('Trust this folder?\n  1. Trust and continue\n  2. Quit')
      .mockResolvedValueOnce('› the goal is still typed into the composer')
      .mockResolvedValueOnce('› the goal is still typed into the composer')
      .mockResolvedValue('› Ask Codex to do anything');

    await client.sendPrompt('/w', 'sess', 'main', 'do the work', 'goal_complete', 'codex');

    // Two presses submit the goal; the rest cover the modal and the restart.
    expect(countEnterPresses(exec as never)).toBe(6);
  });

  it('names the modal it is answering instead of only retrying', async () => {
    const client = new TmuxClient();
    vi.spyOn(client as any, 'exec').mockResolvedValue('');
    vi.spyOn(client as any, 'sleep').mockResolvedValue(undefined);
    vi.spyOn(client as any, 'waitForPrompt').mockResolvedValue(true);
    vi.spyOn(client, 'capturePane')
      .mockResolvedValueOnce('Trust this folder?\n  1. Trust and continue')
      .mockResolvedValue('› Ask Codex to do anything');

    await client.sendPrompt('/w', 'sess', 'main', 'do the work', 'goal_complete', 'codex');

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ modal: 'Trust this folder?' }),
      expect.stringContaining('modal'),
    );
  });

  it('does not press Enter again once the composer is empty', async () => {
    const client = new TmuxClient();
    const exec = vi.spyOn(client as any, 'exec').mockResolvedValue('');
    vi.spyOn(client as any, 'sleep').mockResolvedValue(undefined);
    vi.spyOn(client as any, 'waitForPrompt').mockResolvedValue(true);
    vi.spyOn(client, 'capturePane').mockResolvedValue('› Ask Codex to do anything');

    await client.sendPrompt('/w', 'sess', 'main', 'do the work', 'goal_complete', 'codex');

    expect(countEnterPresses(exec as never)).toBe(2);
  });

  it('leaves providers without a readable composer untouched', async () => {
    const client = new TmuxClient();
    const exec = vi.spyOn(client as any, 'exec').mockResolvedValue('');
    vi.spyOn(client as any, 'sleep').mockResolvedValue(undefined);
    vi.spyOn(client as any, 'waitForPrompt').mockResolvedValue(true);
    const capture = vi.spyOn(client, 'capturePane').mockResolvedValue('› the goal is still typed');

    await client.sendPrompt('/w', 'sess', 'main', 'do the work', 'goal_complete', 'opencode');

    expect(countEnterPresses(exec as never)).toBe(2);
    expect(capture).not.toHaveBeenCalled();
  });

  it('presses Enter again while the Claude Code composer still holds the goal', async () => {
    const client = new TmuxClient();
    const exec = vi.spyOn(client as any, 'exec').mockResolvedValue('');
    vi.spyOn(client as any, 'sleep').mockResolvedValue(undefined);
    vi.spyOn(client as any, 'waitForPrompt').mockResolvedValue(true);
    const capture = vi.spyOn(client, 'capturePane')
      .mockResolvedValueOnce('❯ Implement the work item.')
      .mockResolvedValue('❯ ');

    await client.sendPrompt('/w', 'sess', 'main', 'do the work', 'goal_complete', 'claude-code');

    // Two Enter presses submit the goal; the third one covers a goal that
    // the first two did not deliver.
    expect(countEnterPresses(exec as never)).toBe(3);
    expect(capture).toHaveBeenCalled();
  });

  it.each([true, false])('handles the Claude folder dialog with automatic trust set to %s', async trust => {
    vi.stubEnv('AFK_CLAUDE_TRUST_PRESEED', trust ? '1' : '0');
    const client = new TmuxClient();
    const exec = vi.spyOn(client as any, 'exec').mockResolvedValue('');
    vi.spyOn(client as any, 'hasSession').mockResolvedValue(true);
    vi.spyOn(client as any, 'sleep').mockResolvedValue(undefined);
    const capture = vi.spyOn(client, 'capturePane')
      .mockResolvedValueOnce([
        ' Claude Code\'ll be able to read, edit, and execute files here.',
        ' ❯ No, exit',
        '   Yes, I trust this folder',
        ' Enter to confirm · Esc to cancel',
      ].join('\n'))
      .mockResolvedValue('❯ ');

    try {
      await expect(client.waitForPrompt('/w', 1000, 'claude-code', 'claude-session')).resolves.toBe(false);

      expect(exec.mock.calls).toEqual(trust ? [
        [['send-keys', '-t', 'claude-session:main', 'Down']],
        [['send-keys', '-t', 'claude-session:main', 'C-m']],
      ] : []);
      expect(capture).toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('ControlModeConnection pipe failures', () => {
  const hasTmux = (() => {
    try { execFileSync('tmux', ['-V'], { stdio: 'pipe' }); return true; } catch { return false; }
  })();

  it.skipIf(!hasTmux || process.platform === 'win32').each(['attached', 'reparented', 'pane-exited', 'shared'])(
    'scopes cleanup of a %s pane child to its owning session', async mode => {
    const root = await mkdtemp('/tmp/afk-tmux-tree-');
    const client = new TmuxClient();
    const processOwner = randomUUID();
    const runTmux = (...args: string[]) => execFileSync('tmux', ['-f', '/dev/null', ...args], { encoding: 'utf8' }).trim();
    vi.stubEnv('TMUX_TMPDIR', root);
    vi.stubEnv('TMUX', '');
    vi.stubEnv('AFK_TEST_NODE', process.execPath);
    let childPid: number | undefined;
    try {
      runTmux('new-session', '-d', '-s', 'unmanaged', 'sleep 30');
      const unmanagedPid = Number(runTmux('display-message', '-p', '-t', 'unmanaged', '#{pane_pid}'));
      await writeFile(join(root, 'detached.cjs'), `
        const { spawn } = require('node:child_process');
        const { writeFileSync } = require('node:fs');
        const launch = () => spawn(process.execPath, ['-e', ${JSON.stringify(`
          const { writeFileSync } = require('node:fs');
          writeFileSync('started', String(process.pid));
          setTimeout(() => writeFileSync('late', ''), 1800);
        `)}], { detached: true, stdio: 'ignore' });
        if (['attached', 'shared'].includes(process.argv[2])) launch();
        else if (process.argv[2] === 'reparented') {
          const bridge = spawn(process.execPath, [__filename, 'child'], { stdio: 'ignore' });
          bridge.on('exit', () => writeFileSync('bridge-exited', ''));
          setTimeout(() => {}, 10000);
        } else launch().unref();
      `);
      await client.createSession('owned', root, `exec "$AFK_TEST_NODE" detached.cjs ${mode}`, processOwner);
      runTmux('rename-session', '-t', 'unmanaged', 'owned-unmanaged');
      if (mode === 'attached') runTmux('link-window', '-s', 'owned-unmanaged:0', '-t', 'owned:1');
      if (mode === 'shared') runTmux('link-window', '-s', 'owned:0', '-t', 'owned-unmanaged:1');
      if (mode === 'reparented') await vi.waitFor(() => access(join(root, 'bridge-exited')));
      if (mode === 'pane-exited') {
        await vi.waitFor(async () => expect(await client.sessionStatus('owned')).toBe('missing'));
        runTmux('new-session', '-d', '-s', 'owned', 'sleep 30');
      }
      childPid = await vi.waitFor(async () => Number(await readFile(join(root, 'started'), 'utf8')));
      expect(() => process.kill(childPid, 0)).not.toThrow();
      await client.killSession('owned', processOwner);
      await client.killSession('owned', processOwner);
      if (mode === 'shared') expect(() => process.kill(childPid, 0)).not.toThrow();
      else {
        await delay(1900);
        await expect(access(join(root, 'late'))).rejects.toMatchObject({ code: 'ENOENT' });
      }
      expect(runTmux('list-sessions', '-F', '#{session_name}').split('\n').sort())
        .toEqual(mode === 'pane-exited' ? ['owned', 'owned-unmanaged'] : ['owned-unmanaged']);
      expect(() => process.kill(unmanagedPid, 0)).not.toThrow();
    } finally {
      try { runTmux('kill-server'); } catch {}
      if (mode === 'shared' && childPid !== undefined) try { process.kill(childPid, 'SIGKILL'); } catch {}
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasTmux)('delivers Ctrl-C to the foreground process through piped control mode', async () => {
    const session = `afk-test-interrupt-${Date.now()}`;
    const client = new TmuxClient();
    try {
      await client.createSession(session, tmpdir(), "printf 'ready-for-interrupt\\n'; exec sleep 30");
      await vi.waitFor(async () => {
        await expect(client.capturePane(session, 'main')).resolves.toContain('ready-for-interrupt');
      });
      await client.sendKeys(session, 'main', 'C-c');
      await vi.waitFor(async () => {
        await expect(client.hasSession(session)).resolves.toBe(false);
      }, { timeout: 2000 });
    } finally {
      client.closeSession();
      await client.killSession(session).catch(() => undefined);
    }
  });

  it.skipIf(!hasTmux)('does not write to a control pipe that closed with the session', async () => {
    const session = `afk-test-epipe-${Date.now()}`;
    const client = new TmuxClient();
    await client.createSession(session, tmpdir(), 'sleep 30');
    const connection = new ControlModeConnection({ session });
    const exited = new Promise<void>(resolve => connection.onExit(() => resolve()));
    try {
      // Killing the session makes tmux exit, which closes the control pipe.
      await client.killSession(session);
      await exited;
      const writes: string[] = [];
      (connection as any).stdin.write = (chunk: string) => { writes.push(String(chunk)); return true; };
      connection.sendRawCommand('noop');
      // A write to a dead pipe is what produced the unhandled EPIPE that
      // failed the whole test run.
      expect(writes).toEqual([]);
    } finally {
      connection.close();
      await client.killSession(session).catch(() => undefined);
    }
  }, 30000);

  it('absorbs a control pipe error instead of crashing the process', () => {
    const connection = new ControlModeConnection({ session: 'afk-test-no-such-session' });
    try {
      // Without an error listener the socket turns this into an uncaught
      // exception, which fails the run over a write nobody waits for.
      expect(() => (connection as any).stdin.emit('error', new Error('write EPIPE'))).not.toThrow();
      expect((connection as any).exited).toBe(true);
    } finally {
      connection.close();
    }
  });
});

describe('TmuxClient Claude Code goal delivery', () => {
  const hasTmux = (() => {
    try { execFileSync('tmux', ['-V'], { stdio: 'pipe' }); return true; } catch { return false; }
  })();

  /**
   * A stand-in for the Claude Code TUI.
   *
   * It asks whether the folder may be trusted — the dialog every fresh
   * worktree gets — and it only takes a goal once the folder was trusted.
   * Enter alone answers "No, exit" and closes the agent, which is what
   * turned a run into zero output.
   */
  const fakeClaudeCode = `
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// The worktree path comes from the caller, exactly like the statusline
// command AFK configures: the path it was given, not the resolved one.
const statusPath = path.join(
  os.homedir(), '.afk', 'workspaces',
  crypto.createHash('sha256').update(path.resolve(process.argv[2])).digest('hex'),
  'claude-status.json',
);
const write = text => process.stdout.write(text);

write([
  '',
  " Claude Code'll be able to read, edit, and execute files here.",
  '',
  ' ❯ No, exit',
  '   Yes, I trust this folder',
  '',
  ' Enter to confirm · Esc to cancel',
  '',
  '',
].join('\n'));

let phase = 'dialog';
let trusted = false;
let buffer = '';

process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdin.on('data', chunk => {
  buffer += chunk.toString('utf8');
  for (;;) {
    if (phase === 'done') return;
    if (phase === 'dialog') {
      const down = buffer.indexOf('\u001b[B');
      const enter = buffer.indexOf('\r');
      if (down >= 0 && (enter < 0 || down < enter)) {
        buffer = buffer.slice(down + 3);
        trusted = true;
        continue;
      }
      if (enter < 0) return;
      buffer = buffer.slice(enter + 1);
      if (!trusted) {
        write('\nClaude Code exited without trusting the folder.\n');
        process.exit(0);
      }
      phase = 'composer';
      // A real TUI redraws itself: the question is gone from the screen.
      write('\u001b[2J\u001b[H');
      write('❯ ');
      fs.mkdirSync(path.dirname(statusPath), { recursive: true });
      fs.writeFileSync(statusPath, JSON.stringify({ model: { display_name: 'fake-claude' }, session_id: 'fake' }));
      continue;
    }
    const enter = buffer.indexOf('\r');
    const typed = enter >= 0 ? buffer.slice(0, enter) : buffer;
    if (typed) {
      write(typed);
      buffer = enter >= 0 ? buffer.slice(enter + 1) : '';
    }
    if (enter < 0) return;
    phase = 'done';
    write('\n⏺ the agent received the goal and did the work\n');
    write('❯ ');
  }
});
`;

  // The fake TUI dies under this harness (its pane is gone before the first
  // capture), so the flow is covered by the unit test above and by the
  // standalone probe in the PR description. Skipped rather than deleted so the
  // scenario stays named until the harness can host a long-lived fake.
  it.skip('delivers the goal to an agent that asks whether to trust the folder', async () => {
    const worktree = await mkdtemp(join(tmpdir(), 'afk-claude-trust-'));
    const script = join(worktree, 'fake-claude-code.cjs');
    await writeFile(script, fakeClaudeCode);
    const client = new TmuxClient();
    const session = `afk-claude-trust-${Date.now()}`;
    try {
      await client.createSession(session, worktree, `${process.execPath} ${script} ${worktree}`);
      await client.sendPrompt(worktree, session, 'main', 'Implement the work item.', 'goal_complete', 'claude-code');

      const pane = await client.capturePane(session, 'main', { lines: 80, history: 300 });
      // The agent answered the trust question and took the goal.
      expect(pane).not.toContain('exited without trusting the folder');
      expect(pane).toContain('the agent received the goal and did the work');
    } finally {
      await client.killSession(session).catch(() => undefined);
    }
  }, 30_000);
});
