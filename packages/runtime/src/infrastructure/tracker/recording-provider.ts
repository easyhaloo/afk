import type {
  BacklogClaim,
  BacklogCreateInput,
  BacklogCreatePlan,
  BacklogExecutionMode,
  BacklogItem,
  BacklogKind,
  BacklogListOptions,
  BacklogProvider,
  BacklogProviderCapabilities,
  BacklogState,
  Runnability,
  NewReworkRecord,
  ReworkRecord,
  ReworkResolution,
} from '../../domain/backlog/index.js';
import type { BacklogRelationUpdate } from '../../domain/backlog/metadata-codec.js';
import type { ReworkRevisionInput } from '../../domain/backlog/rework-revision.js';
import { recordTrackerActivity, type TrackerPlatform } from './store.js';

/** The provider project a recording provider belongs to. */
export interface TrackerIdentity {
  platform: TrackerPlatform;
  project: string;
  host?: string;
}

/**
 * A backlog provider that remembers what it saw.
 *
 * Every AFK entry point that reaches a provider — a backlog listing, one
 * issue lookup, an execution, the inventory — goes through this wrapper. It
 * writes the provider project, the local directory it was reached from, and
 * the issues it touched into the local tracker index. That index is what lets
 * a later command resolve a bare issue id, or a working directory, to the
 * provider project it belongs to, without the user configuring anything.
 *
 * Recording is a convenience: a failed write never fails the operation.
 */
export class RecordingBacklogProvider implements BacklogProvider {
  readonly capabilities?: BacklogProviderCapabilities;

  constructor(
    private readonly provider: BacklogProvider,
    private readonly identity: TrackerIdentity,
    private readonly cwd: string,
    private readonly trackerDirectory?: string,
  ) {
    this.capabilities = provider.capabilities;
  }

  async get(id: string): Promise<BacklogItem> {
    const item = await this.provider.get(id);
    this.record([item]);
    return item;
  }

  async adopt(id: string): Promise<BacklogItem> {
    if (!this.provider.adopt) throw new Error('backlog provider does not support explicit issue adoption');
    const item = await this.provider.adopt(id);
    this.record([item]);
    return item;
  }

  async list(options?: BacklogListOptions): Promise<BacklogItem[]> {
    const items = await this.provider.list(options);
    this.record(items);
    return items;
  }

  async planCreate(input: BacklogCreateInput): Promise<BacklogCreatePlan> {
    return this.provider.planCreate(input);
  }

  async create(input: BacklogCreateInput): Promise<BacklogItem> {
    const item = await this.provider.create(input);
    this.record([item]);
    return item;
  }

  claim(id: string, owner: string): Promise<BacklogClaim | null> {
    return this.provider.claim(id, owner);
  }

  transition(id: string, state: BacklogState, details?: { reason?: string; changeId?: string }): Promise<void> {
    return this.provider.transition(id, state, details);
  }

  setExecutionMode(id: string, mode: BacklogExecutionMode): Promise<void> {
    return this.provider.setExecutionMode(id, mode);
  }

  createRework(id: string, record: NewReworkRecord): Promise<ReworkRecord> {
    return this.provider.createRework(id, record);
  }

  getActiveRework(id: string): Promise<ReworkRecord | undefined> {
    return this.provider.getActiveRework(id);
  }

  resolveRework(id: string, reworkId: string, resolution: ReworkResolution): Promise<void> {
    return this.provider.resolveRework(id, reworkId, resolution);
  }

  reviseRework(id: string, reworkId: string, revision: ReworkRevisionInput): Promise<ReworkRecord> {
    return this.provider.reviseRework(id, reworkId, revision);
  }

  addTag(id: string, tag: string): Promise<void> {
    return this.provider.addTag(id, tag);
  }

  removeTag(id: string, tag: string): Promise<void> {
    return this.provider.removeTag(id, tag);
  }

  applyRelationUpdate(id: string, update: BacklogRelationUpdate): Promise<void> {
    return this.provider.applyRelationUpdate(id, update);
  }

  applyRole(id: string, kind: BacklogKind): Promise<void> {
    return this.provider.applyRole(id, kind);
  }
  clearRole(id: string): Promise<void> {
    if (!this.provider.clearRole) throw new Error('backlog provider does not support clearing role');
    return this.provider.clearRole(id);
  }

  applyExecutionBase(id: string, baseBranch: string): Promise<void> {
    return this.provider.applyExecutionBase(id, baseBranch);
  }
  applyPrdBaseline(id: string, branch: string): Promise<void> {
    return this.provider.applyPrdBaseline(id, branch);
  }

  applyDescription(id: string, description: string): Promise<void> {
    return this.provider.applyDescription(id, description);
  }
  applyMode(id: string, mode: BacklogExecutionMode): Promise<void> {
    return this.provider.applyMode(id, mode);
  }

  initialize(): Promise<void> {
    return this.provider.initialize();
  }

  isRunnable(item: BacklogItem): Promise<boolean> {
    return this.provider.isRunnable(item);
  }
  explainRunnability(item: BacklogItem): Promise<Runnability> {
    return this.provider.explainRunnability(item);
  }

  private record(items: readonly BacklogItem[]): void {
    const issues = items
      .filter(item => item?.id)
      // The index resolves a bare issue id to its provider project, so it is
      // keyed by the provider-local issue number rather than by the canonical
      // global identity the domain model carries.
      .map(item => ({ id: String(item.issueNumber ?? item.id), title: item.title }));
    if (issues.length === 0) return;
    recordTrackerActivity({
      platform: this.identity.platform,
      project: this.identity.project,
      host: this.identity.host,
      cwd: this.cwd,
      issues,
    }, this.trackerDirectory);
  }
}
