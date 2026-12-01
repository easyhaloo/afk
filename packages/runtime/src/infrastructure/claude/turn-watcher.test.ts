import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeTurnWatcher } from './turn-watcher.js';
import { claudeProjectSlug } from '../../shared/agent-transcript-path.js';
import { workspaceDataDirectory } from '../../shared/workspace-paths.js';

/** A turn that ran and handed the turn back to the user. */
const FINISHED_TURN = [
  JSON.stringify({ type: 'user', message: { role: 'user', content: 'Implement the work item.' } }),
  JSON.stringify({ type: 'api-request', id: 'req-1' }),
  JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Please run /login · API Error: 403 No active subscription' }] },
  }),
  JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 3278 }),
];

let fixtureRoot: string;
let state: string;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (state) await rm(state, { recursive: true, force: true });
  if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true });
});

async function fakeHome(lines: string[]) {
  fixtureRoot = await mkdtemp(join(tmpdir(), 'afk-claude-turn-'));
  const worktree = join(fixtureRoot, 'worktree');
  const config = join(fixtureRoot, 'claude-config');
  vi.stubEnv('CLAUDE_CONFIG_DIR', config);
  await mkdir(worktree);
  const directory = join(config, 'projects', claudeProjectSlug(await realpath(worktree)));
  state = workspaceDataDirectory(worktree);
  await mkdir(directory, { recursive: true });
  await mkdir(state, { recursive: true });
  const statusPath = join(state, 'claude-status.json');
  await writeFile(statusPath, JSON.stringify({ session_id: 'session' }));
  await writeFile(join(directory, 'session.jsonl'), lines.join('\n'));
  return { worktree, directory, statusPath };
}

describe('ClaudeTurnWatcher', () => {
  it('ignores completed transcripts belonging to a different session, even in the same workspace', async () => {
    const { worktree, directory, statusPath } = await fakeHome([]);
    await writeFile(join(directory, 'different.jsonl'), FINISHED_TURN.join('\n'));
    const watcher = new ClaudeTurnWatcher();
    await expect(watcher.check(worktree)).resolves.toBeUndefined();

    await writeFile(statusPath, JSON.stringify({ session_id: 'different' }));
    await expect(watcher.check(worktree)).resolves.toMatchObject({ ended: true });
    await rm(statusPath);
    await expect(watcher.check(worktree)).resolves.toBeUndefined();
  });

  it('skips a transcript written before the attempt started', async () => {
    const { worktree } = await fakeHome(FINISHED_TURN);
    await expect(new ClaudeTurnWatcher().check(worktree, Date.now() + 60_000)).resolves.toBeUndefined();
  });

  it('reports a turn that ended, with the agent\'s own words as the reason', async () => {
    const { worktree } = await fakeHome(FINISHED_TURN);
    const watcher = new ClaudeTurnWatcher();

    const verdict = await watcher.check(worktree, Date.now() - 60_000);

    expect(verdict?.ended).toBe(true);
    expect(verdict?.message).toContain('finished its turn without writing the completion signal');
    expect(verdict?.message).toContain('Please run /login');
  });

  it('reports nothing while the turn is still running', async () => {
    const { worktree } = await fakeHome([
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Implement the work item.' } }),
      JSON.stringify({ type: 'api-request', id: 'req-1' }),
    ]);
    const watcher = new ClaudeTurnWatcher();

    await expect(watcher.check(worktree, Date.now() - 60_000)).resolves.toBeUndefined();
  });

  it('reports nothing when another turn started after the last one ended', async () => {
    const { worktree } = await fakeHome([
      ...FINISHED_TURN,
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'now write the signal' } }),
      JSON.stringify({ type: 'api-request', id: 'req-2' }),
    ]);
    const watcher = new ClaudeTurnWatcher();

    await expect(watcher.check(worktree, Date.now() - 60_000)).resolves.toBeUndefined();
  });

  it('ignores a line the tail cut in half', async () => {
    const { worktree } = await fakeHome(['{"type":"assist', ...FINISHED_TURN]);
    const watcher = new ClaudeTurnWatcher();

    const verdict = await watcher.check(worktree, Date.now() - 60_000);

    expect(verdict?.ended).toBe(true);
  });
});
