import type { Command } from 'commander';
import {
  createGlobalWorkItemCatalogs,
  type GlobalTrackerPlatform,
} from '@afk/runtime/infrastructure/provider/tracker-provider-factory';
import { collectGlobalWorkItemInventory, filterGlobalWorkItemInventory } from '@afk/runtime/infrastructure/provider/inventory';
import { formatWorkItemId } from '@afk/runtime/domain/work-item/identity';
import type { GlobalWorkItem, GlobalWorkItemInventoryResult, ProviderCatalog } from '@afk/runtime/domain/work-item/provider-types';
import { listBacklogs, showBacklog, type BacklogManagementProvider } from '@afk/runtime/domain/backlog/commands';
import type { BacklogExecutionMode, BacklogItem, BacklogKind, BacklogState } from '@afk/runtime/domain/backlog/index';
import { warning } from '../../output.js';
import { compareInventoryDiagnostics, persistInventory, recordInventory } from './mirror.js';
import { renderBacklogItem, renderInventoryItems } from './render.js';
import {
  backlogProviderFor,
  configureBacklogJsonErrors,
  emitSuccess,
  executeBacklogCommand,
  inventoryPlatforms,
  kinds,
  modes,
  runWithJsonErrors,
  states,
  validateFilterOptions,
  withProviderJsonOptions,
  type JsonMode,
  type BacklogPluginRuntime,
} from './shared.js';

export interface BacklogInventoryOptions extends JsonMode {
  platform?: string;
  state?: string;
  kind?: string;
  mode?: string;
  tag?: string;
  project?: string;
  parent?: string;
  limit?: number;
  envelopeKind?: string;
}

export interface BacklogListOptions extends JsonMode {
  state?: string;
  kind?: string;
  mode?: string;
  tag?: string;
  parent?: string;
  project?: string;
  platform?: string;
  limit?: number;
  global?: boolean;
  allProjects?: boolean;
}

function matchesParentFilter(item: GlobalWorkItem, parent: string): boolean {
  const normalized = parent.trim();
  if (!normalized) return true;
  if (normalized.includes('#')) return item.parentId === normalized;
  const issueNumber = Number(normalized);
  if (Number.isSafeInteger(issueNumber) && issueNumber > 0) {
    const expected = formatWorkItemId({
      platform: item.project.platform,
      projectKey: item.project.projectKey,
      issueNumber,
    });
    return item.parentId === expected;
  }
  return item.parentId === normalized;
}

/** Collect and optionally filter work items across credential-accessible projects. */
export async function runBacklogInventory(
  catalogFactory: (platform: GlobalTrackerPlatform) => ProviderCatalog[],
  options: BacklogInventoryOptions = {},
  storage?: { root?: string },
): Promise<void> {
  const kind = options.envelopeKind ?? 'backlog.inventory';
  await runWithJsonErrors(kind, options, async () => {
    const platform = options.platform ?? 'all';
    if (!inventoryPlatforms.includes(platform as GlobalTrackerPlatform)) {
      throw new Error(`invalid inventory platform: ${platform}`);
    }
    validateFilterOptions(options);
    const catalogs = catalogFactory(platform as GlobalTrackerPlatform);
    const completeResult = await collectGlobalWorkItemInventory(catalogs);
    const publishDiagnostics = storage ? await persistInventory(catalogs, completeResult, storage.root) : [];
    const filtered = filterGlobalWorkItemInventory(
      completeResult,
      {
        state: options.state as BacklogState | undefined,
        kind: options.kind as BacklogKind | undefined,
        mode: options.mode as BacklogExecutionMode | undefined,
        tag: options.tag,
        project: options.project,
      },
    );
    const parentFilteredItems = options.parent !== undefined
      ? filtered.items.filter(item => matchesParentFilter(item, options.parent!))
      : filtered.items;
    const limitedItems = options.limit !== undefined
      ? parentFilteredItems.slice(0, options.limit)
      : parentFilteredItems;

    // The local mirror is a cache, not the source of truth: a publish failure
    // is reported as a diagnostic but never discards the collected inventory.
    const result: GlobalWorkItemInventoryResult = {
      ...filtered,
      items: limitedItems,
      ...(publishDiagnostics.length
        ? {
          diagnostics: [...filtered.diagnostics, ...publishDiagnostics].sort(compareInventoryDiagnostics),
          complete: false,
        }
        : {}),
    };
    recordInventory(result.items);
    if (options.json) {
      emitSuccess<GlobalWorkItemInventoryResult>(kind, result);
      return;
    }
    renderInventoryItems(result.items);
  });
}

/**
 * Action helper for `backlog list`. Emits the success envelope when
 * `options.json` is true; otherwise prints human-readable rows.
 */
export async function runBacklogList(
  provider: BacklogManagementProvider,
  options: Omit<BacklogListOptions, 'global' | 'allProjects'> = {},
): Promise<void> {
  const kind = 'backlog.list';
  await runWithJsonErrors(kind, options, async () => {
    validateFilterOptions(options);
    const items = await listBacklogs(provider, {
      state: options.state as BacklogState | undefined,
      kind: options.kind as BacklogKind | undefined,
      executionMode: options.mode as BacklogExecutionMode | undefined,
      tag: options.tag,
      parentId: options.parent,
    });
    const limited = options.limit !== undefined ? items.slice(0, options.limit) : items;
    if (options.json) {
      emitSuccess<BacklogItem[]>(kind, limited);
      return;
    }
    if (limited.length === 0) {
      warning('No backlog items found');
      return;
    }
    for (const item of limited) renderBacklogItem(item);
  });
}

/** Show a single backlog item by ID. */
export async function runBacklogShow(
  provider: BacklogManagementProvider,
  id: string,
  options: JsonMode = {},
): Promise<void> {
  const kind = 'backlog.show';
  await runWithJsonErrors(kind, options, async () => {
    if (!id) throw new Error('backlog id is required');
    const item = await showBacklog(provider, id);
    if (options.json) {
      emitSuccess<BacklogItem>(kind, item);
      return;
    }
    renderBacklogItem(item);
  });
}

/** Register `list` and `show` subcommands on `backlog`. */
export function registerQueryCommands(backlog: Command, argv: readonly string[], pluginRuntime?: BacklogPluginRuntime): void {
  const list = withProviderJsonOptions(
    backlog.command('list')
      .description('List backlog items (single project by default, or across all accessible projects with --global)')
      .option('-g, --global', 'List work items across all credential-accessible projects')
      .option('--all-projects', 'Alias for --global: list across all credential-accessible projects')
      .option('--state <state>', `Filter by state (${states.join('|')})`)
      .option('--kind <kind>', `Filter by role (${kinds.join('|')}); a PRD anchor has no state`)
      .option('--mode <mode>', `Filter by execution mode (${modes.join('|')})`)
      .option('--tag <tag>', 'Filter by business tag')
      .option('--parent <id>', 'Filter by parent backlog ID')
      .option('--limit <count>', 'Maximum number of items to return', Number),
  )
    .action(async options => {
      await executeBacklogCommand('backlog.list', options, async () => {
        if (options.global || options.allProjects) {
          await runBacklogInventory(
            platform => createGlobalWorkItemCatalogs(platform, undefined, pluginRuntime?.listProviderCatalogs?.() ?? []),
            {
              platform: options.platform ?? 'all',
              state: options.state,
              kind: options.kind,
              mode: options.mode,
              tag: options.tag,
              project: options.project,
              parent: options.parent,
              limit: options.limit,
              json: options.json,
              envelopeKind: 'backlog.list',
            },
            {},
          );
          return;
        }
        if (options.platform === 'all') {
          throw new Error('invalid option: --platform all must be used with --global or --all-projects');
        }
        await runBacklogList(await backlogProviderFor(options.project, options.platform, undefined, pluginRuntime), options);
      });
    });

  const show = withProviderJsonOptions(
    backlog.command('show')
      .description('Show one backlog item')
      .requiredOption('--id <id>', 'Backlog ID'),
  )
    .action(async options => {
      await executeBacklogCommand('backlog.show', options, async () => {
        await runBacklogShow(await backlogProviderFor(options.project, options.platform, options.id, pluginRuntime), options.id, options);
      });
    });

  configureBacklogJsonErrors(list, 'backlog.list', argv);
  configureBacklogJsonErrors(show, 'backlog.show', argv);
}
