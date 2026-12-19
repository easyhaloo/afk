import type { Command } from 'commander';
import { createBacklog, type BacklogManagementProvider } from '@afk/runtime/domain/backlog/commands';
import {
  applyExecutionBaseBranch,
  type BacklogCreateInput,
  type BacklogExecutionMode,
  type BacklogItem,
  type BacklogKind,
} from '@afk/runtime/domain/backlog/index';
import { renderCreatedBacklog } from './render.js';
import {
  backlogProviderFor,
  configureBacklogJsonErrors,
  emitSuccess,
  executeBacklogCommand,
  kinds,
  modes,
  readDescription,
  runWithJsonErrors,
  withProviderJsonOptions,
  type JsonMode,
  type BacklogPluginRuntime,
} from './shared.js';

export interface BacklogCreateOptions extends JsonMode {
  title: string;
  descriptionFile?: string;
  description?: string;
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
}

/** Create one provider-backed backlog item. */
export async function runBacklogCreate(
  provider: BacklogManagementProvider,
  options: BacklogCreateOptions,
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
    if (!description.trim()) {
      throw new Error('empty backlog description. Provide --description-file or pipe Markdown through stdin.');
    }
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

/** Register the `create` subcommand on `backlog`. */
export function registerCreateCommand(backlog: Command, argv: readonly string[], pluginRuntime?: BacklogPluginRuntime): void {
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
        await runBacklogCreate(await backlogProviderFor(options.project, options.platform, undefined, pluginRuntime), { title, ...options });
      });
    });

  configureBacklogJsonErrors(create, 'backlog.create', argv);
}
