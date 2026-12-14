import type { BuildProviderPort, DeploymentProviderPort } from '../../domain/environment/deployment.js';
import {
  CiPipelineBuildProvider,
  CiPipelineDeploymentProvider,
  type CiPipelineAdapterOptions,
} from './ci-pipeline-adapter.js';
import {
  K8sDeploymentProvider,
  type K8sDeploymentAdapterOptions,
} from './k8s-deployment-adapter.js';
import {
  RancherDeploymentProvider,
  type RancherDeploymentAdapterOptions,
} from './rancher-deployment-adapter.js';

export interface DefaultDeploymentProviderFactoryOptions {
  ci?: CiPipelineAdapterOptions;
  k8s?: K8sDeploymentAdapterOptions;
  rancher?: RancherDeploymentAdapterOptions;
}

function resolveRancherOptions(
  explicit?: RancherDeploymentAdapterOptions,
): RancherDeploymentAdapterOptions | undefined {
  if (explicit) {
    return explicit;
  }
  const apiUrl = process.env.RANCHER_API_URL?.trim();
  const token = process.env.RANCHER_TOKEN?.trim();
  if (apiUrl && token) {
    return { apiUrl, token };
  }
  return undefined;
}

/**
 * Create the default build provider lookup resolving built-in providers such as `ci-pipeline`.
 */
export function createDefaultBuildProviders(
  options: DefaultDeploymentProviderFactoryOptions = {},
): (name: string) => BuildProviderPort | undefined {
  let ciProvider: CiPipelineBuildProvider | undefined;

  return (name: string): BuildProviderPort | undefined => {
    const normalized = name.trim();
    if (normalized === 'ci-pipeline') {
      ciProvider ??= new CiPipelineBuildProvider(options.ci);
      return ciProvider;
    }
    return undefined;
  };
}

/**
 * Create the default deployment provider lookup resolving `ci-pipeline`, `k8s`,
 * and `rancher` (when explicit `rancher` options or `RANCHER_API_URL` + `RANCHER_TOKEN`
 * environment variables are configured).
 */
export function createDefaultDeploymentProviders(
  options: DefaultDeploymentProviderFactoryOptions = {},
): (name: string) => DeploymentProviderPort | undefined {
  let ciProvider: CiPipelineDeploymentProvider | undefined;
  let k8sProvider: K8sDeploymentProvider | undefined;
  let rancherProvider: RancherDeploymentProvider | undefined;

  return (name: string): DeploymentProviderPort | undefined => {
    const normalized = name.trim();
    if (normalized === 'ci-pipeline') {
      ciProvider ??= new CiPipelineDeploymentProvider(options.ci);
      return ciProvider;
    }
    if (normalized === 'k8s') {
      k8sProvider ??= new K8sDeploymentProvider(options.k8s);
      return k8sProvider;
    }
    if (normalized === 'rancher') {
      if (!rancherProvider) {
        const rancherOptions = resolveRancherOptions(options.rancher);
        if (!rancherOptions) return undefined;
        rancherProvider = new RancherDeploymentProvider(rancherOptions);
      }
      return rancherProvider;
    }
    return undefined;
  };
}
