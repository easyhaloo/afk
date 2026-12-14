import { Option, type Command } from 'commander';
import {
  createGlobalWorkItemCatalogs,
  type GlobalTrackerPlatform,
} from '@afk/runtime/infrastructure/provider/tracker-provider-factory';
import { collectGlobalWorkItemInventory, filterGlobalWorkItemInventory } from '@afk/runtime/infrastructure/provider/inventory';
import { recordTrackerActivity } from '@afk/runtime/infrastructure/tracker/store';
import type { GlobalWorkItemInventoryResult, ProviderCatalog } from '@afk/runtime/domain/work-item/provider-types';
import { parseProjectArgument } from '@afk/runtime/domain/work-item/identity';
import {
  adoptBacklog,
  initializeBacklog,
  listBacklogs,
  showBacklog,
  type BacklogManagementProvider,
} from '@afk/runtime/domain/backlog/commands';
import type {
  BacklogExecutionMode,
  BacklogItem,
  BacklogKind,
  BacklogState,
} from '@afk/runtime/domain/backlog/index';
import { detail, success, warning } from '../../output.js';
import {
  compareInventoryDiagnostics,
  persistInventory,
  recordInventory,
} from './mirror.js';
import { renderBacklogItem, renderInventoryItems } from './render.js';
import {
  backlogProviderFor,
  classifyError,
  configureBacklogJsonErrors,
  emitFailure,
  emitSuccess,
  executeBacklogCommand,
  inventoryPlatforms,
  kinds,
  modes,
  runLifecycleAction,
  runWithJsonErrors,
  states,
  withProviderJsonOptions,
  type JsonMode,
} from './shared.js';

export interface BacklogAssociateOptions extends JsonMode {
  /** The canonical project to bind: `platform:projectKey` (a geelib project is its numeric id). */
  project: string;
  /** The directory to bind; defaults to the working directory. */
  directory?: string;
}

/**
 * Bind a repository directory to a provider project in the local index.
 *
 * An inventory run binds every project the credentials reach, which is far
 * too broad to resolve a directory by. This command writes the one precise
 * binding, and later commands run from that directory resolve the project
 * without flags.
 */
export async function runBacklogAssociate(
  options: BacklogAssociateOptions,
  storage?: { root?: string },
): Promise<void> {
  const kind = 'backlog.associate';
  const parsed = parseProjectArgument(options.project);
  if (!parsed) {
    throw new Error(`--project must be a canonical platform:projectKey identity (for example geelib:6856): ${options.project}`);
  }
  const directory = options.directory ?? process.cwd();
  recordTrackerActivity({
    platform: parsed.platform,
    project: parsed.projectId,
    ...(parsed.host ? { host: parsed.host } : {}),
    cwd: directory,
  }, storage?.root);
  emitSuccess(kind, {
    platform: parsed.platform,
    project: parsed.projectId,
    ...(parsed.host ? { host: parsed.host } : {}),
    directory,
  });
  if (!options.json) {
    detail(`Bound ${directory} to ${parsed.platform}:${parsed.projectId}. Commands in this directory now resolve this project without flags.`);
  }
}

export interface BacklogInventoryOptions extends JsonMode {
  platform?: string;
  state?: string;
  kind?: string;
  mode?: string;
  tag?: string;
  project?: string;
}

/** Collect and optionally filter work items across credential-accessible projects. */
export async function runBacklogInventory(
  catalogFactory: (platform: GlobalTrackerPlatform) => ProviderCatalog[],
  options: BacklogInventoryOptions = {},
  storage?: { root?: string },
): Promise<void> {
  const kind = 'backlog.inventory';
  await runWithJsonErrors(kind, options, async () => {
    const platform = options.platform ?? 'all';
    if (!inventoryPlatforms.includes(platform as GlobalTrackerPlatform)) {
      throw new Error(`invalid inventory platform: ${platform}`);
    }
    if (options.state && !states.includes(options.state as BacklogState)) {
      throw new Error(`invalid backlog state: ${options.state}`);
    }
    if (options.kind && !kinds.includes(options.kind as BacklogKind)) {
      throw new Error(`invalid backlog role: ${options.kind}`);
    }
    if (options.mode && !modes.includes(options.mode as BacklogExecutionMode)) {
      throw new Error(`invalid execution mode: ${options.mode}`);
    }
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
    // The local mirror is a cache, not the source of truth: a publish failure
    // is reported as a diagnostic but never discards the collected inventory.
    const result: GlobalWorkItemInventoryResult = publishDiagnostics.length
      ? {
        ...filtered,
        diagnostics: [...filtered.diagnostics, ...publishDiagnostics].sort(compareInventoryDiagnostics),
        complete: false,
      }
      : filtered;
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
 * `options.json` is true; otherwise prints human-readable rows. Errors
 * route through `emitFailure` in JSON mode so callers can rely on the
 * structured protocol regardless of exit reason.
 */
export async function runBacklogList(
  provider: BacklogManagementProvider,
  options: { state?: string; kind?: string; mode?: string; tag?: string; parent?: string; project?: string; json?: boolean } = {},
): Promise<void> {
  const kind = 'backlog.list';
  await runWithJsonErrors(kind, options, async () => {
    if (options.state && !states.includes(options.state as BacklogState)) {
      throw new Error(`invalid backlog state: ${options.state}`);
    }
    if (options.kind && !kinds.includes(options.kind as BacklogKind)) {
      throw new Error(`invalid backlog role: ${options.kind}`);
    }
    if (options.mode && !modes.includes(options.mode as BacklogExecutionMode)) {
      throw new Error(`invalid execution mode: ${options.mode}`);
    }
    const items = await listBacklogs(provider, {
      state: options.state as BacklogState | undefined,
      kind: options.kind as BacklogKind | undefined,
      executionMode: options.mode as BacklogExecutionMode | undefined,
      tag: options.tag,
      parentId: options.parent,
    });
    if (options.json) {
      emitSuccess<BacklogItem[]>(kind, items);
      return;
    }
    if (items.length === 0) {
      warning('No backlog items found');
      return;
    }
    for (const item of items) renderBacklogItem(item);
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

/** Explicitly adopt an open manual issue into ready AFK work. */
export async function runBacklogAdopt(
  provider: BacklogManagementProvider,
  id: string,
  options: JsonMode = {},
): Promise<void> {
  await runLifecycleAction('backlog.adopt', options, () => adoptBacklog(provider, id), `Backlog ${id} adopted`);
}

/** Register inventory, lookup, initialization, and adoption subcommands on `backlog`. */
export function registerInventoryCommands(backlog: Command, argv: readonly string[]): void {
  const adopt = backlog.command('adopt')
    .description('Explicitly adopt an open manual issue into ready AFK work')
    .requiredOption('--id <id>', 'Backlog ID')
    .requiredOption('--project <project>', 'Provider project/repository')
    .addOption(new Option('--platform <platform>', 'Provider platform').choices(['github', 'gitlab', 'geelib']).makeOptionMandatory())
    .option('--json', 'Emit structured JSON envelope to stdout')
    .action(async options => {
      await executeBacklogCommand('backlog.adopt', options, async () => {
        if (!options.id.trim()) throw new Error('backlog id must not be empty');
        if (!options.project.trim()) throw new Error('provider project must not be empty');
        await runBacklogAdopt(await backlogProviderFor(options.project, options.platform), options.id, options);
      });
    });

  const init = withProviderJsonOptions(
    backlog.command('init')
      .description('Initialize provider metadata for backlog state and mode'),
  )
    .action(async options => {
      await executeBacklogCommand('backlog.init', options, async () => {
        const provider = await backlogProviderFor(options.project, options.platform);
        if (options.json) {
          try {
            await initializeBacklog(provider);
            emitSuccess('backlog.init', { ok: true });
          } catch (error) {
            emitFailure('backlog.init', classifyError(error), (error as Error).message);
          }
          return;
        }
        await initializeBacklog(provider);
        success('Backlog provider initialized');
      });
    });

  const inventory = backlog.command('inventory')
    .description('Inventory issues across all credential-accessible projects')
    .option('--platform <platform>', 'Provider scope (github|gitlab|all)', 'all')
    .option('--state <state>', `Filter by state (${states.join('|')})`)
    .option('--kind <kind>', `Filter by role (${kinds.join('|')}); a PRD anchor has no state`)
    .option('--mode <mode>', `Filter by execution mode (${modes.join('|')})`)
    .option('--tag <tag>', 'Filter by business tag')
    .option('--project <project>', 'Filter by canonical provider project key')
    .option('--json', 'Emit structured JSON envelope to stdout')
    .action(async options => {
      await executeBacklogCommand('backlog.inventory', options, async () => {
        await runBacklogInventory(createGlobalWorkItemCatalogs, options, {});
      });
    });

  backlog.command('associate')
    .description('Bind a repository directory to a provider project in the local index')
    .requiredOption('--project <project>', 'Canonical project identity (platform:projectKey; a geelib project is its numeric id)')
    .option('--directory <directory>', 'Directory to bind (defaults to the working directory)')
    .option('--json', 'Emit structured JSON envelope to stdout')
    .action(async options => {
      await executeBacklogCommand('backlog.associate', options, async () => {
        await runBacklogAssociate(options, {});
      });
    });

  const list = withProviderJsonOptions(
    backlog.command('list')
      .description('List backlog items')
      .option('--state <state>', `Filter by state (${states.join('|')})`)
      .option('--kind <kind>', `Filter by role (${kinds.join('|')}); a PRD anchor has no state`)
      .option('--mode <mode>', `Filter by execution mode (${modes.join('|')})`)
      .option('--tag <tag>', 'Filter by business tag')
      .option('--parent <id>', 'Filter by parent backlog ID'),
  )
    .action(async options => {
      await executeBacklogCommand('backlog.list', options, async () => {
        await runBacklogList(await backlogProviderFor(options.project, options.platform), options);
      });
    });

  const show = withProviderJsonOptions(
    backlog.command('show')
      .description('Show one backlog item')
      .requiredOption('--id <id>', 'Backlog ID'),
  )
    .action(async options => {
      await executeBacklogCommand('backlog.show', options, async () => {
        await runBacklogShow(await backlogProviderFor(options.project, options.platform, options.id), options.id, options);
      });
    });

  configureBacklogJsonErrors(init, 'backlog.init', argv);
  configureBacklogJsonErrors(adopt, 'backlog.adopt', argv);
  configureBacklogJsonErrors(inventory, 'backlog.inventory', argv);
  configureBacklogJsonErrors(list, 'backlog.list', argv);
  configureBacklogJsonErrors(show, 'backlog.show', argv);
}
