import { describe, expect, it, vi } from 'vitest';
import type { DeploymentRecipe } from '../../domain/environment/deployment.js';
import { K8sDeploymentProvider, type K8sExecResult } from './k8s-deployment-adapter.js';

function makeRecipe(overrides: Partial<DeploymentRecipe['deployment']> = {}): DeploymentRecipe {
  return {
    project: 'acme/api',
    mode: 'build-then-deploy',
    build: { provider: 'ci-pipeline' },
    deployment: {
      provider: 'k8s',
      environment: 'staging',
      cluster: 'staging-eu',
      namespace: 'staging-ns',
      workload: 'api-server',
      ...overrides,
    },
  };
}

describe('K8sDeploymentProvider', () => {
  it('captures deployment snapshot with immutable digest and caches container name', async () => {
    const calls: Array<{ bin: string; args: string[] }> = [];
    const execFn = vi.fn(async (bin: string, args: string[]): Promise<K8sExecResult> => {
      calls.push({ bin, args });
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          spec: {
            template: {
              spec: {
                containers: [
                  {
                    name: 'app-container',
                    image: 'ghcr.io/acme/api:main@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
                  },
                ],
              },
            },
          },
        }),
      };
    });

    const provider = new K8sDeploymentProvider({
      kubectlBin: '/usr/local/bin/kubectl',
      kubeconfig: '/tmp/kubeconfig',
      execFn,
      now: () => new Date('2026-12-14T02:00:00.000Z'),
    });

    const recipe = makeRecipe();
    const snapshot = await provider.snapshot({
      environment: 'staging',
      project: 'acme/api',
      recipe,
    });

    expect(calls[0]).toEqual({
      bin: '/usr/local/bin/kubectl',
      args: [
        'get',
        'deployment',
        'api-server',
        '-n',
        'staging-ns',
        '-o',
        'json',
        '--context',
        'staging-eu',
        '--kubeconfig',
        '/tmp/kubeconfig',
      ],
    });

    expect(snapshot).toEqual({
      project: 'acme/api',
      provider: 'k8s',
      versionRef: 'ghcr.io/acme/api:main@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      digest: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      capturedAt: '2026-12-14T02:00:00.000Z',
    });

    const { deploymentId } = await provider.deploy({
      environment: 'staging',
      project: 'acme/api',
      sha: 'prd-sha',
      artifacts: [
        {
          name: 'api',
          image: 'ghcr.io/acme/api:prd-42',
          digest: '@sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
        },
      ],
      recipe,
    });

    expect(deploymentId).toContain('api-server');
    expect(calls[1]?.args).toEqual([
      'set',
      'image',
      'deployment/api-server',
      'app-container=ghcr.io/acme/api:prd-42@sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
      '-n',
      'staging-ns',
      '--context',
      'staging-eu',
      '--kubeconfig',
      '/tmp/kubeconfig',
    ]);
  });

  it('requires immutable artifact digest for deploy and checks rollout status', async () => {
    const execCalls: string[][] = [];
    let rolloutExitCode = 0;

    const provider = new K8sDeploymentProvider({
      execFn: async (_bin, args) => {
        execCalls.push(args);
        if (args[0] === 'rollout') {
          return {
            exitCode: rolloutExitCode,
            stdout: rolloutExitCode === 0 ? 'deployment "api" successfully rolled out' : '',
            stderr: rolloutExitCode === 0 ? '' : 'error: timed out waiting for the condition',
          };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });

    const recipe = makeRecipe({ cluster: undefined, workload: 'api' });

    await expect(
      provider.deploy({
        environment: 'staging',
        project: 'acme/api',
        sha: 'sha-1',
        recipe,
      }),
    ).rejects.toThrow(/requires at least one build artifact/);

    await expect(
      provider.deploy({
        environment: 'staging',
        project: 'acme/api',
        sha: 'sha-1',
        artifacts: [{ name: 'api', image: 'ghcr.io/acme/api:latest', digest: ':latest' }],
        recipe,
      }),
    ).rejects.toThrow(/invalid or mutable digest/);

    const { deploymentId } = await provider.deploy({
      environment: 'staging',
      project: 'acme/api',
      sha: 'sha-1',
      artifacts: [
        {
          name: 'api',
          image: 'ghcr.io/acme/api',
          digest: 'sha256:1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff',
        },
      ],
      recipe,
    });

    expect(execCalls[0]).toEqual([
      'set',
      'image',
      'deployment/api',
      'api=ghcr.io/acme/api@sha256:1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff',
      '-n',
      'staging-ns',
    ]);

    rolloutExitCode = 0;
    expect(await provider.status(deploymentId)).toEqual({ state: 'succeeded' });
    expect(execCalls[1]).toEqual([
      'rollout',
      'status',
      'deployment/api',
      '-n',
      'staging-ns',
      '--timeout=60s',
    ]);

    rolloutExitCode = 1;
    expect(await provider.status(deploymentId)).toEqual({
      state: 'failed',
      error: "kubectl rollout status failed for 'api': error: timed out waiting for the condition",
    });
  });

  it('rolls back image to snapshot.versionRef and verifies rollout status', async () => {
    const execCalls: string[][] = [];
    let failRollout = false;

    const provider = new K8sDeploymentProvider({
      execFn: async (_bin, args) => {
        execCalls.push(args);
        if (args[0] === 'rollout' && failRollout) {
          return { exitCode: 1, stdout: '', stderr: 'rollout stalled' };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });

    const recipe = makeRecipe({ cluster: undefined, workload: 'api' });
    const snapshot = {
      project: 'acme/api',
      provider: 'k8s',
      versionRef: 'ghcr.io/acme/api@sha256:aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff66667777888899990000',
      digest: 'sha256:aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff66667777888899990000',
      capturedAt: '2026-12-14T02:00:00.000Z',
    };

    const ok = await provider.rollback({
      environment: 'staging',
      project: 'acme/api',
      snapshot,
      recipe,
    });
    expect(ok).toEqual({ restored: true });
    expect(execCalls).toEqual([
      [
        'set',
        'image',
        'deployment/api',
        'api=ghcr.io/acme/api@sha256:aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff66667777888899990000',
        '-n',
        'staging-ns',
      ],
      [
        'rollout',
        'status',
        'deployment/api',
        '-n',
        'staging-ns',
        '--timeout=60s',
      ],
    ]);

    failRollout = true;
    const failed = await provider.rollback({
      environment: 'staging',
      project: 'acme/api',
      snapshot,
      recipe,
    });
    expect(failed).toEqual({
      restored: false,
      error: "kubectl rollout status after rollback failed for 'api': rollout stalled",
    });
  });
});
