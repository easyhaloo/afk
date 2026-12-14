import type { Command } from 'commander';
import { userInfo } from 'node:os';
import {
  addBacklogTag,
  applyBacklogRelationUpdate,
  removeBacklogTag,
  reviseBacklogRework,
  showBacklog,
  type BacklogManagementProvider,
} from '@afk/runtime/domain/backlog/commands';
import type {
  BacklogItem,
  BacklogRelationUpdate,
  QABacklogProvider,
  ReworkRecord,
} from '@afk/runtime/domain/backlog/index';
import { detail, success } from '../../output.js';
import { renderRelationDetails } from './render.js';
import {
  backlogProviderFor,
  configureBacklogJsonErrors,
  emitSuccess,
  executeBacklogCommand,
  providersFor,
  resolveBacklogTarget,
  runWithJsonErrors,
  withProviderJsonOptions,
  type JsonMode,
} from './shared.js';

async function runItemEdgeMutation(
  command: string,
  provider: BacklogManagementProvider,
  id: string,
  options: JsonMode,
  mutate: () => Promise<void>,
  successMessage: string,
  afterEmit?: (item: BacklogItem) => void,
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
    afterEmit?.(item);
  });
}

/** Add a business tag to a backlog item. */
export async function runBacklogTagAdd(
  provider: BacklogManagementProvider,
  id: string,
  tag: string,
  options: JsonMode = {},
): Promise<void> {
  await runItemEdgeMutation(
    'backlog.tag.add',
    provider,
    id,
    options,
    async () => {
      if (!tag) throw new Error('tag is required');
      await addBacklogTag(provider, id, tag);
    },
    `Tag added to backlog ${id}`,
  );
}

/** Remove a business tag from a backlog item. */
export async function runBacklogTagRemove(
  provider: BacklogManagementProvider,
  id: string,
  tag: string,
  options: JsonMode = {},
): Promise<void> {
  await runItemEdgeMutation(
    'backlog.tag.remove',
    provider,
    id,
    options,
    async () => {
      if (!tag) throw new Error('tag is required');
      await removeBacklogTag(provider, id, tag);
    },
    `Tag removed from backlog ${id}`,
  );
}

/** The relationship edges an add asks for. */
export interface BacklogRelationAddOptions extends JsonMode {
  parent?: string;
  base?: string;
  dependsOn?: string[];
}

/** The relationship edges a remove asks for. */
export interface BacklogRelationRemoveOptions extends JsonMode {
  parent?: boolean;
  base?: boolean;
  dependsOn?: string[];
}

/** Add or replace relationship edges on a backlog item. */
export async function runBacklogRelationAdd(
  provider: BacklogManagementProvider,
  id: string,
  options: BacklogRelationAddOptions,
): Promise<void> {
  await runItemEdgeMutation(
    'backlog.relation.add',
    provider,
    id,
    options,
    async () => {
      const update: BacklogRelationUpdate = {};
      if (options.parent !== undefined) update.parent = options.parent;
      if (options.base !== undefined) update.base = options.base;
      if (options.dependsOn?.length) update.addDependsOn = options.dependsOn;
      if (Object.keys(update).length === 0) {
        throw new Error('nothing to add: pass --parent, --base or --depends-on');
      }
      await applyBacklogRelationUpdate(provider, id, update);
    },
    `Relationship added to backlog ${id}`,
    renderRelationDetails,
  );
}

/** Remove relationship edges from a backlog item. */
export async function runBacklogRelationRemove(
  provider: BacklogManagementProvider,
  id: string,
  options: BacklogRelationRemoveOptions,
): Promise<void> {
  await runItemEdgeMutation(
    'backlog.relation.remove',
    provider,
    id,
    options,
    async () => {
      const update: BacklogRelationUpdate = {};
      if (options.parent) update.clearParent = true;
      if (options.base) update.clearBase = true;
      if (options.dependsOn?.length) update.removeDependsOn = options.dependsOn;
      if (Object.keys(update).length === 0) {
        throw new Error('nothing to remove: pass --parent, --base or --depends-on');
      }
      await applyBacklogRelationUpdate(provider, id, update);
    },
    `Relationship removed from backlog ${id}`,
    renderRelationDetails,
  );
}

/**
 * Correct an open rework record to the current fact.
 *
 * The record keeps its identity and its evidence; the statement about the
 * current situation is replaced, and the correction is kept in the record's
 * own trail together with who wrote it.
 */
export async function runBacklogReworkRevise(
  provider: QABacklogProvider,
  id: string,
  recordId: string,
  summary: string,
  reason: string | undefined,
  actor: string,
  options: JsonMode = {},
): Promise<void> {
  await runWithJsonErrors('backlog.rework.revise', options, async () => {
    const record = await reviseBacklogRework(provider, id, recordId, { summary, reason, actor });
    if (options.json) {
      emitSuccess<ReworkRecord>('backlog.rework.revise', record);
      return;
    }
    success(`Backlog ${id} rework ${record.id} revised`);
    detail(`summary: ${record.summary}`);
  });
}

/**
 * Who is correcting a rework record.
 *
 * A correction that does not say who made it is a silent overwrite, so the
 * trail names the local account and the provider host the correction was
 * written against.
 */
function revisionActor(host?: string): string {
  const account = process.env.USER || process.env.USERNAME || safeUserName();
  return host ? `${account}@${host}` : account;
}

function safeUserName(): string {
  try {
    return userInfo().username;
  } catch {
    return 'unknown';
  }
}

/** Register tag, relation, and rework subcommands on `backlog`. */
export function registerRelationCommands(backlog: Command, argv: readonly string[]): void {
  const tag = backlog.command('tag').description('Manage business tags on a backlog item');
  const tagAdd = withProviderJsonOptions(
    tag.command('add')
      .description('Add a business tag')
      .requiredOption('--id <id>', 'Backlog ID')
      .requiredOption('--tag <tag>', 'Tag name'),
  ).action(async options => {
    await executeBacklogCommand('backlog.tag.add', options, async () => {
      await runBacklogTagAdd(await backlogProviderFor(options.project, options.platform, options.id), options.id, options.tag, options);
    });
  });

  const tagRemove = withProviderJsonOptions(
    tag.command('remove')
      .description('Remove a business tag')
      .requiredOption('--id <id>', 'Backlog ID')
      .requiredOption('--tag <tag>', 'Tag name'),
  ).action(async options => {
    await executeBacklogCommand('backlog.tag.remove', options, async () => {
      await runBacklogTagRemove(await backlogProviderFor(options.project, options.platform, options.id), options.id, options.tag, options);
    });
  });

  const relation = backlog.command('relation').description('Manage relationship edges on a backlog item');
  const relationAdd = withProviderJsonOptions(
    relation.command('add')
      .description('Add or replace a relationship edge on a backlog item')
      .requiredOption('--id <id>', 'Backlog ID')
      .option('--parent <id>', 'Organizational parent backlog ID or platform:project#id')
      .option('--base <id>', 'Execution base backlog ID or platform:project#id')
      .option('-d, --depends-on <id>', 'Backlog ID or platform:project#id that must complete first', (value: string, previous: string[]) => [...previous, value], []),
  ).action(async options => {
    await executeBacklogCommand('backlog.relation.add', options, async () => {
      await runBacklogRelationAdd(await backlogProviderFor(options.project, options.platform, options.id), options.id, options);
    });
  });

  const relationRemove = withProviderJsonOptions(
    relation.command('remove')
      .description('Remove a relationship edge from a backlog item')
      .requiredOption('--id <id>', 'Backlog ID')
      .option('--parent', 'Drop the organizational parent edge')
      .option('--base', 'Drop the execution base edge')
      .option('-d, --depends-on <id>', 'Backlog ID or platform:project#id to stop waiting for', (value: string, previous: string[]) => [...previous, value], []),
  ).action(async options => {
    await executeBacklogCommand('backlog.relation.remove', options, async () => {
      await runBacklogRelationRemove(await backlogProviderFor(options.project, options.platform, options.id), options.id, options);
    });
  });

  const rework = backlog.command('rework').description('Manage the rework records of a backlog item');
  const reworkRevise = withProviderJsonOptions(
    rework.command('revise')
      .description('Correct an open rework record to the current fact')
      .requiredOption('--id <id>', 'Backlog ID')
      .requiredOption('--record <id>', 'Rework record handle (for example r2)')
      .requiredOption('--summary <text>', 'The fact statement that replaces the record summary')
      .option('--reason <text>', 'Why the statement is being corrected'),
  ).action(async options => {
    await executeBacklogCommand('backlog.rework.revise', options, async () => {
      const target = await resolveBacklogTarget(options.project, options.platform, options.id);
      const providers = await providersFor(target);
      await runBacklogReworkRevise(
        providers.backlog,
        options.id,
        options.record,
        options.summary,
        options.reason,
        revisionActor(target.host),
        options,
      );
    });
  });

  configureBacklogJsonErrors(tagAdd, 'backlog.tag.add', argv);
  configureBacklogJsonErrors(tagRemove, 'backlog.tag.remove', argv);
  configureBacklogJsonErrors(relationAdd, 'backlog.relation.add', argv);
  configureBacklogJsonErrors(relationRemove, 'backlog.relation.remove', argv);
  configureBacklogJsonErrors(reworkRevise, 'backlog.rework.revise', argv);
}
