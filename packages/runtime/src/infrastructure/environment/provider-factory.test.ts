import { afterEach, describe, expect, it, vi } from 'vitest';
import * as executionExports from '../../execution.js';
import {
  CiPipelineBuildProvider,
  CiPipelineDeploymentProvider,
} from './ci-pipeline-adapter.js';
import { K8sDeploymentProvider } from './k8s-deployment-adapter.js';
import {
  createDefaultBuildProviders,
  createDefaultDeploymentProviders,
} from './provider-factory.js';
import { RancherDeploymentProvider } from './rancher-deployment-adapter.js';

describe('deployment provider factory', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('resolves ci-pipeline for build providers and returns undefined for unknown providers', () => {
    const lookup = createDefaultBuildProviders({
      ci: { platform: 'github', token: 'gh-tok' },
    });

    const ci = lookup('ci-pipeline');
    expect(ci).toBeInstanceOf(CiPipelineBuildProvider);
    expect(lookup('ci-pipeline')).toBe(ci);
    expect(lookup('unknown-builder')).toBeUndefined();
  });

  it('resolves ci-pipeline and k8s by default and omits rancher without config or env vars', () => {
    vi.stubEnv('RANCHER_API_URL', '');
    vi.stubEnv('RANCHER_TOKEN', '');

    const lookup = createDefaultDeploymentProviders();

    expect(lookup('ci-pipeline')).toBeInstanceOf(CiPipelineDeploymentProvider);
    expect(lookup('k8s')).toBeInstanceOf(K8sDeploymentProvider);
    expect(lookup('rancher')).toBeUndefined();
    expect(lookup('argocd')).toBeUndefined();
  });

  it('omits rancher when only one of RANCHER_API_URL or RANCHER_TOKEN is set', () => {
    vi.stubEnv('RANCHER_API_URL', 'https://rancher.example.test');
    vi.stubEnv('RANCHER_TOKEN', '');

    const lookup = createDefaultDeploymentProviders();
    expect(lookup('rancher')).toBeUndefined();
  });

  it('resolves rancher when explicit rancher config is provided', () => {
    vi.stubEnv('RANCHER_API_URL', '');
    vi.stubEnv('RANCHER_TOKEN', '');

    const lookup = createDefaultDeploymentProviders({
      rancher: {
        apiUrl: 'https://rancher.example.test',
        token: 'explicit-token',
      },
    });

    const rancher = lookup('rancher');
    expect(rancher).toBeInstanceOf(RancherDeploymentProvider);
    expect(lookup('rancher')).toBe(rancher);
  });

  it('resolves rancher when RANCHER_API_URL and RANCHER_TOKEN env vars are present', () => {
    vi.stubEnv('RANCHER_API_URL', 'https://rancher.env.test');
    vi.stubEnv('RANCHER_TOKEN', 'env-token');

    const lookup = createDefaultDeploymentProviders();
    expect(lookup('rancher')).toBeInstanceOf(RancherDeploymentProvider);
  });

  it('re-exports adapters, factories, and option types from @afk/runtime/execution', () => {
    expect(executionExports.CiPipelineBuildProvider).toBe(CiPipelineBuildProvider);
    expect(executionExports.CiPipelineDeploymentProvider).toBe(CiPipelineDeploymentProvider);
    expect(executionExports.K8sDeploymentProvider).toBe(K8sDeploymentProvider);
    expect(executionExports.RancherDeploymentProvider).toBe(RancherDeploymentProvider);
    expect(executionExports.createDefaultBuildProviders).toBe(createDefaultBuildProviders);
    expect(executionExports.createDefaultDeploymentProviders).toBe(createDefaultDeploymentProviders);
  });
});
