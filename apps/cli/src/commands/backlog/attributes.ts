import type { Command } from 'commander';
import type { GlobalTrackerPlatform } from '@afk/runtime/infrastructure/provider/tracker-provider-factory';
import { parseWorkItemId } from '@afk/runtime/domain/work-item/identity';
import {
  applyBacklogExecutionBase,
  applyBacklogMode,
  applyBacklogPrdBaseline,
  applyBacklogRole,
  showBacklog,
  type BacklogManagementProvider,
} from '@afk/runtime/domain/backlog/commands';
import type {
  BacklogExecutionMode,
  BacklogItem,
  BacklogKind,
} from '@afk/runtime/domain/backlog/index';
import { parseExecutionPlan } from '@afk/runtime/domain/backlog/execution-plan';
import { parsePrdBaselineBranch, prdBaselineBranchName, prdIssueNumber } from '@afk/runtime/domain/backlog/prd-baseline';
import { detail, success } from '../../output.js';
import { collectGlobalSlices } from './mirror.js';
import {
  backlogProviderFor,
  configureBacklogJsonErrors,
  emitSuccess,
  executeBacklogCommand,
  kinds,
  modes,
  runWithJsonErrors,
  withProviderJsonOptions,
  type JsonMode,
} from './shared.js';

async function applyAttributeUpdate(
  command: string,
  provider: BacklogManagementProvider,
  id: string,
  options: JsonMode,
  mutate: () => Promise<void>,
  successMessage: string,
): Promise<void> {
  await runWithJsonErrors(command, options, async () => {
    if (!id) throw new Error('backlog id is required');
    await mutate();
    const item = await showBacklog(provider, id);
    if (options.json) {
      emitSuccess<BacklogItem>(command, item);
      return;
    }
    success(successMessage);
  });
}

/** Assign the organizational role of a backlog item. */
export async function runBacklogRole(
  provider: BacklogManagementProvider,
  id: string,
  kind: BacklogKind,
  options: JsonMode = {},
): Promise<void> {
  await applyAttributeUpdate(
    'backlog.role',
    provider,
    id,
    options,
    async () => {
      if (!kinds.includes(kind as BacklogKind)) {
        throw new Error(`invalid backlog role: ${kind}. Supported roles: ${kinds.join(', ')}`);
      }
      await applyBacklogRole(provider, id, kind);
    },
    `Backlog ${id} is now a ${kind} anchor`,
  );
}

/** Switch the execution mode of a backlog item. */
export async function runBacklogMode(
  provider: BacklogManagementProvider,
  id: string,
  mode: BacklogExecutionMode,
  options: JsonMode = {},
): Promise<void> {
  await applyAttributeUpdate(
    'backlog.mode',
    provider,
    id,
    options,
    async () => {
      if (!modes.includes(mode)) {
        throw new Error(`invalid execution mode: ${mode}. Supported modes: ${modes.join(', ')}`);
      }
      await applyBacklogMode(provider, id, mode);
    },
    `Backlog ${id} now runs in ${mode} mode`,
  );
}

/** Record the base git ref a backlog item starts from. */
export async function runBacklogExecutionBase(
  provider: BacklogManagementProvider,
  id: string,
  baseBranch: string,
  options: JsonMode = {},
): Promise<void> {
  await applyAttributeUpdate(
    'backlog.base',
    provider,
    id,
    options,
    async () => {
      if (!baseBranch?.trim()) throw new Error('execution base branch is required');
      await applyBacklogExecutionBase(provider, id, baseBranch);
    },
    `Backlog ${id} now starts from ${baseBranch.trim()}`,
  );
}

export interface BacklogPrdBaselineSlice {
  id: string;
  title: string;
  /** The base the slice declares, when it declares one. */
  base?: string;
  /** Whether the slice inherits the PRD's baseline branch. */
  inherits: boolean;
}

export interface BacklogPrdBaselineReport {
  id: string;
  issueNumber?: number;
  /** The branch the PRD accumulates its slices on. */
  branch: string;
  /** Whether the PRD declares the branch in its body or follows the convention. */
  declared: boolean;
  /** The slices that hang under the PRD, in every repository it touches. */
  slices: BacklogPrdBaselineSlice[];
  /** Whether the slice list spans repositories or covers this project only. */
  scope: 'global' | 'project';
}

/**
 * Report the branch a PRD accumulates its slices on, and record it when the
 * operator names one.
 *
 * The branch belongs to the PRD rather than to one repository, so it is read
 * from the PRD's body and used by every repository the PRD touches. The slices
 * are collected the same way: a PRD's slices live in the repositories the work
 * touches, not in the repository the PRD is filed in.
 */
export async function runBacklogPrdBaseline(
  provider: BacklogManagementProvider,
  id: string,
  branch: string | undefined,
  options: JsonMode = {},
): Promise<void> {
  const command = 'backlog.baseline';
  await runWithJsonErrors(command, options, async () => {
    if (!id) throw new Error('backlog id is required');
    const item = await provider.get(id);
    if (item.kind !== 'prd') throw new Error(`backlog ${id} is not a PRD anchor and has no baseline branch`);
    if (branch !== undefined) {
      if (!branch.trim()) throw new Error('PRD baseline branch is required');
      await applyBacklogPrdBaseline(provider, id, branch.trim());
    }
    const current = await provider.get(id);
    const issueNumber = current.issueNumber ?? prdIssueNumber(current.id);
    if (issueNumber === undefined) throw new Error(`backlog ${id} has no issue number, so its baseline branch cannot be named`);
    const declared = parsePrdBaselineBranch(current.description);
    const collected = await collectGlobalSlices(parseWorkItemId(current.id).platform as GlobalTrackerPlatform);
    const slices = collected?.items.filter(candidate => candidate.parentId === current.id) ?? [];
    const report: BacklogPrdBaselineReport = {
      id: current.id,
      issueNumber,
      branch: declared ?? prdBaselineBranchName(issueNumber),
      declared: declared !== undefined,
      scope: collected ? 'global' : 'project',
      slices: slices.length
        ? slices.map(slice => {
          const base = parseExecutionPlan(slice.description)?.baseRef;
          return { id: slice.id, title: slice.title, ...(base ? { base } : {}), inherits: !base };
        })
        : (await provider.list({ parentId: id })).map(child => ({
          id: child.id,
          title: child.title,
          ...(child.executionBase ? { base: child.executionBase } : {}),
          inherits: !child.executionBase,
        })),
    };
    if (options.json) {
      emitSuccess<BacklogPrdBaselineReport>(command, report);
      return;
    }
    success(`PRD ${id} accumulates on ${report.branch}${report.declared ? '' : ' (conventional name)'}`);
    if (!report.slices.length) {
      detail('No slice hangs under this PRD yet');
      return;
    }
    for (const slice of report.slices) {
      detail(`${slice.id} ${slice.base ? `starts from ${slice.base}` : `inherits ${report.branch}`}`);
    }
    if (report.scope === 'project') detail('Slices cover this project only: the cross-project inventory is unavailable');
  });
}

/** Register role, mode, base, and baseline attribute subcommands on `backlog`. */
export function registerAttributeCommands(backlog: Command, argv: readonly string[]): void {
  const role = withProviderJsonOptions(
    backlog.command('role')
      .description('Give a backlog item the organizational role of a PRD anchor')
      .requiredOption('--id <id>', 'Backlog ID')
      .requiredOption('--kind <kind>', `Organizational role (${kinds.join('|')})`),
  ).action(async options => {
    await executeBacklogCommand('backlog.role', options, async () => {
      await runBacklogRole(
        await backlogProviderFor(options.project, options.platform, options.id),
        options.id,
        options.kind as BacklogKind,
        options,
      );
    });
  });

  const mode = withProviderJsonOptions(
    backlog.command('mode')
      .description('Switch who runs a backlog item')
      .requiredOption('--id <id>', 'Backlog ID')
      .requiredOption('--mode <mode>', `Execution mode (${modes.join('|')})`),
  ).action(async options => {
    await executeBacklogCommand('backlog.mode', options, async () => {
      await runBacklogMode(
        await backlogProviderFor(options.project, options.platform, options.id),
        options.id,
        options.mode as BacklogExecutionMode,
        options,
      );
    });
  });

  const base = withProviderJsonOptions(
    backlog.command('base')
      .description('Record the ref a backlog item starts from')
      .requiredOption('--id <id>', 'Backlog ID')
      .requiredOption('--branch <branch>', 'Ref the work starts from'),
  ).action(async options => {
    await executeBacklogCommand('backlog.base', options, async () => {
      await runBacklogExecutionBase(
        await backlogProviderFor(options.project, options.platform, options.id),
        options.id,
        options.branch,
        options,
      );
    });
  });

  const baseline = withProviderJsonOptions(
    backlog.command('baseline')
      .description('Report the branch a PRD accumulates its slices on, and record it when one is named')
      .requiredOption('--id <id>', 'Backlog ID of the PRD')
      .option('--branch <branch>', 'Record this branch as the baseline branch of the PRD'),
  ).action(async options => {
    await executeBacklogCommand('backlog.baseline', options, async () => {
      await runBacklogPrdBaseline(
        await backlogProviderFor(options.project, options.platform, options.id),
        options.id,
        options.branch,
        options,
      );
    });
  });

  configureBacklogJsonErrors(role, 'backlog.role', argv);
  configureBacklogJsonErrors(mode, 'backlog.mode', argv);
  configureBacklogJsonErrors(base, 'backlog.base', argv);
  configureBacklogJsonErrors(baseline, 'backlog.baseline', argv);
}
