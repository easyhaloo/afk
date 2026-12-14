import { spawn } from 'node:child_process';
import {
  isImmutableBuildDigest,
  validateBuildArtifact,
  type BuildArtifact,
  type DeploymentProviderPort,
  type DeploymentRecipe,
  type DeploymentRollbackInput,
  type DeploymentRollbackResult,
  type DeploymentSnapshotInput,
  type DeploymentStartInput,
  type DeploymentStatusResult,
  type EnvironmentVersionSnapshot,
} from '../../domain/environment/deployment.js';

export interface K8sExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface K8sDeploymentAdapterOptions {
  kubectlBin?: string;
  kubeconfig?: string;
  execFn?: (bin: string, args: string[]) => Promise<K8sExecResult>;
  now?: () => Date;
}

interface K8sTarget {
  cluster?: string;
  namespace: string;
  workload: string;
  container?: string;
}

interface K8sContainerSpec {
  name?: string;
  image?: string;
}

interface K8sDeploymentJson {
  spec?: {
    template?: {
      spec?: {
        containers?: K8sContainerSpec[];
      };
    };
  };
}

const IMAGE_DIGEST_PATTERN = /@(sha(?:256|384|512):[0-9a-f]+)$/i;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultExecFn(bin: string, args: string[]): Promise<K8sExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });

    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', chunk => {
      stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });
    child.stderr?.on('data', chunk => {
      stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });

    child.once('error', error => {
      reject(error);
    });

    child.once('close', code => {
      resolve({
        stdout,
        stderr,
        exitCode: typeof code === 'number' ? code : 1,
      });
    });
  });
}

function resolveTarget(environment: string, project: string, recipe: DeploymentRecipe): K8sTarget {
  const workload = recipe.deployment.workload?.trim();
  if (!workload) {
    throw new Error(`K8s deployment provider requires recipe.deployment.workload for project '${project}'`);
  }
  const namespace = recipe.deployment.namespace?.trim() || environment.trim() || 'default';
  const cluster = recipe.deployment.cluster?.trim() || undefined;
  const containerVar = recipe.deployment.pipelineVars?.find(
    entry => entry.key === 'CONTAINER' || entry.key === 'K8S_CONTAINER',
  )?.value?.trim();

  return {
    ...(cluster ? { cluster } : {}),
    namespace,
    workload,
    ...(containerVar ? { container: containerVar } : {}),
  };
}

function targetCacheKey(target: Pick<K8sTarget, 'cluster' | 'namespace' | 'workload'>): string {
  return `${target.cluster ?? ''}/${target.namespace}/${target.workload}`;
}

function encodeDeploymentId(target: Pick<K8sTarget, 'cluster' | 'namespace' | 'workload'>): string {
  return `k8s:${encodeURIComponent(target.cluster ?? '')}:${encodeURIComponent(target.namespace)}:${encodeURIComponent(target.workload)}`;
}

function decodeDeploymentId(
  deploymentId: string,
  cache: ReadonlyMap<string, Pick<K8sTarget, 'cluster' | 'namespace' | 'workload'>>,
): Pick<K8sTarget, 'cluster' | 'namespace' | 'workload'> {
  const cached = cache.get(deploymentId);
  if (cached) return cached;

  const parts = deploymentId.split(':');
  if (parts.length !== 4 || parts[0] !== 'k8s' || !parts[2] || !parts[3]) {
    throw new Error(`Invalid K8s deployment ID '${deploymentId}'`);
  }
  const cluster = decodeURIComponent(parts[1]) || undefined;
  const namespace = decodeURIComponent(parts[2]);
  const workload = decodeURIComponent(parts[3]);
  return {
    ...(cluster ? { cluster } : {}),
    namespace,
    workload,
  };
}

function selectArtifact(
  artifacts: ReadonlyArray<BuildArtifact> | undefined,
  project: string,
  containerName: string,
  workload: string,
): BuildArtifact {
  if (!artifacts || artifacts.length === 0) {
    throw new Error(
      `K8s deployment for '${project}' requires at least one build artifact with an immutable digest`,
    );
  }
  const projectLeaf = project.split('/').at(-1)?.trim();
  const chosen =
    artifacts.find(item => item.name.trim() === containerName) ??
    artifacts.find(item => item.name.trim() === workload) ??
    (projectLeaf ? artifacts.find(item => item.name.trim() === projectLeaf) : undefined) ??
    artifacts[0];
  return validateBuildArtifact(chosen, 0);
}

function formatImmutableImage(artifact: BuildArtifact): string {
  const cleanDigest = artifact.digest.trim().replace(/^@/, '');
  if (!isImmutableBuildDigest(cleanDigest)) {
    throw new Error(
      `Build artifact '${artifact.name}' has invalid immutable digest '${artifact.digest}'`,
    );
  }
  const baseImage = artifact.image.trim().replace(IMAGE_DIGEST_PATTERN, '');
  if (!baseImage) {
    throw new Error(`Build artifact '${artifact.name}' has empty base image`);
  }
  return `${baseImage}@${cleanDigest}`;
}

function extractDigestFromImage(image: string): string | undefined {
  const match = IMAGE_DIGEST_PATTERN.exec(image.trim());
  return match ? match[1] : undefined;
}

function resolveRollbackImage(snapshot: EnvironmentVersionSnapshot): string {
  const versionRef = snapshot.versionRef?.trim();
  if (!versionRef) {
    throw new Error(`Cannot rollback '${snapshot.project}': snapshot.versionRef is empty`);
  }
  if (IMAGE_DIGEST_PATTERN.test(versionRef)) {
    return versionRef;
  }
  const digest = snapshot.digest?.trim().replace(/^@/, '');
  if (digest && isImmutableBuildDigest(digest) && !versionRef.includes('@')) {
    return `${versionRef}@${digest}`;
  }
  return versionRef;
}

export class K8sDeploymentProvider implements DeploymentProviderPort {
  private readonly kubectlBin: string;
  private readonly execFn: (bin: string, args: string[]) => Promise<K8sExecResult>;
  private readonly now: () => Date;
  private readonly deployments = new Map<string, Pick<K8sTarget, 'cluster' | 'namespace' | 'workload'>>();
  private readonly containerNames = new Map<string, string>();

  constructor(private readonly options: K8sDeploymentAdapterOptions = {}) {
    this.kubectlBin = options.kubectlBin?.trim() || 'kubectl';
    this.execFn = options.execFn ?? defaultExecFn;
    this.now = options.now ?? (() => new Date());
  }

  private withGlobalArgs(args: string[], cluster?: string): string[] {
    const result = [...args];
    if (cluster) {
      result.push('--context', cluster);
    }
    if (this.options.kubeconfig?.trim()) {
      result.push('--kubeconfig', this.options.kubeconfig.trim());
    }
    return result;
  }

  private resolveContainerName(target: K8sTarget): string {
    if (target.container) return target.container;
    const cached = this.containerNames.get(targetCacheKey(target));
    return cached || target.workload;
  }

  async snapshot(input: DeploymentSnapshotInput): Promise<EnvironmentVersionSnapshot> {
    const target = resolveTarget(input.environment, input.project, input.recipe);
    const args = this.withGlobalArgs(
      ['get', 'deployment', target.workload, '-n', target.namespace, '-o', 'json'],
      target.cluster,
    );
    const result = await this.execFn(this.kubectlBin, args);
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
      throw new Error(`kubectl get deployment failed for '${target.workload}': ${detail}`);
    }

    let parsed: K8sDeploymentJson;
    try {
      parsed = JSON.parse(result.stdout) as K8sDeploymentJson;
    } catch (error) {
      throw new Error(`Invalid JSON from kubectl get deployment '${target.workload}': ${errorMessage(error)}`);
    }

    const containers = parsed.spec?.template?.spec?.containers ?? [];
    if (containers.length === 0) {
      throw new Error(`K8s deployment '${target.workload}' in namespace '${target.namespace}' has no containers`);
    }

    const container =
      (target.container ? containers.find(item => item.name === target.container) : undefined) ??
      containers.find(item => item.name === target.workload) ??
      containers[0];

    const image = container?.image?.trim();
    if (!image) {
      throw new Error(`K8s deployment '${target.workload}' container is missing an image`);
    }

    if (container?.name?.trim()) {
      this.containerNames.set(targetCacheKey(target), container.name.trim());
    }

    const digest = extractDigestFromImage(image);
    return {
      project: input.project,
      provider: input.recipe.deployment.provider || 'k8s',
      versionRef: image,
      ...(digest ? { digest } : {}),
      capturedAt: this.now().toISOString(),
    };
  }

  async deploy(input: DeploymentStartInput): Promise<{ deploymentId: string }> {
    const target = resolveTarget(input.environment, input.project, input.recipe);
    const container = this.resolveContainerName(target);
    const artifact = selectArtifact(input.artifacts, input.project, container, target.workload);
    const imageRef = formatImmutableImage(artifact);

    const args = this.withGlobalArgs(
      ['set', 'image', `deployment/${target.workload}`, `${container}=${imageRef}`, '-n', target.namespace],
      target.cluster,
    );
    const result = await this.execFn(this.kubectlBin, args);
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
      throw new Error(`kubectl set image failed for '${target.workload}': ${detail}`);
    }

    const deploymentId = encodeDeploymentId(target);
    this.deployments.set(deploymentId, {
      ...(target.cluster ? { cluster: target.cluster } : {}),
      namespace: target.namespace,
      workload: target.workload,
    });
    return { deploymentId };
  }

  async status(deploymentId: string): Promise<DeploymentStatusResult> {
    let target: Pick<K8sTarget, 'cluster' | 'namespace' | 'workload'>;
    try {
      target = decodeDeploymentId(deploymentId, this.deployments);
    } catch (error) {
      return { state: 'failed', error: errorMessage(error) };
    }

    const args = this.withGlobalArgs(
      ['rollout', 'status', `deployment/${target.workload}`, '-n', target.namespace, '--timeout=60s'],
      target.cluster,
    );
    try {
      const result = await this.execFn(this.kubectlBin, args);
      if (result.exitCode === 0) {
        return { state: 'succeeded' };
      }
      const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
      return {
        state: 'failed',
        error: `kubectl rollout status failed for '${target.workload}': ${detail}`,
      };
    } catch (error) {
      return {
        state: 'failed',
        error: `kubectl rollout status error for '${target.workload}': ${errorMessage(error)}`,
      };
    }
  }

  async rollback(input: DeploymentRollbackInput): Promise<DeploymentRollbackResult> {
    try {
      const target = resolveTarget(input.environment, input.project, input.recipe);
      const container = this.resolveContainerName(target);
      const rollbackImage = resolveRollbackImage(input.snapshot);

      const setArgs = this.withGlobalArgs(
        ['set', 'image', `deployment/${target.workload}`, `${container}=${rollbackImage}`, '-n', target.namespace],
        target.cluster,
      );
      const setResult = await this.execFn(this.kubectlBin, setArgs);
      if (setResult.exitCode !== 0) {
        const detail = setResult.stderr.trim() || setResult.stdout.trim() || `exit code ${setResult.exitCode}`;
        return {
          restored: false,
          error: `kubectl set image rollback failed for '${target.workload}': ${detail}`,
        };
      }

      const statusArgs = this.withGlobalArgs(
        ['rollout', 'status', `deployment/${target.workload}`, '-n', target.namespace, '--timeout=60s'],
        target.cluster,
      );
      const statusResult = await this.execFn(this.kubectlBin, statusArgs);
      if (statusResult.exitCode !== 0) {
        const detail = statusResult.stderr.trim() || statusResult.stdout.trim() || `exit code ${statusResult.exitCode}`;
        return {
          restored: false,
          error: `kubectl rollout status after rollback failed for '${target.workload}': ${detail}`,
        };
      }

      return { restored: true };
    } catch (error) {
      return {
        restored: false,
        error: errorMessage(error),
      };
    }
  }
}
