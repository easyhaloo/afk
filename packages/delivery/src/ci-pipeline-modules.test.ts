import { deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeploymentRecipe } from './deployment.js';
import {
  buildAuthHeaders,
  decodeRunId,
  encodeArtifactSegments,
  encodeRunId,
  errorMessage,
  findVarValue,
  formatHttpError,
  gitLabProjectHost,
  inferPlatform,
  parseOptionalResponseJson,
  parseResponseJson,
  readResponseTextSafe,
  resolveDeployVars,
  resolveGitHubApiBaseUrl,
  resolveGitLabApiBaseUrl,
  resolveProjectTarget,
  resolveToken,
  stripTrailingSlashes,
  varsToInputObject,
  type PipelineRunContext,
} from './ci-pipeline-common.js';
import {
  checkGitHubBuildStatus,
  dispatchGitHubWorkflow,
  resolveGitHubDeployWorkflow,
  resolveGitHubWorkflowRun,
} from './github-actions-client.js';
import {
  checkGitLabBuildStatus,
  classifyGitLabFailureReason,
  triggerGitLabPipeline,
} from './gitlab-ci-client.js';
import { CiPipelineBuildProvider } from './ci-pipeline-build.js';
import { CiPipelineDeploymentProvider } from './ci-pipeline-deployment.js';

const ENV_KEYS = ['GITHUB_TOKEN', 'GH_TOKEN', 'GITLAB_TOKEN', 'GITLAB_URL', 'GITHUB_API_URL'] as const;
type EnvKey = (typeof ENV_KEYS)[number];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function textResponse(text: string, status = 200): Response {
  return new Response(text, { status, headers: { 'Content-Type': 'text/plain' } });
}

function emptyResponse(status = 204): Response {
  return new Response(null, { status });
}

function makeRecipe(overrides: Partial<DeploymentRecipe> = {}): DeploymentRecipe {
  return {
    project: 'acme/api',
    mode: 'pipeline-deploy',
    deployment: { provider: 'ci-pipeline', environment: 'staging' },
    ...overrides,
  };
}

function buildZipFileContent(fileName: string, content: string): Uint8Array {
  const nameBuf = Buffer.from(fileName, 'utf8');
  const rawBuf = Buffer.from(content, 'utf8');
  const compressed = deflateRawSync(rawBuf);
  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(8, 8);
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(rawBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(localHeader, 30);
  const cdOffset = localHeader.length + compressed.length;
  const centralDir = Buffer.alloc(46 + nameBuf.length);
  centralDir.writeUInt32LE(0x02014b50, 0);
  centralDir.writeUInt16LE(20, 4);
  centralDir.writeUInt16LE(20, 6);
  centralDir.writeUInt16LE(8, 10);
  centralDir.writeUInt32LE(compressed.length, 20);
  centralDir.writeUInt32LE(rawBuf.length, 24);
  centralDir.writeUInt16LE(nameBuf.length, 28);
  nameBuf.copy(centralDir, 46);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([localHeader, compressed, centralDir, eocd]);
}

function queuedFetch(...responses: Response[]): typeof fetch {
  const fn = vi.fn<typeof fetch>();
  for (const response of responses) fn.mockResolvedValueOnce(response);
  return fn as unknown as typeof fetch;
}

describe('ci-pipeline-common helpers', () => {
  const savedEnv: Partial<Record<EnvKey, string | undefined>> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    for (const key of ENV_KEYS) delete process.env[key];
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('handles project hosts, strings, and response body helpers', async () => {
    expect(gitLabProjectHost('gitlab.example.com/group/api')).toBe('gitlab.example.com');
    expect(gitLabProjectHost('group/api')).toBeUndefined();
    expect(gitLabProjectHost('')).toBeUndefined();
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('plain')).toBe('plain');
    expect(stripTrailingSlashes('https://example.test///')).toBe('https://example.test');
    expect(stripTrailingSlashes('https://example.test')).toBe('https://example.test');
    expect(formatHttpError('GitLab', 'lookup', jsonResponse({}, 503), '')).toBe('GitLab lookup failed with HTTP 503');
    expect(formatHttpError('GitLab', 'lookup', jsonResponse({}, 503), 'down')).toBe('GitLab lookup failed with HTTP 503: down');

    expect(await readResponseTextSafe({ text: () => Promise.reject(new Error('read failed')) } as unknown as Response)).toBe('');
    expect(await readResponseTextSafe({} as Response)).toBe('');
    expect(await parseResponseJson({ json: () => Promise.resolve({ ok: true }) } as unknown as Response, 'label')).toEqual({ ok: true });
    expect(await parseResponseJson({ text: () => Promise.resolve('{"ok":true}') } as unknown as Response, 'label')).toEqual({ ok: true });
    await expect(parseResponseJson({ text: () => Promise.resolve('not-json') } as unknown as Response, 'label'))
      .rejects.toThrow('Invalid JSON from label');
    expect(await parseOptionalResponseJson(emptyResponse(204))).toBeUndefined();
    expect(await parseOptionalResponseJson({ text: () => Promise.resolve('   ') } as unknown as Response)).toBeUndefined();
    expect(await parseOptionalResponseJson({ text: () => Promise.resolve('{"ok":1}') } as unknown as Response)).toEqual({ ok: 1 });
    expect(await parseOptionalResponseJson({ text: () => Promise.resolve('{bad') } as unknown as Response)).toBeUndefined();
    expect(await parseOptionalResponseJson({ json: () => Promise.resolve({ ok: 2 }) } as unknown as Response)).toEqual({ ok: 2 });
    expect(await parseOptionalResponseJson({ json: () => Promise.reject(new Error('bad')) } as unknown as Response)).toBeUndefined();
    expect(await parseOptionalResponseJson({} as Response)).toBeUndefined();
  });

  it('infers platform from explicit option, project argument, api base, and env', () => {
    expect(inferPlatform({ platform: 'gitlab' }, 'acme/api')).toBe('gitlab');
    expect(inferPlatform({}, 'github:acme/api')).toBe('github');
    expect(inferPlatform({}, 'gitlab:git.example.com/acme/api')).toBe('gitlab');
    expect(inferPlatform({}, 'geelib:acme/api')).toBe('gitlab');
    expect(inferPlatform({ apiBaseUrl: 'https://GITHUB.example.test/api/v3' }, 'acme/api')).toBe('github');
    expect(inferPlatform({ apiBaseUrl: 'https://gitlab.example.test/api/v4' }, 'acme/api')).toBe('gitlab');
    expect(inferPlatform({}, 'acme/api')).toBe('gitlab');
    process.env.GITHUB_TOKEN = 'gh';
    expect(inferPlatform({}, 'acme/api')).toBe('github');
    process.env.GITLAB_TOKEN = 'gl';
    expect(inferPlatform({}, 'acme/api')).toBe('gitlab');
    delete process.env.GITHUB_TOKEN;
    process.env.GITLAB_URL = 'https://gitlab.example.test';
    expect(inferPlatform({}, 'acme/api')).toBe('gitlab');
    delete process.env.GITLAB_TOKEN;
    expect(inferPlatform({}, 'acme/api')).toBe('gitlab');
    process.env.GH_TOKEN = 'gh2';
    expect(inferPlatform({}, 'acme/api')).toBe('github');
  });

  it('resolves API base URLs and tokens from options and environment', () => {
    expect(resolveGitLabApiBaseUrl('https://git.example.test/api/v4/')).toBe('https://git.example.test/api/v4');
    expect(resolveGitLabApiBaseUrl('https://git.example.test/')).toBe('https://git.example.test/api/v4');
    expect(resolveGitLabApiBaseUrl('https://git.example.test/custom')).toBe('https://git.example.test/custom');
    expect(resolveGitLabApiBaseUrl('not a url')).toBe('not a url');
    expect(resolveGitLabApiBaseUrl(undefined, 'git.example.com')).toBe('https://git.example.com/api/v4');
    process.env.GITLAB_URL = 'gitlab.example.test/';
    expect(resolveGitLabApiBaseUrl()).toBe('https://gitlab.example.test/api/v4');
    process.env.GITLAB_URL = 'https://gitlab.example.test/api/v4';
    expect(resolveGitLabApiBaseUrl()).toBe('https://gitlab.example.test/api/v4');
    delete process.env.GITLAB_URL;
    expect(resolveGitLabApiBaseUrl()).toBe('https://gitlab.com/api/v4');

    expect(resolveGitHubApiBaseUrl('https://github.example.test/api/v3/')).toBe('https://github.example.test/api/v3');
    process.env.GITHUB_API_URL = 'https://api.github.example.test/';
    expect(resolveGitHubApiBaseUrl()).toBe('https://api.github.example.test');
    delete process.env.GITHUB_API_URL;
    expect(resolveGitHubApiBaseUrl()).toBe('https://api.github.com');

    expect(resolveToken('gitlab', ' explicit ')).toBe('explicit');
    process.env.GITLAB_TOKEN = 'gl-token';
    expect(resolveToken('gitlab')).toBe('gl-token');
    delete process.env.GITLAB_TOKEN;
    expect(resolveToken('gitlab')).toBeUndefined();
    process.env.GITHUB_TOKEN = 'gh-token';
    expect(resolveToken('github')).toBe('gh-token');
    delete process.env.GITHUB_TOKEN;
    process.env.GH_TOKEN = 'gh2-token';
    expect(resolveToken('github')).toBe('gh2-token');
    delete process.env.GH_TOKEN;
    expect(resolveToken('github')).toBeUndefined();
  });

  it('resolves project targets and rejects invalid identifiers', () => {
    expect(() => resolveProjectTarget('   ', {})).toThrow('must not be empty');
    expect(() => resolveProjectTarget('/', { platform: 'gitlab' })).toThrow('Invalid gitlab project identifier');
    expect(() => resolveProjectTarget('acme/api/extra', { platform: 'github' })).toThrow('owner/repo');
    expect(() => resolveProjectTarget('github:acme/api#bad', {})).toThrow('work item project key is invalid');
    expect(() => resolveProjectTarget('github:acme/api with space', {})).toThrow('work item project key is invalid');
    expect(() => resolveProjectTarget('github:acme/./api', {})).toThrow('work item project key is invalid');
    expect(() => resolveProjectTarget('github:acme/api:8080', {})).toThrow('work item project key is invalid');
    expect(() => resolveProjectTarget('gitlab:git.example.com:99999/acme/api', {})).toThrow('work item project key is invalid');
    expect(() => resolveProjectTarget('gitlab:git.example.com', {})).toThrow('must include a project path');
    expect(() => resolveProjectTarget('gitlab:git.example.com/', {})).toThrow('work item project key is invalid');
    expect(() => resolveProjectTarget('git.example.com', { platform: 'gitlab' })).toThrow('GitLab project must include a project path');

    expect(resolveProjectTarget('github:acme/api.git', { token: 't' })).toMatchObject({
      platform: 'github', projectPath: 'acme/api', owner: 'acme', repo: 'api', token: 't',
    });
    expect(resolveProjectTarget('gitlab:git.example.com:8443/acme/api', {})).toMatchObject({
      platform: 'gitlab', projectPath: 'acme/api', host: 'git.example.com:8443',
      apiBaseUrl: 'https://git.example.com:8443/api/v4',
    });
    expect(resolveProjectTarget('git.example.com/acme/api', { platform: 'gitlab' })).toMatchObject({
      platform: 'gitlab', projectPath: 'acme/api', host: 'git.example.com',
    });
    expect(resolveProjectTarget('geelib:acme/api', { platform: 'gitlab' })).toMatchObject({
      platform: 'gitlab', projectPath: 'acme/api',
    });
  });

  it('builds auth headers, encodes segments/run ids, and resolves deploy vars', () => {
    expect(buildAuthHeaders('github', 'tok', true)).toEqual({
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: 'Bearer tok',
      'Content-Type': 'application/json',
    });
    expect(buildAuthHeaders('github')).toEqual({
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    });
    expect(buildAuthHeaders('gitlab', 'tok')).toEqual({ Accept: 'application/json', 'PRIVATE-TOKEN': 'tok' });
    expect(buildAuthHeaders('gitlab')).toEqual({ Accept: 'application/json' });
    expect(encodeArtifactSegments('/dist//my artifact.json')).toBe('dist/my%20artifact.json');

    const gitlabCtx: PipelineRunContext = {
      platform: 'gitlab', projectPath: 'acme/api', host: 'git.example.com',
      runId: '42', job: 'build', artifactFile: 'dist/artifacts.json',
    };
    const gitlabId = encodeRunId(gitlabCtx);
    expect(gitlabId).toBe('gitlab:git.example.com%2Facme%2Fapi:42?job=build&artifactFile=dist%2Fartifacts.json');
    expect(decodeRunId(gitlabId, new Map())).toMatchObject({
      platform: 'gitlab', projectPath: 'acme/api', host: 'git.example.com', runId: '42', job: 'build',
    });
    const gitlabNoHost = encodeRunId({ platform: 'gitlab', projectPath: 'acme/api', runId: '7' });
    expect(decodeRunId(gitlabNoHost, new Map())).toMatchObject({ platform: 'gitlab', projectPath: 'acme/api', runId: '7' });

    const githubRunId = encodeRunId({
      platform: 'github', projectPath: 'acme/api', runId: '99', workflow: 'deploy.yml', artifactFile: 'artifacts.json',
    });
    expect(decodeRunId(githubRunId, new Map())).toMatchObject({
      platform: 'github', projectPath: 'acme/api', owner: 'acme', repo: 'api', runId: '99', workflow: 'deploy.yml',
    });
    const githubWorkflowCtx: PipelineRunContext = {
      platform: 'github', projectPath: 'acme/api', workflow: 'build.yml', ref: 'main', sha: 'deadbeef',
    };
    const githubWorkflowId = encodeRunId(githubWorkflowCtx);
    expect(decodeRunId(githubWorkflowId, new Map())).toMatchObject({
      platform: 'github', workflow: 'build.yml', ref: 'main', sha: 'deadbeef',
    });
    const cache = new Map([[githubWorkflowId, githubWorkflowCtx]]);
    expect(decodeRunId(githubWorkflowId, cache)).toBe(githubWorkflowCtx);
    expect(() => decodeRunId('github:badproject:run:1', new Map())).toThrow('missing owner/repo');
    expect(() => decodeRunId('unknown:acme/api:1', new Map())).toThrow('Unrecognized CI pipeline run ID');

    expect(resolveDeployVars('staging', 'abc', [
      { key: '', value: 'skip' }, { key: 'OVERRIDE', value: '  ' },
    ])).toEqual([
      { key: 'OVERRIDE', value: '  ' },
      { key: 'DEPLOY_ENV', value: 'staging' },
      { key: 'DEPLOY_SHA', value: 'abc' },
    ]);
    expect(resolveDeployVars('prod', 'abc', undefined, [{ name: 'api', image: 'img' }]))
      .toContainEqual({ key: 'DEPLOY_ARTIFACTS', value: JSON.stringify([{ name: 'api', image: 'img' }]) });
    expect(varsToInputObject([{ key: 'A', value: '1' }])).toEqual({ A: '1' });
    expect(findVarValue(undefined, ['A'])).toBeUndefined();
    expect(findVarValue([{ key: 'A', value: '   ' }, { key: 'B', value: ' ok ' }], ['A', 'B'])).toBe('ok');
    expect(findVarValue([{ key: 'A', value: '1' }], ['MISSING'])).toBeUndefined();
  });
});

describe('ci-pipeline client edge cases', () => {
  it('resolves GitHub deploy workflows and dispatch/run lookups', async () => {
    expect(resolveGitHubDeployWorkflow({ pipelineVars: [{ key: 'DEPLOY_WORKFLOW', value: 'ship.yml' }] })).toBe('ship.yml');
    expect(resolveGitHubDeployWorkflow({ pipelineVars: [{ key: 'WORKFLOW', value: 'ship2.yml' }] })).toBe('ship2.yml');
    expect(resolveGitHubDeployWorkflow({ workload: 'release.yaml' })).toBe('release.yaml');
    expect(resolveGitHubDeployWorkflow({ workload: 'service' })).toBe('deploy.yml');

    const target = resolveProjectTarget('github:acme/api', { apiBaseUrl: 'https://api.github.test', token: 'tok' });
    const dispatchFetch = queuedFetch(emptyResponse(204), textResponse('nope', 403));
    expect(await dispatchGitHubWorkflow({
      fetchFn: dispatchFetch, target, workflow: 'deploy.yml', ref: 'main', inputs: { A: '1' }, actionLabel: 'dispatch',
    })).toBeUndefined();
    await expect(dispatchGitHubWorkflow({
      fetchFn: dispatchFetch, target, workflow: 'deploy.yml', ref: 'main', inputs: {}, actionLabel: 'dispatch',
    })).rejects.toThrow('GitHub dispatch failed with HTTP 403: nope');

    const runFetch = queuedFetch(
      jsonResponse({ workflow_runs: [] }),
      jsonResponse({ workflow_runs: [{ id: 1, head_sha: 'aaa' }, { id: 2, head_sha: 'bbb' }] }),
      jsonResponse({}),
      textResponse('bad', 500),
    );
    expect(await resolveGitHubWorkflowRun({
      fetchFn: runFetch, apiBaseUrl: 'https://api.github.test', headers: {},
      owner: 'acme', repo: 'api', workflow: 'build.yml', ref: 'main', sha: 'bbb',
    })).toBeUndefined();
    expect(await resolveGitHubWorkflowRun({
      fetchFn: runFetch, apiBaseUrl: 'https://api.github.test', headers: {},
      owner: 'acme', repo: 'api', workflow: 'build.yml', sha: 'bbb',
    })).toMatchObject({ id: 2 });
    expect(await resolveGitHubWorkflowRun({
      fetchFn: runFetch, apiBaseUrl: 'https://api.github.test', headers: {},
      owner: 'acme', repo: 'api', workflow: 'build.yml',
    })).toBeUndefined();
    await expect(resolveGitHubWorkflowRun({
      fetchFn: runFetch, apiBaseUrl: 'https://api.github.test', headers: {},
      owner: 'acme', repo: 'api', workflow: 'build.yml',
    })).rejects.toThrow('HTTP 500');
  });

  it('classifies GitHub infra conclusions and job lookup failures', async () => {
    const ctx: PipelineRunContext = {
      platform: 'github', projectPath: 'acme/api', owner: 'acme', repo: 'api',
      runId: '10', apiBaseUrl: 'https://api.github.test',
    };
    const fetchFn = queuedFetch(
      jsonResponse({ id: 10, status: 'completed', conclusion: 'timed_out' }),
      jsonResponse({ id: 10, status: 'in_progress' }),
      jsonResponse({ id: 10, status: 'completed', conclusion: 'failure' }),
      textResponse('server error', 502),
      jsonResponse({ id: 10, status: 'completed', conclusion: 'failure' }),
      jsonResponse({ jobs: [{ id: 1, conclusion: 'success' }] }),
    );
    expect(await checkGitHubBuildStatus({ fetchFn, buildId: 'b', ctx, onRunResolved: vi.fn() }))
      .toMatchObject({ state: 'failed', failureClass: 'environment' });
    expect(await checkGitHubBuildStatus({ fetchFn, buildId: 'b', ctx, onRunResolved: vi.fn() }))
      .toEqual({ state: 'running' });
    expect(await checkGitHubBuildStatus({ fetchFn, buildId: 'b', ctx, onRunResolved: vi.fn() }))
      .toMatchObject({ state: 'failed', failureClass: 'environment' });
    expect(await checkGitHubBuildStatus({ fetchFn, buildId: 'b', ctx, onRunResolved: vi.fn() }))
      .toMatchObject({ state: 'failed', failureClass: 'work' });
  });

  it('handles GitHub artifact selection, download, and parsing errors', async () => {
    const ctx: PipelineRunContext = {
      platform: 'github', projectPath: 'acme/api', owner: 'acme', repo: 'api',
      runId: '10', apiBaseUrl: 'https://api.github.test',
    };
    const fetchFn = queuedFetch(
      jsonResponse({ id: 10, status: 'completed', conclusion: 'success' }),
      textResponse('down', 503),
      jsonResponse({ id: 10, status: 'completed', conclusion: 'success' }),
      jsonResponse({ artifacts: [{ id: 5, name: 'old', expired: true }] }),
      jsonResponse({ id: 10, status: 'completed', conclusion: 'success' }),
      jsonResponse({ artifacts: [{ id: 6, name: 'artifacts.json' }] }),
      textResponse('missing', 404),
      jsonResponse({ id: 10, status: 'completed', conclusion: 'success' }),
      jsonResponse({ artifacts: [{ id: 6, name: 'artifacts.json', archive_download_url: 'https://dl.test/6' }] }),
      new Response(buildZipFileContent('build-artifacts.json', 'not-json'), { status: 200 }),
    );
    expect(await checkGitHubBuildStatus({ fetchFn, buildId: 'b', ctx, onRunResolved: vi.fn() }))
      .toMatchObject({ state: 'failed', failureClass: 'environment' });
    expect(await checkGitHubBuildStatus({ fetchFn, buildId: 'b', ctx, onRunResolved: vi.fn() }))
      .toMatchObject({ state: 'failed', failureClass: 'work' });
    expect(await checkGitHubBuildStatus({ fetchFn, buildId: 'b', ctx, onRunResolved: vi.fn() }))
      .toMatchObject({ state: 'failed', failureClass: 'environment' });
    expect(await checkGitHubBuildStatus({ fetchFn, buildId: 'b', ctx, onRunResolved: vi.fn() }))
      .toMatchObject({ state: 'failed', failureClass: 'work' });
    const failingFetch = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('network down'));
    expect(await checkGitHubBuildStatus({ fetchFn: failingFetch, buildId: 'b', ctx, onRunResolved: vi.fn() }))
      .toMatchObject({ state: 'failed', failureClass: 'environment' });
  });

  it('classifies GitLab failure reasons and handles pipeline/artifact errors', async () => {
    expect(classifyGitLabFailureReason()).toBe('work');
    expect(classifyGitLabFailureReason(' RUNNER_SYSTEM_FAILURE ')).toBe('environment');
    expect(classifyGitLabFailureReason('script_failure')).toBe('work');

    const target = resolveProjectTarget('gitlab:acme/api', { apiBaseUrl: 'https://git.test/api/v4', token: 'tok' });
    const triggerFetch = queuedFetch(
      textResponse('denied', 403),
      jsonResponse({}),
      jsonResponse({}),
      jsonResponse({ id: 11, status: 'pending' }),
    );
    await expect(triggerGitLabPipeline({ fetchFn: triggerFetch, target, ref: 'main', variables: [], actionLabel: 'build pipeline trigger' }))
      .rejects.toThrow('HTTP 403: denied');
    await expect(triggerGitLabPipeline({ fetchFn: triggerFetch, target, ref: 'main', variables: [], actionLabel: 'build pipeline trigger' }))
      .rejects.toThrow('missing pipeline id');
    await expect(triggerGitLabPipeline({ fetchFn: triggerFetch, target, ref: 'main', variables: [], actionLabel: 'deployment pipeline trigger' }))
      .rejects.toThrow('deployment pipeline response missing pipeline id');

    const ctx: PipelineRunContext = {
      platform: 'gitlab', projectPath: 'acme/api', runId: '11', apiBaseUrl: 'https://git.test/api/v4',
    };
    const statusFetch = queuedFetch(
      textResponse('denied', 403),
      jsonResponse({ id: 11, status: 'canceled' }),
      jsonResponse({ id: 11, status: 'failed', failure_reason: 'api_failure' }),
      jsonResponse({ status: 'failed' }),
      textResponse('error', 500),
      jsonResponse({ status: 'failed' }),
      jsonResponse([{ id: 1, name: 'test', status: 'failed', failure_reason: 'runner_system_failure' }]),
      jsonResponse({ status: 'success' }),
      textResponse('down', 503),
      jsonResponse({ status: 'success' }),
      jsonResponse([{ id: 2, name: 'other', status: 'success' }]),
    );
    expect(await checkGitLabBuildStatus({ fetchFn: statusFetch, buildId: 'b', ctx }))
      .toMatchObject({ state: 'failed', failureClass: 'environment' });
    expect(await checkGitLabBuildStatus({ fetchFn: statusFetch, buildId: 'b', ctx }))
      .toMatchObject({ state: 'failed', failureClass: 'environment' });
    expect(await checkGitLabBuildStatus({ fetchFn: statusFetch, buildId: 'b', ctx }))
      .toMatchObject({ state: 'failed', failureClass: 'environment' });
    expect(await checkGitLabBuildStatus({ fetchFn: statusFetch, buildId: 'b', ctx }))
      .toMatchObject({ state: 'failed', failureClass: 'environment' });
    expect(await checkGitLabBuildStatus({ fetchFn: statusFetch, buildId: 'b', ctx }))
      .toMatchObject({ state: 'failed', failureClass: 'environment' });
    expect(await checkGitLabBuildStatus({ fetchFn: statusFetch, buildId: 'b', ctx }))
      .toMatchObject({ state: 'failed', failureClass: 'environment' });
  });

  it('handles build provider dispatch and invalid build IDs', async () => {
    const fetchFn = queuedFetch(jsonResponse({ id: 5 }));
    const provider = new CiPipelineBuildProvider({
      platform: 'github', apiBaseUrl: 'https://api.github.test', token: 'tok', fetchFn,
    });
    const { buildId } = await provider.build({
      project: 'acme/api', ref: 'main', sha: 'abc', job: 'custom.yml', artifactFile: 'custom.json',
    });
    expect(buildId).toContain('github:acme%2Fapi:run:5');
    expect(await provider.status('invalid-run-id')).toMatchObject({
      state: 'failed', failureClass: 'environment',
    });
  });
});

describe('CiPipelineDeploymentProvider edge cases', () => {
  it('rejects invalid snapshots, statuses, and rollbacks', async () => {
    const fetchFn = queuedFetch(
      textResponse('denied', 403),
      jsonResponse([{ id: 1, name: 'staging', last_deployment: { sha: 'sha1', ref: 'main' } }]),
      jsonResponse([{ id: 1, name: 'staging' }]),
      jsonResponse([{ id: 9, sha: 'sha2', ref: 'v2' }]),
      jsonResponse([{ id: 1, name: 'staging', last_deployment: { deployable: { pipeline: { ref: 'v3', sha: 'sha3' } } } }]),
      jsonResponse([{ id: 1, name: 'staging', last_deployment: { deployable: { commit: { id: 'sha4' } } } }]),
      textResponse('denied', 403),
      jsonResponse({ id: 4, status: 'running', web_url: 'https://git.test/pipelines/4' }),
      jsonResponse({ id: 5, status: 'success', web_url: 'https://git.test/pipelines/5' }),
      jsonResponse({ id: 6, status: 'failed' }),
      textResponse('bad', 400),
    );

    const provider = new CiPipelineDeploymentProvider({ platform: 'gitlab', fetchFn });
    await expect(provider.snapshot({
      environment: 'staging', project: 'acme/api', recipe: makeRecipe(),
    })).rejects.toThrow('HTTP 403');
    expect(await provider.snapshot({
      environment: 'staging', project: 'acme/api', recipe: makeRecipe(),
    })).toMatchObject({ versionRef: 'main', digest: 'sha1' });
    expect(await provider.snapshot({
      environment: 'staging', project: 'acme/api', recipe: makeRecipe(),
    })).toMatchObject({ versionRef: 'v2', digest: 'sha2' });
    expect(await provider.snapshot({
      environment: 'staging', project: 'acme/api', recipe: makeRecipe(),
    })).toMatchObject({ versionRef: 'v3', digest: 'sha3' });
    expect(await provider.snapshot({
      environment: 'staging', project: 'acme/api', recipe: makeRecipe(),
    })).toMatchObject({ versionRef: 'sha4', digest: 'sha4' });
    expect(await provider.status('gitlab:acme%2Fapi:9')).toMatchObject({ state: 'failed' });
    expect(await provider.status('gitlab:acme%2Fapi:4')).toEqual({ state: 'running' });
    expect(await provider.status('gitlab:acme%2Fapi:5')).toEqual({ state: 'succeeded', url: 'https://git.test/pipelines/5' });
    expect(await provider.status('gitlab:acme%2Fapi:6')).toMatchObject({ state: 'failed' });
    expect(await provider.status('gitlab:acme%2Fapi:7')).toMatchObject({ state: 'failed' });

    const recipe = makeRecipe({
      deployment: { provider: 'ci-pipeline', environment: 'staging', pipelineVars: [{ key: 'DEPLOY_WORKFLOW', value: 'ship.yml' }] },
    });
    expect(await provider.rollback({
      environment: 'staging', project: 'acme/api', recipe,
      snapshot: { project: 'acme/api', provider: 'ci-pipeline', versionRef: '  ', capturedAt: '2026-01-01T00:00:00Z' },
    })).toMatchObject({ restored: false });
    expect(await provider.rollback({
      environment: 'staging', project: 'acme/api', recipe,
      snapshot: { project: 'acme/api', provider: 'ci-pipeline', versionRef: 'v1', capturedAt: '2026-01-01T00:00:00Z' },
    })).toMatchObject({ restored: false });
  });

  it('handles GitHub snapshot variants and deployment status failures', async () => {
    const fetchFn = queuedFetch(
      jsonResponse([
        { id: 1, environment: 'staging', payload: { digest: '   ', imageDigest: '' }, sha: 'sha1', ref: 'v1' },
      ]),
      jsonResponse([]),
      jsonResponse({ id: 7, status: 'completed', conclusion: 'success' }),
      jsonResponse({ id: 8, status: 'in_progress' }),
      jsonResponse({ id: 9, status: 'completed', conclusion: 'failure' }),
    );
    const provider = new CiPipelineDeploymentProvider({
      platform: 'github', apiBaseUrl: 'https://api.github.test', fetchFn,
    });
    expect(await provider.snapshot({
      environment: 'staging', project: 'acme/api', recipe: makeRecipe(),
    })).toMatchObject({ versionRef: 'v1', digest: 'sha1' });
    await expect(provider.snapshot({
      environment: 'staging', project: 'acme/api', recipe: makeRecipe(),
    })).rejects.toThrow('No GitHub deployment found');
    expect(await provider.status('github:acme%2Fapi:run:7')).toEqual({ state: 'succeeded' });
    expect(await provider.status('github:acme%2Fapi:run:8')).toEqual({ state: 'running' });
    expect(await provider.status('github:acme%2Fapi:run:9')).toMatchObject({ state: 'failed' });
  });
});
