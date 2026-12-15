import type { BacklogCreateInput, BacklogCreatePlan, BacklogExecutionMode, BacklogItem, BacklogKind, BacklogListOptions, BacklogProvider, BacklogState, NewReworkRecord, QABacklogProvider, ReworkRecord, ReworkResolution } from './index.js';
import type { ReworkRevisionInput } from './rework-revision.js';
import type { BacklogRelationUpdate } from './metadata-codec.js';

/**
 * Physical capability boundary for backlog management and QA. It forwards
 * only non-claim operations, so claim() is unavailable at both type and
 * runtime even when the wrapped provider supports implementation execution.
 */
export class ManagementBacklogProvider implements QABacklogProvider {
  constructor(private readonly provider: BacklogProvider) {}

  get(id: string): Promise<BacklogItem> { return this.provider.get(id); }
  async adopt(id: string): Promise<BacklogItem> {
    if (!this.provider.adopt) throw new Error('backlog provider does not support explicit issue adoption');
    return this.provider.adopt(id);
  }
  list(options?: BacklogListOptions): Promise<BacklogItem[]> { return this.provider.list(options); }
  planCreate(input: BacklogCreateInput): Promise<BacklogCreatePlan> { return this.provider.planCreate(input); }
  create(input: BacklogCreateInput): Promise<BacklogItem> { return this.provider.create(input); }
  transition(id: string, state: BacklogState, details?: { reason?: string; changeId?: string }): Promise<void> { return this.provider.transition(id, state, details); }
  setExecutionMode(id: string, mode: BacklogExecutionMode): Promise<void> { return this.provider.setExecutionMode(id, mode); }
  createRework(id: string, record: NewReworkRecord): Promise<ReworkRecord> { return this.provider.createRework(id, record); }
  getActiveRework(id: string): Promise<ReworkRecord | undefined> { return this.provider.getActiveRework(id); }
  resolveRework(id: string, reworkId: string, resolution: ReworkResolution): Promise<void> { return this.provider.resolveRework(id, reworkId, resolution); }
  reviseRework(id: string, reworkId: string, revision: ReworkRevisionInput): Promise<ReworkRecord> { return this.provider.reviseRework(id, reworkId, revision); }
  addTag(id: string, tag: string): Promise<void> { return this.provider.addTag(id, tag); }
  removeTag(id: string, tag: string): Promise<void> { return this.provider.removeTag(id, tag); }
  applyRelationUpdate(id: string, update: BacklogRelationUpdate): Promise<void> { return this.provider.applyRelationUpdate(id, update); }
  applyRole(id: string, kind: BacklogKind): Promise<void> { return this.provider.applyRole(id, kind); }
  async clearRole(id: string): Promise<void> {
    if (!this.provider.clearRole) throw new Error('backlog provider does not support clearing role');
    return this.provider.clearRole(id);
  }
  applyMode(id: string, mode: BacklogExecutionMode): Promise<void> { return this.provider.applyMode(id, mode); }
  applyExecutionBase(id: string, baseBranch: string): Promise<void> { return this.provider.applyExecutionBase(id, baseBranch); }
  applyPrdBaseline(id: string, branch: string): Promise<void> { return this.provider.applyPrdBaseline(id, branch); }
  applyDescription(id: string, description: string): Promise<void> { return this.provider.applyDescription(id, description); }
  initialize(): Promise<void> { return this.provider.initialize(); }
}
