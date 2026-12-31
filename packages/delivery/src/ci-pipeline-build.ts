import type {
  BuildProviderPort,
  BuildStartInput,
  BuildStatusResult,
  DeploymentPipelineVar,
} from './deployment.js';
import {
  decodeRunId,
  DEFAULT_ARTIFACT_FILE,
  DEFAULT_GITHUB_BUILD_WORKFLOW,
  encodeRunId,
  errorMessage,
  resolveProjectTarget,
  type CiPipelineAdapterOptions,
  type PipelineRunContext,
  type StringMap,
} from './ci-pipeline-common.js';
import { checkGitLabBuildStatus, triggerGitLabPipeline } from './gitlab-ci-client.js';
import { checkGitHubBuildStatus, dispatchGitHubWorkflow } from './github-actions-client.js';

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
      const variables: DeploymentPipelineVar[] = [{ key: 'BUILD_SHA', value: input.sha }];
      if (input.job?.trim()) {
        variables.push({ key: 'BUILD_JOB', value: input.job.trim() });
      }
      const pipeline = await triggerGitLabPipeline({
        fetchFn: this.fetchFn,
        target,
        ref: input.ref,
        variables,
        actionLabel: 'build pipeline trigger',
      });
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
    const inputs: StringMap = {
      sha: input.sha,
      ...(input.artifactFile?.trim() ? { artifact_file: input.artifactFile.trim() } : {}),
    };
    const dispatchBody = await dispatchGitHubWorkflow({
      fetchFn: this.fetchFn,
      target,
      workflow,
      ref: input.ref,
      inputs,
      actionLabel: 'workflow dispatch',
    });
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
      return await checkGitLabBuildStatus({
        fetchFn: this.fetchFn,
        buildId,
        ctx,
        explicitApiBaseUrl: this.options.apiBaseUrl,
        explicitToken: this.options.token,
      });
    }
    return await checkGitHubBuildStatus({
      fetchFn: this.fetchFn,
      buildId,
      ctx,
      explicitApiBaseUrl: this.options.apiBaseUrl,
      explicitToken: this.options.token,
      onRunResolved: runId => {
        this.builds.set(buildId, { ...ctx, runId });
      },
    });
  }
}
