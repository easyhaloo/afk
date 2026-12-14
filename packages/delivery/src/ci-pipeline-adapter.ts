import { basename } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import {
  parseBuildArtifactsFromFileContent,
  type BuildArtifact,
  type BuildProviderPort,
  type BuildStartInput,
  type BuildStatusResult,
  type DeploymentPipelineVar,
  type DeploymentProviderPort,
  type DeploymentRollbackInput,
  type DeploymentRollbackResult,
  type DeploymentSnapshotInput,
  type DeploymentStartInput,
  type DeploymentStatusResult,
  type EnvironmentVersionSnapshot,
} from './deployment.js';

export type CiPlatform = 'gitlab' | 'github';

export interface CiPipelineAdapterOptions {
  platform?: CiPlatform;
  apiBaseUrl?: string;
  token?: string;
  fetchFn?: typeof fetch;
  now?: () => Date;
}

interface ResolvedProjectTarget {
  platform: CiPlatform;
  projectPath: string;
  owner?: string;
  repo?: string;
  host?: string;
  apiBaseUrl: string;
  token?: string;
}

interface PipelineRunContext {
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

interface GitLabPipelineResponse {
  id: number;
  status?: string;
  web_url?: string;
  ref?: string;
  sha?: string;
  failure_reason?: string;
}

interface GitLabJobResponse {
  id: number;
  name: string;
  status: string;
  stage?: string;
  failure_reason?: string;
  artifacts_file?: { filename?: string };
  artifacts?: Array<{ filename?: string }>;
}

interface GitLabDeploymentRecord {
  id?: number;
  sha?: string;
  ref?: string;
  status?: string;
  deployable?: {
    pipeline?: { id?: number; sha?: string; ref?: string };
    commit?: { id?: string };
  };
}

interface GitLabEnvironmentResponse {
  id: number;
  name: string;
  last_deployment?: GitLabDeploymentRecord;
}

interface GitHubDispatchResponse {
  workflow_run_id?: number;
  id?: number;
}

interface GitHubWorkflowRunResponse {
  id: number;
  status?: string;
  conclusion?: string | null;
  html_url?: string;
  head_sha?: string;
  head_branch?: string;
}

interface GitHubWorkflowRunsEnvelope {
  workflow_runs?: GitHubWorkflowRunResponse[];
}

interface GitHubWorkflowJobResponse {
  id: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
}

interface GitHubWorkflowJobsEnvelope {
  jobs?: GitHubWorkflowJobResponse[];
}

interface GitHubArtifactEntry {
  id: number;
  name: string;
  archive_download_url?: string;
  expired?: boolean;
}

interface GitHubArtifactsEnvelope {
  artifacts?: GitHubArtifactEntry[];
}

interface GitHubDeploymentResponse {
  id: number;
  sha?: string;
  ref?: string;
  environment?: string;
  payload?: { digest?: unknown; imageDigest?: unknown } | string;
}

interface HeaderMap {
  [header: string]: string;
}

interface StringMap {
  [key: string]: string;
}

type ProjectPlatform = 'github' | 'gitlab' | 'geelib';

const PROJECT_PLATFORMS: ReadonlySet<string> = new Set<ProjectPlatform>(['github', 'gitlab', 'geelib']);

function isValidProjectKey(value: string): boolean {
  if (!value || /[#\s\x00-\x1f\x7f]/.test(value)) return false;
  const [host, ...path] = value.split('/');
  if (!host || [host, ...path].some(segment => !segment || segment === '.' || segment === '..')) return false;
  if (path.some(segment => segment.includes(':'))) return false;
  if (!host.includes(':')) return true;
  return path.length > 0 && /^[^:]+:[1-9]\d{0,4}$/.test(host) && Number(host.split(':')[1]) <= 65535;
}

/** The host a GitLab project key names, when it names one at all. */
function gitLabProjectHost(projectKey: string): string | undefined {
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

const DEFAULT_ARTIFACT_FILE = 'build-artifacts.json';
const DEFAULT_GITHUB_BUILD_WORKFLOW = 'build.yml';
const DEFAULT_GITHUB_DEPLOY_WORKFLOW = 'deploy.yml';

const GITLAB_RUNNING_STATUSES = new Set([
  'created',
  'waiting_for_resource',
  'preparing',
  'pending',
  'running',
  'scheduled',
  'manual',
  'waiting_for_callback',
]);

const GITLAB_INFRA_FAILURE_REASONS = new Set([
  'runner_system_failure',
  'api_failure',
  'stuck_or_timeout_failure',
  'job_execution_timeout',
  'scheduler_failure',
  'data_integrity_failure',
  'runner_unsupported',
  'stale_schedule',
  'archived_failure',
  'unmet_prerequisites',
  'forward_deployment_failure',
  'missing_dependency_failure',
  'project_deleted',
  'user_blocked',
]);

const GITHUB_INFRA_CONCLUSIONS = new Set([
  'timed_out',
  'cancelled',
  'startup_failure',
  'stale',
  'action_required',
]);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '');
}

function inferPlatform(options: CiPipelineAdapterOptions, rawProject: string): CiPlatform {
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

function resolveGitLabApiBaseUrl(explicitBaseUrl?: string, projectHost?: string): string {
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

function resolveGitHubApiBaseUrl(explicitBaseUrl?: string): string {
  const configured = explicitBaseUrl?.trim() || process.env.GITHUB_API_URL?.trim();
  if (configured) {
    return stripTrailingSlashes(configured);
  }
  return 'https://api.github.com';
}

function resolveToken(platform: CiPlatform, explicitToken?: string): string | undefined {
  const trimmed = explicitToken?.trim();
  if (trimmed) return trimmed;
  if (platform === 'gitlab') {
    return process.env.GITLAB_TOKEN?.trim() || undefined;
  }
  return process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim() || undefined;
}

function resolveProjectTarget(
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

function buildAuthHeaders(platform: CiPlatform, token?: string, includeJsonBody = false): HeaderMap {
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

function encodeArtifactSegments(artifactFile: string): string {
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

function encodeRunId(ctx: PipelineRunContext): string {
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

function decodeRunId(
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

async function readResponseTextSafe(response: Response): Promise<string> {
  try {
    if (typeof response.text === 'function') {
      return (await response.text()).trim();
    }
  } catch {
    // Ignore secondary errors while formatting HTTP failure context.
  }
  return '';
}

async function parseResponseJson<T>(response: Response, label: string): Promise<T> {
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

async function parseOptionalResponseJson<T>(response: Response): Promise<T | undefined> {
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

function isZipBuffer(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

function extractFileFromZip(buf: Buffer, targetFile: string): string {
  const normalizedTarget = targetFile.replace(/^\.?\//, '');
  const targetBase = basename(normalizedTarget);

  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let offset = buf.length - 22; offset >= minOffset; offset--) {
    if (buf.readUInt32LE(offset) === 0x06054b50) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP artifact archive: missing end-of-central-directory record');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let cursor = buf.readUInt32LE(eocdOffset + 16);

  interface ZipEntryMeta {
    name: string;
    method: number;
    compressedSize: number;
    localHeaderOffset: number;
  }

  const entries: ZipEntryMeta[] = [];
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Invalid ZIP artifact archive: corrupted central directory');
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8').replace(/^\.?\//, '');
    if (!name.endsWith('/')) {
      entries.push({ name, method, compressedSize, localHeaderOffset });
    }
    cursor += 46 + nameLen + extraLen + commentLen;
  }

  const jsonEntries = entries.filter(entry => entry.name.toLowerCase().endsWith('.json'));
  const selected =
    entries.find(entry => entry.name === normalizedTarget) ??
    entries.find(entry => entry.name.endsWith(`/${normalizedTarget}`)) ??
    entries.find(entry => basename(entry.name) === targetBase) ??
    (jsonEntries.length === 1 ? jsonEntries[0] : undefined);

  if (!selected) {
    throw new Error(`Artifact archive does not contain '${targetFile}'`);
  }

  const lh = selected.localHeaderOffset;
  if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) {
    throw new Error(`Invalid ZIP local file header for '${selected.name}'`);
  }
  const lhNameLen = buf.readUInt16LE(lh + 26);
  const lhExtraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + lhNameLen + lhExtraLen;
  const payload = buf.subarray(dataStart, dataStart + selected.compressedSize);

  if (selected.method === 0) {
    return payload.toString('utf8');
  }
  if (selected.method === 8) {
    return inflateRawSync(payload).toString('utf8');
  }
  throw new Error(`Unsupported ZIP compression method ${selected.method} for '${selected.name}'`);
}

async function readArtifactResponseContent(response: Response, artifactFile: string): Promise<string> {
  if (typeof response.arrayBuffer === 'function') {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (isZipBuffer(buffer)) {
      return extractFileFromZip(buffer, artifactFile);
    }
    return buffer.toString('utf8');
  }
  return await response.text();
}

function classifyGitLabFailureReason(reason?: string): 'work' | 'environment' {
  if (!reason) return 'work';
  return GITLAB_INFRA_FAILURE_REASONS.has(reason.trim().toLowerCase()) ? 'environment' : 'work';
}

function resolveDeployVars(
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

function varsToInputObject(vars: ReadonlyArray<DeploymentPipelineVar>): StringMap {
  const result: StringMap = {};
  for (const entry of vars) {
    result[entry.key] = entry.value;
  }
  return result;
}

function findVarValue(vars: ReadonlyArray<DeploymentPipelineVar> | undefined, keys: readonly string[]): string | undefined {
  if (!vars) return undefined;
  for (const candidateKey of keys) {
    const found = vars.find(entry => entry.key === candidateKey)?.value?.trim();
    if (found) return found;
  }
  return undefined;
}

function resolveGitHubDeployWorkflow(input: {
  pipelineVars?: ReadonlyArray<DeploymentPipelineVar>;
  workload?: string;
}): string {
  const fromVar = findVarValue(input.pipelineVars, ['DEPLOY_WORKFLOW', 'WORKFLOW']);
  if (fromVar) return fromVar;
  const workload = input.workload?.trim();
  if (workload && /\.(?:ya?ml)$/i.test(workload)) {
    return workload;
  }
  return DEFAULT_GITHUB_DEPLOY_WORKFLOW;
}

async function resolveGitHubWorkflowRun(input: {
  fetchFn: typeof fetch;
  apiBaseUrl: string;
  headers: HeaderMap;
  owner: string;
  repo: string;
  workflow: string;
  ref?: string;
  sha?: string;
}): Promise<GitHubWorkflowRunResponse | undefined> {
  const query = input.ref ? `?branch=${encodeURIComponent(input.ref)}&per_page=10` : '?per_page=10';
  const url = `${input.apiBaseUrl}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/actions/workflows/${encodeURIComponent(input.workflow)}/runs${query}`;
  const response = await input.fetchFn(url, { method: 'GET', headers: input.headers });
  if (!response.ok) {
    const detail = await readResponseTextSafe(response);
    throw new Error(`GitHub Actions workflow runs lookup failed (HTTP ${response.status})${detail ? `: ${detail}` : ''}`);
  }
  const envelope = await parseResponseJson<GitHubWorkflowRunsEnvelope>(response, 'GitHub workflow runs');
  const runs = envelope.workflow_runs ?? [];
  if (runs.length === 0) return undefined;
  if (input.sha) {
    const matchingSha = runs.find(run => run.head_sha === input.sha);
    if (matchingSha) return matchingSha;
  }
  return runs[0];
}

function formatHttpError(platformLabel: string, action: string, response: Response, detail: string): string {
  return `${platformLabel} ${action} failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`;
}

export class CiPipelineBuildProvider implements BuildProviderPort {
  private readonly fetchFn: typeof fetch;
  private readonly builds = new Map<string, PipelineRunContext>();

  constructor(private readonly options: CiPipelineAdapterOptions = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  async build(input: BuildStartInput): Promise<{ buildId: string }> {
    const target = resolveProjectTarget(input.project, this.options);
    const artifactFile = input.artifactFile?.trim() || DEFAULT_ARTIFACT_FILE;

    if (target.platform === 'gitlab') {
      const url = `${target.apiBaseUrl}/projects/${encodeURIComponent(target.projectPath)}/pipeline`;
      const variables: DeploymentPipelineVar[] = [{ key: 'BUILD_SHA', value: input.sha }];
      if (input.job?.trim()) {
        variables.push({ key: 'BUILD_JOB', value: input.job.trim() });
      }
      const response = await this.fetchFn(url, {
        method: 'POST',
        headers: buildAuthHeaders('gitlab', target.token, true),
        body: JSON.stringify({ ref: input.ref, variables }),
      });
      if (!response.ok) {
        const detail = await readResponseTextSafe(response);
        throw new Error(formatHttpError('GitLab', 'build pipeline trigger', response, detail));
      }
      const pipeline = await parseResponseJson<GitLabPipelineResponse>(response, 'GitLab pipeline trigger');
      if (!pipeline || (typeof pipeline.id !== 'number' && typeof pipeline.id !== 'string')) {
        throw new Error('GitLab pipeline trigger response missing pipeline id');
      }
      const ctx: PipelineRunContext = {
        platform: 'gitlab',
        projectPath: target.projectPath,
        ...(target.host ? { host: target.host } : {}),
        runId: String(pipeline.id),
        ...(input.job?.trim() ? { job: input.job.trim() } : {}),
        artifactFile,
        ref: input.ref,
        sha: input.sha,
        apiBaseUrl: target.apiBaseUrl,
      };
      const buildId = encodeRunId(ctx);
      this.builds.set(buildId, ctx);
      return { buildId };
    }

    const workflow = input.job?.trim() || DEFAULT_GITHUB_BUILD_WORKFLOW;
    const url = `${target.apiBaseUrl}/repos/${encodeURIComponent(target.owner!)}/${encodeURIComponent(target.repo!)}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
    const inputs: StringMap = {
      sha: input.sha,
      ...(input.artifactFile?.trim() ? { artifact_file: input.artifactFile.trim() } : {}),
    };
    const response = await this.fetchFn(url, {
      method: 'POST',
      headers: buildAuthHeaders('github', target.token, true),
      body: JSON.stringify({ ref: input.ref, inputs }),
    });
    if (!response.ok) {
      const detail = await readResponseTextSafe(response);
      throw new Error(formatHttpError('GitHub', 'workflow dispatch', response, detail));
    }

    const dispatchBody = await parseOptionalResponseJson<GitHubDispatchResponse>(response);
    const immediateRunId = dispatchBody?.workflow_run_id ?? dispatchBody?.id;
    const ctx: PipelineRunContext = {
      platform: 'github',
      projectPath: target.projectPath,
      owner: target.owner,
      repo: target.repo,
      ...(immediateRunId !== undefined ? { runId: String(immediateRunId) } : {}),
      workflow,
      ref: input.ref,
      sha: input.sha,
      artifactFile,
      apiBaseUrl: target.apiBaseUrl,
    };
    const buildId = encodeRunId(ctx);
    this.builds.set(buildId, ctx);
    return { buildId };
  }

  async status(buildId: string): Promise<BuildStatusResult> {
    let ctx: PipelineRunContext;
    try {
      ctx = decodeRunId(buildId, this.builds);
    } catch (error) {
      return {
        state: 'failed',
        failureClass: 'environment',
        error: errorMessage(error),
      };
    }

    if (ctx.platform === 'gitlab') {
      return this.checkGitLabBuildStatus(buildId, ctx);
    }
    return this.checkGitHubBuildStatus(buildId, ctx);
  }

  private async checkGitLabBuildStatus(buildId: string, ctx: PipelineRunContext): Promise<BuildStatusResult> {
    const apiBaseUrl = ctx.apiBaseUrl ?? resolveGitLabApiBaseUrl(this.options.apiBaseUrl, ctx.host);
    const token = resolveToken('gitlab', this.options.token);
    const headers = buildAuthHeaders('gitlab', token);
    const encodedProject = encodeURIComponent(ctx.projectPath);
    const pipelineUrl = `${apiBaseUrl}/projects/${encodedProject}/pipelines/${encodeURIComponent(ctx.runId ?? '')}`;

    try {
      const response = await this.fetchFn(pipelineUrl, { method: 'GET', headers });
      if (!response.ok) {
        const detail = await readResponseTextSafe(response);
        return {
          state: 'failed',
          failureClass: 'environment',
          error: formatHttpError('GitLab', 'pipeline status check', response, detail),
        };
      }

      const pipeline = await parseResponseJson<GitLabPipelineResponse>(response, 'GitLab pipeline status');
      const status = String(pipeline.status ?? '').toLowerCase();

      if (GITLAB_RUNNING_STATUSES.has(status)) {
        return { state: 'running' };
      }

      if (status !== 'success') {
        if (status === 'canceled' || status === 'skipped') {
          return {
            state: 'failed',
            failureClass: 'environment',
            error: `GitLab pipeline ${ctx.runId} ended with status '${status}'`,
          };
        }
        const failureClass = await this.classifyGitLabFailure(apiBaseUrl, encodedProject, ctx.runId ?? '', headers, pipeline);
        return {
          state: 'failed',
          failureClass,
          error: `GitLab pipeline ${ctx.runId} failed with status '${status || 'unknown'}'`,
        };
      }

      const artifactFile = ctx.artifactFile ?? DEFAULT_ARTIFACT_FILE;
      return await this.fetchGitLabBuildArtifacts({
        apiBaseUrl,
        encodedProject,
        pipelineId: ctx.runId ?? '',
        jobName: ctx.job,
        artifactFile,
        headers,
      });
    } catch (error) {
      return {
        state: 'failed',
        failureClass: 'environment',
        error: `GitLab build status request failed for '${buildId}': ${errorMessage(error)}`,
      };
    }
  }

  private async classifyGitLabFailure(
    apiBaseUrl: string,
    encodedProject: string,
    pipelineId: string,
    headers: HeaderMap,
    pipeline: GitLabPipelineResponse,
  ): Promise<'work' | 'environment'> {
    if (pipeline.failure_reason) {
      return classifyGitLabFailureReason(pipeline.failure_reason);
    }

    const jobsUrl = `${apiBaseUrl}/projects/${encodedProject}/pipelines/${encodeURIComponent(pipelineId)}/jobs`;
    try {
      const jobsResponse = await this.fetchFn(jobsUrl, { method: 'GET', headers });
      if (!jobsResponse.ok) {
        return jobsResponse.status >= 500 ? 'environment' : 'work';
      }
      const jobs = await parseResponseJson<GitLabJobResponse[]>(jobsResponse, 'GitLab pipeline jobs');
      const failedJobs = jobs.filter(job => String(job.status).toLowerCase() === 'failed');
      if (failedJobs.some(job => classifyGitLabFailureReason(job.failure_reason) === 'environment')) {
        return 'environment';
      }
      return 'work';
    } catch {
      return 'work';
    }
  }

  private async fetchGitLabBuildArtifacts(input: {
    apiBaseUrl: string;
    encodedProject: string;
    pipelineId: string;
    jobName?: string;
    artifactFile: string;
    headers: HeaderMap;
  }): Promise<BuildStatusResult> {
    const jobsUrl = `${input.apiBaseUrl}/projects/${input.encodedProject}/pipelines/${encodeURIComponent(input.pipelineId)}/jobs`;
    const jobsResponse = await this.fetchFn(jobsUrl, { method: 'GET', headers: input.headers });
    if (!jobsResponse.ok) {
      const detail = await readResponseTextSafe(jobsResponse);
      return {
        state: 'failed',
        failureClass: 'environment',
        error: formatHttpError('GitLab', 'pipeline jobs lookup', jobsResponse, detail),
      };
    }

    const jobs = await parseResponseJson<GitLabJobResponse[]>(jobsResponse, 'GitLab pipeline jobs');
    const selectedJob =
      (input.jobName
        ? jobs.find(job => job.name === input.jobName && job.status === 'success') ??
          jobs.find(job => job.name === input.jobName)
        : undefined) ??
      jobs.find(job => job.status === 'success' && (job.artifacts_file !== undefined || (job.artifacts?.length ?? 0) > 0)) ??
      jobs.find(job => job.status === 'success');

    if (!selectedJob) {
      return {
        state: 'failed',
        failureClass: 'environment',
        error: input.jobName
          ? `GitLab pipeline ${input.pipelineId} has no job matching '${input.jobName}'`
          : `GitLab pipeline ${input.pipelineId} has no successful build job with artifacts`,
      };
    }

    const artifactUrl = `${input.apiBaseUrl}/projects/${input.encodedProject}/jobs/${encodeURIComponent(String(selectedJob.id))}/artifacts/${encodeArtifactSegments(input.artifactFile)}`;
    const artifactResponse = await this.fetchFn(artifactUrl, { method: 'GET', headers: input.headers });
    if (!artifactResponse.ok) {
      const detail = await readResponseTextSafe(artifactResponse);
      return {
        state: 'failed',
        failureClass: 'environment',
        error: formatHttpError('GitLab', `artifact download '${input.artifactFile}'`, artifactResponse, detail),
      };
    }

    const rawContent = await readArtifactResponseContent(artifactResponse, input.artifactFile);
    try {
      const artifacts = parseBuildArtifactsFromFileContent(rawContent);
      return { state: 'succeeded', artifacts };
    } catch (error) {
      return {
        state: 'failed',
        failureClass: 'work',
        error: `Invalid build artifacts in '${input.artifactFile}': ${errorMessage(error)}`,
      };
    }
  }

  private async checkGitHubBuildStatus(buildId: string, ctx: PipelineRunContext): Promise<BuildStatusResult> {
    const apiBaseUrl = ctx.apiBaseUrl ?? resolveGitHubApiBaseUrl(this.options.apiBaseUrl);
    const token = resolveToken('github', this.options.token);
    const headers = buildAuthHeaders('github', token);
    const owner = ctx.owner!;
    const repo = ctx.repo!;

    try {
      let run: GitHubWorkflowRunResponse | undefined;
      if (ctx.runId) {
        const runUrl = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${encodeURIComponent(ctx.runId)}`;
        const runResponse = await this.fetchFn(runUrl, { method: 'GET', headers });
        if (!runResponse.ok) {
          const detail = await readResponseTextSafe(runResponse);
          return {
            state: 'failed',
            failureClass: 'environment',
            error: formatHttpError('GitHub', 'workflow run status check', runResponse, detail),
          };
        }
        run = await parseResponseJson<GitHubWorkflowRunResponse>(runResponse, 'GitHub workflow run');
      } else {
        run = await resolveGitHubWorkflowRun({
          fetchFn: this.fetchFn,
          apiBaseUrl,
          headers,
          owner,
          repo,
          workflow: ctx.workflow ?? DEFAULT_GITHUB_BUILD_WORKFLOW,
          ref: ctx.ref,
          sha: ctx.sha,
        });
        if (!run) {
          return { state: 'running' };
        }
        this.builds.set(buildId, { ...ctx, runId: String(run.id) });
      }

      const runStatus = String(run.status ?? '').toLowerCase();
      if (runStatus !== 'completed') {
        return { state: 'running' };
      }

      const conclusion = String(run.conclusion ?? '').toLowerCase();
      if (conclusion !== 'success') {
        const failureClass = await this.classifyGitHubFailure({
          apiBaseUrl,
          owner,
          repo,
          runId: String(run.id),
          conclusion,
          headers,
        });
        return {
          state: 'failed',
          failureClass,
          error: `GitHub workflow run ${run.id} completed with conclusion '${conclusion || 'unknown'}'`,
        };
      }

      const artifactFile = ctx.artifactFile ?? DEFAULT_ARTIFACT_FILE;
      return await this.fetchGitHubBuildArtifacts({
        apiBaseUrl,
        owner,
        repo,
        runId: String(run.id),
        artifactFile,
        headers,
      });
    } catch (error) {
      return {
        state: 'failed',
        failureClass: 'environment',
        error: `GitHub build status request failed for '${buildId}': ${errorMessage(error)}`,
      };
    }
  }

  private async classifyGitHubFailure(input: {
    apiBaseUrl: string;
    owner: string;
    repo: string;
    runId: string;
    conclusion: string;
    headers: HeaderMap;
  }): Promise<'work' | 'environment'> {
    if (GITHUB_INFRA_CONCLUSIONS.has(input.conclusion)) {
      return 'environment';
    }
    const jobsUrl = `${input.apiBaseUrl}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/actions/runs/${encodeURIComponent(input.runId)}/jobs`;
    try {
      const response = await this.fetchFn(jobsUrl, { method: 'GET', headers: input.headers });
      if (!response.ok) {
        return response.status >= 500 ? 'environment' : 'work';
      }
      const envelope = await parseResponseJson<GitHubWorkflowJobsEnvelope>(response, 'GitHub workflow run jobs');
      const jobs = envelope.jobs ?? [];
      if (jobs.some(job => GITHUB_INFRA_CONCLUSIONS.has(String(job.conclusion ?? '').toLowerCase()))) {
        return 'environment';
      }
      return 'work';
    } catch {
      return 'work';
    }
  }

  private async fetchGitHubBuildArtifacts(input: {
    apiBaseUrl: string;
    owner: string;
    repo: string;
    runId: string;
    artifactFile: string;
    headers: HeaderMap;
  }): Promise<BuildStatusResult> {
    const listUrl = `${input.apiBaseUrl}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/actions/runs/${encodeURIComponent(input.runId)}/artifacts`;
    const listResponse = await this.fetchFn(listUrl, { method: 'GET', headers: input.headers });
    if (!listResponse.ok) {
      const detail = await readResponseTextSafe(listResponse);
      return {
        state: 'failed',
        failureClass: 'environment',
        error: formatHttpError('GitHub', 'run artifacts lookup', listResponse, detail),
      };
    }

    const envelope = await parseResponseJson<GitHubArtifactsEnvelope>(listResponse, 'GitHub artifacts list');
    const items = (envelope.artifacts ?? []).filter(item => !item.expired);
    const targetBase = basename(input.artifactFile);
    const targetWithoutExt = targetBase.replace(/\.json$/i, '');

    const selected =
      items.find(item => item.name === input.artifactFile || item.name === targetBase || item.name === targetWithoutExt) ??
      (items.length === 1 ? items[0] : undefined);

    if (!selected) {
      return {
        state: 'failed',
        failureClass: 'work',
        error: `GitHub workflow run ${input.runId} produced no artifact matching '${input.artifactFile}'`,
      };
    }

    const downloadUrl =
      selected.archive_download_url ||
      `${input.apiBaseUrl}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/actions/artifacts/${encodeURIComponent(String(selected.id))}/zip`;
    const downloadResponse = await this.fetchFn(downloadUrl, { method: 'GET', headers: input.headers });
    if (!downloadResponse.ok) {
      const detail = await readResponseTextSafe(downloadResponse);
      return {
        state: 'failed',
        failureClass: 'environment',
        error: formatHttpError('GitHub', `artifact download '${input.artifactFile}'`, downloadResponse, detail),
      };
    }

    let rawContent: string;
    try {
      rawContent = await readArtifactResponseContent(downloadResponse, input.artifactFile);
    } catch (error) {
      return {
        state: 'failed',
        failureClass: 'work',
        error: `Failed to read '${input.artifactFile}' from GitHub artifact archive: ${errorMessage(error)}`,
      };
    }

    try {
      const artifacts = parseBuildArtifactsFromFileContent(rawContent);
      return { state: 'succeeded', artifacts };
    } catch (error) {
      return {
        state: 'failed',
        failureClass: 'work',
        error: `Invalid build artifacts in '${input.artifactFile}': ${errorMessage(error)}`,
      };
    }
  }
}

export class CiPipelineDeploymentProvider implements DeploymentProviderPort {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;
  private readonly deployments = new Map<string, PipelineRunContext>();

  constructor(private readonly options: CiPipelineAdapterOptions = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());
  }

  async snapshot(input: DeploymentSnapshotInput): Promise<EnvironmentVersionSnapshot> {
    const target = resolveProjectTarget(input.project, this.options);
    const providerLabel = input.recipe.deployment.provider || 'ci-pipeline';

    if (target.platform === 'gitlab') {
      const encodedProject = encodeURIComponent(target.projectPath);
      const headers = buildAuthHeaders('gitlab', target.token);
      const envUrl = `${target.apiBaseUrl}/projects/${encodedProject}/environments?name=${encodeURIComponent(input.environment)}`;
      const envResponse = await this.fetchFn(envUrl, { method: 'GET', headers });
      if (!envResponse.ok) {
        const detail = await readResponseTextSafe(envResponse);
        throw new Error(formatHttpError('GitLab', `environment lookup '${input.environment}'`, envResponse, detail));
      }
      const envs = await parseResponseJson<GitLabEnvironmentResponse[]>(envResponse, 'GitLab environments');
      const matched = envs.find(env => env.name === input.environment) ?? envs[0];
      let deployment = matched?.last_deployment;

      if (!deployment) {
        const depUrl = `${target.apiBaseUrl}/projects/${encodedProject}/deployments?environment=${encodeURIComponent(input.environment)}&status=success&order_by=id&sort=desc&per_page=1`;
        const depResponse = await this.fetchFn(depUrl, { method: 'GET', headers });
        if (depResponse.ok) {
          const deps = await parseResponseJson<GitLabDeploymentRecord[]>(depResponse, 'GitLab deployments');
          deployment = deps[0];
        }
      }

      const sha =
        deployment?.sha?.trim() ||
        deployment?.deployable?.pipeline?.sha?.trim() ||
        deployment?.deployable?.commit?.id?.trim() ||
        undefined;
      const versionRef = deployment?.ref?.trim() || deployment?.deployable?.pipeline?.ref?.trim() || sha;
      if (!versionRef) {
        throw new Error(`No deployed GitLab version found for environment '${input.environment}' on '${input.project}'`);
      }

      return {
        project: input.project,
        provider: providerLabel,
        versionRef,
        ...(sha ? { digest: sha } : {}),
        capturedAt: this.now().toISOString(),
      };
    }

    const headers = buildAuthHeaders('github', target.token);
    const url = `${target.apiBaseUrl}/repos/${encodeURIComponent(target.owner!)}/${encodeURIComponent(target.repo!)}/deployments?environment=${encodeURIComponent(input.environment)}&per_page=10`;
    const response = await this.fetchFn(url, { method: 'GET', headers });
    if (!response.ok) {
      const detail = await readResponseTextSafe(response);
      throw new Error(formatHttpError('GitHub', `deployments lookup '${input.environment}'`, response, detail));
    }

    const deployments = await parseResponseJson<GitHubDeploymentResponse[]>(response, 'GitHub deployments');
    const latest = deployments.find(item => item.environment === input.environment) ?? deployments[0];
    if (!latest) {
      throw new Error(`No GitHub deployment found for environment '${input.environment}' on '${input.project}'`);
    }

    const payloadDigest =
      latest.payload && typeof latest.payload === 'object'
        ? typeof latest.payload.digest === 'string'
          ? latest.payload.digest.trim()
          : typeof latest.payload.imageDigest === 'string'
            ? latest.payload.imageDigest.trim()
            : undefined
        : undefined;
    const digest = payloadDigest || latest.sha?.trim() || undefined;
    const versionRef = latest.ref?.trim() || latest.sha?.trim();
    if (!versionRef) {
      throw new Error(`GitHub deployment ${latest.id} for '${input.environment}' is missing ref and sha`);
    }

    return {
      project: input.project,
      provider: providerLabel,
      versionRef,
      ...(digest ? { digest } : {}),
      capturedAt: this.now().toISOString(),
    };
  }

  async deploy(input: DeploymentStartInput): Promise<{ deploymentId: string }> {
    const vars = resolveDeployVars(
      input.environment,
      input.sha,
      input.recipe.deployment.pipelineVars,
      input.artifacts,
    );
    const deployRef = findVarValue(input.recipe.deployment.pipelineVars, ['DEPLOY_REF', 'PIPELINE_REF']) ?? input.sha;
    const workflow = resolveGitHubDeployWorkflow({
      pipelineVars: input.recipe.deployment.pipelineVars,
      workload: input.recipe.deployment.workload,
    });

    const ctx = await this.triggerDeploymentPipeline({
      project: input.project,
      ref: deployRef,
      sha: input.sha,
      variables: vars,
      workflow,
    });
    const deploymentId = encodeRunId(ctx);
    this.deployments.set(deploymentId, ctx);
    return { deploymentId };
  }

  async status(deploymentId: string): Promise<DeploymentStatusResult> {
    let ctx: PipelineRunContext;
    try {
      ctx = decodeRunId(deploymentId, this.deployments);
    } catch (error) {
      return { state: 'failed', error: errorMessage(error) };
    }

    if (ctx.platform === 'gitlab') {
      const apiBaseUrl = ctx.apiBaseUrl ?? resolveGitLabApiBaseUrl(this.options.apiBaseUrl, ctx.host);
      const token = resolveToken('gitlab', this.options.token);
      const headers = buildAuthHeaders('gitlab', token);
      const url = `${apiBaseUrl}/projects/${encodeURIComponent(ctx.projectPath)}/pipelines/${encodeURIComponent(ctx.runId ?? '')}`;

      try {
        const response = await this.fetchFn(url, { method: 'GET', headers });
        if (!response.ok) {
          const detail = await readResponseTextSafe(response);
          return { state: 'failed', error: formatHttpError('GitLab', 'deployment pipeline status', response, detail) };
        }
        const pipeline = await parseResponseJson<GitLabPipelineResponse>(response, 'GitLab deployment pipeline');
        const status = String(pipeline.status ?? '').toLowerCase();
        if (GITLAB_RUNNING_STATUSES.has(status)) {
          return { state: 'running' };
        }
        if (status === 'success') {
          return {
            state: 'succeeded',
            ...(pipeline.web_url ? { url: pipeline.web_url } : {}),
          };
        }
        return {
          state: 'failed',
          error: `GitLab deployment pipeline ${ctx.runId} ended with status '${status || 'unknown'}'`,
        };
      } catch (error) {
        return {
          state: 'failed',
          error: `GitLab deployment status check failed: ${errorMessage(error)}`,
        };
      }
    }

    const apiBaseUrl = ctx.apiBaseUrl ?? resolveGitHubApiBaseUrl(this.options.apiBaseUrl);
    const token = resolveToken('github', this.options.token);
    const headers = buildAuthHeaders('github', token);

    try {
      let run: GitHubWorkflowRunResponse | undefined;
      if (ctx.runId) {
        const runUrl = `${apiBaseUrl}/repos/${encodeURIComponent(ctx.owner!)}/${encodeURIComponent(ctx.repo!)}/actions/runs/${encodeURIComponent(ctx.runId)}`;
        const response = await this.fetchFn(runUrl, { method: 'GET', headers });
        if (!response.ok) {
          const detail = await readResponseTextSafe(response);
          return { state: 'failed', error: formatHttpError('GitHub', 'deployment run status', response, detail) };
        }
        run = await parseResponseJson<GitHubWorkflowRunResponse>(response, 'GitHub deployment run');
      } else {
        run = await resolveGitHubWorkflowRun({
          fetchFn: this.fetchFn,
          apiBaseUrl,
          headers,
          owner: ctx.owner!,
          repo: ctx.repo!,
          workflow: ctx.workflow ?? DEFAULT_GITHUB_DEPLOY_WORKFLOW,
          ref: ctx.ref,
          sha: ctx.sha,
        });
        if (!run) {
          return { state: 'running' };
        }
        this.deployments.set(deploymentId, { ...ctx, runId: String(run.id) });
      }

      const status = String(run.status ?? '').toLowerCase();
      if (status !== 'completed') {
        return { state: 'running' };
      }
      const conclusion = String(run.conclusion ?? '').toLowerCase();
      if (conclusion === 'success') {
        return {
          state: 'succeeded',
          ...(run.html_url ? { url: run.html_url } : {}),
        };
      }
      return {
        state: 'failed',
        error: `GitHub deployment run ${run.id} completed with conclusion '${conclusion || 'unknown'}'`,
      };
    } catch (error) {
      return {
        state: 'failed',
        error: `GitHub deployment status check failed: ${errorMessage(error)}`,
      };
    }
  }

  async rollback(input: DeploymentRollbackInput): Promise<DeploymentRollbackResult> {
    const versionRef = input.snapshot.versionRef?.trim();
    if (!versionRef) {
      return {
        restored: false,
        error: `Cannot rollback '${input.project}': snapshot.versionRef is empty`,
      };
    }

    const rollbackVars = [
      ...resolveDeployVars(
        input.environment,
        input.snapshot.digest?.trim() || versionRef,
        input.recipe.deployment.pipelineVars,
      ),
      { key: 'DEPLOY_ROLLBACK', value: 'true' },
    ];
    const workflow = resolveGitHubDeployWorkflow({
      pipelineVars: input.recipe.deployment.pipelineVars,
      workload: input.recipe.deployment.workload,
    });

    try {
      await this.triggerDeploymentPipeline({
        project: input.project,
        ref: versionRef,
        sha: input.snapshot.digest?.trim() || versionRef,
        variables: rollbackVars,
        workflow,
      });
      return { restored: true };
    } catch (error) {
      return {
        restored: false,
        error: errorMessage(error),
      };
    }
  }

  private async triggerDeploymentPipeline(input: {
    project: string;
    ref: string;
    sha: string;
    variables: DeploymentPipelineVar[];
    workflow: string;
  }): Promise<PipelineRunContext> {
    const target = resolveProjectTarget(input.project, this.options);

    if (target.platform === 'gitlab') {
      const url = `${target.apiBaseUrl}/projects/${encodeURIComponent(target.projectPath)}/pipeline`;
      const response = await this.fetchFn(url, {
        method: 'POST',
        headers: buildAuthHeaders('gitlab', target.token, true),
        body: JSON.stringify({
          ref: input.ref,
          variables: input.variables,
        }),
      });
      if (!response.ok) {
        const detail = await readResponseTextSafe(response);
        throw new Error(formatHttpError('GitLab', 'deployment pipeline trigger', response, detail));
      }
      const pipeline = await parseResponseJson<GitLabPipelineResponse>(response, 'GitLab deployment pipeline');
      if (!pipeline || (typeof pipeline.id !== 'number' && typeof pipeline.id !== 'string')) {
        throw new Error('GitLab deployment pipeline response missing pipeline id');
      }
      return {
        platform: 'gitlab',
        projectPath: target.projectPath,
        ...(target.host ? { host: target.host } : {}),
        runId: String(pipeline.id),
        ref: input.ref,
        sha: input.sha,
        apiBaseUrl: target.apiBaseUrl,
      };
    }

    const url = `${target.apiBaseUrl}/repos/${encodeURIComponent(target.owner!)}/${encodeURIComponent(target.repo!)}/actions/workflows/${encodeURIComponent(input.workflow)}/dispatches`;
    const response = await this.fetchFn(url, {
      method: 'POST',
      headers: buildAuthHeaders('github', target.token, true),
      body: JSON.stringify({
        ref: input.ref,
        inputs: varsToInputObject(input.variables),
      }),
    });
    if (!response.ok) {
      const detail = await readResponseTextSafe(response);
      throw new Error(formatHttpError('GitHub', 'deployment workflow dispatch', response, detail));
    }
    const dispatchBody = await parseOptionalResponseJson<GitHubDispatchResponse>(response);
    const immediateRunId = dispatchBody?.workflow_run_id ?? dispatchBody?.id;
    return {
      platform: 'github',
      projectPath: target.projectPath,
      owner: target.owner,
      repo: target.repo,
      ...(immediateRunId !== undefined ? { runId: String(immediateRunId) } : {}),
      workflow: input.workflow,
      ref: input.ref,
      sha: input.sha,
      apiBaseUrl: target.apiBaseUrl,
    };
  }
}
