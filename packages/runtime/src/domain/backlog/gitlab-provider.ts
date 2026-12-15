import type { BacklogClaim, BacklogCreateInput, BacklogCreatePlan, BacklogExecutionMode, BacklogItem, BacklogKind, BacklogListOptions, BacklogProvider, BacklogState, NewReworkRecord, ReworkRecord, ReworkResolution, Runnability } from './index.js';
import type { BacklogRelationUpdate } from './metadata-codec.js';
import type { ReworkRevisionInput } from './rework-revision.js';
import { TrackerBacklogProvider, type TrackerBacklogAdapterOptions } from './tracker-provider.js';
import type { TrackerProvider } from '../tracker/types.js';

/** GitLab's production backlog boundary. Platform label mapping stays private. */
export class GitLabBacklogProvider implements BacklogProvider {
  readonly capabilities;
  private readonly implementation: TrackerBacklogProvider;

  constructor(tracker: TrackerProvider, options: TrackerBacklogAdapterOptions = {}) {
    if (tracker.platform !== 'gitlab') throw new Error('GitLabBacklogProvider requires a GitLab tracker client');
    this.implementation = new TrackerBacklogProvider(tracker, options);
    this.capabilities = this.implementation.capabilities;
  }

  get(id: string): Promise<BacklogItem> { return this.implementation.get(id); }
  adopt(id: string): Promise<BacklogItem> { return this.implementation.adopt(id); }
  list(options?: BacklogListOptions): Promise<BacklogItem[]> { return this.implementation.list(options); }
  planCreate(input: BacklogCreateInput): Promise<BacklogCreatePlan> { return this.implementation.planCreate(input); }
  create(input: BacklogCreateInput): Promise<BacklogItem> { return this.implementation.create(input); }
  claim(id: string, owner: string): Promise<BacklogClaim | null> { return this.implementation.claim(id, owner); }
  transition(id: string, state: BacklogState, details?: { reason?: string; changeId?: string }): Promise<void> { return this.implementation.transition(id, state, details); }
  setExecutionMode(id: string, mode: BacklogExecutionMode): Promise<void> { return this.implementation.setExecutionMode(id, mode); }
  createRework(id: string, record: NewReworkRecord): Promise<ReworkRecord> { return this.implementation.createRework(id, record); }
  getActiveRework(id: string): Promise<ReworkRecord | undefined> { return this.implementation.getActiveRework(id); }
  resolveRework(id: string, reworkId: string, resolution: ReworkResolution): Promise<void> { return this.implementation.resolveRework(id, reworkId, resolution); }
  reviseRework(id: string, reworkId: string, revision: ReworkRevisionInput): Promise<ReworkRecord> { return this.implementation.reviseRework(id, reworkId, revision); }
  addTag(id: string, tag: string): Promise<void> { return this.implementation.addTag(id, tag); }
  removeTag(id: string, tag: string): Promise<void> { return this.implementation.removeTag(id, tag); }
  applyRelationUpdate(id: string, update: BacklogRelationUpdate): Promise<void> { return this.implementation.applyRelationUpdate(id, update); }
  applyRole(id: string, kind: BacklogKind): Promise<void> { return this.implementation.applyRole(id, kind); }
  clearRole(id: string): Promise<void> { return this.implementation.clearRole(id); }
  applyMode(id: string, mode: BacklogExecutionMode): Promise<void> { return this.implementation.applyMode(id, mode); }
  applyExecutionBase(id: string, baseBranch: string): Promise<void> { return this.implementation.applyExecutionBase(id, baseBranch); }
  applyPrdBaseline(id: string, branch: string): Promise<void> { return this.implementation.applyPrdBaseline(id, branch); }
  applyDescription(id: string, description: string): Promise<void> { return this.implementation.applyDescription(id, description); }
  initialize(): Promise<void> { return this.implementation.initialize(); }
  isRunnable(item: BacklogItem): Promise<boolean> { return this.implementation.isRunnable(item); }
  explainRunnability(item: BacklogItem): Promise<Runnability> { return this.implementation.explainRunnability(item); }
}
