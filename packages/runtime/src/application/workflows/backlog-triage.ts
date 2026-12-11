import {
  DEFAULT_STALE_DAYS,
  evaluateBacklogTriage,
  type BacklogTriageReport,
} from '../../domain/backlog/triage.js';
import { parseCanonicalProject, parseProjectArgument } from '../../domain/work-item/identity.js';
import type { GlobalWorkItem } from '../../domain/work-item/types.js';
import { logger } from '../../infrastructure/io/index.js';
import { collectGlobalWorkItemInventory } from '../../infrastructure/provider/inventory.js';
import { createGlobalWorkItemCatalogs } from '../../infrastructure/provider/tracker-provider-factory.js';
import type { ScheduleInventory } from '../runners/scheduler.js';

export interface BacklogTriageOptions {
  staleDays?: number;
  notify?: boolean;
  project?: string;
}

export interface BacklogTriageNotificationMessage {
  title: string;
  body: string;
}

export interface BacklogTriageDependencies {
  inventory?: () => Promise<ScheduleInventory>;
  notify?: (message: BacklogTriageNotificationMessage) => Promise<void>;
  now?: () => Date;
}

export type BacklogTriageRunResult = BacklogTriageReport & {
  notificationSent: boolean;
};

async function loadInventory(
  project: string | undefined,
  deps: BacklogTriageDependencies,
): Promise<ScheduleInventory> {
  if (deps.inventory) {
    return deps.inventory();
  }
  const parsedProject = project?.trim() ? parseProjectArgument(project.trim()) : undefined;
  const catalogs = createGlobalWorkItemCatalogs(parsedProject?.platform ?? 'all');
  const result = await collectGlobalWorkItemInventory(catalogs);
  return { items: result.items, diagnostics: result.diagnostics };
}

function matchesProjectFilter(item: GlobalWorkItem, projectFilter: string): boolean {
  const trimmed = projectFilter.trim();
  if (!trimmed) return true;
  if (parseProjectArgument(trimmed)) {
    const canonical = parseCanonicalProject(trimmed);
    return item.project.platform === canonical.platform && item.project.projectKey === canonical.projectKey;
  }
  return item.project.projectKey === trimmed;
}

function buildNotificationMessage(
  report: BacklogTriageReport,
  project: string | undefined,
): BacklogTriageNotificationMessage {
  const scope = project?.trim();
  const title = scope
    ? `Backlog health triage (${scope}): ${report.findingCount} finding(s)`
    : `Backlog health triage: ${report.findingCount} finding(s)`;

  const findingLines = report.findings.map(
    finding =>
      `- [${finding.category}] ${finding.workItemId} (${finding.title}): ${finding.details} -> ${finding.recommendedAction}`,
  );
  const body = [report.summary, ...findingLines].join('\n');
  return { title, body };
}

async function sendTriageNotification(
  report: BacklogTriageReport,
  options: BacklogTriageOptions,
  notify: BacklogTriageDependencies['notify'],
): Promise<boolean> {
  if (!options.notify || report.findingCount === 0 || !notify) {
    return false;
  }
  try {
    await notify(buildNotificationMessage(report, options.project));
    return true;
  } catch (error) {
    logger.warn({ error, findingCount: report.findingCount }, 'Backlog health triage notification failed');
    return false;
  }
}

/**
 * Scan global backlog inventory, optionally scope to a project, evaluate
 * health findings (conflicting labels and stale blocked/in-progress items),
 * and optionally send a best-effort operator notification.
 */
export async function triageBacklogHealth(
  options: BacklogTriageOptions = {},
  deps: BacklogTriageDependencies = {},
): Promise<BacklogTriageRunResult> {
  const inventory = await loadInventory(options.project, deps);
  const items = options.project?.trim()
    ? inventory.items.filter(item => matchesProjectFilter(item, options.project!))
    : inventory.items;

  const now = (deps.now ?? (() => new Date()))();
  const report = evaluateBacklogTriage(items, {
    staleDays: options.staleDays ?? DEFAULT_STALE_DAYS,
    now,
  });

  const notificationSent = await sendTriageNotification(report, options, deps.notify);
  return {
    ...report,
    notificationSent,
  };
}
