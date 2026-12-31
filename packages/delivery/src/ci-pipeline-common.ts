import type { BuildArtifact, DeploymentPipelineVar } from './deployment.js';

export type CiPlatform = 'gitlab' | 'github';

export interface CiPipelineAdapterOptions {
  platform?: CiPlatform;
  apiBaseUrl?: string;
  token?: string;
  fetchFn?: typeof fetch;
  now?: () => Date;
}

export interface ResolvedProjectTarget {
  platform: CiPlatform;
  projectPath: string;
  owner?: string;
  repo?: string;
  host?: string;
  apiBaseUrl: string;
  token?: string;
}

export interface PipelineRunContext {
  platform: CiPlatform;
  projectPath: string;
  owner?: string;
  repo?: string;
  host?: string;
  runId?: string;
  workflow?: string;
  ref?: string;
  sha?: string;
  job?: string;
  artifactFile?: string;
  apiBaseUrl?: string;
}

export interface HeaderMap {
  [header: string]: string;
}

export interface StringMap {
  [key: string]: string;
}

type ProjectPlatform = 'github' | 'gitlab' | 'geelib';

const PROJECT_PLATFORMS: ReadonlySet<string> = new Set<ProjectPlatform>(['github', 'gitlab', 'geelib']);

export const DEFAULT_ARTIFACT_FILE = 'build-artifacts.json';
export const DEFAULT_GITHUB_BUILD_WORKFLOW = 'build.yml';
export const DEFAULT_GITHUB_DEPLOY_WORKFLOW = 'deploy.yml';

function isValidProjectKey(value: string): boolean {
  if (!value || /[#\s\x00-\x1f\x7f]/.test(value)) return false;
  const [host, ...path] = value.split('/');
  if (!host || [host, ...path].some(segment => !segment || segment === '.' || segment === '..')) return false;
  if (path.some(segment => segment.includes(':'))) return false;
  if (!host.includes(':')) return true;
  return path.length > 0 && /^[^:]+:[1-9]\d{0,4}$/.test(host) && Number(host.split(':')[1]) <= 65535;
}

/** The host a GitLab project key names, when it names one at all. */
export function gitLabProjectHost(projectKey: string): string | undefined {
  const [first] = projectKey.split('/');
  return first && first.includes('.') ? first : undefined;
}

/** Parse a `platform:projectKey` argument into its platform, project path, and optional host. */
function parseProjectArgument(
  value: string,
): { platform: ProjectPlatform; projectId: string; host?: string } | undefined {
  const separator = value.indexOf(':');
  if (separator < 0) return undefined;
  const prefix = value.slice(0, separator);
  if (!PROJECT_PLATFORMS.has(prefix)) return undefined;

  const platform = prefix as ProjectPlatform;
  const projectKey = value.slice(separator + 1);
  if (!isValidProjectKey(projectKey)) {
    throw new Error('work item project key is invalid');
  }
  if (platform === 'github' || platform === 'geelib') {
    return { platform, projectId: projectKey };
  }
  const host = gitLabProjectHost(projectKey);
  const projectId = host === undefined ? projectKey : projectKey.slice(host.length + 1);
  if (!projectId) {
    throw new Error(`GitLab project key must include a project path: ${value}`);
  }
  return { platform, projectId, host };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '');
}

export function inferPlatform(options: CiPipelineAdapterOptions, rawProject: string): CiPlatform {
  if (options.platform) return options.platform;

  const parsedArg = parseProjectArgument(rawProject.trim());
  if (parsedArg?.platform === 'github' || parsedArg?.platform === 'gitlab') {
    return parsedArg.platform;
  }

  const base = options.apiBaseUrl?.toLowerCase() ?? '';
  if (base.includes('github')) return 'github';
  if (base.includes('gitlab')) return 'gitlab';

  if ((process.env.GITHUB_TOKEN || process.env.GH_TOKEN) && !process.env.GITLAB_TOKEN) {
    return 'github';
  }
  if (process.env.GITLAB_TOKEN || process.env.GITLAB_URL) {
    return 'gitlab';
  }

  return 'gitlab';
}

export function resolveGitLabApiBaseUrl(explicitBaseUrl?: string, projectHost?: string): string {
  const configured = explicitBaseUrl?.trim();
  if (configured) {
    const clean = stripTrailingSlashes(configured);
    if (clean.endsWith('/api/v4')) return clean;
    try {
      const url = new URL(clean);
      if (url.pathname === '/' || url.pathname === '') {
        return `${clean}/api/v4`;
      }
      return clean;
    } catch {
      return clean;
    }
  }

  if (projectHost) {
    return `https://${projectHost}/api/v4`;
  }

  const envUrl = process.env.GITLAB_URL?.trim();
  if (envUrl) {
    const withScheme = /^https?:\/\//i.test(envUrl) ? envUrl : `https://${envUrl}`;
    const clean = stripTrailingSlashes(withScheme);
    return clean.endsWith('/api/v4') ? clean : `${clean}/api/v4`;
  }

  return 'https://gitlab.com/api/v4';
}

export function resolveGitHubApiBaseUrl(explicitBaseUrl?: string): string {
  const configured = explicitBaseUrl?.trim() || process.env.GITHUB_API_URL?.trim();
  if (configured) {
    return stripTrailingSlashes(configured);
  }
  return 'https://api.github.com';
}

export function resolveToken(platform: CiPlatform, explicitToken?: string): string | undefined {
  const trimmed = explicitToken?.trim();
  if (trimmed) return trimmed;
  if (platform === 'gitlab') {
    return process.env.GITLAB_TOKEN?.trim() || undefined;
  }
  return process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim() || undefined;
}

export function resolveProjectTarget(
  rawProject: string,
  options: CiPipelineAdapterOptions,
): ResolvedProjectTarget {
  const trimmed = rawProject.trim();
  if (!trimmed) {
    throw new Error('Project identifier must not be empty');
  }

  const platform = inferPlatform(options, trimmed);
  const parsedArg = parseProjectArgument(trimmed);
  const rawPath = parsedArg ? parsedArg.projectId : trimmed;
  const cleanPath = rawPath.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  if (!cleanPath) {
    throw new Error(`Invalid ${platform} project identifier: '${rawProject}'`);
  }

  if (platform === 'github') {
    const segments = cleanPath.split('/').filter(Boolean);
    if (segments.length !== 2) {
      throw new Error(`GitHub project must use 'owner/repo' format (got '${rawProject}')`);
    }
    const [owner, repo] = segments;
    return {
      platform,
      projectPath: `${owner}/${repo}`,
      owner,
      repo,
      apiBaseUrl: resolveGitHubApiBaseUrl(options.apiBaseUrl),
      token: resolveToken('github', options.token),
    };
  }

  const hostFromArg = parsedArg?.host;
  const hostFromPath = !hostFromArg ? gitLabProjectHost(cleanPath) : undefined;
  const host = hostFromArg ?? hostFromPath;
  const projectPath = hostFromPath ? cleanPath.slice(hostFromPath.length + 1) : cleanPath;
  if (!projectPath) {
    throw new Error(`GitLab project must include a project path (got '${rawProject}')`);
  }

  return {
    platform,
    projectPath,
    ...(host ? { host } : {}),
    apiBaseUrl: resolveGitLabApiBaseUrl(options.apiBaseUrl, host),
    token: resolveToken('gitlab', options.token),
  };
}

export function buildAuthHeaders(platform: CiPlatform, token?: string, includeJsonBody = false): HeaderMap {
  const headers: HeaderMap = {
    Accept: platform === 'github' ? 'application/vnd.github+json' : 'application/json',
  };
  if (platform === 'github') {
    headers['X-GitHub-Api-Version'] = '2022-11-28';
    if (token) headers.Authorization = `Bearer ${token}`;
  } else if (token) {
    headers['PRIVATE-TOKEN'] = token;
  }
  if (includeJsonBody) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

export function encodeArtifactSegments(artifactFile: string): string {
  return artifactFile
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean)
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

function appendQueryParams(baseId: string, params: ReadonlyArray<[string, string | undefined]>): string {
  const search = new URLSearchParams();
  for (const [key, value] of params) {
    if (value !== undefined && value.length > 0) {
      search.set(key, value);
    }
  }
  const encoded = search.toString();
  return encoded ? `${baseId}?${encoded}` : baseId;
}

export function encodeRunId(ctx: PipelineRunContext): string {
  if (ctx.platform === 'gitlab') {
    const projectToken = ctx.host ? `${ctx.host}/${ctx.projectPath}` : ctx.projectPath;
    return appendQueryParams(
      `gitlab:${encodeURIComponent(projectToken)}:${ctx.runId ?? ''}`,
      [
        ['job', ctx.job],
        ['artifactFile', ctx.artifactFile],
      ],
    );
  }
  const projectToken = encodeURIComponent(ctx.projectPath);
  if (ctx.runId) {
    return appendQueryParams(
      `github:${projectToken}:run:${ctx.runId}`,
      [
        ['workflow', ctx.workflow],
        ['artifactFile', ctx.artifactFile],
      ],
    );
  }
  return appendQueryParams(
    `github:${projectToken}:workflow:${encodeURIComponent(ctx.workflow ?? DEFAULT_GITHUB_BUILD_WORKFLOW)}`,
    [
      ['ref', ctx.ref],
      ['sha', ctx.sha],
      ['artifactFile', ctx.artifactFile],
    ],
  );
}

export function decodeRunId(
  id: string,
  cache: ReadonlyMap<string, PipelineRunContext>,
): PipelineRunContext {
  const cached = cache.get(id);
  if (cached) return cached;

  const qIndex = id.indexOf('?');
  const core = qIndex >= 0 ? id.slice(0, qIndex) : id;
  const search = qIndex >= 0 ? new URLSearchParams(id.slice(qIndex + 1)) : new URLSearchParams();
  const parts = core.split(':');

  if (parts[0] === 'gitlab' && parts.length === 3 && parts[1] && parts[2]) {
    const rawProject = decodeURIComponent(parts[1]);
    const host = gitLabProjectHost(rawProject);
    const projectPath = host ? rawProject.slice(host.length + 1) : rawProject;
    return {
      platform: 'gitlab',
      projectPath,
      ...(host ? { host } : {}),
      runId: parts[2],
      job: search.get('job') ?? undefined,
      artifactFile: search.get('artifactFile') ?? undefined,
    };
  }

  if (parts[0] === 'github' && parts.length === 4 && parts[1] && parts[3]) {
    const projectPath = decodeURIComponent(parts[1]);
    const [owner, repo] = projectPath.split('/');
    if (!owner || !repo) {
      throw new Error(`Invalid GitHub pipeline ID '${id}': missing owner/repo`);
    }
    if (parts[2] === 'run') {
      return {
        platform: 'github',
        projectPath,
        owner,
        repo,
        runId: parts[3],
        workflow: search.get('workflow') ?? undefined,
        artifactFile: search.get('artifactFile') ?? undefined,
      };
    }
    if (parts[2] === 'workflow') {
      return {
        platform: 'github',
        projectPath,
        owner,
        repo,
        workflow: decodeURIComponent(parts[3]),
        ref: search.get('ref') ?? undefined,
        sha: search.get('sha') ?? undefined,
        artifactFile: search.get('artifactFile') ?? undefined,
      };
    }
  }

  throw new Error(`Unrecognized CI pipeline run ID '${id}'`);
}

export async function readResponseTextSafe(response: Response): Promise<string> {
  try {
    if (typeof response.text === 'function') {
      return (await response.text()).trim();
    }
  } catch {
    // Ignore secondary errors while formatting HTTP failure context.
  }
  return '';
}

export async function parseResponseJson<T>(response: Response, label: string): Promise<T> {
  if (typeof response.json === 'function') {
    return (await response.json()) as T;
  }
  const text = await readResponseTextSafe(response);
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new Error(`Invalid JSON from ${label}: ${errorMessage(error)}`);
  }
}

export async function parseOptionalResponseJson<T>(response: Response): Promise<T | undefined> {
  if (response.status === 204) return undefined;
  if (typeof response.text === 'function') {
    const raw = (await response.text()).trim();
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }
  if (typeof response.json === 'function') {
    try {
      return (await response.json()) as T;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function resolveDeployVars(
  environment: string,
  sha: string,
  extraVars?: ReadonlyArray<DeploymentPipelineVar>,
  artifacts?: ReadonlyArray<BuildArtifact>,
): DeploymentPipelineVar[] {
  const byKey = new Map<string, string>();
  for (const entry of extraVars ?? []) {
    if (entry.key) {
      byKey.set(entry.key, entry.value);
    }
  }
  byKey.set('DEPLOY_ENV', environment);
  byKey.set('DEPLOY_SHA', sha);
  if (artifacts && artifacts.length > 0) {
    byKey.set('DEPLOY_ARTIFACTS', JSON.stringify(artifacts));
  }
  return [...byKey.entries()].map(([key, value]) => ({ key, value }));
}

export function varsToInputObject(vars: ReadonlyArray<DeploymentPipelineVar>): StringMap {
  const result: StringMap = {};
  for (const entry of vars) {
    result[entry.key] = entry.value;
  }
  return result;
}

export function findVarValue(
  vars: ReadonlyArray<DeploymentPipelineVar> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!vars) return undefined;
  for (const candidateKey of keys) {
    const found = vars.find(entry => entry.key === candidateKey)?.value?.trim();
    if (found) return found;
  }
  return undefined;
}

export function formatHttpError(platformLabel: string, action: string, response: Response, detail: string): string {
  return `${platformLabel} ${action} failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`;
}
