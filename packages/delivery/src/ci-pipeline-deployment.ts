import type {
  DeploymentPipelineVar,
  DeploymentProviderPort,
  DeploymentRollbackInput,
  DeploymentRollbackResult,
  DeploymentSnapshotInput,
  DeploymentStartInput,
  DeploymentStatusResult,
  EnvironmentVersionSnapshot,
} from './deployment.js';
import {
  buildAuthHeaders,
  decodeRunId,
  DEFAULT_GITHUB_DEPLOY_WORKFLOW,
  encodeRunId,
  errorMessage,
  findVarValue,
  formatHttpError,
  parseResponseJson,
  readResponseTextSafe,
  resolveDeployVars,
  resolveGitHubApiBaseUrl,
  resolveGitLabApiBaseUrl,
  resolveProjectTarget,
  resolveToken,
  varsToInputObject,
  type CiPipelineAdapterOptions,
  type PipelineRunContext,
} from './ci-pipeline-common.js';
import {
  GITLAB_RUNNING_STATUSES,
  triggerGitLabPipeline,
  type GitLabDeploymentRecord,
  type GitLabEnvironmentResponse,
  type GitLabPipelineResponse,
} from './gitlab-ci-client.js';
import {
  dispatchGitHubWorkflow,
  resolveGitHubDeployWorkflow,
  resolveGitHubWorkflowRun,
  type GitHubDeploymentResponse,
  type GitHubWorkflowRunResponse,
} from './github-actions-client.js';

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
      const pipeline = await triggerGitLabPipeline({
        fetchFn: this.fetchFn,
        target,
        ref: input.ref,
        variables: input.variables,
        actionLabel: 'deployment pipeline trigger',
      });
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

    const dispatchBody = await dispatchGitHubWorkflow({
      fetchFn: this.fetchFn,
      target,
      workflow: input.workflow,
      ref: input.ref,
      inputs: varsToInputObject(input.variables),
      actionLabel: 'deployment workflow dispatch',
    });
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
