import { basename } from 'node:path';
import {
  parseBuildArtifactsFromFileContent,
  type BuildStatusResult,
  type DeploymentPipelineVar,
} from './deployment.js';
import {
  buildAuthHeaders,
  DEFAULT_ARTIFACT_FILE,
  DEFAULT_GITHUB_BUILD_WORKFLOW,
  DEFAULT_GITHUB_DEPLOY_WORKFLOW,
  errorMessage,
  findVarValue,
  formatHttpError,
  parseOptionalResponseJson,
  parseResponseJson,
  readResponseTextSafe,
  resolveGitHubApiBaseUrl,
  resolveToken,
  type HeaderMap,
  type PipelineRunContext,
  type ResolvedProjectTarget,
  type StringMap,
} from './ci-pipeline-common.js';
import { readArtifactResponseContent } from './zip-extract.js';

export interface GitHubDispatchResponse {
  workflow_run_id?: number;
  id?: number;
}

export interface GitHubWorkflowRunResponse {
  id: number;
  status?: string;
  conclusion?: string | null;
  html_url?: string;
  head_sha?: string;
  head_branch?: string;
}

export interface GitHubWorkflowRunsEnvelope {
  workflow_runs?: GitHubWorkflowRunResponse[];
}

export interface GitHubWorkflowJobResponse {
  id: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
}

export interface GitHubWorkflowJobsEnvelope {
  jobs?: GitHubWorkflowJobResponse[];
}

export interface GitHubArtifactEntry {
  id: number;
  name: string;
  archive_download_url?: string;
  expired?: boolean;
}

export interface GitHubArtifactsEnvelope {
  artifacts?: GitHubArtifactEntry[];
}

export interface GitHubDeploymentResponse {
  id: number;
  sha?: string;
  ref?: string;
  environment?: string;
  payload?: { digest?: unknown; imageDigest?: unknown } | string;
}

const GITHUB_INFRA_CONCLUSIONS = new Set([
  'timed_out',
  'cancelled',
  'startup_failure',
  'stale',
  'action_required',
]);

export function resolveGitHubDeployWorkflow(input: {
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

export async function dispatchGitHubWorkflow(input: {
  fetchFn: typeof fetch;
  target: ResolvedProjectTarget;
  workflow: string;
  ref: string;
  inputs: StringMap;
  actionLabel: string;
}): Promise<GitHubDispatchResponse | undefined> {
  const url = `${input.target.apiBaseUrl}/repos/${encodeURIComponent(input.target.owner!)}/${encodeURIComponent(input.target.repo!)}/actions/workflows/${encodeURIComponent(input.workflow)}/dispatches`;
  const response = await input.fetchFn(url, {
    method: 'POST',
    headers: buildAuthHeaders('github', input.target.token, true),
    body: JSON.stringify({ ref: input.ref, inputs: input.inputs }),
  });
  if (!response.ok) {
    const detail = await readResponseTextSafe(response);
    throw new Error(formatHttpError('GitHub', input.actionLabel, response, detail));
  }
  return await parseOptionalResponseJson<GitHubDispatchResponse>(response);
}

export async function resolveGitHubWorkflowRun(input: {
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

async function classifyGitHubFailure(input: {
  fetchFn: typeof fetch;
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
    const response = await input.fetchFn(jobsUrl, { method: 'GET', headers: input.headers });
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

async function fetchGitHubBuildArtifacts(input: {
  fetchFn: typeof fetch;
  apiBaseUrl: string;
  owner: string;
  repo: string;
  runId: string;
  artifactFile: string;
  headers: HeaderMap;
}): Promise<BuildStatusResult> {
  const listUrl = `${input.apiBaseUrl}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/actions/runs/${encodeURIComponent(input.runId)}/artifacts`;
  const listResponse = await input.fetchFn(listUrl, { method: 'GET', headers: input.headers });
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
  const downloadResponse = await input.fetchFn(downloadUrl, { method: 'GET', headers: input.headers });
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

export async function checkGitHubBuildStatus(input: {
  fetchFn: typeof fetch;
  buildId: string;
  ctx: PipelineRunContext;
  explicitApiBaseUrl?: string;
  explicitToken?: string;
  onRunResolved: (runId: string) => void;
}): Promise<BuildStatusResult> {
  const { ctx } = input;
  const apiBaseUrl = ctx.apiBaseUrl ?? resolveGitHubApiBaseUrl(input.explicitApiBaseUrl);
  const token = resolveToken('github', input.explicitToken);
  const headers = buildAuthHeaders('github', token);
  const owner = ctx.owner!;
  const repo = ctx.repo!;

  try {
    let run: GitHubWorkflowRunResponse | undefined;
    if (ctx.runId) {
      const runUrl = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${encodeURIComponent(ctx.runId)}`;
      const runResponse = await input.fetchFn(runUrl, { method: 'GET', headers });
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
        fetchFn: input.fetchFn,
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
      input.onRunResolved(String(run.id));
    }

    const runStatus = String(run.status ?? '').toLowerCase();
    if (runStatus !== 'completed') {
      return { state: 'running' };
    }

    const conclusion = String(run.conclusion ?? '').toLowerCase();
    if (conclusion !== 'success') {
      const failureClass = await classifyGitHubFailure({
        fetchFn: input.fetchFn,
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
    return await fetchGitHubBuildArtifacts({
      fetchFn: input.fetchFn,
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
      error: `GitHub build status request failed for '${input.buildId}': ${errorMessage(error)}`,
    };
  }
}
