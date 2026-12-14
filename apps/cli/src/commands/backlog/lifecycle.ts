import type { Command } from 'commander';
import { createGitLabTracker } from '@afk/runtime/infrastructure/provider/tracker-provider-factory';
import {
  confirmBacklogMerge,
  interruptBacklog,
  reconcileMergedBacklog,
  resolveExpectedTargetBranch,
  retryBacklog,
  type BacklogChangeProvider,
  type BacklogMergeReconciliation,
} from '@afk/runtime/domain/backlog/commands';
import type { QABacklogProvider } from '@afk/runtime/domain/backlog/index';
import { parseCanonicalProject, parseWorkItemId } from '@afk/runtime/domain/work-item/identity';
import { triageBacklogHealth } from '@afk/runtime/execution';
import { getWorkflowConfig } from '@afk/runtime/infrastructure/config/manager';
import { success, warning } from '../../output.js';
import { renderBacklogTriageReport } from './render.js';
import {
  configureBacklogJsonErrors,
  emitSuccess,
  executeBacklogCommand,
  providersFor,
  resolveBacklogTarget,
  runLifecycleAction,
  runWithJsonErrors,
  withProviderJsonOptions,
  type JsonMode,
} from './shared.js';

type BacklogTriageReport = Awaited<ReturnType<typeof triageBacklogHealth>>;

/** Options for the backlog health triage command. */
export interface BacklogTriageOptions extends JsonMode {
  /** Age threshold in days for stale blocked or in-progress items. */
  staleDays?: number;
  /** Optional canonical project key filter. */
  project?: string;
  /** Send notification when triage findings exist. */
  notify?: boolean;
}

/**
 * Inspect credential-accessible backlog items for conflicting labels and stale
 * blocked/in-progress states, and optionally dispatch a triage notification.
 */
export async function runBacklogTriage(
  options: BacklogTriageOptions = {},
  triage: typeof triageBacklogHealth = triageBacklogHealth,
): Promise<void> {
  const kind = 'backlog.triage';
  await runWithJsonErrors(kind, options, async () => {
    if (options.staleDays !== undefined && (!Number.isFinite(options.staleDays) || options.staleDays <= 0)) {
      throw new Error('--stale-days must be a positive number');
    }
    const project = options.project !== undefined ? options.project.trim() : undefined;
    if (options.project !== undefined && !project) {
      throw new Error('--project must be a non-empty string');
    }
    const report = await triage({
      ...(options.staleDays !== undefined ? { staleDays: options.staleDays } : {}),
      ...(project !== undefined ? { project } : {}),
      ...(options.notify ? { notify: true } : {}),
    });
    if (options.json) {
      emitSuccess<BacklogTriageReport>(kind, report);
      return;
    }
    renderBacklogTriageReport(report);
  });
}

/** Stop active execution and hand the backlog item to an operator. */
export async function runBacklogInterrupt(
  provider: QABacklogProvider,
  id: string,
  reason: string,
  options: JsonMode = {},
): Promise<void> {
  await runLifecycleAction('backlog.interrupt', options, () => interruptBacklog(provider, id, reason), `Backlog ${id} interrupted`);
}

/** Return blocked or explicitly selected published work to autonomous rework. */
export async function runBacklogRetry(
  provider: QABacklogProvider,
  id: string,
  reason: string,
  options: JsonMode & { publishedChange?: string } = {},
): Promise<void> {
  const publishedChange = options.publishedChange === undefined ? undefined : {
    id: options.publishedChange,
    fallbackTargetBranch: getWorkflowConfig().targetBranch,
  };
  await runLifecycleAction('backlog.retry', options, () => retryBacklog(provider, id, reason, publishedChange), `Backlog ${id} queued for rework`);
}

/** Merge an approved backlog change and mark the item done. */
export async function runBacklogConfirmMerge(
  provider: QABacklogProvider,
  changes: BacklogChangeProvider,
  id: string,
  fallbackTargetBranch: string,
  options: JsonMode & { targetBranch?: string } = {},
): Promise<void> {
  // The branch the change has to have targeted: the one the body declares,
  // which is the branch the execution manifest was derived from — unless
  // the operator names one.
  const item = await provider.get(id);
  const expectedTargetBranch = options.targetBranch
    ?? await resolveExpectedTargetBranch(provider, item, fallbackTargetBranch);
  await runLifecycleAction('backlog.confirm-merge', options, () => confirmBacklogMerge(provider, changes, id, expectedTargetBranch), `Backlog ${id} merged and completed`);
}

/** Complete a backlog item whose change is already merged on the provider. */
export async function runBacklogReconcileMerge(
  provider: QABacklogProvider,
  changes: BacklogChangeProvider,
  id: string,
  fallbackTargetBranch: string,
  options: JsonMode & { targetBranch?: string; readLinkedChange?: Parameters<typeof reconcileMergedBacklog>[4] } = {},
): Promise<void> {
  await runWithJsonErrors('backlog.reconcile-merge', options, async () => {
    // The branch the change has to have targeted: the one the body declares,
    // which is the branch the execution manifest was derived from — unless
    // the operator names one.
    const expectedTargetBranch = options.targetBranch
      ?? await resolveExpectedTargetBranch(provider, await provider.get(id), fallbackTargetBranch);
    const outcome = await reconcileMergedBacklog(provider, changes, id, expectedTargetBranch, options.readLinkedChange);
    if (options.json) {
      emitSuccess<BacklogMergeReconciliation>('backlog.reconcile-merge', outcome);
      return;
    }
    if (outcome.reconciled) success(`Backlog ${id} completed: ${outcome.reason}`);
    else warning(`Backlog ${id} unchanged: ${outcome.reason}`);
  });
}

/** Register lifecycle transition and health triage subcommands on `backlog`. */
export function registerLifecycleCommands(backlog: Command, argv: readonly string[]): void {
  const interrupt = withProviderJsonOptions(
    backlog.command('interrupt')
      .description('Stop active execution and hand the backlog to an operator')
      .requiredOption('--id <id>', 'Backlog ID')
      .requiredOption('--reason <text>', 'Interruption reason'),
  )
    .action(async options => {
      await executeBacklogCommand('backlog.interrupt', options, async () => {
        const providers = await providersFor(await resolveBacklogTarget(options.project, options.platform, options.id));
        await runBacklogInterrupt(providers.backlog, options.id, options.reason, options);
      });
    });

  const retry = withProviderJsonOptions(
    backlog.command('retry')
      .description('Return blocked or explicitly selected published work to autonomous rework')
      .requiredOption('--id <id>', 'Backlog ID')
      .requiredOption('--reason <text>', 'Retry reason')
      .option('--published-change <id>', 'Open draft QA change to rework from merge_ready + hitl'),
  )
    .action(async options => {
      await executeBacklogCommand('backlog.retry', options, async () => {
        const providers = await providersFor(await resolveBacklogTarget(options.project, options.platform, options.id));
        await runBacklogRetry(providers.backlog, options.id, options.reason, options);
      });
    });

  const confirmMerge = backlog.command('confirm-merge')
    .description('Merge an approved backlog change and mark it done')
    .requiredOption('--id <id>', 'Backlog ID')
    .option('--project <project>', 'Provider project/repository')
    .option('--platform <platform>', 'Override provider detection (github|gitlab|geelib)')
    .option('--target-branch <ref>', 'The branch the change has to have targeted (defaults to the branch the item declares)')
    .option('--json', 'Emit structured JSON envelope to stdout')
    .action(async options => {
      await executeBacklogCommand('backlog.confirm-merge', options, async () => {
        const providers = await providersFor(await resolveBacklogTarget(options.project, options.platform, options.id));
        await runBacklogConfirmMerge(providers.backlog, providers.changes, options.id, getWorkflowConfig().targetBranch, options);
      });
    });

  backlog.command('reconcile-merge')
    .description('Complete a backlog whose change is already merged on the provider')
    .requiredOption('--id <id>', 'Backlog ID')
    .option('--project <project>', 'Provider project/repository')
    .option('--platform <platform>', 'Override provider detection (github|gitlab|geelib)')
    .option('--target-branch <ref>', 'The branch the change has to have targeted (defaults to the branch the item declares)')
    .option('--gitlab-mr <url>', 'Verify an explicit GitLab MR linked to the issue (requires --target-branch)')
    .option('--json', 'Emit structured JSON envelope to stdout')
    .action(async options => {
      await executeBacklogCommand('backlog.reconcile-merge', options, async () => {
        const target = await resolveBacklogTarget(options.project, options.platform, options.id);
        const providers = await providersFor(target);
        const changeUrl: string | undefined = options.gitlabMr;
        let readLinkedChange: Parameters<typeof reconcileMergedBacklog>[4];
        if (changeUrl !== undefined) {
          if (target.platform !== 'gitlab' || !options.targetBranch?.trim()) {
            throw new Error('--gitlab-mr requires a GitLab backlog and --target-branch');
          }
          readLinkedChange = async item => {
            const issue = parseWorkItemId(item.id);
            const project = parseCanonicalProject(`${issue.platform}:${issue.projectKey}`);
            const tracker = await createGitLabTracker(project.projectId, process.cwd(), project.host ?? 'gitlab.com');
            const mr = await tracker.getIssueRelatedMR(issue.issueNumber, changeUrl);
            return mr && {
              id: mr.url,
              state: mr.state === 'opened' ? 'open' : mr.state,
              sourceBranch: mr.sourceBranch,
              targetBranch: mr.targetBranch,
            };
          };
        }
        await runBacklogReconcileMerge(providers.backlog, providers.changes, options.id, getWorkflowConfig().targetBranch, { ...options, readLinkedChange });
      });
    });

  const triage = backlog.command('triage')
    .description('Triage backlog health for conflicting labels and stale blocked/in-progress items')
    .option('--stale-days <days>', 'Age threshold in days for stale blocked/in-progress items', Number)
    .option('--project <project>', 'Filter triage to a canonical project')
    .option('--notify', 'Send notification when triage findings exist')
    .option('--json', 'Emit JSON report')
    .action(async options => {
      await executeBacklogCommand('backlog.triage', options, async () => {
        await runBacklogTriage(options);
      });
    });

  configureBacklogJsonErrors(interrupt, 'backlog.interrupt', argv);
  configureBacklogJsonErrors(retry, 'backlog.retry', argv);
  configureBacklogJsonErrors(confirmMerge, 'backlog.confirm-merge', argv);
  configureBacklogJsonErrors(triage, 'backlog.triage', argv);
}
