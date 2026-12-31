import {
  parseBuildArtifactsFromFileContent,
  type BuildStatusResult,
  type DeploymentPipelineVar,
} from './deployment.js';
import {
  buildAuthHeaders,
  DEFAULT_ARTIFACT_FILE,
  encodeArtifactSegments,
  errorMessage,
  formatHttpError,
  parseResponseJson,
  readResponseTextSafe,
  resolveGitLabApiBaseUrl,
  resolveToken,
  type HeaderMap,
  type PipelineRunContext,
  type ResolvedProjectTarget,
} from './ci-pipeline-common.js';
import { readArtifactResponseContent } from './zip-extract.js';

export interface GitLabPipelineResponse {
  id: number;
  status?: string;
  web_url?: string;
  ref?: string;
  sha?: string;
  failure_reason?: string;
}

export interface GitLabJobResponse {
  id: number;
  name: string;
  status: string;
  stage?: string;
  failure_reason?: string;
  artifacts_file?: { filename?: string };
  artifacts?: Array<{ filename?: string }>;
}

export interface GitLabDeploymentRecord {
  id?: number;
  sha?: string;
  ref?: string;
  status?: string;
  deployable?: {
    pipeline?: { id?: number; sha?: string; ref?: string };
    commit?: { id?: string };
  };
}

export interface GitLabEnvironmentResponse {
  id: number;
  name: string;
  last_deployment?: GitLabDeploymentRecord;
}

export const GITLAB_RUNNING_STATUSES = new Set([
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

export function classifyGitLabFailureReason(reason?: string): 'work' | 'environment' {
  if (!reason) return 'work';
  return GITLAB_INFRA_FAILURE_REASONS.has(reason.trim().toLowerCase()) ? 'environment' : 'work';
}

export async function triggerGitLabPipeline(input: {
  fetchFn: typeof fetch;
  target: ResolvedProjectTarget;
  ref: string;
  variables: DeploymentPipelineVar[];
  actionLabel: string;
}): Promise<GitLabPipelineResponse> {
  const url = `${input.target.apiBaseUrl}/projects/${encodeURIComponent(input.target.projectPath)}/pipeline`;
  const response = await input.fetchFn(url, {
    method: 'POST',
    headers: buildAuthHeaders('gitlab', input.target.token, true),
    body: JSON.stringify({ ref: input.ref, variables: input.variables }),
  });
  if (!response.ok) {
    const detail = await readResponseTextSafe(response);
    throw new Error(formatHttpError('GitLab', input.actionLabel, response, detail));
  }
  const pipeline = await parseResponseJson<GitLabPipelineResponse>(response, input.actionLabel === 'build pipeline trigger' ? 'GitLab pipeline trigger' : 'GitLab deployment pipeline');
  if (!pipeline || (typeof pipeline.id !== 'number' && typeof pipeline.id !== 'string')) {
    throw new Error(
      input.actionLabel === 'build pipeline trigger'
        ? 'GitLab pipeline trigger response missing pipeline id'
        : 'GitLab deployment pipeline response missing pipeline id',
    );
  }
  return pipeline;
}

async function classifyGitLabFailure(
  fetchFn: typeof fetch,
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
    const jobsResponse = await fetchFn(jobsUrl, { method: 'GET', headers });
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

async function fetchGitLabBuildArtifacts(input: {
  fetchFn: typeof fetch;
  apiBaseUrl: string;
  encodedProject: string;
  pipelineId: string;
  jobName?: string;
  artifactFile: string;
  headers: HeaderMap;
}): Promise<BuildStatusResult> {
  const jobsUrl = `${input.apiBaseUrl}/projects/${input.encodedProject}/pipelines/${encodeURIComponent(input.pipelineId)}/jobs`;
  const jobsResponse = await input.fetchFn(jobsUrl, { method: 'GET', headers: input.headers });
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
  const artifactResponse = await input.fetchFn(artifactUrl, { method: 'GET', headers: input.headers });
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

export async function checkGitLabBuildStatus(input: {
  fetchFn: typeof fetch;
  buildId: string;
  ctx: PipelineRunContext;
  explicitApiBaseUrl?: string;
  explicitToken?: string;
}): Promise<BuildStatusResult> {
  const { ctx } = input;
  const apiBaseUrl = ctx.apiBaseUrl ?? resolveGitLabApiBaseUrl(input.explicitApiBaseUrl, ctx.host);
  const token = resolveToken('gitlab', input.explicitToken);
  const headers = buildAuthHeaders('gitlab', token);
  const encodedProject = encodeURIComponent(ctx.projectPath);
  const pipelineUrl = `${apiBaseUrl}/projects/${encodedProject}/pipelines/${encodeURIComponent(ctx.runId ?? '')}`;

  try {
    const response = await input.fetchFn(pipelineUrl, { method: 'GET', headers });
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
      const failureClass = await classifyGitLabFailure(input.fetchFn, apiBaseUrl, encodedProject, ctx.runId ?? '', headers, pipeline);
      return {
        state: 'failed',
        failureClass,
        error: `GitLab pipeline ${ctx.runId} failed with status '${status || 'unknown'}'`,
      };
    }

    const artifactFile = ctx.artifactFile ?? DEFAULT_ARTIFACT_FILE;
    return await fetchGitLabBuildArtifacts({
      fetchFn: input.fetchFn,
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
      error: `GitLab build status request failed for '${input.buildId}': ${errorMessage(error)}`,
    };
  }
}
