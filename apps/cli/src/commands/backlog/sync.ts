import { Option, type Command } from 'commander';
import { readFile } from 'node:fs/promises';
import { planBacklogManifest } from '@afk/application';
import {
  applyBacklogManifest,
  parseBacklogManifest,
  type BacklogManifestProviderFactory,
} from '@afk/runtime/application/work-item/apply-manifest';
import {
  adoptBacklog,
  confirmBacklogMerge,
  initializeBacklog,
  reconcileMergedBacklog,
  resolveExpectedTargetBranch,
  type BacklogChangeProvider,
  type BacklogManagementProvider,
  type BacklogMergeReconciliation,
} from '@afk/runtime/domain/backlog/commands';
import type { QABacklogProvider } from '@afk/runtime/domain/backlog/index';
import { parseCanonicalProject, parseWorkItemId } from '@afk/runtime/domain/work-item/identity';
import { getWorkflowConfig } from '@afk/runtime/infrastructure/config/manager';
import {
  createGitLabTracker,
  createManagementProviders,
} from '@afk/runtime/infrastructure/provider/tracker-provider-factory';
import { recordTrackerActivity } from '@afk/runtime/infrastructure/tracker/store';
import { detail, success, warning } from '../../output.js';
import { renderManifestDryRun, renderManifestRecords } from './render.js';
import {
  backlogProviderFor,
  configureBacklogJsonErrors,
  emitSuccess,
  executeBacklogCommand,
  providersFor,
  resolveBacklogTarget,
  runLifecycleAction,
  runWithJsonErrors,
  withProviderJsonOptions,
  type BacklogPluginRuntime,
  type JsonMode,
} from './shared.js';

/** Options for `backlog sync associate`. */
export interface BacklogSyncAssociateOptions extends JsonMode {
  /** The canonical project to bind: `platform:projectKey` (a geelib project is its numeric id). */
  project: string;
  /** The directory to bind; defaults to the working directory. */
  directory?: string;
}

/** Dependencies of `backlog sync manifest`. */
export interface BacklogSyncManifestDependencies {
  /** The manifest source. */
  read: (path: string) => Promise<string>;
  /** The provider of one canonical project key. */
  create: BacklogManifestProviderFactory;
}

/** Options for `backlog sync manifest`. */
export interface BacklogSyncManifestOptions extends JsonMode {
  /** The manifest file. */
  manifest?: string;
  /** The project an item without its own project belongs to. */
  project?: string;
  /** Override provider detection. */
  platform?: string;
  /** The prefix the per-item retry keys are derived from. */
  idempotencyKey?: string;
  /** Select an exact configured provider connector. */
  connector?: string;
  /** Plan and report without writing anything. */
  dryRun?: boolean;
}

/** Options for `backlog sync merge`. */
export interface BacklogSyncMergeOptions extends JsonMode {
  targetBranch?: string;
}

/** Options for `backlog sync reconcile`. */
export interface BacklogSyncReconcileOptions extends JsonMode {
  targetBranch?: string;
  readLinkedChange?: Parameters<typeof reconcileMergedBacklog>[4];
}

/** Initialize provider metadata for backlog state and execution mode. */
export async function runBacklogSyncInit(
  provider: BacklogManagementProvider,
  options: JsonMode = {},
): Promise<void> {
  const kind = 'backlog.sync.init';
  await runWithJsonErrors(kind, options, async () => {
    await initializeBacklog(provider);
    if (options.json) {
      emitSuccess(kind, { ok: true });
      return;
    }
    success('Backlog provider initialized');
  });
}

/** Explicitly adopt an open manual issue into ready AFK work. */
export async function runBacklogSyncAdopt(
  provider: BacklogManagementProvider,
  id: string,
  options: JsonMode = {},
): Promise<void> {
  await runLifecycleAction('backlog.sync.adopt', options, () => adoptBacklog(provider, id), `Backlog ${id} adopted`);
}

/**
 * Bind a repository directory to a provider project in the local index.
 *
 * An inventory run binds every project the credentials reach, which is far
 * too broad to resolve a directory by. This command writes the one precise
 * binding, and later commands run from that directory resolve the project
 * without flags.
 */
export async function runBacklogSyncAssociate(
  options: BacklogSyncAssociateOptions,
  storage?: { root?: string },
): Promise<void> {
  const kind = 'backlog.sync.associate';
  await runWithJsonErrors(kind, options, async () => {
    const parsed = parseProjectArgumentOrThrow(options.project);
    const directory = options.directory ?? process.cwd();
    recordTrackerActivity({
      platform: parsed.platform,
      project: parsed.projectId,
      ...(parsed.host ? { host: parsed.host } : {}),
      cwd: directory,
    }, storage?.root);
    const payload = {
      platform: parsed.platform,
      project: parsed.projectId,
      ...(parsed.host ? { host: parsed.host } : {}),
      directory,
    };
    if (options.json) {
      emitSuccess(kind, payload);
      return;
    }
    success(`Bound ${directory} to ${parsed.platform}:${parsed.projectId}`);
    detail('Commands in this directory now resolve this project without flags.');
  });
}

function parseProjectArgumentOrThrow(project: string): ReturnType<typeof parseCanonicalProject> {
  try {
    return parseCanonicalProject(project);
  } catch {
    throw new Error(`--project must be a canonical platform:projectKey identity (for example geelib:6856): ${project}`);
  }
}

/**
 * Apply a backlog manifest under `afk backlog sync manifest`.
 *
 * The manifest names what has to exist and, per item, which project it
 * belongs to. Every record is written in the project it names, and the
 * relationships between the records are written with them.
 */
export async function runBacklogSyncManifest(
  dependencies: BacklogSyncManifestDependencies,
  options: BacklogSyncManifestOptions = {},
): Promise<void> {
  const kind = 'backlog.sync.manifest';
  await runWithJsonErrors(kind, options, async () => {
    if (!options.manifest) throw new Error('a manifest file is required');
    const manifest = parseBacklogManifest(await dependencies.read(options.manifest));
    const plan = planBacklogManifest(manifest, {
      ...(options.project === undefined ? {} : { defaultProject: options.project }),
      ...(options.idempotencyKey === undefined ? {} : { idempotencyKeyPrefix: options.idempotencyKey }),
    });
    if (options.dryRun) {
      const records = plan.entries.map(entry => ({
        item: entry.item,
        project: entry.project,
        planned: true,
      }));
      if (options.json) {
        emitSuccess(kind, { records, dryRun: true });
        return;
      }
      renderManifestDryRun(records);
      return;
    }
    const result = await applyBacklogManifest(plan, dependencies.create);
    if (options.json) {
      emitSuccess(kind, result);
      return;
    }
    renderManifestRecords(result.records);
  });
}

function manifestProviderFactory(pluginRuntime?: BacklogPluginRuntime, connector?: string): BacklogManifestProviderFactory {
  const providers = new Map<string, Promise<BacklogManagementProvider>>();
  return (project: string) => {
    const existing = providers.get(project);
    if (existing) return existing;
    const created = (async () => {
      const { platform, projectId, host } = parseCanonicalProject(project);
      const bundle = await createManagementProviders(projectId, process.cwd(), platform, host, pluginRuntime, connector);
      return bundle.backlog;
    })();
    providers.set(project, created);
    return created;
  };
}

/** Merge an approved backlog change and mark the item done. */
export async function runBacklogSyncMerge(
  provider: QABacklogProvider,
  changes: BacklogChangeProvider,
  id: string,
  fallbackTargetBranch: string,
  options: BacklogSyncMergeOptions = {},
): Promise<void> {
  await runLifecycleAction(
    'backlog.sync.merge',
    options,
    async () => {
      // The branch the change has to have targeted: the one the body declares,
      // which is the branch the execution manifest was derived from — unless
      // the operator names one.
      const item = await provider.get(id);
      const expectedTargetBranch = options.targetBranch
        ?? await resolveExpectedTargetBranch(provider, item, fallbackTargetBranch);
      return confirmBacklogMerge(provider, changes, id, expectedTargetBranch);
    },
    `Backlog ${id} merged and completed`,
  );
}

/** Complete a backlog item whose change is already merged on the provider. */
export async function runBacklogSyncReconcile(
  provider: QABacklogProvider,
  changes: BacklogChangeProvider,
  id: string,
  fallbackTargetBranch: string,
  options: BacklogSyncReconcileOptions = {},
): Promise<void> {
  await runWithJsonErrors('backlog.sync.reconcile', options, async () => {
    // The branch the change has to have targeted: the one the body declares,
    // which is the branch the execution manifest was derived from — unless
    // the operator names one.
    const expectedTargetBranch = options.targetBranch
      ?? await resolveExpectedTargetBranch(provider, await provider.get(id), fallbackTargetBranch);
    const outcome = await reconcileMergedBacklog(provider, changes, id, expectedTargetBranch, options.readLinkedChange);
    if (options.json) {
      emitSuccess<BacklogMergeReconciliation>('backlog.sync.reconcile', outcome);
      return;
    }
    if (outcome.reconciled) success(`Backlog ${id} completed: ${outcome.reason}`);
    else warning(`Backlog ${id} unchanged: ${outcome.reason}`);
  });
}

/** Register the `sync` command group (`init`, `adopt`, `associate`, `manifest`, `merge`, `reconcile`) on `backlog`. */
export function registerSyncCommands(backlog: Command, argv: readonly string[], pluginRuntime?: BacklogPluginRuntime): void {
  const sync = backlog
    .command('sync')
    .description('Synchronize provider metadata, local project bindings, manifests, and merge state');

  const syncInit = withProviderJsonOptions(
    sync.command('init')
      .description('Initialize provider metadata for backlog state and mode'),
  )
    .action(async options => {
      await executeBacklogCommand('backlog.sync.init', options, async () => {
        const provider = await backlogProviderFor(options.project, options.platform);
        await runBacklogSyncInit(provider, options);
      });
    });

  const syncAdopt = sync.command('adopt')
    .description('Explicitly adopt an open manual issue into ready AFK work')
    .requiredOption('--id <id>', 'Backlog ID')
    .requiredOption('--project <project>', 'Provider project/repository')
    .addOption(new Option('--platform <platform>', 'Provider platform').choices(['github', 'gitlab', 'geelib']).makeOptionMandatory())
    .option('--json', 'Emit structured JSON envelope to stdout')
    .action(async options => {
      await executeBacklogCommand('backlog.sync.adopt', options, async () => {
        if (!options.id.trim()) throw new Error('backlog id must not be empty');
        if (!options.project.trim()) throw new Error('provider project must not be empty');
        await runBacklogSyncAdopt(await backlogProviderFor(options.project, options.platform), options.id, options);
      });
    });

  const syncAssociate = sync.command('associate')
    .description('Bind a repository directory to a provider project in the local index')
    .requiredOption('--project <project>', 'Canonical project identity (platform:projectKey; a geelib project is its numeric id)')
    .option('--directory <directory>', 'Directory to bind (defaults to the working directory)')
    .option('--json', 'Emit structured JSON envelope to stdout')
    .action(async options => {
      await executeBacklogCommand('backlog.sync.associate', options, async () => {
        await runBacklogSyncAssociate(options, {});
      });
    });

  const syncManifest = sync.command('manifest')
    .description('Create the backlog records a provider-neutral manifest names')
    .argument('<manifest>', 'Manifest file (YAML)')
    .option('--project <project>', 'Default target project (platform:projectKey)')
    .option('--platform <platform>', 'Override provider detection (github|gitlab|geelib)')
    .option('--idempotency-key <key>', 'Prefix for the per-item retry keys')
    .option('--connector <id>', 'Use an exact configured provider connector')
    .option('--dry-run', 'Report the plan without writing anything')
    .option('--json', 'Emit structured JSON envelope to stdout')
    .action(async (manifest: string, options) => {
      await executeBacklogCommand('backlog.sync.manifest', options, async () => {
        await runBacklogSyncManifest({
          read: async path => readFile(path, 'utf8'),
          create: manifestProviderFactory(pluginRuntime, options.connector),
        }, { ...options, manifest });
      });
    });

  const syncMerge = sync.command('merge')
    .description('Merge an approved backlog change and mark it done')
    .requiredOption('--id <id>', 'Backlog ID')
    .option('--project <project>', 'Provider project/repository')
    .option('--platform <platform>', 'Override provider detection (github|gitlab|geelib)')
    .option('--target-branch <ref>', 'The branch the change has to have targeted (defaults to the branch the item declares)')
    .option('--json', 'Emit structured JSON envelope to stdout')
    .action(async options => {
      await executeBacklogCommand('backlog.sync.merge', options, async () => {
        const providers = await providersFor(await resolveBacklogTarget(options.project, options.platform, options.id), pluginRuntime);
        await runBacklogSyncMerge(providers.backlog, providers.changes, options.id, getWorkflowConfig().targetBranch, options);
      });
    });

  const syncReconcile = sync.command('reconcile')
    .description('Complete a backlog whose change is already merged on the provider')
    .requiredOption('--id <id>', 'Backlog ID')
    .option('--project <project>', 'Provider project/repository')
    .option('--platform <platform>', 'Override provider detection (github|gitlab|geelib)')
    .option('--target-branch <ref>', 'The branch the change has to have targeted (defaults to the branch the item declares)')
    .option('--gitlab-mr <url>', 'Verify an explicit GitLab MR linked to the issue (requires --target-branch)')
    .option('--json', 'Emit structured JSON envelope to stdout')
    .action(async options => {
      await executeBacklogCommand('backlog.sync.reconcile', options, async () => {
        const target = await resolveBacklogTarget(options.project, options.platform, options.id);
        const providers = await providersFor(target, pluginRuntime);
        const changeUrl: string | undefined = options.gitlabMr;
        let readLinkedChange: Parameters<typeof reconcileMergedBacklog>[4];
        if (changeUrl !== undefined) {
          if (target.platform !== 'gitlab' || !options.targetBranch?.trim()) {
            throw new Error('invalid option combination: --gitlab-mr must be used with a GitLab backlog and --target-branch');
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
        await runBacklogSyncReconcile(
          providers.backlog,
          providers.changes,
          options.id,
          getWorkflowConfig().targetBranch,
          { ...options, readLinkedChange },
        );
      });
    });

  configureBacklogJsonErrors(syncInit, 'backlog.sync.init', argv);
  configureBacklogJsonErrors(syncAdopt, 'backlog.sync.adopt', argv);
  configureBacklogJsonErrors(syncAssociate, 'backlog.sync.associate', argv);
  configureBacklogJsonErrors(syncManifest, 'backlog.sync.manifest', argv);
  configureBacklogJsonErrors(syncMerge, 'backlog.sync.merge', argv);
  configureBacklogJsonErrors(syncReconcile, 'backlog.sync.reconcile', argv);
}
