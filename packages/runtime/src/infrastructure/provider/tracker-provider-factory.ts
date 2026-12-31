import { execFileSync } from 'node:child_process';
import { Octokit } from '@octokit/rest';
import { GeelibClient } from '../geelib/client.js';
import { GeelibProviderCatalog } from './catalogs.js';
import { GitHubClient } from '../github/client.js';
import { GitLabClient } from '../gitlab/index.js';
import {
  resolveGitHubRepository,
  resolveGitLabProject,
  resolveRemoteTarget,
} from '../tracker/resolver.js';
import {
  resolveTrackerTarget,
  type TrackerPlatform,
  type TrackerTargetCredentials,
} from '../tracker/target.js';
import { getGlabToken, listGlabTokens, type GlabTokenConfig } from '../gitlab/glab-config.js';
import type { TrackerProvider } from '../../domain/tracker/types.js';
import type { ManagementProviderBundle, ProviderBundle, ProviderBundleOptions } from './providers.js';
import {
  GitHubProviderCatalog,
  GitLabProviderCatalog,
  type GitHubCatalogIssue,
  type GitHubCatalogProject,
} from './catalogs.js';
import type { ProviderAccountIdentity, ProviderAccountIdentityFailure, ProviderCatalog, ProviderIssue } from '../../domain/work-item/provider-types.js';
import type { WorkItemPlatform } from '../../domain/work-item/types.js';
import { canonicalProjectKey } from '../../domain/work-item/identity.js';
import { normalizeGitLabHost } from '../../shared/gitlab-project.js';

function readGhToken(): string | null {
  try {
    const token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', timeout: 5_000 }).trim();
    return token || null;
  } catch {
    return null;
  }
}

function resolveGitHubToken(): string {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? readGhToken();
  if (!token) {
    throw new Error('GitHub authentication is required. Set GITHUB_TOKEN/GH_TOKEN or authenticate with gh auth login.');
  }
  return token;
}

function resolveGitLabAuth(preferredHost?: string): { url: string; token: string } {
  const envUrl = process.env.GITLAB_URL;
  const envToken = process.env.GITLAB_TOKEN;
  const requestedHost = preferredHost || envUrl ? normalizeGitLabHost(preferredHost ?? envUrl) : undefined;
  if (envToken) {
    const envHost = normalizeGitLabHost(envUrl);
    if (requestedHost && requestedHost !== envHost) {
      throw new Error(`GITLAB_TOKEN host ${envHost} does not match requested GitLab host ${requestedHost}`);
    }
    return { url: gitLabUrl(envUrl), token: envToken };
  }

  const glab = getGlabToken(requestedHost);
  if (!glab || (requestedHost && normalizeGitLabHost(glab.host) !== requestedHost)) {
    throw new Error(`GitLab authentication requires a matching glab token for host ${requestedHost ?? 'default'}`);
  }

  const url = gitLabUrl(glab.apiHost);
  return { url, token: glab.token };
}

function gitLabUrl(preferredHost?: string): string {
  const host = preferredHost ?? 'gitlab.com';
  return /^https?:\/\//i.test(host) ? host : `https://${host}`;
}

export async function createGitHubTracker(repo?: string, cwd?: string): Promise<GitHubClient> {
  const project = repo ?? process.env.GITHUB_REPOSITORY ?? await resolveGitHubRepository(cwd);
  if (!project) {
    throw new Error('Could not determine GitHub repository. Pass owner/repo or run inside a GitHub repository.');
  }
  return new GitHubClient({ repo: project, auth: resolveGitHubToken() });
}

export async function createGitLabTracker(projectId?: string, cwd?: string, preferredHost?: string): Promise<GitLabClient> {
  const project = projectId ?? await resolveGitLabProject(cwd);
  if (!project) {
    throw new Error('Could not determine GitLab project. Pass the project path or run inside a GitLab repository.');
  }
  const auth = resolveGitLabAuth(preferredHost);
  return new GitLabClient({ url: auth.url, token: auth.token, projectId: project });
}

export type { TrackerPlatform } from '../tracker/target.js';
export type { ManagementProviderBundle } from './providers.js';
export type GlobalTrackerPlatform = TrackerPlatform | 'all';

export interface GlobalWorkItemCatalogDependencies {
  env: Record<string, string | undefined>;
  readGhToken(): string | null;
  listGlabTokens(): GlabTokenConfig[];
  createGitHubCatalog(token: string): ProviderCatalog;
  createGitLabCatalog(host: string, url: string, token: string): ProviderCatalog;
  /** Optional so hand-built dependency sets from before geelib keep compiling. */
  createGeelibCatalog?(auth: { userMail: string; token: string; baseUrl: string }): ProviderCatalog;
  /** Catalogs supplied by installed provider plugins. */
  listProviderCatalogs?: () => readonly ProviderCatalog[];
}

export function createGlobalWorkItemCatalogs(
  platform: GlobalTrackerPlatform = 'all',
  dependencies: GlobalWorkItemCatalogDependencies = defaultCatalogDependencies(),
  pluginCatalogs: readonly ProviderCatalog[] = dependencies.listProviderCatalogs?.() ?? [],
): ProviderCatalog[] {
  const catalogs: ProviderCatalog[] = [];
  let missingPlatformError: string | undefined;
  if (platform === 'all' || platform === 'github') {
    const token = dependencies.env.GITHUB_TOKEN ?? dependencies.env.GH_TOKEN ?? dependencies.readGhToken();
    if (token) catalogs.push(dependencies.createGitHubCatalog(token));
    else if (platform === 'github') missingPlatformError = 'GitHub authentication is required. Set GITHUB_TOKEN/GH_TOKEN or authenticate with gh auth login.';
  }
  if (platform === 'all' || platform === 'gitlab') {
    const configured = configuredGitLabTokens(dependencies.env, dependencies.listGlabTokens());
    catalogs.push(...configured.map(entry => dependencies.createGitLabCatalog(entry.host, entry.url, entry.token)));
    if (configured.length === 0 && platform === 'gitlab') {
      missingPlatformError = 'GitLab authentication is required. Set GITLAB_TOKEN or authenticate with glab auth login.';
    }
  }
  if (platform === 'all' || platform === 'geelib') {
    const auth = resolveGeelibAuth(dependencies.env);
    if (auth && dependencies.createGeelibCatalog) catalogs.push(dependencies.createGeelibCatalog(auth));
    else if (platform === 'geelib') {
      missingPlatformError = dependencies.createGeelibCatalog
        ? 'Geelib authentication is required. Set GELIB_TOKEN and GELIB_USER_MAIL.'
        : 'Geelib catalog support is not wired into this dependency set.';
    }
  }
  catalogs.push(...pluginCatalogs.filter(catalog => platform === 'all' || catalog.platform === platform));
  if (catalogs.length === 0) {
    throw new Error(missingPlatformError ?? 'Provider authentication is required. Configure a provider connector.');
  }
  return catalogs;
}

export interface ProviderAccountIdentityResolution {
  /** One slot per catalog, in catalog order. `undefined` when the account is unverified. */
  identities: Array<ProviderAccountIdentity | undefined>;
  failures: ProviderAccountIdentityFailure[];
}

/**
 * Resolve the authenticated account behind every catalog.
 *
 * A catalog whose account cannot be verified is reported as a failure: the
 * other catalogs still resolve, so one broken provider never hides the rest.
 * The namespace of an inventory store identifies the whole account set, so a
 * partially verified set must not be published — `verifiedInventoryNamespace`
 * enforces that for the callers.
 */
export async function resolveProviderAccountIdentities(
  catalogs: readonly ProviderCatalog[],
): Promise<ProviderAccountIdentityResolution> {
  const identities: Array<ProviderAccountIdentity | undefined> = new Array(catalogs.length).fill(undefined);
  const failures: ProviderAccountIdentityFailure[] = [];
  await Promise.all(catalogs.map(async (catalog, index) => {
    try {
      if (!catalog.getAccountIdentity) throw new Error(`Verified ${catalog.platform} account identity is unavailable for ${catalog.scopeKey}`);
      const identity = await catalog.getAccountIdentity();
      identities[index] = {
        ...identity,
        ...(catalog.providerPluginId ? { providerPluginId: catalog.providerPluginId } : {}),
        ...(catalog.connectorId ? { connectorId: catalog.connectorId } : {}),
      };
    } catch (error) {
      failures.push({
        platform: catalog.platform,
        providerPluginId: catalog.providerPluginId,
        connectorId: catalog.connectorId,
        scopeKey: catalog.scopeKey,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }));
  return { identities, failures };
}

/**
 * Report which providers are configured. Only consulted when the platform has
 * to be inferred from a project key, so the `gh` lookup stays off the hot
 * path of git-backed commands.
 */
function detectTrackerCredentials(env: NodeJS.ProcessEnv = process.env): TrackerTargetCredentials {
  return {
    github: Boolean(env.GITHUB_TOKEN ?? env.GH_TOKEN ?? readGhToken()),
    gitlab: Boolean(env.GITLAB_TOKEN) || listGlabTokens().length > 0,
    geelib: Boolean(env.GELIB_TOKEN && env.GELIB_USER_MAIL),
  };
}

/**
 * The Geelib OpenAPI authenticates per request with the account mail and a
 * signed timestamp, so a token alone is not enough — AFK reads both from the
 * environment, mirroring the GITLAB_TOKEN/GITLAB_URL convention.
 */
function resolveGeelibAuth(env: NodeJS.ProcessEnv = process.env): { userMail: string; token: string; baseUrl: string } | undefined {
  const token = env.GELIB_TOKEN;
  const userMail = env.GELIB_USER_MAIL;
  if (!token?.trim() || !userMail?.trim()) return undefined;
  return { userMail, token, baseUrl: env.GELIB_URL?.trim() || 'https://geelib.qihoo.net' };
}

/**
 * Create the tracker client for one command invocation.
 *
 * The target platform and project are resolved from the explicit arguments,
 * the `AFK_TRACKER_*` environment variables, or the `origin` remote of the
 * working directory — in that order. A directory that is not a git
 * repository is therefore usable as soon as the target is configured.
 */
export async function createTracker(
  projectId?: string,
  cwd?: string,
  platform?: TrackerPlatform,
  preferredHost?: string,
): Promise<TrackerProvider> {
  const target = await resolveTrackerTarget({
    project: projectId,
    platform,
    cwd,
    credentials: () => detectTrackerCredentials(),
  });
  if (target.platform === 'geelib') {
    return createGeelibTracker(target.projectId);
  }
  return target.platform === 'github'
    ? createGitHubTracker(target.projectId, cwd)
    : createGitLabTracker(target.projectId, cwd, preferredHost);
}

/**
 * The geelib tracker for one numeric project id, built from the environment
 * credentials. Separate from `createTracker` so the inventory provider can
 * route a geelib project without re-resolving a target from the git remote,
 * which a geelib-backed repository never names.
 */
export async function createGeelibTracker(projectId: string): Promise<TrackerProvider> {
  const auth = resolveGeelibAuth();
  if (!auth) {
    throw new Error('Geelib authentication is required. Set GELIB_TOKEN and GELIB_USER_MAIL (and GELIB_URL for a non-default instance).');
  }
  const subId = Number(projectId);
  if (!Number.isSafeInteger(subId) || subId <= 0) throw new Error(`geelib project key must be the numeric project id: ${projectId}`);
  return new GeelibClient({ ...auth, subId });
}

/**
 * The git-platform tracker for the change channel of a geelib item.
 *
 * Hybrid mode: a geelib work item's change requests live on the git platform
 * that hosts the repository, not on geelib. The tracker is therefore resolved
 * from the `origin` remote of the repository — the execution checkout first,
 * then the directory the run was invoked from (a first attempt has no
 * checkout yet). A directory pair without such a remote cannot publish a
 * change request, and that is a readable error rather than a silent fall
 * back to the refusing channel.
 */
export async function createGeelibChangesTracker(repositoryRoot?: string, invocationRoot?: string): Promise<TrackerProvider> {
  const directories = [repositoryRoot, invocationRoot].filter((directory): directory is string => Boolean(directory));
  for (const directory of directories) {
    const remote = await resolveRemoteTarget(directory);
    if (!remote) continue;
    return remote.platform === 'github'
      ? createGitHubTracker(remote.projectId, directory)
      : createGitLabTracker(remote.projectId, directory, remote.host);
  }
  throw new Error(
    "A geelib work item's change requests live on the git platform that hosts the repository, "
    + `but no origin remote pointing at GitHub or GitLab was found in: ${directories.join(', ') || '(no directory given)'}. `
    + 'Run inside the hosted repository checkout, or add its remote (git remote add origin <url>) to the execution repository.',
  );
}

export async function createWorkflowProviders(
  projectId?: string,
  cwd = process.cwd(),
  options?: ProviderBundleOptions,
  platform?: TrackerPlatform,
  preferredHost?: string,
): Promise<ProviderBundle> {
  const { assembleProviders } = await import('./assembly.js');
  return (await assembleProviders({ projectId, cwd, platform, providerHost: preferredHost, options })).providers;
}

export async function createManagementProviders(
  projectId?: string,
  cwd = process.cwd(),
  platform?: TrackerPlatform,
  preferredHost?: string,
  plugins?: {
    listProviders(capability: 'tracker.provider'): string[];
    getTrackerProvider(name: string): TrackerProvider | undefined;
  },
  providerName?: string,
): Promise<ManagementProviderBundle> {
  const { assembleProviders } = await import('./assembly.js');
  return (await assembleProviders({ projectId, cwd, platform, providerHost: preferredHost, providerName, plugins })).management;
}

function defaultCatalogDependencies(): GlobalWorkItemCatalogDependencies {
  return {
    env: process.env,
    readGhToken,
    listGlabTokens,
    createGitHubCatalog: createGitHubProviderCatalog,
    createGitLabCatalog: createGitLabProviderCatalog,
    createGeelibCatalog: createGeelibProviderCatalog,
  };
}

function configuredGitLabTokens(
  env: Record<string, string | undefined>,
  glabTokens: GlabTokenConfig[],
): Array<{ host: string; url: string; token: string }> {
  const configured = [
    ...(env.GITLAB_TOKEN ? [{ host: new URL(normalizeProviderUrl(env.GITLAB_URL ?? 'https://gitlab.com')).host,
      url: env.GITLAB_URL ?? 'https://gitlab.com', token: env.GITLAB_TOKEN }] : []),
    ...glabTokens.map(entry => ({
      host: new URL(normalizeProviderUrl(entry.host)).host,
      url: `${entry.apiProtocol}://${entry.apiHost}`,
      token: entry.token,
    })),
  ];
  const unique = new Map<string, { host: string; url: string; token: string }>();
  for (const entry of configured) {
    const url = normalizeProviderUrl(entry.url);
    if (!unique.has(entry.host)) unique.set(entry.host, { host: entry.host, url, token: entry.token });
  }
  return [...unique.values()].sort((left, right) => left.host.localeCompare(right.host));
}

function createGeelibProviderCatalog(auth: { userMail: string; token: string; baseUrl: string }): ProviderCatalog {
  const client = new GeelibClient({ ...auth, subId: 0 });
  return new GeelibProviderCatalog(client, new URL(auth.baseUrl).host);
}

function createGitHubProviderCatalog(token: string): ProviderCatalog {
  const client = new Octokit({ auth: token, userAgent: 'afk v1' });
  const catalog = new GitHubProviderCatalog({
    async listProjectsPage(page, perPage): Promise<GitHubCatalogProject[]> {
      const response = await client.repos.listForAuthenticatedUser({
        affiliation: 'owner,collaborator,organization_member',
        visibility: 'all',
        sort: 'full_name',
        direction: 'asc',
        page,
        per_page: perPage,
      });
      return response.data.map(project => ({
        id: project.id,
        fullName: project.full_name,
        name: project.name,
        disabled: project.disabled,
        defaultBranch: project.default_branch,
        webUrl: project.html_url,
        ...(project.description ? { description: project.description } : {}),
        ...(project.language ? { language: project.language } : {}),
        visibility: project.private ? 'private' : 'public',
        ...(project.license?.spdx_id && project.license.spdx_id !== 'NOASSERTION'
          ? { license: project.license.spdx_id }
          : project.license?.name ? { license: project.license.name } : {}),
        ...(typeof project.stargazers_count === 'number' ? { stars: project.stargazers_count } : {}),
        ...(typeof project.forks_count === 'number' ? { forks: project.forks_count } : {}),
        ...(typeof project.open_issues_count === 'number' ? { openIssueCount: project.open_issues_count } : {}),
        ...(project.pushed_at ?? project.updated_at ? { updatedAt: String(project.pushed_at ?? project.updated_at) } : {}),
      }));
    },
    async listIssuesPage(projectKey, page, perPage): Promise<GitHubCatalogIssue[]> {
      const [owner, repo] = projectKey.split('/');
      if (!owner || !repo) throw new Error(`Invalid GitHub repository: ${projectKey}`);
      const response = await client.issues.listForRepo({ owner, repo, state: 'all', page, per_page: perPage });
      return response.data.map(issue => ({
        number: issue.number,
        title: issue.title,
        body: issue.body ?? null,
        labels: issue.labels.map(label => typeof label === 'string' ? label : label.name ?? ''),
        state: issue.state === 'closed' ? 'closed' : 'open',
        webUrl: issue.html_url,
        updatedAt: issue.updated_at,
        pullRequest: 'pull_request' in issue,
      }));
    },
  });
  return Object.assign(catalog, {
    getWorkItem: async (projectPath: string, issueNumber: number) => {
      const [owner, repo] = projectPath.split('/');
      const [{ data: repository }, { data: issue }] = await Promise.all([
        client.repos.get({ owner, repo }),
        client.issues.get({ owner, repo, issue_number: issueNumber }),
      ]);
      if (issue.pull_request) throw new Error(`${projectPath}#${issueNumber} is a pull request`);
      return {
        project: {
          platform: 'github' as const, projectKey: repository.full_name, name: repository.name,
          providerProjectId: String(repository.id), defaultBranch: repository.default_branch, webUrl: repository.html_url,
        },
        issue: {
          issueNumber: issue.number, title: issue.title, description: issue.body ?? undefined,
          labels: issue.labels.map(label => typeof label === 'string' ? label : label.name ?? ''),
          state: issue.state === 'closed' ? 'closed' : 'opened', webUrl: issue.html_url, updatedAt: issue.updated_at,
        } satisfies ProviderIssue,
      };
    },
    getAccountIdentity: async (): Promise<ProviderAccountIdentity> => {
      const response = await client.users.getAuthenticated();
      return { platform: 'github', host: 'github.com', accountId: String(response.data.id) };
    },
  });
}

function createGitLabProviderCatalog(host: string, url: string, token: string): ProviderCatalog {
  const baseUrl = normalizeProviderUrl(url);
  const catalog = new GitLabProviderCatalog(host, {
    listProjectsPage: (page, perPage) => fetchGitLabPage<GitLabProjectResponse>(
      baseUrl,
      token,
      '/api/v4/projects',
      { membership: 'true', order_by: 'path', sort: 'asc', page: String(page), per_page: String(perPage) },
    ).then(projects => projects.map(project => ({
      id: project.id,
      pathWithNamespace: project.path_with_namespace,
      name: project.name,
      defaultBranch: project.default_branch ?? undefined,
      webUrl: project.web_url,
      ...(project.description ? { description: project.description } : {}),
      ...(project.visibility === 'public' || project.visibility === 'private' || project.visibility === 'internal'
        ? { visibility: project.visibility }
        : {}),
      ...(typeof project.star_count === 'number' ? { stars: project.star_count } : {}),
      ...(typeof project.forks_count === 'number' ? { forks: project.forks_count } : {}),
      ...(typeof project.open_issues_count === 'number' ? { openIssueCount: project.open_issues_count } : {}),
      ...(project.last_activity_at ? { updatedAt: project.last_activity_at } : {}),
    }))),
    listIssuesPage: (projectId, page, perPage) => fetchGitLabPage<GitLabIssueResponse>(
      baseUrl,
      token,
      `/api/v4/projects/${encodeURIComponent(projectId)}/issues`,
      { scope: 'all', state: 'all', page: String(page), per_page: String(perPage) },
    ).then(issues => issues.map(issue => ({
      iid: issue.iid,
      title: issue.title,
      description: issue.description,
      labels: issue.labels,
      state: issue.state,
      webUrl: issue.web_url,
      updatedAt: issue.updated_at,
    }))),
  });
  return Object.assign(catalog, {
    getWorkItem: async (projectPath: string, issueNumber: number) => {
      const projectEndpoint = `/api/v4/projects/${encodeURIComponent(projectPath)}`;
      const [project, issue] = await Promise.all([
        fetchGitLabObject<GitLabProjectResponse>(baseUrl, token, projectEndpoint, {}),
        fetchGitLabObject<GitLabIssueResponse>(baseUrl, token, `${projectEndpoint}/issues/${issueNumber}`, {}),
      ]);
      return {
        project: {
          platform: 'gitlab' as const, projectKey: canonicalProjectKey('gitlab', project.path_with_namespace, catalog.scopeKey),
          providerHost: catalog.scopeKey, providerProjectId: String(project.id), name: project.name,
          defaultBranch: project.default_branch ?? undefined, webUrl: project.web_url,
        },
        issue: {
          issueNumber: issue.iid, title: issue.title, description: issue.description ?? undefined,
          labels: issue.labels, state: issue.state, webUrl: issue.web_url, updatedAt: issue.updated_at,
        } satisfies ProviderIssue,
      };
    },
    getAccountIdentity: async (): Promise<ProviderAccountIdentity> => {
      const user = await fetchGitLabObject<GitLabUserResponse>(baseUrl, token, '/api/v4/user', {});
      if (!user || user.id === undefined) throw new Error(`GitLab account identity is unavailable for ${host}`);
      return { platform: 'gitlab', host, accountId: String(user.id) };
    },
  });
}

interface GitLabProjectResponse {
  id: number;
  path_with_namespace: string;
  name: string;
  default_branch: string | null;
  web_url: string;
  description?: string | null;
  visibility?: 'public' | 'internal' | 'private';
  star_count?: number;
  forks_count?: number;
  open_issues_count?: number;
  last_activity_at?: string;
}

interface GitLabIssueResponse {
  iid: number;
  title: string;
  description: string | null;
  labels: string[];
  state: 'opened' | 'closed';
  web_url: string;
  updated_at?: string;
}

interface GitLabUserResponse {
  id: number;
}

async function fetchGitLabPage<T>(
  baseUrl: string,
  token: string,
  pathname: string,
  query: Record<string, string>,
): Promise<T[]> {
  const target = new URL(pathname, `${baseUrl}/`);
  for (const [key, value] of Object.entries(query)) target.searchParams.set(key, value);
  const response = await fetch(target, { headers: { 'PRIVATE-TOKEN': token } });
  if (!response.ok) throw new Error(`GitLab API HTTP ${response.status}: ${response.statusText}`);
  return response.json() as Promise<T[]>;
}

async function fetchGitLabObject<T>(
  baseUrl: string,
  token: string,
  pathname: string,
  query: Record<string, string>,
): Promise<T> {
  const target = new URL(pathname, `${baseUrl}/`);
  for (const [key, value] of Object.entries(query)) target.searchParams.set(key, value);
  const response = await fetch(target, { headers: { 'PRIVATE-TOKEN': token } });
  if (!response.ok) throw new Error(`GitLab API HTTP ${response.status}: ${response.statusText}`);
  return response.json() as Promise<T>;
}

function normalizeProviderUrl(value: string): string {
  const url = new URL(value.includes('://') ? value : `https://${value}`);
  return url.origin;
}
