import type { Command } from 'commander';
import { readFile } from 'node:fs/promises';
import { planBacklogManifest } from '@afk/application';
import {
  applyBacklogManifest,
  parseBacklogManifest,
  type BacklogManifestProviderFactory,
} from '@afk/runtime/application/work-item/apply-manifest';
import { createManagementProviders } from '@afk/runtime/infrastructure/provider/tracker-provider-factory';
import { parseCanonicalProject } from '@afk/runtime/domain/work-item/identity';
import {
  createBacklog,
  reviseBacklogDescription,
  showBacklog,
  type BacklogManagementProvider,
} from '@afk/runtime/domain/backlog/commands';
import {
  applyExecutionBaseBranch,
  type BacklogCreateInput,
  type BacklogExecutionMode,
  type BacklogItem,
  type BacklogKind,
} from '@afk/runtime/domain/backlog/index';
import { expectedManagedSections, planDescriptionRevision } from '@afk/runtime/domain/backlog/revision';
import { logger } from '@afk/runtime/infrastructure/io/index';
import { detail, success } from '../../output.js';
import {
  describeSections,
  renderCreatedBacklog,
  renderManifestDryRun,
  renderManifestRecords,
  reportManagedBody,
} from './render.js';
import {
  backlogProviderFor,
  classifyError,
  configureBacklogJsonErrors,
  emitFailure,
  emitSuccess,
  executeBacklogCommand,
  handleCommandError,
  kinds,
  modes,
  readDescription,
  readRevisionBody,
  runWithJsonErrors,
  withProviderJsonOptions,
  type JsonMode,
} from './shared.js';

/**
 * The dependencies of the manifest command.
 *
 * The manifest is read from a source and the records are written through a
 * provider, and both are injected so the command can be exercised without a
 * provider at all.
 */
export interface BacklogApplyManifestDependencies {
  /** The manifest source. */
  read: (path: string) => Promise<string>;
  /** The provider of one canonical project key. */
  create: BacklogManifestProviderFactory;
}

export interface BacklogApplyManifestOptions extends JsonMode {
  /** The manifest file. */
  manifest?: string;
  /** The project an item without its own project belongs to. */
  project?: string;
  /** Override provider detection. */
  platform?: string;
  /** The prefix the per-item retry keys are derived from. */
  idempotencyKey?: string;
  /** Plan and report without writing anything. */
  dryRun?: boolean;
}

/**
 * Apply a backlog manifest.
 *
 * The manifest names what has to exist and, per item, which project it
 * belongs to. Every record is written in the project it names, and the
 * relationships between the records are written with them.
 */
export async function runBacklogApplyManifest(
  dependencies: BacklogApplyManifestDependencies,
  options: BacklogApplyManifestOptions = {},
): Promise<void> {
  const kind = 'backlog.apply-manifest';
  try {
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
  } catch (error) {
    if (options.json) {
      emitFailure(kind, classifyError(error), (error as Error).message);
      return;
    }
    handleCommandError(error);
  }
}

/**
 * The provider of every project a manifest names.
 *
 * The canonical key says which repository a record belongs to, including
 * the instance it lives on, so the provider is created for that repository
 * and not for the one the command happens to run in.
 */
function manifestProviderFactory(): BacklogManifestProviderFactory {
  const providers = new Map<string, Promise<BacklogManagementProvider>>();
  return (project: string) => {
    const existing = providers.get(project);
    if (existing) return existing;
    const created = (async () => {
      const { platform, projectId, host } = parseCanonicalProject(project);
      const bundle = await createManagementProviders(projectId, process.cwd(), platform, host);
      return bundle.backlog;
    })();
    providers.set(project, created);
    return created;
  };
}

/** Create one provider-backed backlog item. */
export async function runBacklogCreate(
  provider: BacklogManagementProvider,
  options: {
    title: string;
    descriptionFile?: string;
    parent?: string;
    baseBacklog?: string;
    baseBranch?: string;
    dependsOn?: string[];
    mode?: string;
    kind?: string;
    dryRun?: boolean;
    idempotencyKey?: string;
    tag?: string[];
    project?: string;
    json?: boolean;
  } & { description?: string },
): Promise<void> {
  const kind = 'backlog.create';
  await runWithJsonErrors(kind, options, async () => {
    if (!options.title) throw new Error('backlog title is required');
    if (options.mode && !modes.includes(options.mode as BacklogExecutionMode)) {
      throw new Error(`invalid execution mode: ${options.mode}`);
    }
    if (options.kind !== undefined && !kinds.includes(options.kind as BacklogKind)) {
      throw new Error(`invalid backlog role: ${options.kind}`);
    }
    let description = options.description ?? await readDescription(options.descriptionFile);
    if (!description.trim()) throw new Error('empty backlog description. Provide --description-file or pipe Markdown through stdin.');
    if (options.baseBranch) description = applyExecutionBaseBranch(description, options.baseBranch);
    const input: BacklogCreateInput = {
      title: options.title,
      description,
      kind: options.kind as BacklogCreateInput['kind'],
      idempotencyKey: options.idempotencyKey,
      parentId: options.parent,
      baseBacklogId: options.baseBacklog,
      dependsOn: options.dependsOn,
      executionMode: options.mode as BacklogExecutionMode | undefined,
      tags: options.tag,
    };
    if (options.dryRun) {
      const { links, idempotencyMarker, ...plan } = await provider.planCreate(input);
      if (options.json) emitSuccess(kind, { dryRun: true, ...plan });
      else process.stdout.write(`${JSON.stringify({ dryRun: true, ...plan }, null, 2)}\n`);
      return;
    }
    const item = await createBacklog(provider, input);
    if (options.json) {
      emitSuccess<BacklogItem>(kind, item);
      return;
    }
    if (!item.webUrl) throw new Error(`provider did not return a URL for created backlog ${item.id}`);
    renderCreatedBacklog(item);
  });
}

/** The options one body revision carries. */
export interface BacklogReviseOptions extends JsonMode {
  /** Why the body is being revised. */
  reason?: string;
  /** Report the revision without writing anything. */
  dryRun?: boolean;
}

/**
 * Replace the body of a backlog item.
 *
 * The body of an item is where its contract is written down — the acceptance
 * criteria above all. A contract that changed but was not written into the
 * body is a contract the reviewer never heard of, so a revision writes the
 * new body over the old one.
 *
 * Only the body is written. The state, the tags, the relationships and the
 * role of the item stay exactly where they are: a revision of a contract is
 * not a change of the work's position in the backlog.
 */
export async function runBacklogRevise(
  provider: BacklogManagementProvider,
  id: string,
  description: string,
  options: BacklogReviseOptions = {},
): Promise<void> {
  const kind = 'backlog.revise';
  await runWithJsonErrors(kind, options, async () => {
    if (!id) throw new Error('backlog id is required');
    if (!description.trim()) {
      throw new Error('empty backlog description. Provide --description-file or --description-stdin.');
    }
    if (options.reason !== undefined && !options.reason.trim()) {
      throw new Error('reason must not be empty');
    }
    const current = await showBacklog(provider, id);
    const plan = planDescriptionRevision(current.description ?? '', description, expectedManagedSections(current));
    reportManagedBody(plan);
    if (options.dryRun) {
      // A dry run reports the body that would be written and the diff that
      // would come of it, and writes nothing at all.
      if (options.json) {
        emitSuccess(kind, { dryRun: true, plan, description });
        return;
      }
      success(`Dry run: backlog ${id} body would be revised`);
      detail(`sections: ${describeSections(plan)}`);
      process.stdout.write(`\n${description}\n`);
      return;
    }
    const result = await reviseBacklogDescription(provider, id, description);
    logger.info({ backlogId: id, ...(options.reason ? { reason: options.reason } : {}) }, 'backlog body revised');
    if (options.json) {
      emitSuccess(kind, {
        plan: result.plan,
        ...(options.reason ? { reason: options.reason } : {}),
        item: result.item,
      });
      return;
    }
    success(`Backlog ${id} body revised`);
    detail(`sections: ${describeSections(result.plan)}`);
    if (options.reason) detail(`reason: ${options.reason}`);
  });
}

/** Register creation, revision, and manifest subcommands on `backlog`. */
export function registerCrudCommands(backlog: Command, argv: readonly string[]): void {
  backlog
    .command('apply-manifest')
    .description('Create the backlog records a provider-neutral manifest names')
    .argument('<manifest>', 'Manifest file (YAML)')
    .option('--project <project>', 'Default target project (platform:projectKey)')
    .option('--platform <platform>', 'Override provider detection (github|gitlab|geelib)')
    .option('--idempotency-key <key>', 'Prefix for the per-item retry keys')
    .option('--dry-run', 'Report the plan without writing anything')
    .option('--json', 'Emit structured JSON envelope to stdout')
    .action(async (manifest: string, options) => {
      await executeBacklogCommand('backlog.apply-manifest', options, async () => {
        await runBacklogApplyManifest({
          read: async path => readFile(path, 'utf8'),
          create: manifestProviderFactory(),
        }, { ...options, manifest });
      });
    });

  const create = withProviderJsonOptions(
    backlog
      .command('create')
      .description('Create one provider-backed backlog item')
      .argument('<title>', 'Backlog title')
      .option('--description-file <path>', 'Markdown description file (defaults to stdin)')
      .option('--parent <id>', 'Organizational parent backlog ID or platform:project#id (does not select a git base branch)')
      .option('--base-backlog <id>', 'Backlog ID or platform:project#id whose unmerged branch is the explicit execution base')
      .option('--base-branch <branch>', 'Ref the work starts from, recorded in the body (Base Version)')
      .option('-d, --depends-on <id>', 'Backlog ID or platform:project#id that must complete first', (value: string, previous: string[]) => [...previous, value], [])
      .option('--mode <mode>', `Execution mode (${modes.join('|')}); defaults to afk, or hitl for a PRD anchor`)
      .option('--kind <kind>', `Organizational role (${kinds.join('|')}); a PRD anchor is never executed`)
      .option('--dry-run', 'Validate and print the planned issue and labels without writing')
      .option('--idempotency-key <key>', 'Return the existing issue when this project already contains the key')
      .option('--tag <tag>', 'Business tag', (value: string, previous: string[]) => [...previous, value], []),
  )
    .action(async (title: string, options) => {
      await executeBacklogCommand('backlog.create', options, async () => {
        await runBacklogCreate(await backlogProviderFor(options.project, options.platform), { title, ...options });
      });
    });

  const revise = backlog.command('revise')
    .description('Replace the body of a backlog item (its contract and acceptance criteria)')
    .requiredOption('--id <id>', 'Backlog ID')
    .requiredOption('--project <project>', 'Provider project/repository')
    .option('--platform <platform>', 'Override provider detection (github|gitlab|geelib)')
    .option('--description-file <path>', 'Markdown body file to write')
    .option('--description-stdin', 'Read the body from stdin')
    .option('--reason <text>', 'Why the body is being revised')
    .option('--dry-run', 'Report the revision without writing anything')
    .option('--json', 'Emit structured JSON envelope to stdout')
    .action(async options => {
      await executeBacklogCommand('backlog.revise', options, async () => {
        const description = await readRevisionBody(options);
        await runBacklogRevise(
          await backlogProviderFor(options.project, options.platform, options.id),
          options.id,
          description,
          options,
        );
      });
    });

  configureBacklogJsonErrors(create, 'backlog.create', argv);
  configureBacklogJsonErrors(revise, 'backlog.revise', argv);
}
