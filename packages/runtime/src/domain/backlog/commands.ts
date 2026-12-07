import type {
  BacklogCreateInput,
  BacklogExecutionMode,
  BacklogKind,
  BacklogListOptions,
  BacklogManagementProvider,
  BacklogItem,
  QABacklogProvider,
} from './index.js';
import type { BacklogRelationUpdate } from './metadata-codec.js';
import type { ChangeAssociationOptions } from './change-association.js';
import type { ReworkRecord } from './rework-record.js';
import type { ReworkRevisionInput } from './rework-revision.js';
import { assertFactStatement } from './rework-revision.js';
import { resolveItemExecutionBase } from './creation.js';
import { planDescriptionRevision, expectedManagedSections, type DescriptionRevisionPlan } from './revision.js';

export { planBacklogCreate, resolveBacklogExecutionBase, resolveItemExecutionBase } from './creation.js';
export { planDescriptionRevision, expectedManagedSections, type DescriptionRevisionPlan } from './revision.js';

export type { BacklogManagementProvider } from './index.js';

export async function listBacklogs(provider: BacklogManagementProvider, options: BacklogListOptions): Promise<BacklogItem[]> {
  return provider.list(options);
}

export async function showBacklog(provider: BacklogManagementProvider, id: string): Promise<BacklogItem> {
  return provider.get(id);
}

export async function adoptBacklog(provider: BacklogManagementProvider, id: string): Promise<BacklogItem> {
  if (!provider.adopt) throw new Error('backlog provider does not support explicit issue adoption');
  return provider.adopt(id);
}

export async function createBacklog(provider: BacklogManagementProvider, input: BacklogCreateInput): Promise<BacklogItem> {
  return provider.create(input);
}

export async function initializeBacklog(provider: BacklogManagementProvider): Promise<void> {
  await provider.initialize();
}

export async function addBacklogTag(provider: BacklogManagementProvider, id: string, tag: string): Promise<void> {
  await provider.addTag(id, tag);
}

export async function removeBacklogTag(provider: BacklogManagementProvider, id: string, tag: string): Promise<void> {
  await provider.removeTag(id, tag);
}

/**
 * Edit the relationship edges of a backlog item.
 *
 * A relationship is written when an item is created; this is how an edge that
 * was written earlier is changed or withdrawn. The provider owns the label
 * spelling, so the edit travels as references and the provider turns them
 * into the smallest label delta that carries them.
 */
export async function applyBacklogRelationUpdate(
  provider: BacklogManagementProvider,
  id: string,
  update: BacklogRelationUpdate,
): Promise<void> {
  if (!provider.applyRelationUpdate) throw new Error('backlog provider does not support relationship edits');
  await provider.applyRelationUpdate(id, update);
}

/**
 * Give a backlog item the organizational role of a PRD anchor.
 *
 * The role label is reserved metadata, so it cannot arrive as a business
 * tag. An anchor carries no lifecycle state and never runs by itself, so the
 * edit replaces the stage and mode labels the item had.
 */
export async function applyBacklogRole(
  provider: BacklogManagementProvider,
  id: string,
  kind: BacklogKind,
): Promise<void> {
  if (!provider.applyRole) throw new Error('backlog provider does not support role edits');
  await provider.applyRole(id, kind);
}

/**
 * Switch who runs a backlog item.
 *
 * The execution mode is the operator's decision about who drives the item, so
 * it is edited on the item itself: the state, the business tags and the
 * relationships of the item stay exactly where they are.
 */
export async function applyBacklogMode(
  provider: BacklogManagementProvider,
  id: string,
  mode: BacklogExecutionMode,
): Promise<void> {
  if (!provider.applyMode) throw new Error('backlog provider does not support execution mode edits');
  await provider.applyMode(id, mode);
}

/**
 * Record the ref the work starts from.
 *
 * The ref is a fact about the work and the repository it lands in, so it is
 * written into the body of the item. Nothing else about the item changes.
 */
export async function applyBacklogExecutionBase(
  provider: BacklogManagementProvider,
  id: string,
  baseBranch: string,
): Promise<void> {
  if (!baseBranch?.trim()) throw new Error('execution base branch is required');
  if (!provider.applyExecutionBase) throw new Error('backlog provider does not support execution base edits');
  await provider.applyExecutionBase(id, baseBranch.trim());
}

export async function applyBacklogPrdBaseline(
  provider: BacklogManagementProvider,
  id: string,
  branch: string,
): Promise<void> {
  if (!branch?.trim()) throw new Error('PRD baseline branch is required');
  if (!provider.applyPrdBaseline) throw new Error('backlog provider does not support PRD baseline edits');
  await provider.applyPrdBaseline(id, branch.trim());
}

/**
 * Replace the body of a backlog item.
 *
 * The body of an item is where the contract it carries is written down — the
 * acceptance criteria above all. A contract that changed has to be written
 * into the body of the item that carries it, or the reviewer checks the new
 * work against the old contract.
 *
 * Only the body is written. The state, the tags, the relationships and the
 * role of the item stay exactly where they are: a revision of a contract is
 * not a change of the work's position in the backlog.
 *
 * The plan is returned with the result so a caller can report what the
 * revision changed and which AFK-managed parts of the body were at stake.
 */
export async function reviseBacklogDescription(
  provider: BacklogManagementProvider,
  id: string,
  description: string,
): Promise<{ plan: DescriptionRevisionPlan; item: BacklogItem }> {
  if (!provider.applyDescription) throw new Error('backlog provider does not support description edits');
  const current = await provider.get(id);
  const plan = planDescriptionRevision(current.description ?? '', description, expectedManagedSections(current));
  await provider.applyDescription(id, description);
  return { plan, item: await provider.get(id) };
}

/** What a caller needs to know about the change request of a backlog item. */
export interface BacklogChangeRequest {
  id: string;
  state: 'open' | 'merged' | 'closed';
  sourceBranch: string;
  targetBranch: string;
  mergeable?: boolean;
}

export interface BacklogChangeProvider {
  /**
   * The change request of a backlog item.
   *
   * One branch can carry several changes, so the association is a decision
   * with a rule; the caller that knows where the work was headed says so in
   * the options.
   */
  findForBacklog(backlog: BacklogItem, options?: ChangeAssociationOptions): Promise<BacklogChangeRequest | null>;
  /**
   * Every change request that shares a branch of a backlog item.
   *
   * It is optional because a provider that knows one change per item has
   * nothing to list. Where it is there, the reason a reconciliation failed
   * can name the changes it had to choose between.
   */
  listForBacklog?(backlog: BacklogItem): Promise<BacklogChangeRequest[]>;
  merge(id: string): Promise<void>;
  get(id: string): Promise<BacklogChangeRequest>;
}

export async function interruptBacklog(
  provider: QABacklogProvider,
  id: string,
  reason: string,
): Promise<BacklogItem> {
  const summary = requiredReason(reason);
  const item = await provider.get(id);
  if (item.state === 'blocked' && item.executionMode === 'hitl') return item;
  if (item.state !== 'in_progress' && item.state !== 'verification') {
    throw new Error(`invalid lifecycle transition: cannot interrupt backlog ${id} from ${item.state}`);
  }
  await provider.transition(id, 'blocked', { reason: summary });
  await provider.setExecutionMode(id, 'hitl');
  return provider.get(id);
}

export async function retryBacklog(
  provider: QABacklogProvider,
  id: string,
  reason: string,
  publishedChange?: { id: string; fallbackTargetBranch: string },
): Promise<BacklogItem> {
  const summary = requiredReason(reason);
  const item = await provider.get(id);
  if (publishedChange) {
    const change = item.changeRequest;
    if (change?.id !== publishedChange.id || change.state !== 'open' || change.draft !== true
      || change.sourceBranch !== `${item.branchName}-qa`
      || change.targetBranch !== await resolveExpectedTargetBranch(provider, item, publishedChange.fallbackTargetBranch)) {
      throw new Error(`retry with --published-change requires the matching open draft QA change for backlog ${id}`);
    }
    if (item.state === 'rework' && item.executionMode === 'afk') return item;
    if (item.state !== 'merge_ready' || item.executionMode !== 'hitl') {
      throw new Error(`retry with --published-change requires merge_ready + hitl for backlog ${id}`);
    }
  } else {
    if (item.state === 'rework' && item.executionMode === 'afk') return item;
    if (item.state !== 'blocked' || item.executionMode !== 'hitl') {
      throw new Error(`invalid lifecycle transition: retry requires blocked + hitl for backlog ${id}`);
    }
  }
  // A retry answers the previous operator request, so it closes first: the
  // provider keeps at most one open operator rework record, and an attempt
  // that failed before the record could be closed would otherwise block every
  // further retry.
  await closeOperatorRework(provider, id, `Superseded by a new operator retry: ${summary}`);
  // An operator rework record opens a new rework cycle. The operator has
  // answered the failure that ended the previous cycle and says that
  // something changed, so the next cycle starts with a full QA attempt
  // budget instead of inheriting the exhausted one.
  await provider.createRework(id, {
    source: 'operator',
    summary,
    failedCriteria: [],
    requiredChecks: [],
  });
  return provider.get(id);
}

/**
 * Correct an open rework record to the current fact.
 *
 * The record keeps its identity and its evidence: only the statement about
 * the current situation is replaced, and the correction is kept in the
 * record's own trail. The statement has to be a fact — the record is read
 * back to an agent, and an instruction in it is an instruction the agent
 * will follow.
 */
export async function reviseBacklogRework(
  provider: QABacklogProvider,
  id: string,
  reworkId: string,
  revision: ReworkRevisionInput,
): Promise<ReworkRecord> {
  // The statement is checked before the provider is touched, so a record
  // that carries an instruction never reaches the provider at all.
  const summary = assertFactStatement(revision.summary);
  return provider.reviseRework(id, reworkId, { ...revision, summary });
}

/**
 * Block an item and close the operator rework request the failed execution
 * answered.
 *
 * An operator rework record is an outstanding request for rework. The attempt
 * that answered it has now failed, so the request is answered — negatively —
 * and the operator has to be able to ask for it again. Leaving the record
 * open makes `retry` refuse with "already has an open rework record", and the
 * item can never be executed again.
 *
 * A QA-sourced record is left alone: it is the verification feedback itself,
 * and the next operator retry supersedes it on its own.
 */
export async function blockBacklog(
  provider: QABacklogProvider,
  id: string,
  reason: string,
): Promise<void> {
  const summary = requiredReason(reason);
  await closeOperatorRework(provider, id, summary);
  await provider.transition(id, 'blocked', { reason: summary });
  await provider.setExecutionMode(id, 'hitl');
}

/**
 * Close the operator rework request the failed execution answered.
 *
 * Best-effort on purpose: the blocked transition is the outcome that matters,
 * so a provider that cannot report or close rework records must not keep the
 * item out of the blocked state. A record that stays open only costs the
 * operator one more retry attempt.
 */
async function closeOperatorRework(provider: QABacklogProvider, id: string, summary: string): Promise<void> {
  try {
    const active = await provider.getActiveRework(id);
    if (active?.source !== 'operator') return;
    await provider.resolveRework(id, active.id, { summary: `Rework ${active.id} did not pass: ${summary}` });
  } catch {
    /* the item is blocked either way */
  }
}

export async function confirmBacklogMerge(
  provider: QABacklogProvider,
  changes: BacklogChangeProvider,
  id: string,
  expectedTargetBranch: string,
): Promise<BacklogItem> {
  const item = await provider.get(id);
  // A closed issue derives as done even when its label still says "merge
  // pending", so the label decides whether there is anything left to do.
  const labeledState = item.labeledState ?? item.state;
  if (labeledState === 'done') return item;
  if (labeledState !== 'merge_ready' || item.executionMode !== 'hitl') {
    throw new Error(`invalid lifecycle transition: merge confirmation requires merge_ready + hitl for backlog ${id}`);
  }
  const change = await changes.findForBacklog(item, { preferredTargetBranch: expectedTargetBranch });
  if (!change) throw new Error(`backlog ${id} must have an associated change`);
  const verificationBranch = `${item.branchName}-qa`;
  if (change.sourceBranch !== verificationBranch && change.sourceBranch !== item.branchName) {
    throw new Error(`associated change ${change.id} must use source branch ${verificationBranch} or ${item.branchName}`);
  }
  if (change.targetBranch !== expectedTargetBranch) {
    throw new Error(`associated change ${change.id} must target ${expectedTargetBranch}${await describeChangeCandidates(changes, item)}`);
  }
  if (change.state === 'closed') throw new Error(`associated change ${change.id} must be open or merged`);
  if (change.state === 'open' && change.mergeable === false) throw new Error(`associated change ${change.id} must be mergeable`);
  if (change.state === 'open') await changes.merge(change.id);
  const confirmed = await changes.get(change.id);
  if (confirmed.targetBranch !== expectedTargetBranch) throw new Error(`associated change ${change.id} target branch changed before confirmation`);
  if (confirmed.state !== 'merged') throw new Error(`associated change ${change.id} must be merged before backlog ${id} can complete`);
  await provider.transition(id, 'done', { changeId: change.id });
  return provider.get(id);
}

export interface BacklogMergeReconciliation {
  /** True when this call moved the backlog to done. */
  reconciled: boolean;
  /** Why the backlog was left alone, or what completed it. */
  reason: string;
  item: BacklogItem;
}

/**
 * Bring a backlog item in line with a change that is already merged.
 *
 * confirmBacklogMerge merges the change itself, so it stays a human action.
 * This function never merges: it only reports the provider state the human
 * merge already produced. A backlog whose change is still open is left
 * untouched, so the merge gate keeps its meaning.
 *
 * The reconciliation is not limited to the roots: a child whose merge AFK
 * could not perform waits for a human in the same way, and nothing else
 * would ever bring it in line with the branch the work already landed on.
 */
export async function reconcileMergedBacklog(
  provider: QABacklogProvider,
  changes: BacklogChangeProvider,
  id: string,
  expectedTargetBranch: string,
): Promise<BacklogMergeReconciliation> {
  const item = await provider.get(id);
  // A closed issue derives as done even when its label still says "merge
  // pending" — that stale label is exactly what this reconciles.
  const labeledState = item.labeledState ?? item.state;
  if (labeledState === 'done') {
    return { reconciled: false, reason: `backlog ${id} is already done`, item };
  }
  // A root waits for its human merge as "merge pending"; a child whose merge
  // AFK could not perform is blocked instead. Both states say the same thing
  // here: the work is verified and only the merge is left. What decides the
  // outcome is never the state — it is whether the provider says the change
  // is merged into the branch it was supposed to target.
  if ((labeledState !== 'merge_ready' && labeledState !== 'blocked') || item.executionMode !== 'hitl') {
    return { reconciled: false, reason: `backlog ${id} is ${labeledState}/${item.executionMode}; only merge_ready or blocked + hitl can be reconciled`, item };
  }
  const change = await changes.findForBacklog(item, { preferredTargetBranch: expectedTargetBranch });
  if (!change) {
    return { reconciled: false, reason: `backlog ${id} has no associated change`, item };
  }
  const verificationBranch = `${item.branchName}-qa`;
  if (change.sourceBranch !== verificationBranch && change.sourceBranch !== item.branchName) {
    return { reconciled: false, reason: `associated change ${change.id} uses source branch ${change.sourceBranch}`, item };
  }
  if (change.targetBranch !== expectedTargetBranch) {
    const candidates = await describeChangeCandidates(changes, item);
    return { reconciled: false, reason: `associated change ${change.id} targets ${change.targetBranch}, not ${expectedTargetBranch}${candidates}`, item };
  }
  if (change.state !== 'merged') {
    const candidates = await describeChangeCandidates(changes, item);
    return { reconciled: false, reason: `associated change ${change.id} is ${change.state}; the human merge gate is still open${candidates}`, item };
  }
  await provider.transition(id, 'done', { changeId: change.id });
  return { reconciled: true, reason: `associated change ${change.id} is merged`, item: await provider.get(id) };
}

/**
 * The changes that share a branch of an item.
 *
 * The reason a reconciliation failed has to tell the two failures apart: "the
 * change targets another branch" reads like a branch that was set wrong,
 * while "the change that landed is #47 and #48 is a probe on master" reads
 * like an association that went astray. The candidates are what tells them
 * apart, so they are named.
 */
async function describeChangeCandidates(changes: BacklogChangeProvider, item: BacklogItem): Promise<string> {
  if (!changes.listForBacklog) return '';
  const candidates = await changes.listForBacklog(item);
  if (candidates.length <= 1) return '';
  const branches = [...new Set(candidates.map(candidate => candidate.sourceBranch))];
  const where = branches.length === 1 ? `branch ${branches[0]}` : `branches ${branches.join(', ')}`;
  const picture = candidates.map(candidate => {
    const branch = branches.length === 1 ? '' : ` (${candidate.sourceBranch})`;
    return `#${candidate.id} ${candidate.state} → ${candidate.targetBranch}${branch}`;
  }).join(', ');
  return `; ${candidates.length} changes share ${where}: ${picture}`;
}

/**
 * The branch the change of a work item is expected to target.
 *
 * The body declares the ref the work starts from, and the execution manifest
 * is derived from it — so the declaration is the branch the change request
 * lands on. A slice of a PRD inherits the branch that PRD accumulates on, and
 * an explicit base edge is the older way of saying the same thing. The
 * configured branch is the last resort.
 *
 * This answers a question about a change that was already published, so an
 * unreadable parent only means there is nothing to inherit: it never refuses
 * the answer.
 */
export async function resolveExpectedTargetBranch(
  provider: Pick<QABacklogProvider, 'get'>,
  item: BacklogItem,
  fallback: string,
): Promise<string> {
  if (item.executionBase) return item.executionBase;
  return resolveItemExecutionBase(provider, item, fallback, { prdParentRequired: false });
}

function requiredReason(reason: string): string {
  const value = reason.trim();
  if (!value) throw new Error('reason must not be empty');
  return value;
}
