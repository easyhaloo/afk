import { describe, expect, it, vi } from 'vitest';
import type { DeploymentRecipe } from '../../domain/environment/deployment.js';
import { RancherDeploymentProvider } from './rancher-deployment-adapter.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeRecipe(overrides: Partial<DeploymentRecipe['deployment']> = {}): DeploymentRecipe {
  return {
    project: 'acme/api',
    mode: 'build-then-deploy',
    build: { provider: 'ci-pipeline' },
    deployment: {
      provider: 'rancher',
      environment: 'staging',
      cluster: 'c-123:p-456',
      namespace: 'staging',
      workload: 'api',
      ...overrides,
    },
  };
}

describe('RancherDeploymentProvider', () => {
  it('captures workload snapshot with image and immutable digest', async () => {
    const requests: Array<{ url: string; method: string; headers: HeadersInit | undefined }> = [];
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      requests.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers: init?.headers,
      });
      return jsonResponse({
        id: 'deployment:staging:api',
        name: 'api',
        state: 'active',
        containers: [
          {
            name: 'api',
            image: 'registry.example.test/acme/api:main@sha256:1111111111111111111111111111111111111111111111111111111111111111',
          },
        ],
      });
    });

    const provider = new RancherDeploymentProvider({
      apiUrl: 'https://rancher.example.test/',
      token: 'token-abc',
      fetchFn,
      now: () => new Date('2026-12-14T03:00:00.000Z'),
    });

    const snapshot = await provider.snapshot({
      environment: 'staging',
      project: 'acme/api',
      recipe: makeRecipe(),
    });

    expect(requests[0]).toEqual({
      url: 'https://rancher.example.test/v3/projects/c-123:p-456/workloads/deployment:staging:api',
      method: 'GET',
      headers: {
        Authorization: 'Bearer token-abc',
        Accept: 'application/json',
      },
    });

    expect(snapshot).toEqual({
      project: 'acme/api',
      provider: 'rancher',
      versionRef: 'registry.example.test/acme/api:main@sha256:1111111111111111111111111111111111111111111111111111111111111111',
      digest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
      capturedAt: '2026-12-14T03:00:00.000Z',
    });
  });

  it('deploys updated immutable container image via PUT, tracks status states, and rolls back', async () => {
    const workloadUrl = 'https://rancher.example.test/v3/projects/c-123:p-456/workloads/deployment:staging:api';
    let currentImage =
      'registry.example.test/acme/api:main@sha256:aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111';
    let currentState = 'updating';
    let transitioningMessage = '';
    const putPayloads: unknown[] = [];

    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      expect(url).toBe(workloadUrl);

      if (method === 'GET') {
        return jsonResponse({
          id: 'deployment:staging:api',
          name: 'api',
          state: currentState,
          ...(transitioningMessage ? { transitioningMessage } : {}),
          links: { self: workloadUrl },
          containers: [{ name: 'api', image: currentImage }],
        });
      }

      if (method === 'PUT') {
        const parsed = JSON.parse(String(init?.body)) as {
          containers: Array<{ name: string; image: string }>;
        };
        putPayloads.push(parsed);
        currentImage = parsed.containers[0]!.image;
        return jsonResponse({
          id: 'deployment:staging:api',
          state: 'updating',
          containers: parsed.containers,
        });
      }

      throw new Error(`Unexpected method: ${method}`);
    });

    const provider = new RancherDeploymentProvider({
      apiUrl: 'https://rancher.example.test',
      token: 'token-abc',
      fetchFn,
    });

    const recipe = makeRecipe();

    await expect(
      provider.deploy({
        environment: 'staging',
        project: 'acme/api',
        sha: 'prd-sha',
        recipe,
      }),
    ).rejects.toThrow(/requires at least one build artifact/);

    const { deploymentId } = await provider.deploy({
      environment: 'staging',
      project: 'acme/api',
      sha: 'prd-sha',
      artifacts: [
        {
          name: 'api',
          image: 'registry.example.test/acme/api:prd-42',
          digest: 'sha256:bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222',
        },
      ],
      recipe,
    });

    expect(currentImage).toBe(
      'registry.example.test/acme/api:prd-42@sha256:bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222',
    );
    expect(putPayloads[0]).toMatchObject({
      id: 'deployment:staging:api',
      containers: [
        {
          name: 'api',
          image:
            'registry.example.test/acme/api:prd-42@sha256:bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222',
        },
      ],
    });

    currentState = 'updating';
    expect(await provider.status(deploymentId)).toEqual({ state: 'running' });

    currentState = 'active';
    expect(await provider.status(deploymentId)).toEqual({ state: 'succeeded', url: workloadUrl });

    currentState = 'error';
    transitioningMessage = 'CrashLoopBackOff';
    expect(await provider.status(deploymentId)).toEqual({ state: 'failed', error: 'CrashLoopBackOff' });

    currentState = 'failed';
    transitioningMessage = '';
    expect(await provider.status(deploymentId)).toEqual({
      state: 'failed',
      error: "Rancher workload 'api' is in state 'failed'",
    });

    const rollbackResult = await provider.rollback({
      environment: 'staging',
      project: 'acme/api',
      snapshot: {
        project: 'acme/api',
        provider: 'rancher',
        versionRef:
          'registry.example.test/acme/api:main@sha256:aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
        digest: 'sha256:aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
        capturedAt: '2026-12-14T03:00:00.000Z',
      },
      recipe,
    });

    expect(rollbackResult).toEqual({ restored: true });
    expect(currentImage).toBe(
      'registry.example.test/acme/api:main@sha256:aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
    );
  });

  it('returns restored=false when Rancher rollback PUT fails', async () => {
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse({
          id: 'deployment:staging:api',
          containers: [{ name: 'api', image: 'registry.example.test/acme/api:new' }],
        });
      }
      return new Response('forbidden', { status: 403 });
    });

    const provider = new RancherDeploymentProvider({
      apiUrl: 'https://rancher.example.test',
      token: 'token-abc',
      fetchFn,
    });

    const result = await provider.rollback({
      environment: 'staging',
      project: 'acme/api',
      snapshot: {
        project: 'acme/api',
        provider: 'rancher',
        versionRef: 'registry.example.test/acme/api:old@sha256:0000111122223333444455556666777788889999aaaabbbbccccddddeeeeffff',
        capturedAt: '2026-12-14T03:00:00.000Z',
      },
      recipe: makeRecipe(),
    });

    expect(result.restored).toBe(false);
    expect(result.error).toContain('HTTP 403');
  });
});
