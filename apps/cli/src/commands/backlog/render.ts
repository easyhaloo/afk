import chalk from 'chalk';
import type { WorkItemChildrenResult } from '@afk/runtime/application/work-item/children';
import type { showBacklog } from '@afk/runtime/domain/backlog/commands';
import type { BacklogItem, ReworkRecord } from '@afk/runtime/domain/backlog/index';
import { describeRunnability } from '@afk/runtime/domain/backlog/runnability';
import type { DescriptionRevisionPlan } from '@afk/runtime/domain/backlog/revision';
import type { GlobalWorkItem } from '@afk/runtime/domain/work-item/provider-types';
import type { triageBacklogHealth } from '@afk/runtime/execution';
import { detail, success, warning } from '../../output.js';

type BacklogTriageReport = Awaited<ReturnType<typeof triageBacklogHealth>>;

/** Render a single backlog item and its merge-gate status for human readers. */
export function renderBacklogItem(item: Awaited<ReturnType<typeof showBacklog>>): void {
  console.log(`${chalk.bold(item.id)}  ${item.title}`);
  // A PRD anchor is a container and has no lifecycle position, so saying
  // "none" is more useful than printing an empty state.
  detail(`state: ${item.state ?? 'none'}  mode: ${item.executionMode}`);
  if (item.kind) detail(`role: ${item.kind} (organizational anchor; never executed)`);
  if (item.parentId) detail(`parent: ${item.parentId}`);
  if (item.baseBacklogId) detail(`execution-base: ${item.baseBacklogId}`);
  if (item.dependsOn.length) detail(`depends-on: ${item.dependsOn.join(', ')}`);
  if (item.tags.length) detail(`tags: ${item.tags.join(', ')}`);
  detail(`branch: ${item.branchName}`);
  if (item.changeRequest) {
    const change = item.changeRequest;
    // A conflict is the one merge verdict a person has to act on, so it is
    // spelled out rather than left in the state column. A target branch
    // that already carries the change is the other one: it needs a person
    // too, but for a different reason — the baseline moved, so a person has
    // to decide whether it keeps the commits.
    // The verdict is about the merge gate, and only a change that is still
    // open has one: "can be merged" on a change that has already landed
    // describes a decision nobody has to make, and a conflict on a change
    // that was closed long ago describes a merge nobody is going to do.
    const verdict = change.state !== 'open' ? '' : change.mergeState === 'conflict'
      ? ' — CONFLICTS with the target branch, it cannot be merged as it stands'
      : change.mergeState === 'baseline_advanced'
        ? ' — the target branch already carries this change, a person has to decide what to do with the baseline'
        : change.mergeState === 'mergeable' ? ' — can be merged' : '';
    detail(`change: ${change.id} (${change.state}) ${change.sourceBranch} → ${change.targetBranch}${verdict}`);
  }
}

/** Render the backlog health triage report for human readers. */
export function renderBacklogTriageReport(report: BacklogTriageReport): void {
  if (report.findingCount === 0) {
    success(report.summary || `Backlog triage clean (${report.scannedItems} item(s) scanned)`);
  } else {
    warning(report.summary || `Backlog triage found ${report.findingCount} issue(s)`);
  }
  detail(
    `Scanned: ${report.scannedItems}; findings: ${report.findingCount} `
    + `(conflicting labels: ${report.conflictingLabelCount}, `
    + `stale blocked: ${report.staleBlockedCount}, `
    + `stale in-progress: ${report.staleInProgressCount})`,
  );
  detail(`Notification sent: ${report.notificationSent ? 'yes' : 'no'}`);
  for (const finding of report.findings) {
    const stateSuffix = finding.state ? ` [${finding.state}]` : '';
    const ageSuffix = finding.ageDays !== undefined ? ` (${finding.ageDays}d)` : '';
    warning(`${finding.workItemId}${stateSuffix}${ageSuffix} [${finding.category}] ${finding.title}`);
    detail(`project: ${finding.projectKey}`);
    detail(`details: ${finding.details}`);
    detail(`action: ${finding.recommendedAction}`);
  }
}

/**
 * One item, with the URL the provider reported.
 *
 * The URL sits on the line that names the item: the title is what a person
 * reads, and the link is what they click.
 */
function formatWorkItemLine(item: GlobalWorkItem): string {
  const heading = `${chalk.bold(item.id)}  ${item.title}`;
  return item.webUrl ? `${heading}  ${item.webUrl}` : heading;
}

/** Render a parent work item and its child slices with runnability details. */
export function renderBacklogChildren(result: WorkItemChildrenResult<GlobalWorkItem>): void {
  console.log(formatWorkItemLine(result.parent));
  detail(`state: ${result.parent.state ?? 'none'}  mode: ${result.parent.executionMode}`);
  if (result.parent.kind) detail(`role: ${result.parent.kind} (organizational anchor; never executed)`);
  if (result.children.length === 0) {
    warning('No child issues found');
    return;
  }
  for (const child of result.children) {
    console.log(formatWorkItemLine(child));
    detail(`state: ${child.state}  mode: ${child.executionMode}  managed: ${child.managed ? 'yes' : 'no'}`);
    if (child.runnability) detail(`→ ${describeRunnability(child.runnability)}`);
  }
}

/** Render global work item inventory rows. */
export function renderInventoryItems(items: readonly GlobalWorkItem[]): void {
  if (items.length === 0) {
    warning('No work items found');
    return;
  }
  for (const item of items) {
    console.log(`${chalk.bold(item.id)}  ${item.title}`);
  }
}

/** Render a newly created backlog item summary. */
export function renderCreatedBacklog(item: BacklogItem): void {
  success(`Created backlog ${item.id}: ${item.title}`);
  detail(`url: ${item.webUrl}`);
  if (item.parentId) detail(`parent: ${item.parentId}`);
  if (item.baseBacklogId) detail(`execution-base: ${item.baseBacklogId}`);
  if (item.dependsOn.length) detail(`depends-on: ${item.dependsOn.join(', ')}`);
}

/** Report the relationship edges the item carries now. */
export function renderRelationDetails(item: BacklogItem): void {
  if (item.parentId) detail(`parent: ${item.parentId}`);
  if (item.baseBacklogId) detail(`execution-base: ${item.baseBacklogId}`);
  if (item.dependsOn.length) detail(`depends-on: ${item.dependsOn.join(', ')}`);
}

/**
 * Report the AFK-managed parts of a body that a revision puts at stake.
 *
 * A missing managed section is not rebuilt: the body is written as it was
 * given, and what the revision risks is reported instead.
 */
export function reportManagedBody(plan: DescriptionRevisionPlan): void {
  if (plan.missingManagedSections.length) {
    warning(`body has no AFK-managed section: ${plan.missingManagedSections.join(', ')}`);
  }
  if (plan.droppedManagedSections.length) {
    warning(`this revision removes AFK-managed section(s): ${plan.droppedManagedSections.join(', ')}`);
  }
  if (plan.dropsRetryMarker) {
    warning('this revision removes the retry marker that identifies the record');
  }
}

/** The sections a revision changed, in one line. */
export function describeSections(plan: DescriptionRevisionPlan): string {
  if (!plan.sections.length) return 'none';
  return plan.sections.map(section => `${section.heading || '(preamble)'} ${section.status}`).join(', ');
}

/** Render the summary or dry-run preview of `afk backlog set`. */
export function renderBacklogSetResult(result: {
  id: string;
  dryRun: boolean;
  updated: string[];
  item: BacklogItem;
  descriptionPlan?: DescriptionRevisionPlan;
  description?: string;
  reason?: string;
  rework?: ReworkRecord;
}): void {
  if (result.dryRun) {
    success(`Dry run: backlog ${result.id} would update ${result.updated.join(', ')}`);
    if (result.descriptionPlan) {
      detail(`sections: ${describeSections(result.descriptionPlan)}`);
      if (result.description !== undefined) {
        process.stdout.write(`\n${result.description}\n`);
      }
    }
    if (result.reason) detail(`reason: ${result.reason}`);
    return;
  }

  success(`Updated backlog ${result.id} (${result.updated.join(', ')})`);
  detail(`state: ${result.item.state ?? 'none'}  mode: ${result.item.executionMode}`);
  if (result.item.kind) detail(`role: ${result.item.kind}`);
  if (result.item.tags.length) detail(`tags: ${result.item.tags.join(', ')}`);
  renderRelationDetails(result.item);
  if (result.descriptionPlan) detail(`sections: ${describeSections(result.descriptionPlan)}`);
  if (result.rework) {
    detail(`rework ${result.rework.id}: ${result.rework.summary}`);
  }
  if (result.reason) detail(`reason: ${result.reason}`);
}

/** Render planned manifest records for a `--dry-run` invocation. */
export function renderManifestDryRun(
  records: ReadonlyArray<{ project: string; item: { title: string } }>,
): void {
  for (const record of records) {
    console.log(`${chalk.bold(record.project)}  ${record.item.title}`);
  }
}

/** Render created manifest records. */
export function renderManifestRecords(
  records: ReadonlyArray<{ id: string; project: string; url?: string; item: { title: string } }>,
): void {
  for (const record of records) {
    success(`Created ${record.id}: ${record.item.title}`);
    detail(`project: ${record.project}`);
    if (record.url) detail(`url: ${record.url}`);
  }
}
