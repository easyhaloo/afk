import { deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeploymentRecipe } from './deployment.js';
import {
  CiPipelineBuildProvider,
  CiPipelineDeploymentProvider,
} from './ci-pipeline-adapter.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function buildSingleFileZip(fileName: string, content: string): Uint8Array {
  const nameBuf = Buffer.from(fileName, 'utf8');
  const rawBuf = Buffer.from(content, 'utf8');
  const compressed = deflateRawSync(rawBuf);

  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(8, 8);
  localHeader.writeUInt16LE(0, 10);
  localHeader.writeUInt16LE(0, 12);
  localHeader.writeUInt32LE(0, 14);
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(rawBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const cdOffset = localHeader.length + compressed.length;
  const centralDir = Buffer.alloc(46 + nameBuf.length);
  centralDir.writeUInt32LE(0x02014b50, 0);
  centralDir.writeUInt16LE(20, 4);
  centralDir.writeUInt16LE(20, 6);
  centralDir.writeUInt16LE(0, 8);
  centralDir.writeUInt16LE(8, 10);
  centralDir.writeUInt16LE(0, 12);
  centralDir.writeUInt16LE(0, 14);
  centralDir.writeUInt32LE(0, 16);
  centralDir.writeUInt32LE(compressed.length, 20);
  centralDir.writeUInt32LE(rawBuf.length, 24);
  centralDir.writeUInt16LE(nameBuf.length, 28);
  centralDir.writeUInt16LE(0, 30);
  centralDir.writeUInt16LE(0, 32);
  centralDir.writeUInt16LE(0, 34);
  centralDir.writeUInt16LE(0, 36);
  centralDir.writeUInt32LE(0, 38);
  centralDir.writeUInt32LE(0, 42);
  nameBuf.copy(centralDir, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, compressed, centralDir, eocd]);
}

function makeRecipe(overrides: Partial<DeploymentRecipe> = {}): DeploymentRecipe {
  return {
    project: 'acme/api',
    mode: 'pipeline-deploy',
    deployment: {
      provider: 'ci-pipeline',
      environment: 'staging',
      pipelineVars: [{ key: 'CLUSTER', value: 'eu-west' }],
    },
    ...overrides,
  };
}

describe('CiPipelineBuildProvider', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('triggers GitLab build pipeline, polls status, and downloads/parses build artifacts', async () => {
    const calls: Array<{ url: string; method: string; headers: HeadersInit | undefined; body: string | undefined }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({
        url,
        method,
        headers: init?.headers,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });

      if (method === 'POST' && url === 'https://gitlab.example.test/api/v4/projects/acme%2Fapi/pipeline') {
        return jsonResponse({ id: 701, status: 'pending' }, 201);
      }
      if (method === 'GET' && url === 'https://gitlab.example.test/api/v4/projects/acme%2Fapi/pipelines/701') {
        const pollCount = calls.filter(c => c.url.endsWith('/pipelines/701')).length;
        return jsonResponse({ id: 701, status: pollCount === 1 ? 'running' : 'success' });
      }
      if (method === 'GET' && url === 'https://gitlab.example.test/api/v4/projects/acme%2Fapi/pipelines/701/jobs') {
        return jsonResponse([
          { id: 88, name: 'test', status: 'success' },
          { id: 89, name: 'build-image', status: 'success', artifacts_file: { filename: 'artifacts.zip' } },
        ]);
      }
      if (method === 'GET' && url === 'https://gitlab.example.test/api/v4/projects/acme%2Fapi/jobs/89/artifacts/dist/artifacts.json') {
        return jsonResponse({
          artifacts: [
            {
              name: 'api',
              image: 'registry.example.test/acme/api:prd-42',
              digest: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const provider = new CiPipelineBuildProvider({
      platform: 'gitlab',
      apiBaseUrl: 'https://gitlab.example.test',
      token: 'glpat-secret',
      fetchFn: fetchMock,
    });

    const { buildId } = await provider.build({
      project: 'acme/api',
      ref: 'prd/42',
      sha: 'deadbeef1234',
      job: 'build-image',
      artifactFile: 'dist/artifacts.json',
    });

    expect(calls[0]?.headers).toMatchObject({ 'PRIVATE-TOKEN': 'glpat-secret' });
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      ref: 'prd/42',
      variables: [
        { key: 'BUILD_SHA', value: 'deadbeef1234' },
        { key: 'BUILD_JOB', value: 'build-image' },
      ],
    });

    const firstStatus = await provider.status(buildId);
    expect(firstStatus).toEqual({ state: 'running' });

    const secondStatus = await provider.status(buildId);
    expect(secondStatus).toEqual({
      state: 'succeeded',
      artifacts: [
        {
          name: 'api',
          image: 'registry.example.test/acme/api:prd-42',
          digest: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        },
      ],
    });
  });

  it('infers platform and self-hosted GitLab host from canonical project arguments', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async input => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith('/pipeline')) {
        return jsonResponse({ id: 501 }, 201);
      }
      if (url.endsWith('/pipelines/501')) {
        return jsonResponse({ id: 501, status: 'running' });
      }
      if (url.endsWith('/dispatches')) {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const provider = new CiPipelineBuildProvider({ token: 'tok', fetchFn: fetchMock });
    const { buildId: gitlabBuildId } = await provider.build({
      project: 'gitlab:git.corp.example/group/service',
      ref: 'main',
      sha: 'abc123',
    });
    expect(requestedUrls[0]).toBe('https://git.corp.example/api/v4/projects/group%2Fservice/pipeline');

    const freshProvider = new CiPipelineBuildProvider({ token: 'tok', fetchFn: fetchMock });
    expect(await freshProvider.status(gitlabBuildId)).toEqual({ state: 'running' });
    expect(requestedUrls[1]).toBe('https://git.corp.example/api/v4/projects/group%2Fservice/pipelines/501');

    await provider.build({
      project: 'github:acme/web',
      ref: 'main',
      sha: 'def456',
    });
    expect(requestedUrls[2]).toBe('https://api.github.com/repos/acme/web/actions/workflows/build.yml/dispatches');
  });

  it('classifies GitLab script failures as work and infra/HTTP errors as environment', async () => {
    let scenario: 'script' | 'runner' | 'http' | 'bad-artifact' = 'script';
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'POST') {
        return jsonResponse({ id: 900 }, 201);
      }
      if (url.endsWith('/pipelines/900')) {
        if (scenario === 'http') {
          return new Response('Bad Gateway', { status: 502 });
        }
        if (scenario === 'bad-artifact') {
          return jsonResponse({ id: 900, status: 'success' });
        }
        return jsonResponse({ id: 900, status: 'failed' });
      }
      if (url.endsWith('/pipelines/900/jobs')) {
        if (scenario === 'bad-artifact') {
          return jsonResponse([{ id: 10, name: 'build', status: 'success' }]);
        }
        return jsonResponse([
          {
            id: 10,
            name: 'test',
            status: 'failed',
            failure_reason: scenario === 'script' ? 'script_failure' : 'runner_system_failure',
          },
        ]);
      }
      if (url.endsWith('/jobs/10/artifacts/build-artifacts.json')) {
        return jsonResponse([{ name: 'api', image: 'acme/api:latest', digest: ':latest' }]);
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const provider = new CiPipelineBuildProvider({
      platform: 'gitlab',
      apiBaseUrl: 'https://gitlab.example.test/api/v4',
      token: 'tok',
      fetchFn: fetchMock,
    });

    const { buildId } = await provider.build({ project: 'acme/api', ref: 'main', sha: 'sha-1' });

    scenario = 'script';
    expect(await provider.status(buildId)).toMatchObject({ state: 'failed', failureClass: 'work' });

    scenario = 'runner';
    expect(await provider.status(buildId)).toMatchObject({ state: 'failed', failureClass: 'environment' });

    scenario = 'http';
    expect(await provider.status(buildId)).toMatchObject({ state: 'failed', failureClass: 'environment' });

    scenario = 'bad-artifact';
    expect(await provider.status(buildId)).toMatchObject({ state: 'failed', failureClass: 'work' });
  });

  it('triggers GitHub workflow dispatch (204), resolves run, and extracts build-artifacts.json from ZIP artifact', async () => {
    const zipBytes = buildSingleFileZip(
      'build-artifacts.json',
      JSON.stringify([
        {
          name: 'web',
          image: 'ghcr.io/acme/web:prd-42',
          digest: 'sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
        },
      ]),
    );

    let runCall = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (method === 'POST' && url === 'https://api.github.test/repos/acme/web/actions/workflows/build.yml/dispatches') {
        expect(JSON.parse(String(init?.body))).toEqual({
          ref: 'prd/42',
          inputs: { sha: 'cafebabe' },
        });
        return new Response(null, { status: 204 });
      }
      if (method === 'GET' && url.startsWith('https://api.github.test/repos/acme/web/actions/workflows/build.yml/runs')) {
        runCall += 1;
        return jsonResponse({
          workflow_runs: [
            {
              id: 555,
              head_sha: 'cafebabe',
              status: runCall === 1 ? 'in_progress' : 'completed',
              conclusion: runCall === 1 ? null : 'success',
            },
          ],
        });
      }
      if (method === 'GET' && url === 'https://api.github.test/repos/acme/web/actions/runs/555') {
        return jsonResponse({
          id: 555,
          status: 'completed',
          conclusion: 'success',
        });
      }
      if (method === 'GET' && url === 'https://api.github.test/repos/acme/web/actions/runs/555/artifacts') {
        return jsonResponse({
          artifacts: [
            {
              id: 77,
              name: 'build-artifacts',
              archive_download_url: 'https://api.github.test/repos/acme/web/actions/artifacts/77/zip',
            },
          ],
        });
      }
      if (method === 'GET' && url === 'https://api.github.test/repos/acme/web/actions/artifacts/77/zip') {
        return new Response(zipBytes, {
          status: 200,
          headers: { 'Content-Type': 'application/zip' },
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const provider = new CiPipelineBuildProvider({
      platform: 'github',
      apiBaseUrl: 'https://api.github.test',
      token: 'ghp-secret',
      fetchFn: fetchMock,
    });

    const { buildId } = await provider.build({
      project: 'acme/web',
      ref: 'prd/42',
      sha: 'cafebabe',
      job: 'build.yml',
    });

    expect(await provider.status(buildId)).toEqual({ state: 'running' });
    expect(await provider.status(buildId)).toEqual({
      state: 'succeeded',
      artifacts: [
        {
          name: 'web',
          image: 'ghcr.io/acme/web:prd-42',
          digest: 'sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
        },
      ],
    });
  });

  it('classifies GitHub workflow failure conclusions into work vs environment', async () => {
    let conclusion: 'failure' | 'timed_out' = 'failure';
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'POST') {
        return jsonResponse({ workflow_run_id: 321 }, 200);
      }
      if (url.endsWith('/actions/runs/321')) {
        return jsonResponse({ id: 321, status: 'completed', conclusion });
      }
      if (url.endsWith('/actions/runs/321/jobs')) {
        return jsonResponse({ jobs: [{ id: 1, status: 'completed', conclusion }] });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const provider = new CiPipelineBuildProvider({
      platform: 'github',
      apiBaseUrl: 'https://api.github.test',
      token: 'ghp-secret',
      fetchFn: fetchMock,
    });

    const { buildId } = await provider.build({ project: 'acme/web', ref: 'main', sha: 'sha-x', job: 'ci.yml' });

    conclusion = 'failure';
    expect(await provider.status(buildId)).toMatchObject({ state: 'failed', failureClass: 'work' });

    conclusion = 'timed_out';
    expect(await provider.status(buildId)).toMatchObject({ state: 'failed', failureClass: 'environment' });
  });
});

describe('CiPipelineDeploymentProvider', () => {
  it('supports GitLab snapshot, deploy with pipelineVars+DEPLOY_ENV+DEPLOY_SHA, status, and rollback', async () => {
    let statusStep = 0;
    const postBodies: unknown[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (method === 'GET' && url === 'https://gitlab.example.test/api/v4/projects/acme%2Fapi/environments?name=staging') {
        return jsonResponse([
          {
            id: 4,
            name: 'staging',
            last_deployment: { id: 100, ref: 'main', sha: 'baseline-sha-111' },
          },
        ]);
      }
      if (method === 'POST' && url === 'https://gitlab.example.test/api/v4/projects/acme%2Fapi/pipeline') {
        postBodies.push(JSON.parse(String(init?.body)));
        return jsonResponse({ id: postBodies.length === 1 ? 801 : 802 }, 201);
      }
      if (method === 'GET' && url === 'https://gitlab.example.test/api/v4/projects/acme%2Fapi/pipelines/801') {
        statusStep += 1;
        return jsonResponse({
          id: 801,
          status: statusStep === 1 ? 'running' : 'success',
          web_url: 'https://gitlab.example.test/acme/api/-/pipelines/801',
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const provider = new CiPipelineDeploymentProvider({
      platform: 'gitlab',
      apiBaseUrl: 'https://gitlab.example.test/api/v4',
      token: 'glpat-deploy',
      fetchFn: fetchMock,
      now: () => new Date('2026-12-14T00:00:00.000Z'),
    });

    const recipe = makeRecipe();
    const snapshot = await provider.snapshot({
      environment: 'staging',
      project: 'acme/api',
      recipe,
    });
    expect(snapshot).toEqual({
      project: 'acme/api',
      provider: 'ci-pipeline',
      versionRef: 'main',
      digest: 'baseline-sha-111',
      capturedAt: '2026-12-14T00:00:00.000Z',
    });

    const { deploymentId } = await provider.deploy({
      environment: 'staging',
      project: 'acme/api',
      sha: 'prd-sha-222',
      recipe,
    });

    expect(postBodies[0]).toEqual({
      ref: 'prd-sha-222',
      variables: [
        { key: 'CLUSTER', value: 'eu-west' },
        { key: 'DEPLOY_ENV', value: 'staging' },
        { key: 'DEPLOY_SHA', value: 'prd-sha-222' },
      ],
    });

    expect(await provider.status(deploymentId)).toEqual({ state: 'running' });
    expect(await provider.status(deploymentId)).toEqual({
      state: 'succeeded',
      url: 'https://gitlab.example.test/acme/api/-/pipelines/801',
    });

    const rollback = await provider.rollback({
      environment: 'staging',
      project: 'acme/api',
      snapshot,
      recipe,
    });
    expect(rollback).toEqual({ restored: true });
    expect(postBodies[1]).toEqual({
      ref: 'main',
      variables: [
        { key: 'CLUSTER', value: 'eu-west' },
        { key: 'DEPLOY_ENV', value: 'staging' },
        { key: 'DEPLOY_SHA', value: 'baseline-sha-111' },
        { key: 'DEPLOY_ROLLBACK', value: 'true' },
      ],
    });
  });

  it('supports GitHub snapshot, deploy, status, and rollback', async () => {
    const dispatches: unknown[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (method === 'GET' && url === 'https://api.github.test/repos/acme/web/deployments?environment=staging&per_page=10') {
        return jsonResponse([
          { id: 12, environment: 'staging', ref: 'main', sha: 'gh-baseline-sha' },
        ]);
      }
      if (method === 'POST' && url === 'https://api.github.test/repos/acme/web/actions/workflows/deploy.yml/dispatches') {
        dispatches.push(JSON.parse(String(init?.body)));
        return jsonResponse({ workflow_run_id: 901 }, 200);
      }
      if (method === 'GET' && url === 'https://api.github.test/repos/acme/web/actions/runs/901') {
        return jsonResponse({
          id: 901,
          status: 'completed',
          conclusion: 'failure',
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const provider = new CiPipelineDeploymentProvider({
      platform: 'github',
      apiBaseUrl: 'https://api.github.test',
      token: 'ghp-deploy',
      fetchFn: fetchMock,
      now: () => new Date('2026-12-14T01:00:00.000Z'),
    });

    const recipe = makeRecipe({ project: 'acme/web' });
    const snapshot = await provider.snapshot({ environment: 'staging', project: 'acme/web', recipe });
    expect(snapshot).toEqual({
      project: 'acme/web',
      provider: 'ci-pipeline',
      versionRef: 'main',
      digest: 'gh-baseline-sha',
      capturedAt: '2026-12-14T01:00:00.000Z',
    });

    const { deploymentId } = await provider.deploy({
      environment: 'staging',
      project: 'acme/web',
      sha: 'prd-sha-999',
      recipe,
    });
    expect(dispatches[0]).toEqual({
      ref: 'prd-sha-999',
      inputs: {
        CLUSTER: 'eu-west',
        DEPLOY_ENV: 'staging',
        DEPLOY_SHA: 'prd-sha-999',
      },
    });

    expect(await provider.status(deploymentId)).toEqual({
      state: 'failed',
      error: "GitHub deployment run 901 completed with conclusion 'failure'",
    });

    const rollback = await provider.rollback({
      environment: 'staging',
      project: 'acme/web',
      snapshot,
      recipe,
    });
    expect(rollback).toEqual({ restored: true });
    expect(dispatches[1]).toEqual({
      ref: 'main',
      inputs: {
        CLUSTER: 'eu-west',
        DEPLOY_ENV: 'staging',
        DEPLOY_SHA: 'gh-baseline-sha',
        DEPLOY_ROLLBACK: 'true',
      },
    });
  });
});
