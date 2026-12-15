import type { TrackerProvider } from '../../domain/tracker/types.js';
import type {
  BacklogCreateInput,
  BacklogCreatePlan,
  BacklogItem,
  BacklogListOptions,
  BacklogManagementProvider,
} from '../../domain/backlog/index.js';
import type { GlobalWorkItem, ProviderProjectRef } from '../../domain/work-item/types.js';
import { gitLabProjectHost as gitLabHostOf, parseWorkItemId } from '../../domain/work-item/identity.js';
import { collectGlobalWorkItemInventory } from '../../infrastructure/provider/inventory.js';
import { toGlobalWorkItem } from '../../domain/work-item/metadata.js';
import type { ProviderCatalog, ProviderIssue } from '../../domain/work-item/provider-types.js';
import {
  createGeelibTracker,
  createGitHubTracker,
  createGitLabTracker,
  createGlobalWorkItemCatalogs,
  type GlobalTrackerPlatform,
} from '../../infrastructure/provider/tracker-provider-factory.js';

export type InventoryBacklogProviderDeps = {
  platform?: GlobalTrackerPlatform;
  catalogs?: () => ProviderCatalog[];
  trackerFor?: (project: ProviderProjectRef) => Promise<TrackerProvider>;
};

export function isProjectDetectionFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /No git remote found|Could not determine (GitHub repository|GitLab project)|Could not detect \w+ project from git remote/.test(message);
}

function gitLabApiProject(project: ProviderProjectRef): { projectId: string; host?: string } {
  const host = project.providerHost;
  const prefix = host ? `${host}/` : '';
  const projectId = project.providerProjectId
    ?? (prefix && project.projectKey.startsWith(prefix) ? project.projectKey.slice(prefix.length) : project.projectKey);
  return { projectId, ...(host ? { host } : {}) };
}

async function defaultTrackerFor(project: ProviderProjectRef): Promise<TrackerProvider> {
  if (project.platform === 'github') return createGitHubTracker(project.projectKey);
  if (project.platform === 'geelib') return createGeelibTracker(project.providerProjectId ?? project.projectKey);
  const { projectId, host } = gitLabApiProject(project);
  return createGitLabTracker(projectId, undefined, host);
}

function toBacklogItem(item: GlobalWorkItem): BacklogItem {
  return {
    id: item.id,
    workItemId: item.id,
    issueNumber: item.issueNumber,
    project: item.project,
    managed: item.managed,
    executionEligible: item.executionEligible,
    title: item.title,
    ...(item.description === undefined ? {} : { description: item.description }),
    ...(item.parentId === undefined ? {} : { parentId: item.parentId }),
    dependsOn: [...item.dependsOn],
    state: item.state,
    executionMode: item.executionMode,
    tags: [...item.tags],
    branchName: item.branchName,
    providerRef: item.providerRef,
    ...(item.webUrl === undefined ? {} : { webUrl: item.webUrl }),
  };
}

/**
 * Credential-scoped backlog provider: discovery and reads work from any
 * directory because projects come from gh/glab auth, never a local git remote.
 * Write operations target one project and require the repo-scoped CLI path.
 */
export class InventoryBacklogProvider implements BacklogManagementProvider {
  private readonly platform: GlobalTrackerPlatform;
  private readonly catalogs: () => ProviderCatalog[];
  private readonly trackerFor: (project: ProviderProjectRef) => Promise<TrackerProvider>;

  constructor(deps: InventoryBacklogProviderDeps = {}) {
    this.platform = deps.platform ?? 'all';
    this.catalogs = deps.catalogs ?? (() => createGlobalWorkItemCatalogs(this.platform));
    this.trackerFor = deps.trackerFor ?? defaultTrackerFor;
  }

  async list(options: BacklogListOptions = {}): Promise<BacklogItem[]> {
    const inventory = await collectGlobalWorkItemInventory(this.catalogs());
    return inventory.items
      .filter(item => item.managed)
      .filter(item => options.state === undefined || item.state === options.state)
      .filter(item => options.executionMode === undefined || item.executionMode === options.executionMode)
      .filter(item => options.parentId === undefined || item.parentId === options.parentId)
      .filter(item => options.tag === undefined || item.tags.includes(options.tag))
      .map(toBacklogItem);
  }

  async get(id: string): Promise<BacklogItem> {
    let parsed: ReturnType<typeof parseWorkItemId>;
    try {
      parsed = parseWorkItemId(id);
    } catch {
      throw new Error(`全局 Backlog 需要规范 ID（platform:project#number）：${id}`);
    }
    const project: ProviderProjectRef = {
      platform: parsed.platform,
      projectKey: parsed.projectKey,
      ...(parsed.platform === 'gitlab' && gitLabHostOf(parsed.projectKey) ? { providerHost: gitLabHostOf(parsed.projectKey) } : {}),
      name: parsed.projectKey.split('/').filter(Boolean).at(-1) ?? parsed.projectKey,
    };
    const issue = await this.trackerFor(project).then(tracker => tracker.getIssue(parsed.issueNumber));
    const providerIssue: ProviderIssue = {
      issueNumber: issue.id,
      title: issue.title,
      description: issue.description,
      labels: issue.labels,
      state: issue.state === 'closed' ? 'closed' : 'opened',
      webUrl: issue.url,
    };
    return toBacklogItem(toGlobalWorkItem(project, providerIssue));
  }

  async planCreate(_input: BacklogCreateInput): Promise<BacklogCreatePlan> {
    throw new Error('全局 Backlog 模式不能创建工作项；请在 Git 仓库目录内或使用 --project 指定项目');
  }

  async create(_input: BacklogCreateInput): Promise<BacklogItem> {
    throw new Error('全局 Backlog 模式不能创建工作项；请在 Git 仓库目录内或使用 --project 指定项目');
  }

  async addTag(): Promise<void> {
    throw new Error('全局 Backlog 模式不能修改标签；请在 Git 仓库目录内或使用 --project 指定项目');
  }

  async removeTag(): Promise<void> {
    throw new Error('全局 Backlog 模式不能修改标签；请在 Git 仓库目录内或使用 --project 指定项目');
  }

  async applyRelationUpdate(): Promise<void> {
    throw new Error('全局 Backlog 模式不能修改关系边；请在 Git 仓库目录内或使用 --project 指定项目');
  }

  async applyRole(): Promise<void> {
    throw new Error('全局 Backlog 模式不能修改角色；请在 Git 仓库目录内或使用 --project 指定项目');
  }

  async clearRole(): Promise<void> {
    throw new Error('全局 Backlog 模式不能修改角色；请在 Git 仓库目录内或使用 --project 指定项目');
  }

  async applyExecutionBase(): Promise<void> {
    throw new Error('inventory backlog provider does not support execution base edits');
  }
  async applyPrdBaseline(): Promise<void> {
    throw new Error('inventory backlog provider does not support PRD baseline edits');
  }
  async applyMode(): Promise<void> {
    throw new Error('全局 Backlog 模式不能修改执行模式；请在 Git 仓库目录内或使用 --project 指定项目');
  }

  async initialize(): Promise<void> {
    // Credential-scoped discovery provisions no repository metadata.
  }
}
