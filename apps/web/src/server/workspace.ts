import { execFile } from 'node:child_process';
import { constants, lstatSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { projectRuntimeHealth } from '@afk/application';
import { TaskRuntimeStore } from '@afk/runtime/application/runtime/task-runtime';
import { requireNodeSqlite } from '@afk/runtime/storage';
import type { Workspace } from '../model.js';
import { resolveRun } from './inventory.js';
import { redact } from './redact.js';

const exec = promisify(execFile);
const maxOutputBytes = 256 * 1024;
// AFK names can contain an issue number (#42), but tmux expands shortcuts such as #S.
const tmuxLiteralName = /^(?:[A-Za-z0-9_./-]|#(?=\d))+$/;
const resourceId = /^[a-f0-9]{12,64}$/;

type WorkspaceResource = {
  kind: string;
  name: string;
  engine?: string;
  external_id?: string;
  worktree_path?: string;
  metadata_json?: string;
  detail?: string;
};

function readResources(root: string, runId: string): WorkspaceResource[] {
  // The runtime registry opener initializes the schema. The console opens only the existing DB.
  const path = join(root, '..', 'resources.sqlite');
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

async function historicalOutput(store: TaskRuntimeStore, runId: string): Promise<string | undefined> {
  const directory = store.diagnosticPathFor(runId);
  try {
    if (await realpath(directory) !== join(await realpath(store.root), 'diagnostics', basename(directory))) return;
    const file = await open(join(directory, 'output.log'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      // ponytail: omit snapshots above the response limit; add redaction-aware pagination if needed.
      if (!stat.isFile() || stat.size === 0 || stat.size > maxOutputBytes) return;
      const data = await file.read({ buffer: Buffer.alloc(stat.size + 1) });
      if (data.bytesRead === stat.size) {
        return redact(data.buffer.toString('utf8', 0, data.bytesRead));
      }
    } finally {
      await file.close();
    }
  } catch {
    // The run may have no retained output, or its diagnostics may be inaccessible.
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
    // Older runners store the provider-local issue number alongside the canonical providerRef.
    const providerMatches = Boolean(item.providerRef) && runtime.providerRef === item.providerRef;
    const itemMatches = runtime.backlogId === taskId
      ? runtime.providerRef === undefined || providerMatches
      : runtime.backlogId === String(item.issueNumber) && providerMatches;
    if (runtime.runId !== runId || !itemMatches) {
      return { available: false, reason: '无法核验所选运行的工作项归属。' };
    }

    const details = {
      agent: agentLabel(runtime),
      environment: environmentLabel(runtime),
      branch: safeText(runtime.branch ?? run.workingBranch),
      directory: safeText(runtime.worktree),
      lastActivity: safeText(runtime.heartbeatAt),
    };
    const unavailable = async (reason: string, target?: string): Promise<Workspace> => ({
      ...details, available: false, reason, target, output: await historicalOutput(store, runId),
    });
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
      return {
        ...details,
        available: true,
        target: safeText(`${runtime.sandboxProvider} · ${id}`),
        directory: safeText(container.worktree_path),
        output: await historicalOutput(store, runId),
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
      return { ...details, available: true, directory: safeText(pane.worktree_path), target, output: redact(stdout) };
    } catch {
      return unavailable('无法核验或读取已登记的终端。');
    }
  } catch {
    return { available: false, reason: '工作区不可读取或无权访问。' };
  }
}
