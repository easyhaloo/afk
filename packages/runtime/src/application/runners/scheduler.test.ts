import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describeScheduleWaitReason, inventoryBackoffMs, scheduleWaitReason, scheduleWorkItems, scheduledDescendants, schedulerCapacity, type ScheduleInventory } from './scheduler.js';
import { parseWorkItemId } from '../../domain/work-item/identity.js';
import { computePrdBodyDigest } from '../../domain/backlog/prd-entry-contract.js';
import type { GlobalWorkItem } from '../../domain/work-item/types.js';
import { executionManifestPath } from '../../infrastructure/workspace.js';

function item(project: string, number: number, overrides: Partial<GlobalWorkItem> = {}): GlobalWorkItem {
  const id = parseWorkItemId(`github:${project}#${number}`).id;
  return { id, issueNumber: number, project: { platform: 'github', projectKey: project, name: project },
    title: id, managed: true, executionEligible: true, state: 'ready', executionMode: 'afk',
    dependsOn: [], tags: [], branchName: `afk/${number}`, providerRef: id, ...overrides };
}

/** A geelib item as the read-only inventory reports it: numeric id, no AFK metadata. */
function geelibItem(number: number, overrides: Partial<GlobalWorkItem> = {}): GlobalWorkItem {
  const id = parseWorkItemId(`geelib:1843#${number}`).id;
  return { id, issueNumber: number, project: { platform: 'geelib', projectKey: '1843', name: '通用需求管理' },
    title: `集酷工作项 ${number}`, managed: false, executionEligible: false, state: 'ready', executionMode: 'afk',
    dependsOn: [], tags: [], branchName: '', providerRef: id, ...overrides };
}

/** A read of the world in which nothing failed. */
function read(items: GlobalWorkItem[]): ScheduleInventory {
  return { items, diagnostics: [] };
}

describe('scheduler', () => {
  it('uses the item repository when its manifest is absent but rejects an invalid existing manifest', async () => {
    const parent = item('scheduler-test/prd', 1, { kind: 'prd' });
    const child = item('scheduler-test/api', 2, { parentId: parent.id });
    const execute = vi.fn();
    const dependencies = { inventory: async () => read([parent, child]), execute };
    const options = { parent: parent.id, dryRun: true };
    expect((await scheduleWorkItems(options, dependencies)).waves).toEqual([[child.id]]);
    const manifestPath = executionManifestPath(child.id);
    await mkdir(dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, '{invalid');
    await expect(scheduleWorkItems(options, dependencies)).rejects.toThrow('invalid JSON');
    expect(execute).not.toHaveBeenCalled();
  });

  it('previews dependency waves without starting work or claiming items', async () => {
    const parent = item('acme/prd', 1, { kind: 'prd' });
    const first = item('acme/api', 2, { parentId: parent.id });
    const same = item('acme/api', 3, { parentId: parent.id });
    const other = item('acme/web', 4, { parentId: parent.id });
    const dependent = item('acme/worker', 5, { parentId: parent.id, dependsOn: [first.id] });
    const execute = vi.fn();
    const report = await scheduleWorkItems({ parent: parent.id, dryRun: true, maxConcurrent: 2 }, {
      inventory: async () => read([parent, first, same, other, dependent]), repositories: async subject => [subject.project.projectKey], execute,
    });
    expect(report.waves).toEqual([[first.id, other.id], [same.id, dependent.id]]);
    expect(execute).not.toHaveBeenCalled();
    expect(report.waiting).toEqual([]);
  });
  it('runs disjoint repositories concurrently, serializes shared repositories, and waits for merged dependencies', async () => {
    const parent = item('acme/prd', 1, { kind: 'prd', state: undefined });
    const first = item('acme/api', 2, { parentId: parent.id });
    const sameRepo = item('acme/api', 3, { parentId: parent.id });
    const other = item('acme/web', 4, { parentId: parent.id });
    const dependent = item('acme/worker', 5, { parentId: parent.id, dependsOn: [first.id] });
    const all = [parent, first, sameRepo, other, dependent];
    const running = new Set<string>();
    let peak = 0;
    const starts: string[] = [];
    const result = await scheduleWorkItems({ parent: parent.id, maxConcurrent: 3, statePath: false }, {
      inventory: async () => read(all),
      repositories: async subject => [subject.project.projectKey], cores: 12, load: () => 0,
      execute: async ({ workItemId }) => {
        const subject = all.find(candidate => candidate.id === workItemId)!;
        expect(running.has(subject.project.projectKey)).toBe(false);
        expect(subject.dependsOn.every(id => all.find(candidate => candidate.id === id)?.state === 'done')).toBe(true);
        running.add(subject.project.projectKey);
        starts.push(workItemId);
        peak = Math.max(peak, running.size);
        await new Promise(resolve => setImmediate(resolve));
        running.delete(subject.project.projectKey);
        subject.state = 'done';
        return { executionId: workItemId, workItemId, status: 'done' };
      },
    });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
    expect(starts.indexOf(dependent.id)).toBeGreaterThan(starts.indexOf(first.id));
    expect(result.executions).toHaveLength(4);
    expect(result.waiting).toEqual([]);
  });

  it('serializes multi-repository manifests and exposes human merge gates', async () => {
    const parent = item('acme/prd', 1, { kind: 'prd' });
    const first = item('acme/api', 2, { parentId: parent.id });
    const second = item('acme/web', 3, { parentId: parent.id, dependsOn: [first.id] });
    const third = item('acme/api', 4, { parentId: parent.id });
    const execute = vi.fn(async ({ workItemId }: { workItemId: string }) => ({ workItemId, executionId: 'attempt', status: 'merge_ready' as const }));
    const result = await scheduleWorkItems({ parent: parent.id, statePath: false }, {
      inventory: async () => read([parent, first, second, third]), repositories: async () => ['shared', 'other'], execute, load: () => 0,
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(result.waiting.find(entry => entry.workItemId === second.id)?.runnability.blockedBy).toEqual([first.id]);
    expect(result.waiting.find(entry => entry.workItemId === first.id)?.runnability.reason).toBe('awaiting_merge');
  });

  it('pauses launches under load and drains in-flight work on stop', async () => {
    const parent = item('acme/prd', 1, { kind: 'prd' });
    const child = item('acme/api', 2, { parentId: parent.id });
    const controller = new AbortController();
    const load = vi.fn().mockReturnValueOnce(8).mockReturnValue(0);
    const wait = vi.fn(async () => {});
    const execute = vi.fn(async ({ workItemId }: { workItemId: string }) => {
      controller.abort();
      return { workItemId, executionId: 'attempt', status: 'merge_ready' as const };
    });
    const result = await scheduleWorkItems({ parent: parent.id, loadLimit: 4, signal: controller.signal, statePath: false }, {
      inventory: async () => read([parent, child]), repositories: async () => ['api'], load, wait, execute,
    });
    // One wait while the machine was overloaded, one re-evaluation timer while
    // the attempt was in flight.
    expect(wait).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.stopped).toBe(true);
    expect(result.executions).toHaveLength(1);
  });

  it('watches a human gate and accepts an explicit operator retry', async () => {
    const parent = item('acme/prd', 1, { kind: 'prd' });
    const child = item('acme/api', 2, { parentId: parent.id });
    const controller = new AbortController();
    const execute = vi.fn(async ({ workItemId }: { workItemId: string }) => {
      const status = child.state === 'ready' ? 'merge_ready' as const : 'done' as const;
      child.state = status;
      if (status === 'done') controller.abort();
      return { workItemId, executionId: 'attempt', status };
    });
    const wait = vi.fn(async () => { if (child.state === 'merge_ready') child.state = 'rework'; });
    const report = await scheduleWorkItems({ parent: parent.id, watch: true, signal: controller.signal, statePath: false }, {
      inventory: async () => read([parent, child]), repositories: async () => ['api'], load: () => 0, execute, wait,
    });
    // A re-evaluation timer for each attempt, and one poll while the merge
    // gate waited for a person.
    expect(wait).toHaveBeenCalledTimes(3);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(report.executions.map(execution => execution.status)).toEqual(['merge_ready', 'done']);
    expect(report.waiting).toEqual([]);
  });

  it('fills idle capacity within the poll interval instead of waiting for the running slice to end', async () => {
    const parent = item('acme/prd', 1, { kind: 'prd' });
    const running = item('acme/base', 2, { parentId: parent.id });
    const released = [
      item('acme/api', 3, { parentId: parent.id, state: 'blocked' }),
      item('acme/web', 4, { parentId: parent.id, state: 'blocked' }),
      item('acme/docs', 5, { parentId: parent.id, state: 'blocked' }),
    ];
    const all = [parent, running, ...released];
    const events: string[] = [];
    let fillIdleSlots!: () => void;
    const idleSlotsFilled = new Promise<void>(resolve => { fillIdleSlots = resolve; });
    let reads = 0;
    const execute = vi.fn(async ({ workItemId }: { workItemId: string }) => {
      events.push(`start:${workItemId}`);
      if (workItemId === running.id) {
        // The running slice ends only after the idle slots are filled, or
        // after a second — whichever comes first. The second branch is what
        // the old scheduler relied on: it never looked at the schedule again
        // while an execution was in flight.
        let fallback!: NodeJS.Timeout;
        const expires = new Promise<void>(resolve => { fallback = setTimeout(resolve, 1000); fallback.unref?.(); });
        await Promise.race([idleSlotsFilled, expires]);
      } else if (events.filter(event => event.startsWith('start:')).length === 4) {
        fillIdleSlots();
      }
      events.push(`finish:${workItemId}`);
      const subject = all.find(candidate => candidate.id === workItemId)!;
      subject.state = 'done';
      return { workItemId, executionId: 'attempt', status: 'done' as const };
    });
    const inventory = vi.fn(async () => {
      reads += 1;
      // An operator releases the three sibling slices while the first one runs.
      if (reads > 1) for (const subject of released) subject.state = 'ready';
      return read(all);
    });
    const startedAt = Date.now();
    const report = await scheduleWorkItems({ parent: parent.id, maxConcurrent: 4, pollIntervalMs: 50, statePath: false }, {
      inventory, repositories: async subject => [subject.project.projectKey], cores: 12, load: () => 0, execute,
    });
    const elapsed = Date.now() - startedAt;
    expect(report.capacity).toBe(4);
    expect(execute).toHaveBeenCalledTimes(4);
    // The three idle slots were filled while the first slice was still
    // running — not after it ended.
    expect(events.indexOf(`start:${released[0].id}`)).toBeGreaterThanOrEqual(0);
    expect(events.indexOf(`start:${released[0].id}`)).toBeLessThan(events.indexOf(`finish:${running.id}`));
    expect(elapsed).toBeLessThan(1000);
  });

  it('keeps watching after the work is done, until the schedule is stopped', async () => {
    const parent = item('acme/prd', 1, { kind: 'prd' });
    const child = item('acme/api', 2, { parentId: parent.id });
    const controller = new AbortController();
    let reads = 0;
    const execute = vi.fn(async ({ workItemId }: { workItemId: string }) => {
      child.state = 'done';
      return { workItemId, executionId: 'attempt', status: 'done' as const };
    });
    const inventory = vi.fn(async () => {
      reads += 1;
      if (reads >= 3) controller.abort();
      return read([parent, child]);
    });
    const report = await scheduleWorkItems({ parent: parent.id, watch: true, pollIntervalMs: 10, signal: controller.signal, statePath: false }, {
      inventory, repositories: async () => ['api'], load: () => 0, execute,
    });
    // The watch did not end by itself when the waiting list ran empty.
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(report.stopped).toBe(true);
  });

  it('reports the constraint that keeps each waiting item waiting', async () => {
    const parent = item('acme/prd', 1, { kind: 'prd' });
    const base = item('acme/base', 2, { parentId: parent.id });
    const sibling = item('acme/web', 3, { parentId: parent.id });
    const dependent = item('acme/api', 4, { parentId: parent.id, dependsOn: [base.id] });
    const human = item('acme/docs', 5, { parentId: parent.id, state: 'merge_ready' });
    const controller = new AbortController();
    const execute = vi.fn(async ({ workItemId }: { workItemId: string }) => {
      controller.abort();
      return { workItemId, executionId: 'attempt', status: 'merge_ready' as const };
    });
    const result = await scheduleWorkItems({ parent: parent.id, maxConcurrent: 1, signal: controller.signal, statePath: false }, {
      inventory: async () => read([parent, base, sibling, dependent, human]),
      repositories: async subject => [subject.project.projectKey], load: () => 0, execute,
    });
    const reason = (workItemId: string) => result.waiting.find(entry => entry.workItemId === workItemId)?.waitReason;
    expect(reason(sibling.id)).toBe('capacity_full');
    expect(reason(dependent.id)).toBe('dependency_not_ready');
    expect(reason(human.id)).toBe('awaiting_human');
    // The runnability rules are unchanged; the wait reason is an addition.
    expect(result.waiting.find(entry => entry.workItemId === dependent.id)?.runnability.blockedBy).toEqual([base.id]);
  });

  it('reports an overloaded host as the reason nothing is dispatched', async () => {
    const parent = item('acme/prd', 1, { kind: 'prd' });
    const child = item('acme/api', 2, { parentId: parent.id });
    const controller = new AbortController();
    const execute = vi.fn();
    const result = await scheduleWorkItems({ parent: parent.id, loadLimit: 4, signal: controller.signal, statePath: false }, {
      inventory: async () => { controller.abort(); return read([parent, child]); },
      repositories: async () => ['api'], load: () => 8, execute,
    });
    expect(result.waiting.find(entry => entry.workItemId === child.id)?.waitReason).toBe('system_overloaded');
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects cycles and invalid budgets before execution', async () => {
    const parent = item('acme/prd', 1, { kind: 'prd' });
    const first = item('acme/api', 2, { parentId: parent.id });
    first.dependsOn = [first.id];
    const execute = vi.fn();
    await expect(scheduleWorkItems({ parent: parent.id }, { inventory: async () => read([parent, first]), execute })).rejects.toThrow('cycle');
    expect(execute).not.toHaveBeenCalled();
    expect(schedulerCapacity(10, 12)).toBe(4);
    expect(schedulerCapacity(1, 12)).toBe(1);
    expect(() => schedulerCapacity(2, 4, 0)).toThrow('positive');
    expect(() => scheduledDescendants([], parent.id)).toThrow('absent');
  });

  it('keeps scheduling after one failed inventory read', async () => {
    // One fetch that did not make it through the network is not a verdict
    // on the provider. The old scheduler treated it as one and the whole
    // process died with it.
    const parent = item('acme/prd', 1, { kind: 'prd' });
    const child = item('acme/api', 2, { parentId: parent.id });
    const controller = new AbortController();
    let reads = 0;
    const inventory = vi.fn(async () => {
      reads += 1;
      if (reads === 1) throw new Error('schedule inventory is incomplete: fetch failed');
      return read([parent, child]);
    });
    const execute = vi.fn(async ({ workItemId }: { workItemId: string }) => {
      controller.abort();
      return { workItemId, executionId: 'attempt', status: 'merge_ready' as const };
    });

    const result = await scheduleWorkItems({ parent: parent.id, watch: true, pollIntervalMs: 10, signal: controller.signal, statePath: false }, {
      inventory, repositories: async () => ['api'], load: () => 0, execute,
    });

    expect(reads).toBeGreaterThanOrEqual(2);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.executions.map(execution => execution.status)).toEqual(['merge_ready']);
  });

  it('retries a failing inventory with a growing backoff instead of exiting', async () => {
    const parent = item('acme/prd', 1, { kind: 'prd' });
    const controller = new AbortController();
    const failures: number[] = [];
    const statuses: Array<{ failures: number; error: string; retryInMs: number } | undefined> = [];
    const inventory = vi.fn(async () => {
      failures.push(failures.length + 1);
      if (failures.length === 4) controller.abort();
      throw new Error('schedule inventory is incomplete: fetch failed');
    });
    const wait = vi.fn(async () => {});

    const result = await scheduleWorkItems({ parent: parent.id, watch: true, pollIntervalMs: 100, signal: controller.signal, statePath: false,
      onStatus: status => statuses.push(status.inventoryUnavailable) }, {
      inventory, repositories: async () => ['api'], load: () => 0, wait,
    });

    // Four failed reads, and the scheduler is still alive: it never threw.
    expect(failures).toHaveLength(4);
    expect(result.stopped).toBe(true);
    // The backoff grows with every failure, starting at the poll interval.
    expect(wait.mock.calls.map(call => call[0])).toEqual([100, 200, 400, 800]);
    // And it says so: the operator is told the scheduler is running but
    // cannot see the work items.
    expect(statuses).toHaveLength(4);
    expect(statuses[0]).toMatchObject({ failures: 1, retryInMs: 100 });
    expect(statuses[0]!.error).toContain('fetch failed');
    expect(statuses[3]).toMatchObject({ failures: 4, retryInMs: 800 });
  });
});

describe('a geelib schedule previews without touching the platform', () => {
  it('judges unmanaged geelib items as not runnable and starts nothing', async () => {
    const parent = geelibItem(322370);
    const child = geelibItem(322371, { parentId: parent.id });
    const execute = vi.fn();
    const report = await scheduleWorkItems({ parent: parent.id, dryRun: true }, {
      inventory: async () => read([parent, child]), execute,
    });

    expect(report.waves).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    expect(report.waiting?.map(entry => entry.workItemId)).toEqual([child.id]);
    expect(report.waiting?.[0]?.runnability).toMatchObject({ runnable: false, reason: 'not_managed' });
  });

  it('holds a managed geelib item back while its dependency is not done', async () => {
    const parent = geelibItem(322370);
    const dependency = geelibItem(322372, { managed: true, executionEligible: true });
    const dependent = geelibItem(322371, { parentId: parent.id, managed: true, executionEligible: true, dependsOn: [dependency.id] });
    const execute = vi.fn();
    const report = await scheduleWorkItems({ parent: parent.id, dryRun: true }, {
      inventory: async () => read([parent, dependency, dependent]), execute,
    });

    expect(report.waves).toEqual([]);
    const waiting = report.waiting?.find(entry => entry.workItemId === dependent.id);
    expect(waiting?.runnability).toMatchObject({ runnable: false, reason: 'dependency_not_done', blockedBy: [dependency.id] });
  });
});

describe('the range a schedule depends on', () => {
  /**
   * A PRD with two slices: one that stands on its own, and one that waits for
   * a piece of work in another repository — the piece of work that could not
   * be read.
   */
  function tree() {
    const parent = item('acme/prd', 1, { kind: 'prd' });
    const standalone = item('acme/api', 2, { parentId: parent.id });
    const dependent = item('acme/web', 3, { parentId: parent.id, dependsOn: ['github:acme/base#9'] });
    return { parent, standalone, dependent };
  }

  it('keeps dispatching when a project outside the range cannot be read', async () => {
    // The credential reaches far more projects than the PRD touches, and one
    // of them failing to read says nothing about this schedule. The old
    // scheduler treated every project as part of every schedule, so this
    // failure blinded the whole PRD.
    const { parent, standalone, dependent } = tree();
    const execute = vi.fn(async ({ workItemId }: { workItemId: string }) => ({ workItemId, executionId: 'attempt', status: 'merge_ready' as const }));
    const result = await scheduleWorkItems({ parent: parent.id, statePath: false }, {
      inventory: async () => ({ items: [parent, standalone, dependent], diagnostics: [
        { platform: 'github', projectKey: 'other/repo', code: 'issue_list_failed', message: 'Repository access blocked', retryable: false },
      ] }),
      repositories: async subject => [subject.project.projectKey], load: () => 0, execute,
    });

    // The unrelated failure is named, and the schedule moves on.
    expect(result.scope?.reported.map(diagnostic => diagnostic.projectKey)).toEqual(['other/repo']);
    expect(result.scope?.unreadable).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({ workItemId: standalone.id });
  });

  it('holds back the work that depends on a project inside the range that cannot be read', async () => {
    // The dependency lives in a repository whose issue list could not be
    // read. AFK does not know whether that dependency is done, so the slice
    // that waits for it is not dispatched — and the slice that does not
    // wait for it is.
    const { parent, standalone, dependent } = tree();
    const execute = vi.fn(async ({ workItemId }: { workItemId: string }) => ({ workItemId, executionId: 'attempt', status: 'merge_ready' as const }));
    const result = await scheduleWorkItems({ parent: parent.id, statePath: false }, {
      inventory: async () => ({ items: [parent, standalone, dependent], diagnostics: [
        { platform: 'github', projectKey: 'acme/base', code: 'issue_list_failed', message: 'HTTP 503', retryable: true },
      ] }),
      repositories: async subject => [subject.project.projectKey], load: () => 0, execute,
    });

    // The repository is inside the range even though not one of its items was
    // ever read: the dependency names it.
    expect(result.scope?.unreadable.map(diagnostic => diagnostic.projectKey)).toEqual(['acme/base']);
    expect(result.scope?.reported).toEqual([]);
    // The slice that waits for the unreadable repository waits, and says why.
    expect(result.waiting.find(entry => entry.workItemId === dependent.id)?.waitReason).toBe('visibility_unknown');
    expect(result.scope?.heldBack).toEqual([dependent.id]);
    // The rest of the tree is not paralyzed.
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({ workItemId: standalone.id });
  });

  it('escalates a failure inside the range that cannot be retried instead of backing off', async () => {
    // A repository that is gone does not come back by being read again. The
    // old scheduler backed off and retried forever, which is a different
    // answer from "a person has to act".
    const { parent, standalone, dependent } = tree();
    const wait = vi.fn(async () => {});
    const execute = vi.fn(async ({ workItemId }: { workItemId: string }) => ({ workItemId, executionId: 'attempt', status: 'merge_ready' as const }));
    const statuses: Array<{ inventoryUnavailable?: unknown; scope?: { unreadable: Array<{ retryable: boolean }> } }> = [];
    const result = await scheduleWorkItems({ parent: parent.id, statePath: false, onStatus: status => statuses.push(status) }, {
      inventory: async () => ({ items: [parent, standalone, dependent], diagnostics: [
        { platform: 'github', projectKey: 'acme/base', code: 'project_not_found', message: '404 Project Not Found', retryable: false },
      ] }),
      repositories: async subject => [subject.project.projectKey], load: () => 0, wait, execute,
    });

    // The escalation is visible: the item waits for a person, the scope
    // report names the repository, and the status carries the same news.
    expect(result.waiting.find(entry => entry.workItemId === dependent.id)?.waitReason).toBe('awaiting_human');
    expect(result.scope?.unreadable.map(diagnostic => diagnostic.code)).toEqual(['project_not_found']);
    expect(statuses.at(-1)?.scope?.unreadable.map(diagnostic => diagnostic.retryable)).toEqual([false]);
    // And it is not a transient failure: the schedule did not go down the
    // backoff path, because the read itself succeeded.
    expect(statuses.every(status => status.inventoryUnavailable === undefined)).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('keeps the schedule alive when the repository holding the parent cannot be read', async () => {
    // The parent is the anchor of the range. Without it AFK knows nothing
    // about this PRD, so the read failed for this schedule — and the old
    // scheduler died on it instead of retrying.
    const parent = item('acme/prd', 1, { kind: 'prd' });
    const controller = new AbortController();
    const wait = vi.fn(async () => { controller.abort(); });
    const statuses: Array<{ inventoryUnavailable?: { error: string; permanent?: boolean } }> = [];
    const result = await scheduleWorkItems({ parent: parent.id, watch: true, pollIntervalMs: 10, signal: controller.signal, statePath: false,
      onStatus: status => statuses.push(status) }, {
      inventory: async () => ({ items: [], diagnostics: [
        { platform: 'github', projectKey: 'acme/prd', code: 'issue_list_failed', message: 'HTTP 503', retryable: true },
      ] }),
      repositories: async () => ['api'], load: () => 0, wait,
    });

    expect(result.stopped).toBe(true);
    expect(statuses[0]?.inventoryUnavailable?.error).toContain('the project holding the schedule parent cannot be read');
    expect(statuses[0]?.inventoryUnavailable?.permanent).toBe(false);
  });

  it('keeps the schedule alive when the project list cannot be read', async () => {
    // The list of projects is how AFK finds the parent at all. A list that
    // could not be read leaves the parent unknown — and the old scheduler
    // read that as "the parent does not exist" and died on it.
    const parent = item('acme/prd', 1, { kind: 'prd' });
    const controller = new AbortController();
    const wait = vi.fn(async () => { controller.abort(); });
    const statuses: Array<{ inventoryUnavailable?: { error: string } }> = [];
    const result = await scheduleWorkItems({ parent: parent.id, watch: true, pollIntervalMs: 10, signal: controller.signal, statePath: false,
      onStatus: status => statuses.push(status) }, {
      inventory: async () => ({ items: [], diagnostics: [
        { platform: 'gitlab', projectKey: 'gitlab.corp', code: 'project_list_failed', message: 'fetch failed', retryable: true },
      ] }),
      repositories: async () => ['api'], load: () => 0, wait,
    });

    expect(result.stopped).toBe(true);
    expect(statuses[0]?.inventoryUnavailable?.error).toContain('the project list cannot be read');
  });

  it('says that the parent does not exist when no project failed', async () => {
    const parent = item('acme/prd', 1, { kind: 'prd' });
    await expect(scheduleWorkItems({ parent: parent.id }, {
      inventory: async () => read([]), repositories: async () => ['api'], load: () => 0,
    })).rejects.toThrow('schedule parent is absent from inventory');
  });
});

describe('inventoryBackoffMs', () => {
  it('starts at the poll interval and doubles with every failure', () => {
    expect(inventoryBackoffMs(1, 30_000)).toBe(30_000);
    expect(inventoryBackoffMs(2, 30_000)).toBe(60_000);
    expect(inventoryBackoffMs(3, 30_000)).toBe(120_000);
  });

  it('never waits longer than the ceiling', () => {
    expect(inventoryBackoffMs(10, 30_000)).toBe(300_000);
    expect(inventoryBackoffMs(100, 30_000)).toBe(300_000);
    expect(inventoryBackoffMs(5, 1_000, 4_000)).toBe(4_000);
  });

  it('refuses a nonsensical interval', () => {
    expect(() => inventoryBackoffMs(1, 0)).toThrow('poll interval must be positive');
    expect(() => inventoryBackoffMs(1, 30_000, 0)).toThrow('maximum backoff must be positive');
  });
});

describe('scheduleWaitReason', () => {
  const idle = { overloaded: false, capacityFull: false, repositoryBusy: false, attemptsExhausted: false };

  it('names the constraint that keeps a runnable item waiting', () => {
    expect(scheduleWaitReason({ runnable: true, blockedBy: [] }, { ...idle, capacityFull: true })).toBe('capacity_full');
    expect(scheduleWaitReason({ runnable: true, blockedBy: [] }, { ...idle, repositoryBusy: true })).toBe('repository_busy');
    expect(scheduleWaitReason({ runnable: true, blockedBy: [] }, { ...idle, overloaded: true })).toBe('system_overloaded');
    expect(scheduleWaitReason({ runnable: true, blockedBy: [] }, { ...idle, attemptsExhausted: true })).toBe('attempt_limit_reached');
  });

  it('names the gate that keeps an unrunnable item waiting', () => {
    expect(scheduleWaitReason({ runnable: false, reason: 'dependency_not_done', blockedBy: ['a'] }, idle)).toBe('dependency_not_ready');
    expect(scheduleWaitReason({ runnable: false, reason: 'awaiting_merge', blockedBy: [] }, idle)).toBe('awaiting_human');
    expect(scheduleWaitReason({ runnable: false, reason: 'blocked_for_human', blockedBy: [] }, idle)).toBe('awaiting_human');
    expect(scheduleWaitReason({ runnable: false, reason: 'execution_mode_hitl', blockedBy: [] }, idle)).toBe('awaiting_human');
    expect(scheduleWaitReason({ runnable: false, reason: 'not_managed', blockedBy: [] }, idle)).toBe('not_executable');
    expect(scheduleWaitReason({ runnable: false, reason: 'state_not_runnable', blockedBy: [] }, idle)).toBe('not_executable');
  });

  it('prefers the constraint that binds first', () => {
    // No amount of free capacity starts an item whose dependency is not
    // merged, so the dependency outranks the host.
    expect(scheduleWaitReason({ runnable: false, reason: 'dependency_not_done', blockedBy: ['a'] },
      { ...idle, capacityFull: true, overloaded: true })).toBe('dependency_not_ready');
    // A taken slot is the reason the item waits even on an idle machine.
    expect(scheduleWaitReason({ runnable: true, blockedBy: [] },
      { ...idle, capacityFull: true, overloaded: true })).toBe('capacity_full');
    expect(scheduleWaitReason({ runnable: true, blockedBy: [] },
      { ...idle, repositoryBusy: true, overloaded: true })).toBe('repository_busy');
  });
});

describe('describeScheduleWaitReason', () => {
  it('describes every reason in one line', () => {
    expect(describeScheduleWaitReason('dependency_not_ready')).toBe('waiting for a dependency to finish');
    expect(describeScheduleWaitReason('capacity_full')).toBe('waiting for a free execution slot');
    expect(describeScheduleWaitReason('repository_busy')).toBe('waiting for a repository lease');
    expect(describeScheduleWaitReason('system_overloaded')).toBe('waiting for the system load to drop');
    expect(describeScheduleWaitReason('attempt_limit_reached')).toBe('waiting for an operator retry (attempt budget spent)');
    expect(describeScheduleWaitReason('awaiting_human')).toBe('waiting for a person');
    expect(describeScheduleWaitReason('not_executable')).toBe('not executable by AFK');
  });
});

describe('scheduler PRD entry contract enforcement', () => {
  const rawPrdBody = [
    '# PRD: Enforced Entry',
    '',
    '| Requirement ID | Requirement | Priority | Acceptance criteria |',
    '|---|---|---|---|',
    '| FR-001 | API serves status | Must | AC-001: Given request, when GET /status, then returns 200 |',
  ].join('\n');

  function authorizedPrdDescription(body: string = rawPrdBody): string {
    return `${body}\n\n<!-- afk:prd-authorization ${JSON.stringify({
      status: 'authorized',
      prdBodyDigest: computePrdBodyDigest(body),
    })} -->`;
  }

  it('rejects an invalid PRD before claiming or executing any slice when enforcePrdEntryContract is true', async () => {
    const parent = item('acme/prd', 1, { kind: 'prd', description: rawPrdBody });
    const child = item('acme/api', 2, {
      parentId: parent.id,
      description: 'missing AC and traces',
    });
    const execute = vi.fn();

    await expect(
      scheduleWorkItems(
        { parent: parent.id, enforcePrdEntryContract: true },
        { inventory: async () => read([parent, child]), repositories: async () => ['api'], load: () => 0, execute },
      ),
    ).rejects.toThrow(/PRD entry contract failed.*\[authorization\].*FR-001.*Slice DoR violation/s);

    expect(execute).not.toHaveBeenCalled();
  });

  it('allows a valid PRD even when E2E declaration is deferred', async () => {
    const parent = item('acme/prd', 1, {
      kind: 'prd',
      state: undefined,
      description: authorizedPrdDescription(),
    });
    const child = item('acme/api', 2, {
      parentId: parent.id,
      description: [
        '## Acceptance Criteria',
        '- [ ] Status returns 200 -- test -- pnpm --filter @afk/api test',
        '',
        '## Traceability',
        '- Requirements: FR-001',
        '- Acceptance Criteria: AC-001',
      ].join('\n'),
    });
    const execute = vi.fn(async ({ workItemId }: { workItemId: string }) => {
      child.state = 'done';
      return { workItemId, executionId: 'attempt-1', status: 'done' as const };
    });

    const result = await scheduleWorkItems(
      { parent: parent.id, enforcePrdEntryContract: true, statePath: false },
      { inventory: async () => read([parent, child]), repositories: async () => ['api'], load: () => 0, execute },
    );

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({ workItemId: child.id });
    expect(result.executions).toHaveLength(1);
  });

  it('rejects a PRD with invalid e2eMode declaration when enforcePrdEntryContract is true', async () => {
    const bodyWithInvalidE2e = `${rawPrdBody}\n\nE2E Mode: production`;
    const parent = item('acme/prd', 1, {
      kind: 'prd',
      description: authorizedPrdDescription(bodyWithInvalidE2e),
    });
    const child = item('acme/api', 2, {
      parentId: parent.id,
      description: [
        '## Acceptance Criteria',
        '- [ ] Status returns 200 -- test -- pnpm --filter @afk/api test',
        '',
        '## Traceability',
        '- Requirements: FR-001',
        '- Acceptance Criteria: AC-001',
      ].join('\n'),
    });
    const execute = vi.fn();

    await expect(
      scheduleWorkItems(
        { parent: parent.id, enforcePrdEntryContract: true },
        { inventory: async () => read([parent, child]), repositories: async () => ['api'], load: () => 0, execute },
      ),
    ).rejects.toThrow(/\[e2e_declaration\]/);

    expect(execute).not.toHaveBeenCalled();
  });
});

describe('scheduler state persistence', () => {
  it('persists attempts across restarts and triggers attemptsExhausted when the budget is spent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'afk-scheduler-state-'));
    const statePath = join(dir, 'schedule-state.json');
    try {
      const parent = item('acme/prd', 101, { kind: 'prd' });
      const child = item('acme/api', 102, { parentId: parent.id });

      const firstController = new AbortController();
      const firstExecute = vi.fn(async ({ workItemId }: { workItemId: string }) => {
        firstController.abort();
        return { workItemId, executionId: 'attempt-1', status: 'rework' as const };
      });
      await scheduleWorkItems(
        { parent: parent.id, signal: firstController.signal, statePath },
        { inventory: async () => read([parent, child]), repositories: async () => ['api'], load: () => 0, execute: firstExecute, maxReworkAttempts: 2 },
      );
      expect(firstExecute).toHaveBeenCalledTimes(1);

      const persisted = JSON.parse(await readFile(statePath, 'utf8'));
      expect(persisted.attempts[child.id]).toBe(1);

      const secondController = new AbortController();
      const secondExecute = vi.fn(async ({ workItemId }: { workItemId: string }) => {
        secondController.abort();
        return { workItemId, executionId: 'attempt-2', status: 'rework' as const };
      });
      await scheduleWorkItems(
        { parent: parent.id, signal: secondController.signal, statePath },
        { inventory: async () => read([parent, child]), repositories: async () => ['api'], load: () => 0, execute: secondExecute, maxReworkAttempts: 2 },
      );
      expect(secondExecute).toHaveBeenCalledTimes(1);

      const thirdExecute = vi.fn();
      const thirdResult = await scheduleWorkItems(
        { parent: parent.id, statePath },
        { inventory: async () => read([parent, child]), repositories: async () => ['api'], load: () => 0, execute: thirdExecute, maxReworkAttempts: 2 },
      );
      expect(thirdExecute).not.toHaveBeenCalled();
      expect(thirdResult.waiting.find(entry => entry.workItemId === child.id)?.waitReason).toBe('attempt_limit_reached');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('persists terminal status across restarts and resets when provider state changes to rework', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'afk-scheduler-terminal-'));
    const statePath = join(dir, 'schedule-state.json');
    try {
      const parent = item('acme/prd', 201, { kind: 'prd' });
      const child = item('acme/api', 202, { parentId: parent.id, state: 'ready' });

      const firstExecute = vi.fn(async ({ workItemId }: { workItemId: string }) => ({
        workItemId,
        executionId: 'attempt-1',
        status: 'merge_ready' as const,
      }));
      await scheduleWorkItems(
        { parent: parent.id, statePath },
        { inventory: async () => read([parent, child]), repositories: async () => ['api'], load: () => 0, execute: firstExecute, maxReworkAttempts: 1 },
      );
      expect(firstExecute).toHaveBeenCalledTimes(1);

      // Restart with unchanged provider state: terminal status prevents re-execution.
      const secondExecute = vi.fn();
      const secondResult = await scheduleWorkItems(
        { parent: parent.id, statePath },
        { inventory: async () => read([parent, child]), repositories: async () => ['api'], load: () => 0, execute: secondExecute, maxReworkAttempts: 1 },
      );
      expect(secondExecute).not.toHaveBeenCalled();
      expect(secondResult.waiting.find(entry => entry.workItemId === child.id)?.waitReason).toBe('awaiting_human');

      // Provider state transitions to rework: terminal & attempts reset and item runs again.
      child.state = 'rework';
      const thirdExecute = vi.fn(async ({ workItemId }: { workItemId: string }) => {
        child.state = 'done';
        return { workItemId, executionId: 'attempt-2', status: 'done' as const };
      });
      const thirdResult = await scheduleWorkItems(
        { parent: parent.id, statePath },
        { inventory: async () => read([parent, child]), repositories: async () => ['api'], load: () => 0, execute: thirdExecute, maxReworkAttempts: 1 },
      );
      expect(thirdExecute).toHaveBeenCalledTimes(1);
      expect(thirdResult.executions.map(execution => execution.status)).toEqual(['done']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
