import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative } from 'node:path';
import { promisify } from 'node:util';
import type { ExecutionTimeline } from '@afk/application';
import { JsonlEventStore, verifyRunEventHistory } from '@afk/runtime/infrastructure/observability/jsonl-event-store';
import { executionWorkspacePath } from '@afk/runtime/infrastructure/workspace';
import type { ProviderIdentity } from '@afk/runtime/domain/work-item/provider-types';
import type { ContentTab, RunContent } from '../model.js';
import { parseCanonicalProject, parseWorkItemId } from '@afk/runtime/domain/work-item/identity';
import { resolveRun } from './inventory.js';
import { redact } from './redact.js';

type Event = ExecutionTimeline['events'][number];
const git = promisify(execFile);

function logEntry(event: Event) {
  const data = event.data;
  const detail = 'stepId' in data ? data.stepId : 'commitSha' in data ? data.commitSha :
    'branch' in data ? data.branch : 'reasonCode' in data ? data.reasonCode : '';
  return redact([event.occurredAt, data.kind, detail, 'outcome' in data && data.outcome].filter(Boolean).join('  '));
}

// Only show the immutable commit recorded by this run. HEAD may already belong to a retry.
async function diff(taskId: string, events: Event[], identity?: ProviderIdentity): Promise<RunContent> {
  const empty = (reason: string) => ({ lines: [], cursor: 0, reason });
  const commit = events.findLast(event => event.data.kind === 'commit.recorded')?.data;
  if (commit?.kind !== 'commit.recorded' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit.commitSha)) {
    return empty('这次运行还没有记录可查看的提交。');
  }
  const prepared = events.findLast(event => event.data.kind === 'workspace.prepared' && event.data.branch === commit.branch)?.data;
  if (prepared?.kind !== 'workspace.prepared') return empty('该提交没有可核实的工作树。');
  try {
    const root = executionWorkspacePath(taskId, undefined, identity);
    const cwd = await realpath(prepared.workspace);
    const within = relative(root, cwd);
    if (!within || within.startsWith('..') || isAbsolute(within)) return empty('工作树在授权范围外。');
    const options = {
      cwd, timeout: 5_000, maxBuffer: 512 * 1024,
      env: { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: dirname(cwd), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    };
    const repo = await git('git', ['rev-parse', '--show-toplevel'], options);
    if (repo.stdout.trimEnd() !== cwd) return empty('工作树与登记目录不一致。');
    const { stdout } = await git('git', ['--no-pager', '--no-replace-objects', 'show', '--no-ext-diff', '--no-textconv',
      '--no-color', '--format=commit %H', '--stat', '-p', commit.commitSha, '--'], options);
    return { lines: redact(stdout).split('\n'), cursor: 0 };
  } catch {
    return empty('工作树或提交已不可用，或差异超过 512 KiB。');
  }
}

// Never send an arbitrary event URL to the browser, even from a valid history.
function changeUrl(taskId: string, url?: string) {
  if (!url) return;
  const { platform, projectKey } = parseWorkItemId(taskId);
  if (platform === 'geelib') return;
  const { host, projectId } = parseCanonicalProject(`${platform}:${projectKey}`);
  const root = platform === 'github' ? `https://github.com/${projectId}/pull/`
    : `https://${host ?? 'gitlab.com'}/${projectId}/-/merge_requests/`;
  if (url.startsWith(root) && /^[1-9]\d*$/.test(url.slice(root.length)) && URL.canParse(url) && new URL(url).href === url) return url;
}

function review(taskId: string, events: Event[]): RunContent {
  const evidence: NonNullable<RunContent['review']> = { qa: '暂无验证记录', gate: '暂无评审记录' };
  for (const { data } of events) {
    switch (data.kind) {
      case 'commit.recorded':
        evidence.commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(data.commitSha) ? data.commitSha : undefined;
        evidence.qa = '此提交暂无验证结果';
        evidence.gate = '此提交暂无评审记录';
        break;
      case 'qa.started': evidence.qa = '验证中'; break;
      case 'qa.passed': evidence.qa = '验证通过'; break;
      case 'qa.failed': evidence.qa = '验证失败'; break;
      case 'human_gate.opened': evidence.gate = '等待人工确认'; break;
      case 'human_gate.approved': evidence.gate = '已批准'; break;
      case 'change.merge_verified': evidence.gate = '已核实合并'; break;
      case 'change.created':
      case 'change.published': evidence.url = changeUrl(taskId, data.url); break;
    }
  }
  return { lines: [], cursor: 0, review: evidence };
}

export async function readContent(taskId: string, runId: string, tab: ContentTab, after: number): Promise<RunContent | undefined> {
  const match = await resolveRun(taskId, runId);
  if (!match) return;
  const store = new JsonlEventStore({ root: process.env.AFK_EVENT_STORE_DIR });
  const events: Event[] = [];
  for await (const event of store.read(runId)) events.push(event);
  if (!verifyRunEventHistory(runId, events).valid) {
    return {
      lines: [],
      cursor: 0,
      reason: '事件日志校验未通过，无法核验本次运行的完整记录。',
      code: 'invalid_event_history',
    };
  }
  if (events.some(({ context, data }) =>
    context.workItemId !== taskId || context.purpose === 'learning' ||
    (data.kind === 'run.requested' && (data.run.id !== runId || data.run.workItemId !== taskId)))) {
    return {
      lines: [],
      cursor: 0,
      reason: '事件日志归属与当前任务不一致，已拒绝展示。',
      code: 'event_identity_mismatch',
    };
  }
  if (tab === 'review') return review(taskId, events);
  if (tab === 'diff') {
    const identity = match.item?.project?.connectorId
      ? { providerPluginId: match.item.project.providerPluginId, connectorId: match.item.project.connectorId }
      : undefined;
    return diff(taskId, events, identity);
  }
  if (after > events.length) return;
  return {
    lines: events.slice(after, after + 250).map(logEntry),
    cursor: Math.min(events.length, after + 250),
    more: events.length > after + 250,
    ...(events.length ? {} : { reason: '此运行暂未写入可验证的事件日志。' }),
  };
}
