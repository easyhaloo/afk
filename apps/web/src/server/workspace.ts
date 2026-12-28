import { execFile } from 'node:child_process';
import { constants, lstatSync } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { projectRuntimeHealth, type ExecutionTimeline } from '@afk/application';
import { TaskRuntimeStore } from '@afk/runtime/application/runtime/task-runtime';
import { JsonlEventStore, verifyRunEventHistory } from '@afk/runtime/infrastructure/observability/jsonl-event-store';
import { requireNodeSqlite } from '@afk/runtime/storage';
import type { Workspace, WorkspaceArtifact, WorkspaceOutputMeta, WorkspaceStep } from '../model.js';
import { resolveRun } from './inventory.js';
import { redact } from './redact.js';

type Event = ExecutionTimeline['events'][number];

const exec = promisify(execFile);
const maxOutputBytes = 256 * 1024;
const maxArtifacts = 50;
// AFK names can contain an issue number (#42), but tmux expands shortcuts such as #S.
const tmuxLiteralName = /^(?:[A-Za-z0-9_./-]|#(?=\d))+$/;
const resourceId = /^[a-f0-9]{12,64}$/;
const safeArtifactName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

type WorkspaceResource = {
  kind: string;
  name: string;
  engine?: string;
  external_id?: string;
  worktree_path?: string;
  metadata_json?: string;
  detail?: string;
};

const stepLabels: Record<string, string> = {
  implementation: '代码实现',
  implement: '代码实现',
  verification: '质量验证',
  verify: '质量验证',
  qa: '质量校验',
  publish: '发布变更',
  archive: '归档记录',
  prepare: '准备环境',
};

function humanStepLabel(stepId: string, phase?: string) {
  const key = stepId.toLowerCase();
  if (Object.hasOwn(stepLabels, key)) return stepLabels[key];
  if (phase && Object.hasOwn(stepLabels, phase.toLowerCase())) return `${stepLabels[phase.toLowerCase()]} (${redact(stepId)})`;
  return redact(stepId);
}

function durationBetween(start?: string, end?: string): number | undefined {
  if (!start || !end) return undefined;
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return undefined;
  return endMs - startMs;
}

export function projectWorkspaceSteps(events: readonly Event[]): WorkspaceStep[] {
  const explicit = new Map<string, WorkspaceStep>();
  for (const event of events) {
    const { data, occurredAt } = event;
    if (data.kind === 'step.started') {
      explicit.set(data.stepId, {
        id: data.stepId,
        label: humanStepLabel(data.stepId, 'phase' in data ? data.phase : undefined),
        phase: 'phase' in data ? data.phase : undefined,
        kind: 'stepKind' in data ? data.stepKind : undefined,
        status: 'running',
        startedAt: occurredAt,
      });
    } else if (data.kind === 'step.completed') {
      const existing = explicit.get(data.stepId);
      const startedAt = existing?.startedAt;
      explicit.set(data.stepId, {
        id: data.stepId,
        label: existing?.label ?? humanStepLabel(data.stepId),
        phase: existing?.phase,
        kind: existing?.kind,
        status: data.outcome === 'failed' ? 'failed' : 'succeeded',
        startedAt,
        completedAt: occurredAt,
        durationMs: durationBetween(startedAt, occurredAt),
      });
    }
  }
  if (explicit.size > 0) return [...explicit.values()];

  const milestones = new Map<string, WorkspaceStep>();
  const setMilestone = (id: string, label: string, status: WorkspaceStep['status'], occurredAt: string, phase?: string) => {
    const existing = milestones.get(id);
    if (!existing) {
      milestones.set(id, {
        id,
        label,
        phase,
        status,
        startedAt: occurredAt,
        ...(status !== 'running' ? { completedAt: occurredAt, durationMs: 0 } : {}),
      });
      return;
    }
    const startedAt = existing.startedAt ?? occurredAt;
    milestones.set(id, {
      ...existing,
      status,
      startedAt,
      completedAt: status !== 'running' ? occurredAt : existing.completedAt,
      durationMs: status !== 'running' ? durationBetween(startedAt, occurredAt) : undefined,
    });
  };

  for (const { data, occurredAt } of events) {
    switch (data.kind) {
      case 'workspace.prepared':
        setMilestone('workspace', '准备运行环境', 'succeeded', occurredAt, 'preparation');
        break;
      case 'commit.recorded':
        setMilestone('commit', '记录代码提交', 'succeeded', occurredAt, data.phase);
        break;
      case 'qa.started':
        setMilestone('qa', '质量校验', 'running', occurredAt, 'qa');
        break;
      case 'qa.passed':
        setMilestone('qa', '质量校验', 'succeeded', occurredAt, 'qa');
        break;
      case 'qa.failed':
        setMilestone('qa', '质量校验', 'failed', occurredAt, 'qa');
        break;
      case 'change.created':
      case 'change.published':
        setMilestone('change', '发布变更请求', 'succeeded', occurredAt, 'publish');
        break;
      case 'human_gate.opened':
        setMilestone('human_gate', '人工评审', 'running', occurredAt, 'review');
        break;
      case 'human_gate.approved':
      case 'change.merge_verified':
        setMilestone('human_gate', '人工评审', 'succeeded', occurredAt, 'review');
        break;
      default:
        break;
    }
  }
  return [...milestones.values()];
}

function readResources(root: string, runId: string): WorkspaceResource[] {
  // The runtime registry opener initializes the schema. The console opens only the existing DB.
  const path = join(root, '..', '..', 'storage', 'afk.sqlite');
  if (!lstatSync(path).isFile()) throw new Error('Resource registry is not a regular file');
  const { DatabaseSync } = requireNodeSqlite<typeof import('node:sqlite')>(createRequire(import.meta.url));
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(`
      SELECT kind, name, engine, external_id, worktree_path, metadata_json FROM afk_resources
      WHERE run_id = ? AND status = 'active' AND (
        (kind = 'tmux' AND origin = 'local-sandbox') OR
        (kind = 'container' AND origin = 'container-sandbox')
      )
    `).all(runId) as WorkspaceResource[];
  } finally {
    db.close();
  }
}

async function resolveDiagnosticDir(store: TaskRuntimeStore, runId: string): Promise<string | undefined> {
  const directory = store.diagnosticPathFor(runId);
  try {
    const resolved = await realpath(directory);
    const expected = join(await realpath(store.root), 'diagnostics', basename(directory));
    return resolved === expected ? resolved : undefined;
  } catch {
    return undefined;
  }
}

function outputMetaForText(text: string, updatedAt?: string): WorkspaceOutputMeta {
  return {
    bytes: Buffer.byteLength(text, 'utf8'),
    lines: text ? text.split('\n').length : 0,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

async function historicalOutput(store: TaskRuntimeStore, runId: string): Promise<{ output?: string; outputMeta?: WorkspaceOutputMeta }> {
  const directory = await resolveDiagnosticDir(store, runId);
  if (!directory) return { output: undefined };
  try {
    const file = await open(join(directory, 'output.log'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size === 0) return { output: undefined };
      const updatedAt = stat.mtime.toISOString();
      if (stat.size > maxOutputBytes) {
        return { output: undefined, outputMeta: { bytes: stat.size, lines: 0, truncated: true, updatedAt } };
      }
      const data = await file.read({ buffer: Buffer.alloc(stat.size + 1) });
      if (data.bytesRead === stat.size) {
        const redacted = redact(data.buffer.toString('utf8', 0, data.bytesRead));
        return { output: redacted, outputMeta: outputMetaForText(redacted, updatedAt) };
      }
    } finally {
      await file.close();
    }
  } catch {
    // The run may have no retained output, or its diagnostics may be inaccessible.
  }
  return { output: undefined };
}

async function listWorkspaceArtifacts(store: TaskRuntimeStore, runId: string): Promise<WorkspaceArtifact[]> {
  const directory = await resolveDiagnosticDir(store, runId);
  if (!directory) return [];
  try {
    const entries = await readdir(directory);
    const artifacts: WorkspaceArtifact[] = [];
    for (const name of entries) {
      if (artifacts.length >= maxArtifacts) break;
      if (!safeArtifactName.test(name) || basename(name) !== name) continue;
      try {
        const stat = await lstat(join(directory, name));
        if (!stat.isFile()) continue;
        artifacts.push({
          name,
          kind: name.toLowerCase().endsWith('.log') ? 'log' : 'file',
          sizeBytes: stat.size,
          updatedAt: stat.mtime.toISOString(),
          downloadable: stat.size <= maxOutputBytes,
        });
      } catch {
        // Skip unreadable entries.
      }
    }
    return artifacts.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'log' ? -1 : 1));
  } catch {
    return [];
  }
}

async function readVerifiedEvents(taskId: string, runId: string): Promise<Event[] | undefined> {
  try {
    const store = new JsonlEventStore({ root: process.env.AFK_EVENT_STORE_DIR });
    const events: Event[] = [];
    for await (const event of store.read(runId)) events.push(event);
    if (!events.length) return undefined;
    if (!verifyRunEventHistory(runId, events).valid || events.some(({ context, data }) =>
      context.workItemId !== taskId || context.purpose === 'learning' ||
      (data.kind === 'run.requested' && (data.run.id !== runId || data.run.workItemId !== taskId)))) {
      return undefined;
    }
    return events;
  } catch {
    return undefined;
  }
}

function safeText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? redact(value) : undefined;
}

function agentLabel(runtime: { agentProvider: string; agentTransport?: string; agentModelProvider?: string; agentAuth?: string }) {
  return [runtime.agentProvider, runtime.agentTransport, runtime.agentModelProvider, runtime.agentAuth]
    .map(safeText).filter(Boolean).join(' · ') || undefined;
}

function environmentLabel(runtime: { sandboxProvider: string; executionMode: string }) {
  return [safeText(runtime.sandboxProvider), safeText(runtime.executionMode)].filter(Boolean).join(' · ') || undefined;
}

function metadata(resource: WorkspaceResource): Record<string, unknown> {
  try {
    const value = JSON.parse(resource.metadata_json ?? '{}');
    return value && typeof value === 'object' ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function matchesWorkItem(
  item: { id: string; issueNumber: number; providerRef?: string },
  runtime: { runId: string; backlogId: string; providerRef?: string },
  runId: string,
): boolean {
  // Older runners store the provider-local issue number alongside the canonical providerRef.
  const providerMatches = Boolean(item.providerRef) && runtime.providerRef === item.providerRef;
  const itemMatches = runtime.backlogId === item.id
    ? runtime.providerRef === undefined || providerMatches
    : runtime.backlogId === String(item.issueNumber) && providerMatches;
  return runtime.runId === runId && itemMatches;
}

export async function readWorkspaceArtifact(
  taskId: string,
  runId: string,
  name: string,
): Promise<{ name: string; content: string; sizeBytes: number } | undefined> {
  if (!safeArtifactName.test(name) || basename(name) !== name) return undefined;
  try {
    const selection = await resolveRun(taskId, runId);
    if (!selection || selection.item.id !== taskId || selection.run.id !== runId || selection.item.kind === 'prd') return undefined;
    const store = new TaskRuntimeStore();
    const active = await store.getActive(runId);
    const runtime = active ?? (await store.listArchive()).find(record => record.runId === runId);
    if (!runtime || !matchesWorkItem(selection.item, runtime, runId)) return undefined;
    const directory = await resolveDiagnosticDir(store, runId);
    if (!directory) return undefined;
    const file = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxOutputBytes) return undefined;
      const data = await file.read({ buffer: Buffer.alloc(stat.size + 1) });
      if (data.bytesRead !== stat.size) return undefined;
      const content = redact(data.buffer.toString('utf8', 0, data.bytesRead));
      return { name, content, sizeBytes: stat.size };
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

export async function readWorkspace(taskId: string, runId: string): Promise<Workspace | undefined> {
  try {
    const selection = await resolveRun(taskId, runId);
    if (!selection || selection.item.id !== taskId || selection.run.id !== runId) return undefined;
    const { item, run } = selection;
    if (item.kind === 'prd') return { available: false, reason: '父任务没有执行终端。' };

    const store = new TaskRuntimeStore();
    const active = await store.getActive(runId);
    const runtime = active ?? (await store.listArchive()).find(record => record.runId === runId);
    if (!runtime) return { available: false, reason: '所选运行的工作区记录缺失、已过期或不可读取。' };
    if (!matchesWorkItem(item, runtime, runId)) {
      return { available: false, reason: '无法核验所选运行的工作项归属。' };
    }

    const [events, artifacts] = await Promise.all([
      readVerifiedEvents(taskId, runId),
      listWorkspaceArtifacts(store, runId),
    ]);
    const steps = events ? projectWorkspaceSteps(events) : [];
    const extras = {
      ...(steps.length ? { steps } : {}),
      ...(artifacts.length ? { artifacts } : {}),
      ...(events ? { eventCount: events.length } : {}),
    };

    const details = {
      agent: agentLabel(runtime),
      environment: environmentLabel(runtime),
      branch: safeText(runtime.branch ?? run.workingBranch),
      directory: safeText(runtime.worktree),
      lastActivity: safeText(runtime.heartbeatAt),
      ...extras,
    };
    const unavailable = async (reason: string, target?: string): Promise<Workspace> => {
      const retained = await historicalOutput(store, runId);
      return { ...details, available: false, reason, target, ...retained };
    };
    if (!active || run.status === 'completed' || run.status === 'failed') {
      const errorSummary = safeText(runtime.errorSummary);
      return unavailable(errorSummary ? `运行已结束：${errorSummary}` : '所选运行已结束。');
    }
    const health = projectRuntimeHealth(runId, { ...runtime, observedAt: new Date().toISOString() });
    if (health.state !== 'live') return unavailable('所选运行已过期或无法确认仍在运行。');

    let resources: WorkspaceResource[];
    try {
      resources = readResources(store.root, runId);
    } catch {
      return unavailable('无法读取所选运行的资源登记。');
    }
    if (runtime.sandboxProvider === 'docker' || runtime.sandboxProvider === 'podman') {
      const containers = resources.filter(row => row.kind === 'container' && row.engine === runtime.sandboxProvider);
      const container = containers.length === 1 ? containers[0] : undefined;
      const id = container?.external_id;
      if (!container || typeof id !== 'string' || !resourceId.test(id)) {
        return unavailable('无法核验已登记的容器与关联工作区。');
      }
      if (typeof container.worktree_path !== 'string' ||
        (runtime.worktree !== undefined && resolve(runtime.worktree) !== resolve(container.worktree_path))) {
        return unavailable('容器登记的工作目录与所选运行不匹配。', id);
      }
      const retained = await historicalOutput(store, runId);
      return {
        ...details,
        available: true,
        target: safeText(`${runtime.sandboxProvider} · ${id}`),
        directory: safeText(container.worktree_path),
        ...retained,
      };
    }
    const panes = resources.filter(row => row.kind === 'tmux');
    const pane = panes.length === 1 ? panes[0] : undefined;
    if (!pane || runtime.sandboxProvider !== 'local' || runtime.executionMode !== 'interactive') {
      return unavailable('所选运行没有唯一的已登记活动终端。');
    }

    try {
      const { tmuxSession: session, tmuxWindowName: window, tmuxPaneId: paneId, processOwner: owner } = metadata(pane);
      if (typeof session !== 'string' || !tmuxLiteralName.test(session) || session !== pane.name ||
        typeof window !== 'string' || !tmuxLiteralName.test(window) ||
        typeof paneId !== 'string' || !/^%\d+$/.test(paneId) ||
        typeof owner !== 'string' || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(owner) ||
        (runtime.session !== undefined && runtime.session.replaceAll(':', '_') !== session) ||
        typeof pane.worktree_path !== 'string' ||
        (runtime.worktree !== undefined && resolve(runtime.worktree) !== resolve(pane.worktree_path))) {
        return unavailable('终端登记缺少精确目标或与所选运行不匹配。');
      }

      // -F evaluates a tmux format without running a shell. Guard and capture on the same server queue.
      const identity = '#{session_name}|#{window_name}|#{pane_id}|#{AFK_TMUX_EXECUTION_OWNER}|#{pane_dead}';
      const match = `#{==:${identity},${session}|${window}|${paneId}|${owner}|0}`;
      const { stdout } = await exec('tmux', [
        '-N', 'if-shell', '-F', '-t', paneId, match, `capture-pane -p -J -S -160 -t ${paneId}`,
      ], { timeout: 2000, maxBuffer: maxOutputBytes });
      const target = safeText(`${session}:${window}.${paneId}`);
      if (!stdout) return unavailable('已登记的终端已退出或归属校验失败。', target);
      const output = redact(stdout);
      return {
        ...details,
        available: true,
        directory: safeText(pane.worktree_path),
        target,
        output,
        outputMeta: outputMetaForText(output, new Date().toISOString()),
      };
    } catch {
      return unavailable('无法核验或读取已登记的终端。');
    }
  } catch {
    return { available: false, reason: '工作区不可读取或无权访问。' };
  }
}
