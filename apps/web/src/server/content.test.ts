import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { JsonlEventStore } from '@afk/runtime/infrastructure/observability/jsonl-event-store';
import { executionWorkspacePath } from '@afk/runtime/infrastructure/workspace';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readContent } from './content.js';

const task = 'github:acme/web#18';
const run = 'attempt-3';
const branch = 'feat/web';
vi.mock('./inventory.js', () => ({ resolveRun: async (_task: string, id: string) => id === run ? { run: { id } } : undefined }));

beforeEach(async () => {
  const base = await realpath(await mkdtemp(join(homedir(), 'web-')));
  vi.stubEnv('HOME', base);
  vi.stubEnv('AFK_EVENT_STORE_DIR', join(base, 'events'));
});
afterEach(() => { vi.unstubAllEnvs(); });

async function append(workspace: string, commitSha: string, count = 1) {
  const store = new JsonlEventStore({ root: process.env.AFK_EVENT_STORE_DIR });
  const context = { runId: run, workItemId: task, traceId: run, attempt: 3, profileId: 'default', actor: { kind: 'system', id: 'test' } } as const;
  const data = [
    { kind: 'workspace.prepared', branch, workspace, baseBranch: 'main' } as const,
    ...Array.from({ length: count }, () => ({ kind: 'commit.recorded', phase: 'implementation', branch, commitSha } as const)),
  ];
  await store.append(data.map((entry, i) => ({
    id: `evt-${i}`, schemaVersion: 1, type: entry.kind, occurredAt: new Date().toISOString(), context, correlationId: run, data: entry,
  })));
}

it('resumes on a sequence boundary, omits the local directory and fails closed for mismatched identities', async () => {
  await append('/private/folder', 'a'.repeat(40), 250);
  const first = await readContent(task, run, 'logs', 0);
  expect(first).toMatchObject({ cursor: 250, more: true });
  expect(first?.lines).toHaveLength(250);
  expect(first?.lines[0]).not.toContain('/private');
  const last = await readContent(task, run, 'logs', first!.cursor);
  expect(last?.lines).toHaveLength(1);
  expect(last?.more).toBe(false);
  expect(await readContent(task, run, 'logs', 252)).toBeUndefined();
  expect(await readContent(task, 'other', 'logs', 0)).toBeUndefined();
  expect(await readContent('gitlab:acme/web#18', run, 'logs', 0)).toEqual({
    lines: [],
    cursor: 0,
    reason: '事件日志归属与当前任务不一致，已拒绝展示。',
    code: 'event_identity_mismatch',
  });
  expect((await readContent(task, run, 'diff', 0))?.lines).toEqual([]);
});

it('pins the diff to the recorded commit in the selected workspace, even after a retry changes HEAD', async () => {
  const cwd = join(executionWorkspacePath(task), 'repositories/web');
  await mkdir(cwd, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
    { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: homedir(), GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  git('init', '-q');
  const file = join(cwd, 'example.txt');
  await writeFile(file, 'original\npassword=private\n');
  git('add', 'example.txt');
  git('commit', '-qm', 'first');
  await append(cwd, git('rev-parse', 'HEAD'));
  await writeFile(file, 'retry\n');
  git('commit', '-qam', 'retry');
  const diff = await readContent(task, run, 'diff', 0);
  expect(diff?.lines).toContain('+original');
  expect(diff?.lines.join('\n')).not.toMatch(/private|retry/);
});

it('only links the selected project and clears previous QA and approval on a new commit', async () => {
  const store = new JsonlEventStore({ root: process.env.AFK_EVENT_STORE_DIR });
  const context = { runId: run, workItemId: task, traceId: run, attempt: 3, profileId: 'default', actor: { kind: 'system', id: 'test' } } as const;
  const url = 'https://github.com/acme/web/pull/42';
  const data = [
    { kind: 'qa.passed' }, { kind: 'human_gate.approved', gateId: 'merge', approverId: 'reviewer' },
    { kind: 'change.published', changeId: '42', url },
    { kind: 'commit.recorded', phase: 'qa', commitSha: 'a'.repeat(40), branch },
    { kind: 'change.published', changeId: '42', url: 'https://github.com/acme/other/pull/42' },
  ] as const;
  const events = data.map((entry, i) => ({
    id: `review-${i}`, schemaVersion: 1 as const, type: entry.kind, occurredAt: new Date().toISOString(), context, correlationId: run, data: entry,
  }));
  await store.append(events.slice(0, 3));
  expect((await readContent(task, run, 'review', 0))?.review).toMatchObject({ url, qa: '验证通过', gate: '已批准' });
  await store.append(events.slice(3));
  const review = (await readContent(task, run, 'review', 0))?.review;
  expect(review?.url).toBeUndefined();
  expect(review).toMatchObject({ commit: 'a'.repeat(40), qa: '此提交暂无验证结果', gate: '此提交暂无评审记录' });
});

it('returns a structured error when event history verification fails', async () => {
  await append('/private/folder', 'a'.repeat(40), 1);
  const logFile = join(process.env.AFK_EVENT_STORE_DIR!, `${Buffer.from(run, 'utf8').toString('base64url')}.jsonl`);
  const raw = await readFile(logFile, 'utf8');
  const lines = raw.trimEnd().split('\n');
  const tampered = JSON.parse(lines[0]);
  tampered.data.branch = 'tampered-branch';
  lines[0] = JSON.stringify(tampered);
  await writeFile(logFile, `${lines.join('\n')}\n`);

  expect(await readContent(task, run, 'logs', 0)).toEqual({
    lines: [],
    cursor: 0,
    reason: '事件日志校验未通过，无法核验本次运行的完整记录。',
    code: 'invalid_event_history',
  });
});

it('returns a structured error for learning-purpose events', async () => {
  const store = new JsonlEventStore({ root: process.env.AFK_EVENT_STORE_DIR });
  const context = {
    runId: run, workItemId: task, traceId: run, attempt: 3, profileId: 'default',
    actor: { kind: 'system' as const, id: 'test' }, purpose: 'learning' as const,
  };
  await store.append([{
    id: 'learning-0', schemaVersion: 1, type: 'qa.passed',
    occurredAt: new Date().toISOString(), context, correlationId: run, data: { kind: 'qa.passed' },
  }]);

  expect(await readContent(task, run, 'logs', 0)).toEqual({
    lines: [],
    cursor: 0,
    reason: '事件日志归属与当前任务不一致，已拒绝展示。',
    code: 'event_identity_mismatch',
  });
});
