import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TaskRuntimeRecord } from '@afk/runtime/application/runtime/task-runtime';
import { requireNodeSqlite } from '@afk/runtime/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startConsole } from './http.js';
import { readWorkspace, readWorkspaceArtifact, projectWorkspaceSteps } from './workspace.js';

const { DatabaseSync } = requireNodeSqlite<typeof import('node:sqlite')>(createRequire(import.meta.url));

const fixture = vi.hoisted(() => ({
  root: '',
  resolveRun: vi.fn(),
  getActive: vi.fn(),
  listArchive: vi.fn(),
}));
vi.mock('./inventory.js', () => ({ resolveRun: fixture.resolveRun }));
vi.mock('@afk/runtime/application/runtime/task-runtime', () => ({
  TaskRuntimeStore: class {
    root = fixture.root;
    getActive = fixture.getActive;
    listArchive = fixture.listArchive;
    diagnosticPathFor(id: string) {
      return join(this.root, 'diagnostics', Buffer.from(id).toString('base64url'));
    }
  },
}));

const taskId = 'github:acme/web#18';
const runId = 'run-1';
const session = 'github_acme/web#18';
const owner = '11111111-1111-1111-1111-111111111111';
const worktree = '/example/worktree';
let temp: string;
let socket: string | undefined;
let runtime: TaskRuntimeRecord;

function registerResource({ id = runId, kind = 'tmux', state = 'active', metadata = {} } = {}) {
  mkdirSync(join(temp, 'storage'), { recursive: true });
  const db = new DatabaseSync(join(temp, 'storage', 'afk.sqlite'));
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS afk_resources (
      run_id TEXT, kind TEXT, origin TEXT, status TEXT, name TEXT, engine TEXT,
      external_id TEXT, worktree_path TEXT, metadata_json TEXT
    )`);
    db.prepare('INSERT INTO afk_resources VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      id, kind, kind === 'tmux' ? 'local-sandbox' : 'container-sandbox', state, session,
      kind === 'container' ? 'docker' : null, 'abcd1234abcd1234', worktree, JSON.stringify(metadata),
    );
  } finally {
    db.close();
  }
}

function logPath() {
  return join(fixture.root, 'diagnostics', Buffer.from(runId).toString('base64url'), 'output.log');
}

beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), 'afk-web-workspace-')));
  fixture.root = join(temp, 'runtime', 'tasks');
  fixture.resolveRun.mockResolvedValue({ item: { id: taskId, issueNumber: 18, providerRef: taskId }, run: { id: runId, status: 'running' } });
  runtime = {
    runId, backlogId: '18', providerRef: taskId, status: 'running', phase: 'implementing',
    sandboxProvider: 'local', executionMode: 'interactive', agentProvider: 'codex',
    agentTransport: 'app-server', agentModelProvider: 'openai', agentAuth: 'api',
    branch: 'feat/work', worktree, session: taskId,
    startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(),
  };
  fixture.getActive.mockResolvedValue(runtime);
  fixture.listArchive.mockResolvedValue([]);
});

afterEach(() => {
  if (socket) spawnSync('tmux', ['-N', '-S', socket, 'kill-server']);
  socket = undefined;
  rmSync(temp, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('does not read runtime state for an inaccessible or mismatched run', async () => {
  fixture.resolveRun.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ item: { id: taskId }, run: { id: 'other-run' } });
  await expect(readWorkspace(taskId, runId)).resolves.toBeUndefined();
  await expect(readWorkspace(taskId, runId)).resolves.toBeUndefined();
  expect(fixture.getActive).not.toHaveBeenCalled();
});

it.each(['18', taskId])('rejects a conflicting provider reference for runtime backlog id %s', async backlogId => {
  runtime.backlogId = backlogId;
  runtime.providerRef = 'github:other/web#18';
  mkdirSync(dirname(logPath()), { recursive: true });
  writeFileSync(logPath(), 'unrelated output');
  const result = await readWorkspace(taskId, runId);
  expect(result).toEqual({ available: false, reason: expect.stringContaining('归属') });
});

it('does not select another run or a closed registration', async () => {
  registerResource({ id: 'other-run' });
  registerResource({ state: 'closed' });
  await expect(readWorkspace(taskId, runId)).resolves.toMatchObject({ available: false, reason: expect.stringContaining('终端') });
});

it('marks expired runtime unavailable and only returns its redacted snapshot', async () => {
  runtime.heartbeatAt = new Date(0).toISOString();
  mkdirSync(dirname(logPath()), { recursive: true });
  writeFileSync(logPath(), 'token=synthetic-value\nsame run');
  await expect(readWorkspace(taskId, runId)).resolves.toMatchObject({
    available: false, reason: expect.stringContaining('过期'), output: 'token=[redacted]\nsame run',
  });
});

it('retains archived output for the selected run only', async () => {
  runtime.status = 'completed';
  fixture.getActive.mockResolvedValue(undefined);
  fixture.listArchive.mockResolvedValue([{ ...runtime, runId: 'newer-run' }, runtime]);
  mkdirSync(dirname(logPath()), { recursive: true });
  writeFileSync(logPath(), 'retained output');
  await expect(readWorkspace(taskId, runId)).resolves.toMatchObject({ available: false, output: 'retained output' });
});

it('shows a registered Docker container as a read-only workspace and ignores unrelated diagnostics', async () => {
  runtime.sandboxProvider = 'docker';
  registerResource({ kind: 'container' });
  registerResource();
  runtime.diagnosticPath = temp;
  writeFileSync(join(temp, 'output.log'), 'unrelated output');
  mkdirSync(dirname(logPath()), { recursive: true });
  symlinkSync(join(temp, 'output.log'), logPath());
  await expect(readWorkspace(taskId, runId)).resolves.toMatchObject({
    available: true, agent: 'codex · app-server · openai · api', environment: 'docker · interactive',
    target: 'docker · abcd1234abcd1234', directory: worktree, output: undefined,
  });
});

it('exposes the registered container as a read-only live workspace', async () => {
  runtime.sandboxProvider = 'podman';
  registerResource({ kind: 'container' });
  const container = new DatabaseSync(join(temp, 'storage', 'afk.sqlite'));
  try { container.prepare('UPDATE afk_resources SET engine = ? WHERE run_id = ? AND kind = ?').run('podman', runId, 'container'); } finally { container.close(); }
  const result = await readWorkspace(taskId, runId);
  expect(result).toMatchObject({
    available: true,
    agent: 'codex · app-server · openai · api',
    environment: 'podman · interactive',
    target: 'podman · abcd1234abcd1234',
    directory: worktree,
  });
});

it('includes the runtime failure in a retained read-only workspace response', async () => {
  runtime.status = 'failed';
  runtime.errorSummary = 'secret=synthetic-value';
  fixture.getActive.mockResolvedValue(undefined);
  fixture.listArchive.mockResolvedValue([runtime]);
  await expect(readWorkspace(taskId, runId)).resolves.toMatchObject({
    available: false,
    reason: '运行已结束：secret=[redacted]',
  });
});

it('authorizes every workspace request before looking up the selected run', async () => {
  const { server, url } = await startConsole({ taskDetails: async () => undefined, snapshot: vi.fn(), workspace: readWorkspace, content: vi.fn() });
  const { origin, hash } = new URL(url);
  const endpoint = `${origin}/api/workspace?${new URLSearchParams({ taskId, runId })}`;
  try {
    expect((await fetch(endpoint)).status).toBe(401);
    expect((await fetch(endpoint, { headers: { Origin: 'http://example.invalid' } })).status).toBe(403);
    expect(fixture.resolveRun).not.toHaveBeenCalled();

    const login = await fetch(`${origin}/api/session`, {
      method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${hash.slice(1)}` },
    });
    expect(login.status).toBe(200);
    const { session: sessionKey } = await login.json() as { session: string };
    const headers = { Authorization: `Bearer ${sessionKey}` };
    fixture.resolveRun.mockResolvedValueOnce(undefined);
    expect((await fetch(endpoint, { headers })).status).toBe(404);
    expect(fixture.resolveRun).toHaveBeenCalledWith(taskId, runId);
    expect(fixture.getActive).not.toHaveBeenCalled();

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60_000);
    expect((await fetch(endpoint, { headers })).status).toBe(401);
    expect(fixture.resolveRun).toHaveBeenCalledTimes(1);
  } finally {
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  }
});

const tmuxAvailable = spawnSync('tmux', ['-V']).status === 0;
describe.skipIf(!tmuxAvailable)('with an isolated tmux server', () => {
  it('captures the registered pane even when a different pane is selected, and rejects a mismatched owner', async () => {
    socket = join(temp, 'tmux.sock');
    const paneId = execFileSync('tmux', ['-S', socket, '-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id}',
      '-s', session, '-n', 'main', '-e', `AFK_TMUX_EXECUTION_OWNER=${owner}`, "printf 'token=synthetic-value\\n'; sleep 30"],
    { encoding: 'utf8' }).trim();
    execFileSync('tmux', ['-N', '-S', socket, 'split-window', '-t', paneId, "printf 'unregistered output\\n'; sleep 30"]);
    vi.stubEnv('TMUX', `${socket},0,0`);
    registerResource({ metadata: { tmuxSession: session, tmuxWindowName: 'main', tmuxPaneId: paneId, processOwner: owner } });
    await vi.waitFor(async () => {
      const result = await readWorkspace(taskId, runId);
      expect(result).toMatchObject({ available: true, target: `${session}:main.${paneId}` });
      expect(result?.output).toContain('token=[redacted]');
      expect(result?.output).not.toMatch(/synthetic-value|unregistered output/);
    });

    execFileSync('tmux', ['-N', '-S', socket, 'rename-window', '-t', paneId, 'other']);
    await expect(readWorkspace(taskId, runId)).resolves.toMatchObject({ available: false, output: undefined });
    execFileSync('tmux', ['-N', '-S', socket, 'rename-window', '-t', paneId, 'main']);
    execFileSync('tmux', ['-N', '-S', socket, 'set-environment', '-t', session, 'AFK_TMUX_EXECUTION_OWNER', 'changed']);
    await expect(readWorkspace(taskId, runId)).resolves.toMatchObject({ available: false, output: undefined });
  });
});

describe('workspace steps, artifacts and download contract', () => {
  it('projects explicit step events with durations and falls back to lifecycle milestones', () => {
    const start = '2026-12-03T13:00:00.000Z';
    const mid = '2026-12-03T13:00:12.000Z';
    const end = '2026-12-03T13:00:45.000Z';
    const mk = (occurredAt: string, data: Record<string, unknown>, sequence: number) => ({
      id: `e-${sequence}`, sequence, schemaVersion: 1 as const, type: String(data.kind), occurredAt,
      context: { runId, workItemId: taskId, traceId: runId, attempt: 1, profileId: 'default', actor: { kind: 'system' as const, id: 'test' } },
      correlationId: runId, data,
    }) as never;

    const explicit = projectWorkspaceSteps([
      mk(start, { kind: 'step.started', stepId: 'implementation', phase: 'implementation' }, 1),
      mk(mid, { kind: 'step.completed', stepId: 'implementation', outcome: 'succeeded' }, 2),
      mk(mid, { kind: 'step.started', stepId: 'verify', phase: 'verification' }, 3),
      mk(end, { kind: 'step.completed', stepId: 'verify', outcome: 'failed' }, 4),
    ]);
    expect(explicit).toEqual([
      { id: 'implementation', label: '代码实现', phase: 'implementation', kind: undefined, status: 'succeeded', startedAt: start, completedAt: mid, durationMs: 12_000 },
      { id: 'verify', label: '质量验证', phase: 'verification', kind: undefined, status: 'failed', startedAt: mid, completedAt: end, durationMs: 33_000 },
    ]);

    const milestones = projectWorkspaceSteps([
      mk(start, { kind: 'workspace.prepared', branch: 'feat/work', workspace: worktree, baseBranch: 'main' }, 1),
      mk(mid, { kind: 'qa.started' }, 2),
      mk(end, { kind: 'qa.passed' }, 3),
    ]);
    expect(milestones.map(s => [s.id, s.label, s.status, s.durationMs])).toEqual([
      ['workspace', '准备运行环境', 'succeeded', 0],
      ['qa', '质量校验', 'succeeded', 33_000],
    ]);
  });

  it('lists regular diagnostic artifacts, computes outputMeta, and redacts downloaded artifacts', async () => {
    runtime.status = 'completed';
    fixture.getActive.mockResolvedValue(undefined);
    fixture.listArchive.mockResolvedValue([runtime]);
    const dir = dirname(logPath());
    mkdirSync(dir, { recursive: true });
    writeFileSync(logPath(), 'line1\ntoken=synthetic-value\n');
    writeFileSync(join(dir, 'report.txt'), 'secret=top-secret\nok');
    writeFileSync(join(dir, '.hidden'), 'skip');
    symlinkSync(join(dir, 'report.txt'), join(dir, 'linked.log'));

    const view = await readWorkspace(taskId, runId);
    expect(view?.outputMeta).toMatchObject({ lines: 3 });
    expect(view?.outputMeta?.bytes).toBeGreaterThan(0);
    expect(view?.artifacts?.map(a => [a.name, a.kind, a.downloadable])).toEqual([
      ['output.log', 'log', true],
      ['report.txt', 'file', true],
    ]);

    const downloaded = await readWorkspaceArtifact(taskId, runId, 'report.txt');
    expect(downloaded?.content).toBe('secret=[redacted]\nok');
    expect(await readWorkspaceArtifact(taskId, runId, '../secret')).toBeUndefined();
    expect(await readWorkspaceArtifact(taskId, runId, '.hidden')).toBeUndefined();
    expect(await readWorkspaceArtifact(taskId, runId, 'linked.log')).toBeUndefined();
  });

  it('marks oversized output.log as truncated metadata without reading it into memory', async () => {
    runtime.status = 'completed';
    fixture.getActive.mockResolvedValue(undefined);
    fixture.listArchive.mockResolvedValue([runtime]);
    const dir = dirname(logPath());
    mkdirSync(dir, { recursive: true });
    writeFileSync(logPath(), Buffer.alloc(256 * 1024 + 10, 'a'));

    const view = await readWorkspace(taskId, runId);
    expect(view?.output).toBeUndefined();
    expect(view?.outputMeta).toMatchObject({ bytes: 256 * 1024 + 10, lines: 0, truncated: true });
    expect(view?.artifacts?.[0]).toMatchObject({ name: 'output.log', downloadable: false });
    expect(await readWorkspaceArtifact(taskId, runId, 'output.log')).toBeUndefined();
  });

  it('enforces auth and filename validation on /api/workspace/artifact', async () => {
    const dir = dirname(logPath());
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'output.log'), 'token=abc\nhello');
    const { server, url } = await startConsole({
      taskDetails: async () => undefined,
      snapshot: vi.fn(),
      workspace: readWorkspace,
      workspaceArtifact: readWorkspaceArtifact,
      content: vi.fn(),
    });
    const { origin, hash } = new URL(url);
    const makeUrl = (name: string) => `${origin}/api/workspace/artifact?${new URLSearchParams({ taskId, runId, name })}`;
    try {
      expect((await fetch(makeUrl('output.log'))).status).toBe(401);
      const login = await fetch(`${origin}/api/session`, {
        method: 'POST', headers: { Origin: origin, Authorization: `Bearer ${hash.slice(1)}` },
      });
      const { session: sessionKey } = await login.json() as { session: string };
      const headers = { Authorization: `Bearer ${sessionKey}` };

      expect((await fetch(`${origin}/api/workspace/artifact?taskId=${encodeURIComponent(taskId)}&runId=${runId}`, { headers })).status).toBe(400);
      expect((await fetch(makeUrl('../secret'), { headers })).status).toBe(404);
      const ok = await fetch(makeUrl('output.log'), { headers });
      expect(ok.status).toBe(200);
      expect(ok.headers.get('content-disposition')).toBe('attachment; filename="output.log"');
      expect(await ok.text()).toBe('token=[redacted]\nhello');
    } finally {
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    }
  });
});
