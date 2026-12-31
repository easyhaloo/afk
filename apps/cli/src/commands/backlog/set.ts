import type { Command } from 'commander';
import {
  addBacklogTag,
  applyBacklogExecutionBase,
  applyBacklogMode,
  applyBacklogPrdBaseline,
  applyBacklogRelationUpdate,
  applyBacklogRole,
  removeBacklogTag,
  reviseBacklogDescription,
  reviseBacklogRework,
  showBacklog,
  type BacklogManagementProvider,
} from '@afk/runtime/domain/backlog/commands';
import {
  applyExecutionBaseBranch,
  assertFactStatement,
  validateBusinessTag,
  type BacklogExecutionMode,
  type BacklogItem,
  type BacklogKind,
  type BacklogRelationUpdate,
  type QABacklogProvider,
  type ReworkRecord,
} from '@afk/runtime/domain/backlog/index';
import { applyPrdBaselineBranch } from '@afk/runtime/domain/backlog/prd-baseline';
import { expectedManagedSections, planDescriptionRevision, type DescriptionRevisionPlan } from '@afk/runtime/domain/backlog/revision';
import { logger } from '@afk/runtime/infrastructure/io/index';
import { renderBacklogSetResult, reportManagedBody } from './render.js';
import {
  configureBacklogJsonErrors,
  emitSuccess,
  executeBacklogCommand,
  kinds,
  modes,
  providersFor,
  readRevisionBody,
  resolveBacklogTarget,
  type BacklogPluginRuntime,
  revisionActor,
  runWithJsonErrors,
  stripExecutionBaseSection,
  type JsonMode,
} from './shared.js';

/** Supported relationship types for `backlog set --add-relation` and `--remove-relation`. */
export type BacklogSetRelationType = 'parent' | 'base' | 'depends-on';

/** Provider surface accepted by `runBacklogSet`. */
export type BacklogSetProvider = BacklogManagementProvider
  & Partial<Pick<QABacklogProvider, 'getActiveRework' | 'reviseRework'>>
  & {
    clearRole?(id: string): Promise<void>;
    clearExecutionBase?(id: string): Promise<void>;
  };

/** Options accepted by `runBacklogSet`. */
export interface BacklogSetOptions extends JsonMode {
  role?: string;
  clearRole?: boolean;
  mode?: string;
  base?: string;
  clearBase?: boolean;
  baseline?: string;
  addTag?: string[];
  removeTag?: string[];
  addRelation?: string[];
  removeRelation?: string[];
  descriptionFile?: string;
  descriptionStdin?: boolean;
  description?: string;
  reason?: string;
  reworkReason?: string;
  reworkRecord?: string;
  actor?: string;
  dryRun?: boolean;
}

/** Structured payload emitted by `backlog set --json`. */
export interface BacklogSetResult {
  id: string;
  dryRun: boolean;
  updated: string[];
  item: BacklogItem;
  descriptionPlan?: DescriptionRevisionPlan;
  description?: string;
  reason?: string;
  rework?: ReworkRecord;
}

interface ParsedRelationSpec {
  type: BacklogSetRelationType;
  targetId?: string;
}

/** Parse one `<type:targetId>` relation specification for `backlog set`. */
export function parseBacklogRelationSpec(spec: string, action: 'add' | 'remove'): ParsedRelationSpec {
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new Error('relation specification must not be empty; expected <type:targetId>');
  }
  const colon = trimmed.indexOf(':');
  if (colon === -1) {
    const bare = trimmed.toLowerCase();
    if (action === 'remove' && (bare === 'parent' || bare === 'base')) {
      return { type: bare };
    }
    throw new Error(`invalid relation "${spec}": expected <type:targetId> (supported types: parent, base, depends-on)`);
  }
  const rawType = trimmed.slice(0, colon).trim().toLowerCase();
  const normalizedType = rawType === 'depends_on' ? 'depends-on' : rawType;
  if (normalizedType !== 'parent' && normalizedType !== 'base' && normalizedType !== 'depends-on') {
    throw new Error(`invalid relation type "${rawType}": supported types are parent, base, depends-on`);
  }
  const targetId = trimmed.slice(colon + 1).trim();
  if (!targetId) {
    throw new Error(`relation "${spec}" must include a target ID after ":"`);
  }
  return { type: normalizedType, targetId };
}

/** Build one `BacklogRelationUpdate` from `--add-relation` and `--remove-relation` flags. */
export function buildBacklogRelationUpdate(
  addSpecs: readonly string[] = [],
  removeSpecs: readonly string[] = [],
): BacklogRelationUpdate | undefined {
  const update: BacklogRelationUpdate = {};
  const addDependsOn: string[] = [];
  const removeDependsOn: string[] = [];

  for (const spec of addSpecs) {
    const parsed = parseBacklogRelationSpec(spec, 'add');
    if (parsed.type === 'parent') {
      if (update.parent !== undefined && update.parent !== parsed.targetId) {
        throw new Error('invalid relation: cannot set multiple parent relations in one command');
      }
      update.parent = parsed.targetId;
    } else if (parsed.type === 'base') {
      if (update.base !== undefined && update.base !== parsed.targetId) {
        throw new Error('invalid relation: cannot set multiple base relations in one command');
      }
      update.base = parsed.targetId;
    } else if (parsed.targetId) {
      addDependsOn.push(parsed.targetId);
    }
  }

  for (const spec of removeSpecs) {
    const parsed = parseBacklogRelationSpec(spec, 'remove');
    if (parsed.type === 'parent') {
      update.clearParent = true;
    } else if (parsed.type === 'base') {
      update.clearBase = true;
    } else if (parsed.targetId) {
      removeDependsOn.push(parsed.targetId);
    }
  }

  if (update.parent !== undefined && update.clearParent) {
    throw new Error('invalid relation: cannot add and remove parent relation at once');
  }
  if (update.base !== undefined && update.clearBase) {
    throw new Error('invalid relation: cannot add and remove base relation at once');
  }
  const overlap = addDependsOn.find(target => removeDependsOn.includes(target));
  if (overlap) {
    throw new Error(`invalid relation: cannot add and remove the same dependency in one command: ${overlap}`);
  }

  if (addDependsOn.length) update.addDependsOn = [...new Set(addDependsOn)];
  if (removeDependsOn.length) update.removeDependsOn = [...new Set(removeDependsOn)];

  return Object.keys(update).length > 0 ? update : undefined;
}

function normalizeTagList(tags: readonly string[] | undefined): string[] {
  if (!tags?.length) return [];
  const normalized: string[] = [];
  for (const tag of tags) {
    const valid = validateBusinessTag(tag);
    if (!normalized.includes(valid)) normalized.push(valid);
  }
  return normalized;
}

async function resolveInputDescription(options: BacklogSetOptions): Promise<string | undefined> {
  const hasFileOrStdin = options.descriptionFile !== undefined || Boolean(options.descriptionStdin);
  if (options.description !== undefined && hasFileOrStdin) {
    throw new Error('invalid description input: must pass only one description source');
  }
  const description = options.description !== undefined
    ? options.description
    : hasFileOrStdin
      ? await readRevisionBody(options)
      : undefined;
  if (description !== undefined && !description.trim()) {
    throw new Error('invalid empty backlog description: must provide --description-file or --description-stdin.');
  }
  return description;
}

function assertValidSetOptions(
  id: string,
  options: BacklogSetOptions,
  hasDescription: boolean,
): {
  addTags: string[];
  removeTags: string[];
  relationUpdate: BacklogRelationUpdate | undefined;
  reason: string | undefined;
  reworkReason: string | undefined;
} {
  if (!id.trim()) throw new Error('backlog id must not be empty');

  const hasMutation = options.role !== undefined
    || Boolean(options.clearRole)
    || options.mode !== undefined
    || options.base !== undefined
    || Boolean(options.clearBase)
    || options.baseline !== undefined
    || Boolean(options.addTag?.length)
    || Boolean(options.removeTag?.length)
    || Boolean(options.addRelation?.length)
    || Boolean(options.removeRelation?.length)
    || hasDescription
    || options.reworkReason !== undefined;
  if (!hasMutation) {
    throw new Error(
      'must pass at least one mutation option (for example --role, --clear-role, --mode, '
      + '--base, --clear-base, --baseline, --add-tag, --remove-tag, --add-relation, '
      + '--remove-relation, --description-file, --description-stdin, or --rework-reason)',
    );
  }

  if (options.role !== undefined && options.clearRole) {
    throw new Error('invalid option combination: cannot pass both --role and --clear-role');
  }
  if (options.base !== undefined && options.clearBase) {
    throw new Error('invalid option combination: cannot pass both --base and --clear-base');
  }
  if (options.role !== undefined && !kinds.includes(options.role as BacklogKind)) {
    throw new Error(`invalid backlog role: ${options.role}. Supported roles: ${kinds.join(', ')}`);
  }
  if (options.mode !== undefined && !modes.includes(options.mode as BacklogExecutionMode)) {
    throw new Error(`invalid execution mode: ${options.mode}. Supported modes: ${modes.join(', ')}`);
  }
  if (options.base !== undefined && !options.base.trim()) {
    throw new Error('execution base branch must not be empty');
  }
  if (options.baseline !== undefined && !options.baseline.trim()) {
    throw new Error('PRD baseline branch must not be empty');
  }

  const addTags = normalizeTagList(options.addTag);
  const removeTags = normalizeTagList(options.removeTag);
  const tagConflict = addTags.find(tag => removeTags.includes(tag));
  if (tagConflict) {
    throw new Error(`invalid tag update: cannot add and remove the same tag in one command: ${tagConflict}`);
  }

  const relationUpdate = buildBacklogRelationUpdate(options.addRelation, options.removeRelation);

  let reason: string | undefined;
  if (options.reason !== undefined) {
    reason = options.reason.trim();
    if (!reason) throw new Error('reason must not be empty');
    if (!hasDescription && options.reworkReason === undefined) {
      throw new Error('invalid option combination: --reason must be paired with --description-file, --description-stdin, or --rework-reason');
    }
  }

  if (options.reworkRecord !== undefined) {
    if (!options.reworkRecord.trim()) throw new Error('--rework-record must not be empty');
    if (options.reworkReason === undefined) {
      throw new Error('--rework-reason must be passed when revising a rework record');
    }
  }

  const reworkReason = options.reworkReason !== undefined
    ? assertFactStatement(options.reworkReason)
    : undefined;

  return { addTags, removeTags, relationUpdate, reason, reworkReason };
}

function collectUpdatedCategories(options: BacklogSetOptions, hasDescription: boolean): string[] {
  const updated: string[] = [];
  if (options.role !== undefined || options.clearRole) updated.push('role');
  if (options.mode !== undefined) updated.push('mode');
  if (options.base !== undefined || options.clearBase) updated.push('base');
  if (options.baseline !== undefined) updated.push('baseline');
  if (options.addTag?.length || options.removeTag?.length) updated.push('tags');
  if (options.addRelation?.length || options.removeRelation?.length) updated.push('relations');
  if (hasDescription) updated.push('description');
  if (options.reworkReason !== undefined) updated.push('rework');
  return updated;
}

async function resolveReworkRecordId(
  provider: BacklogSetProvider,
  id: string,
  explicitRecord?: string,
): Promise<string> {
  if (explicitRecord !== undefined) return explicitRecord.trim();
  if (!provider.getActiveRework) {
    throw new Error(`--rework-record is required when the provider cannot inspect active rework for backlog ${id}`);
  }
  const active = await provider.getActiveRework(id);
  if (!active) {
    throw new Error(`no open rework record found for backlog ${id}; pass --rework-record <id>`);
  }
  return active.id;
}

/**
 * Mutate attributes, metadata, tags, relationships, body contract, or active
 * rework summary of an existing backlog item in a single command.
 */
export async function runBacklogSet(
  provider: BacklogSetProvider,
  id: string,
  options: BacklogSetOptions = {},
): Promise<void> {
  const command = 'backlog.set';
  await runWithJsonErrors(command, options, async () => {
    const description = await resolveInputDescription(options);
    const hasDescription = description !== undefined;
    const { addTags, removeTags, relationUpdate, reason, reworkReason } = assertValidSetOptions(id, options, hasDescription);

    if (options.role !== undefined && !provider.applyRole) {
      throw new Error('backlog provider does not support role edits');
    }
    if (options.clearRole && !provider.clearRole) {
      throw new Error('backlog provider does not support clearing role');
    }
    if (options.mode !== undefined && !provider.applyMode) {
      throw new Error('backlog provider does not support execution mode edits');
    }
    if (options.base !== undefined && !provider.applyExecutionBase) {
      throw new Error('backlog provider does not support execution base edits');
    }
    if (options.clearBase && !provider.clearExecutionBase && !provider.applyDescription) {
      throw new Error('backlog provider does not support execution base edits');
    }
    if (options.baseline !== undefined && !provider.applyPrdBaseline) {
      throw new Error('backlog provider does not support PRD baseline edits');
    }
    if (relationUpdate && !provider.applyRelationUpdate) {
      throw new Error('backlog provider does not support relationship edits');
    }
    if (hasDescription && !provider.applyDescription) {
      throw new Error('backlog provider does not support description edits');
    }
    if (reworkReason !== undefined && typeof provider.reviseRework !== 'function') {
      throw new Error('backlog provider does not support revising rework records');
    }

    const current = await showBacklog(provider, id);
    if (options.baseline !== undefined && current.kind !== 'prd' && options.role !== 'prd') {
      throw new Error(`backlog ${id} is not a PRD anchor and has no baseline branch`);
    }

    const reworkRecordId = reworkReason !== undefined
      ? await resolveReworkRecordId(provider, id, options.reworkRecord)
      : undefined;

    let plannedDescription = description;
    let descriptionPlan: DescriptionRevisionPlan | undefined;
    if (plannedDescription !== undefined) {
      if (options.base !== undefined) {
        plannedDescription = applyExecutionBaseBranch(plannedDescription, options.base.trim());
      } else if (options.clearBase) {
        plannedDescription = stripExecutionBaseSection(plannedDescription);
      }
      if (options.baseline !== undefined) {
        plannedDescription = applyPrdBaselineBranch(plannedDescription, options.baseline.trim());
      }
      descriptionPlan = planDescriptionRevision(
        current.description ?? '',
        plannedDescription,
        expectedManagedSections(current),
      );
      reportManagedBody(descriptionPlan);
    }

    const updated = collectUpdatedCategories(options, hasDescription);

    if (options.dryRun) {
      const dryResult: BacklogSetResult = {
        id,
        dryRun: true,
        updated,
        item: current,
        ...(descriptionPlan ? { descriptionPlan, description: plannedDescription } : {}),
        ...(reason !== undefined ? { reason } : {}),
      };
      if (options.json) {
        emitSuccess<BacklogSetResult>(command, dryResult);
        return;
      }
      renderBacklogSetResult(dryResult);
      return;
    }

    // Apply body replacement before base/baseline edits so body section updates compose cleanly.
    if (description !== undefined) {
      const revised = await reviseBacklogDescription(provider, id, description);
      descriptionPlan = revised.plan;
      logger.info({ backlogId: id, ...(reason ? { reason } : {}) }, 'backlog body revised');
    }

    // Apply role before mode and baseline so explicit mode or baseline overrides role defaults.
    if (options.role !== undefined) {
      await applyBacklogRole(provider, id, options.role as BacklogKind);
    } else if (options.clearRole && provider.clearRole) {
      await provider.clearRole(id);
    }

    if (options.mode !== undefined) {
      await applyBacklogMode(provider, id, options.mode as BacklogExecutionMode);
    }

    if (options.base !== undefined) {
      await applyBacklogExecutionBase(provider, id, options.base.trim());
    } else if (options.clearBase) {
      if (provider.clearExecutionBase) {
        await provider.clearExecutionBase(id);
      } else if (provider.applyDescription) {
        const latest = description !== undefined ? await showBacklog(provider, id) : current;
        const baseDescription = latest.description ?? '';
        const stripped = stripExecutionBaseSection(baseDescription);
        if (stripped !== baseDescription) {
          await provider.applyDescription(id, stripped);
        }
      }
    }

    if (options.baseline !== undefined) {
      await applyBacklogPrdBaseline(provider, id, options.baseline.trim());
    }

    for (const tag of removeTags) {
      await removeBacklogTag(provider, id, tag);
    }
    for (const tag of addTags) {
      await addBacklogTag(provider, id, tag);
    }

    if (relationUpdate) {
      await applyBacklogRelationUpdate(provider, id, relationUpdate);
    }

    let rework: ReworkRecord | undefined;
    if (reworkReason !== undefined && reworkRecordId !== undefined) {
      rework = await reviseBacklogRework(
        provider as QABacklogProvider,
        id,
        reworkRecordId,
        {
          summary: reworkReason,
          reason,
          actor: options.actor ?? revisionActor(),
        },
      );
    }

    const updatedItem = await showBacklog(provider, id);
    const result: BacklogSetResult = {
      id,
      dryRun: false,
      updated,
      item: updatedItem,
      ...(descriptionPlan ? { descriptionPlan } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(rework ? { rework } : {}),
    };
    if (options.json) {
      emitSuccess<BacklogSetResult>(command, result);
      return;
    }
    renderBacklogSetResult(result);
  });
}

/** Register the unified `set` mutation subcommand on `backlog`. */
export function registerSetCommand(backlog: Command, argv: readonly string[], pluginRuntime?: BacklogPluginRuntime): void {
  const set = backlog.command('set')
    .description('Update attributes, tags, relationships, body contract, or rework summary of a backlog item')
    .requiredOption('--id <id>', 'Backlog ID')
    .option('--project <project>', 'Provider project/repository')
    .option('--platform <platform>', 'Override provider detection (github|gitlab|geelib)')
    .option('--role <kind>', `Set organizational role (${kinds.join('|')})`)
    .option('--clear-role', 'Clear organizational role')
    .option('--mode <mode>', `Set execution mode (${modes.join('|')})`)
    .option('--base <ref>', 'Record the ref the work starts from (Base Version)')
    .option('--clear-base', 'Remove the declared execution base ref from the item body')
    .option('--baseline <branch>', 'Record the baseline branch a PRD accumulates its slices on')
    .option('--add-tag <tag...>', 'Add one or more business tags')
    .option('--remove-tag <tag...>', 'Remove one or more business tags')
    .option('--add-relation <type:targetId...>', 'Add relationship edges (parent:<id>, base:<id>, depends-on:<id>)')
    .option('--remove-relation <type:targetId...>', 'Remove relationship edges (parent:<id>, base:<id>, depends-on:<id>)')
    .option('--description-file <path>', 'Replace the backlog body from a Markdown file')
    .option('--description-stdin', 'Replace the backlog body from stdin')
    .option('--reason <text>', 'Why the body or rework statement is being revised')
    .option('--rework-reason <text>', 'Replace the summary of an open rework record with a factual statement')
    .option('--rework-record <id>', 'Rework record handle (defaults to active open rework record)')
    .option('--dry-run', 'Validate and preview updates without writing anything')
    .option('--json', 'Emit structured JSON envelope to stdout')
    .action(async options => {
      await executeBacklogCommand('backlog.set', options, async () => {
        const target = await resolveBacklogTarget(options.project, options.platform, options.id);
        const providers = await providersFor(target, pluginRuntime);
        await runBacklogSet(providers.backlog, options.id, {
          ...options,
          actor: revisionActor(target.host),
        });
      });
    });

  configureBacklogJsonErrors(set, 'backlog.set', argv);
}
