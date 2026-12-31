/**
 * Platform type
 */
export type Platform = 'gitlab' | 'github' | 'geelib';

/**
 * Common list options
 */
export interface ListOptions {
  labels?: string[];
  state?: 'opened' | 'closed' | 'all';
  perPage?: number;
  projectId?: string;
}

/**
 * Create issue options
 */
export interface CreateIssueOptions {
  title: string;
  description?: string;
  labels?: string[];
}

/**
 * Update issue options
 */
export interface UpdateIssueOptions {
  title?: string;
  description?: string;
  state?: 'open' | 'closed';
  labels?: string[];
}

export interface LabelDelta {
  add: string[];
  remove: string[];
}

/**
 * List MR/PR options
 */
export interface ListMROptions {
  state?: 'opened' | 'closed' | 'all';
  perPage?: number;
  projectId?: string;
}

/**
 * Create MR/PR options
 */
export interface CreateMROptions {
  title: string;
  description?: string;
  sourceBranch: string;
  targetBranch: string;
  draft?: boolean;
  labels?: string[];
}

/**
 * One verification artifact uploaded to the provider and where it can be read.
 */
export interface UploadedArtifact {
  name: string;
  url: string;
}

/**
 * Context for uploading the artifacts a QA run registered.
 */
export interface UploadArtifactsOptions {
  /** Backlog item the artifacts belong to; names the artifact release. */
  backlogId?: string;
  /** Branch the artifacts were produced from. */
  sourceBranch?: string;
  /** Commit the artifact release points at. */
  targetCommitish?: string;
}

/**
 * Merge MR/PR options
 */
export interface MergeMROptions {
  deleteSourceBranch?: boolean;
  squash?: boolean;
  mergeCommitMessage?: string;
  /** Optional head commit SHA pinning to prevent merging stale/unverified commits. */
  expectedSha?: string;
}

/**
 * Approve MR/PR options
 */
export interface ApproveMROptions {
  sha?: string;  // GitLab: approve specific commit SHA
}

/**
 * Close MR/PR options
 */
export interface CloseMROptions {
  comment?: string;  // Optional comment when closing
}

/**
 * Link type for issue relationships
 */
export type LinkType = 'blocks' | 'is_blocked_by' | 'blocked_by' | 'related_to';

const LINK_TYPES: readonly LinkType[] = ['blocks', 'is_blocked_by', 'blocked_by', 'related_to'];

/**
 * Coerce a CLI string to a LinkType. Defaults to 'related_to' for unknown
 * input rather than throwing — matches the prior behavior where the only
 * check was the 'blocks'/'blocked_by'/'is_blocked_by' branches.
 */
export function parseLinkType(s: string | undefined): LinkType {
  return (s && (LINK_TYPES as readonly string[]).includes(s) ? s : 'related_to') as LinkType;
}

/**
 * Unified TrackedIssue across platforms
 */
export interface TrackedIssue {
  id: number;           // iid (GitLab) / number (GitHub)
  platform: Platform;
  title: string;
  description: string;
  labels: string[];
  state: 'opened' | 'closed' | 'merged';
  url: string;          // web_url (GitLab) / html_url (GitHub)
  projectId: string;   // GitLab: path, GitHub: owner/repo
}

export interface TrackerIssueComment {
  id: string;
  body: string;
}

/**
 * Unified TrackedMR across platforms
 */
/**
 * What the provider knows about a change request's ability to land.
 *
 * 'unknown' covers both "the platform has not computed it yet" and "it
 * cannot land for a reason that is not a conflict" — a failing check, a
 * missing approval, a branch that is merely behind. Only 'conflict' means
 * the two branches changed the same lines, which is the one case a person
 * has to resolve by hand.
 *
 * 'baseline_advanced' is the other case that is not a conflict: the target
 * branch already carries the change's commits, so there is nothing left to
 * merge. The target branch moved — not the content. A person has to decide
 * what that means; it must never be answered by redoing the work.
 */
export type ChangeMergeState = 'mergeable' | 'conflict' | 'baseline_advanced' | 'unknown';

export interface TrackedMR {
  id: number;
  platform: Platform;
  title: string;
  state: 'opened' | 'merged' | 'closed';
  sourceBranch: string;
  targetBranch: string;
  url: string;
  projectId: string;
  draft?: boolean;
  /** The body of the change request — it names the issues it closes. */
  description?: string;
  mergeable?: boolean;
  /** The precise merge verdict; 'conflict' only for a real conflict. */
  mergeState?: ChangeMergeState;
  /** Current head commit SHA of the change request source branch when known. */
  headSha?: string;
  pipeline?: { status: string };  // GitLab only
}

import type { ACItem, AcceptanceCriteria } from './ac-types.js';
import type { BacklogMetadataLabel } from '../backlog/initialization.js';

/**
 * TrackerProvider interface — unified for GitLab and GitHub
 */
export interface TrackerProvider {
  forProject?(projectKey: string): TrackerProvider;
  readonly platform: Platform;
  readonly projectId: string | number;
  readonly providerHost?: string;
  /** Stable provider plugin identity, such as tracker.github. */
  readonly providerPluginId?: string;
  /** Stable configured connector registration name when supplied by the plugin runtime. */
  readonly registrationName?: string;

  // Issues
  getIssue(id: number): Promise<TrackedIssue>;
  listIssues(options?: ListOptions): Promise<TrackedIssue[]>;
  createIssue(options: CreateIssueOptions): Promise<number>;
  updateIssue(id: number, updates: UpdateIssueOptions): Promise<void>;
  updateLabels(id: number, delta: LabelDelta): Promise<void>;
  addLabel(id: number, label: string): Promise<void>;
  removeLabel(id: number, label: string): Promise<void>;
  addComment(id: number, body: string): Promise<void>;
  listIssueComments(id: number): Promise<TrackerIssueComment[]>;
  updateIssueComment(id: number, commentId: string, body: string): Promise<void>;
  /** Optionally provision provider-native labels required by AFK backlog metadata. */
  ensureBacklogMetadata?(labels: readonly BacklogMetadataLabel[]): Promise<void>;
  /**
   * Link source issue to target issue. For cross-project links, pass
   * `targetProjectId` (GitLab path or GitHub owner/repo). Without it, both
   * ends are assumed to be in `this.projectId` (same-repo link).
   */
  linkIssues(sourceId: number, targetId: number, type: LinkType, targetProjectId?: string): Promise<void>;

  // MR/PR
  getMR(id: number): Promise<TrackedMR>;
  isMRLinkedToIssue(id: number, canonicalWorkItemId: string): Promise<boolean>;
  listMRs(options?: ListMROptions): Promise<TrackedMR[]>;
  createMR(options: CreateMROptions): Promise<number>;
  mergeMR(id: number, options?: MergeMROptions): Promise<void>;
  /** Refresh the body of a change request — the evidence it carries. */
  updateMR?(id: number, updates: { description?: string }): Promise<void>;
  approveMR(id: number, options?: ApproveMROptions): Promise<void>;
  closeMR(id: number, options?: CloseMROptions): Promise<void>;
  reopenMR(id: number): Promise<void>;

  // Projects
  listProjects(options?: { page?: number; perPage?: number }): Promise<Project[]>;
  getBranches(projectId: number): Promise<Branch[]>;
  getTags(projectId: number): Promise<Tag[]>;
  getRecentCommits(projectId: number, perPage?: number): Promise<Commit[]>;

  // Utility
  parseAC(issue: Pick<TrackedIssue, 'labels' | 'description'>): AcceptanceCriteria;
  getRetryCount(issue: TrackedIssue): number;
  uploadArtifacts(worktreePath: string, options?: UploadArtifactsOptions): Promise<UploadedArtifact[]>;
}

/**
 * Unified project representation
 */
export interface Project {
  id: number;
  /** Provider identity used by the multi-provider dashboard. */
  platform?: 'github' | 'gitlab';
  name: string;
  path_with_namespace: string;
  description?: string;
  default_branch?: string;
  namespace: { name: string };
  last_activity_at?: string;
  web_url?: string;
}

/**
 * Unified branch representation
 */
export interface Branch {
  name: string;
  commit: string;
  commit_title?: string;
  author?: string;
  committed_date?: string;
  protected?: boolean;
}

/**
 * Unified tag representation
 */
export interface Tag {
  name: string;
  commit: string;
  commit_author?: string;
  commit_date?: string;
  message?: string;
}

/**
 * Unified commit representation
 */
export interface Commit {
  id: string;
  title: string;
  author?: string;
  committed_date?: string;
}

export type { AcceptanceCriteria } from './ac-types.js';
