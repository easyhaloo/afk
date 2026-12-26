import type { Command } from 'commander';
import {
  interruptBacklog,
  retryBacklog,
} from '@afk/runtime/domain/backlog/commands';
import type { QABacklogProvider } from '@afk/runtime/domain/backlog/index';
import { triageBacklogHealth } from '@afk/runtime/execution';
import { getWorkflowConfig } from '@afk/runtime/infrastructure/config/manager';
import { renderBacklogTriageReport } from './render.js';
import {
  configureBacklogJsonErrors,
  emitSuccess,
  executeBacklogCommand,
  providersFor,
  resolveBacklogTarget,
  type BacklogPluginRuntime,
  runLifecycleAction,
  runWithJsonErrors,
  withProviderJsonOptions,
  type JsonMode,
} from './shared.js';

type BacklogTriageReport = Awaited<ReturnType<typeof triageBacklogHealth>>;

/** Options for `backlog retry`. */
export interface BacklogRetryOptions extends JsonMode {
  /** Stop active execution and hand the backlog item to an operator. */
  interrupt?: boolean;
  /** Open draft QA change to rework from merge_ready + hitl. */
  publishedChange?: string;
}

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

/**
 * Return blocked or published work to autonomous rework, or interrupt active
 * execution and hand the backlog item to an operator when `--interrupt` is set.
 */
export async function runBacklogRetry(
  provider: QABacklogProvider,
  id: string,
  reason: string,
  options: BacklogRetryOptions = {},
): Promise<void> {
  if (options.interrupt) {
    await runLifecycleAction(
      'backlog.retry',
      options,
      async () => {
        if (options.publishedChange !== undefined) {
          throw new Error('invalid option combination: cannot combine --interrupt with --published-change');
        }
        return interruptBacklog(provider, id, reason);
      },
      `Backlog ${id} interrupted`,
    );
    return;
  }

  const publishedChange = options.publishedChange === undefined ? undefined : {
    id: options.publishedChange,
    fallbackTargetBranch: getWorkflowConfig().targetBranch,
  };
  await runLifecycleAction(
    'backlog.retry',
    options,
    () => retryBacklog(provider, id, reason, publishedChange),
    `Backlog ${id} queued for rework`,
  );
}

/** Register `retry` and `triage` subcommands on `backlog`. */
export function registerLifecycleCommands(backlog: Command, argv: readonly string[], pluginRuntime?: BacklogPluginRuntime): void {
  const retry = withProviderJsonOptions(
    backlog.command('retry')
      .description('Return blocked/published work to rework, or stop active execution with --interrupt')
      .requiredOption('--id <id>', 'Backlog ID')
      .requiredOption('--reason <text>', 'Retry or interruption reason')
      .option('--interrupt', 'Stop active execution and hand the backlog item to an operator')
      .option('--published-change <id>', 'Open draft QA change to rework from merge_ready + hitl'),
  )
    .action(async options => {
      await executeBacklogCommand('backlog.retry', options, async () => {
        const providers = await providersFor(await resolveBacklogTarget(options.project, options.platform, options.id), pluginRuntime);
        await runBacklogRetry(providers.backlog, options.id, options.reason, options);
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

  configureBacklogJsonErrors(retry, 'backlog.retry', argv);
  configureBacklogJsonErrors(triage, 'backlog.triage', argv);
}
