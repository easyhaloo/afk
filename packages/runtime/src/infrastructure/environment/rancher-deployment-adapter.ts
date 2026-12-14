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

export interface RancherDeploymentAdapterOptions {
  apiUrl: string;
  token: string;
  fetchFn?: typeof fetch;
  now?: () => Date;
}

interface RancherTarget {
  cluster: string;
  namespace: string;
  workload: string;
  container?: string;
}

interface RancherWorkloadContainer {
  name?: string;
  image?: string;
}

interface RancherWorkloadResponse {
  id?: string;
  name?: string;
  state?: string;
  transitioning?: string;
  transitioningMessage?: string;
  containers?: RancherWorkloadContainer[];
  links?: { self?: string };
}

interface HeaderMap {
  [header: string]: string;
}

const IMAGE_DIGEST_PATTERN = /@(sha(?:256|384|512):[0-9a-f]+)$/i;
const RUNNING_STATES = new Set(['updating', 'activating', 'initializing', 'restarting', 'pending']);
const FAILED_STATES = new Set(['error', 'failed', 'degraded']);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function encodeRancherSegment(value: string): string {
  return encodeURIComponent(value).replace(/%3A/gi, ':');
}

function validateSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[/?#]/.test(trimmed)) {
    throw new Error(`Invalid Rancher ${label}: '${value}'`);
  }
  return trimmed;
}

function resolveTarget(environment: string, project: string, recipe: DeploymentRecipe): RancherTarget {
  const rawCluster = recipe.deployment.cluster?.trim();
  if (!rawCluster) {
    throw new Error(`Rancher deployment provider requires recipe.deployment.cluster for project '${project}'`);
  }
  const rawWorkload = recipe.deployment.workload?.trim();
  if (!rawWorkload) {
    throw new Error(`Rancher deployment provider requires recipe.deployment.workload for project '${project}'`);
  }
  const rawNamespace = recipe.deployment.namespace?.trim() || environment.trim() || 'default';
  const containerVar = recipe.deployment.pipelineVars?.find(
    entry => entry.key === 'CONTAINER' || entry.key === 'RANCHER_CONTAINER',
  )?.value?.trim();

  return {
    cluster: validateSegment(rawCluster, 'cluster'),
    namespace: validateSegment(rawNamespace, 'namespace'),
    workload: validateSegment(rawWorkload, 'workload'),
    ...(containerVar ? { container: containerVar } : {}),
  };
}

function buildWorkloadUrl(apiUrl: string, target: Pick<RancherTarget, 'cluster' | 'namespace' | 'workload'>): string {
  return `${apiUrl}/v3/projects/${encodeRancherSegment(target.cluster)}/workloads/deployment:${encodeRancherSegment(target.namespace)}:${encodeRancherSegment(target.workload)}`;
}

function encodeDeploymentId(target: Pick<RancherTarget, 'cluster' | 'namespace' | 'workload'>): string {
  return `rancher:${encodeURIComponent(target.cluster)}:${encodeURIComponent(target.namespace)}:${encodeURIComponent(target.workload)}`;
}

function decodeDeploymentId(
  deploymentId: string,
  cache: ReadonlyMap<string, Pick<RancherTarget, 'cluster' | 'namespace' | 'workload'>>,
): Pick<RancherTarget, 'cluster' | 'namespace' | 'workload'> {
  const cached = cache.get(deploymentId);
  if (cached) return cached;

  const parts = deploymentId.split(':');
  if (parts.length !== 4 || parts[0] !== 'rancher' || !parts[1] || !parts[2] || !parts[3]) {
    throw new Error(`Invalid Rancher deployment ID '${deploymentId}'`);
  }
  return {
    cluster: decodeURIComponent(parts[1]),
    namespace: decodeURIComponent(parts[2]),
    workload: decodeURIComponent(parts[3]),
  };
}

async function readResponseTextSafe(response: Response): Promise<string> {
  try {
    if (typeof response.text === 'function') {
      return (await response.text()).trim();
    }
  } catch {
    // Ignore secondary error reading response body.
  }
  return '';
}

async function parseJsonBody<T>(response: Response, label: string): Promise<T> {
  if (typeof response.json === 'function') {
    return (await response.json()) as T;
  }
  const raw = await readResponseTextSafe(response);
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new Error(`Invalid JSON from ${label}: ${errorMessage(error)}`);
  }
}

function findTargetContainerIndex(
  containers: ReadonlyArray<RancherWorkloadContainer>,
  target: RancherTarget,
  preferredName?: string,
): number {
  if (containers.length === 0) return -1;
  if (target.container) {
    const byConfig = containers.findIndex(item => item.name === target.container);
    if (byConfig >= 0) return byConfig;
  }
  if (preferredName) {
    const byArtifact = containers.findIndex(item => item.name === preferredName);
    if (byArtifact >= 0) return byArtifact;
  }
  const byWorkload = containers.findIndex(item => item.name === target.workload);
  return byWorkload >= 0 ? byWorkload : 0;
}

function selectArtifact(
  artifacts: ReadonlyArray<BuildArtifact> | undefined,
  project: string,
  target: RancherTarget,
): BuildArtifact {
  if (!artifacts || artifacts.length === 0) {
    throw new Error(
      `Rancher deployment for '${project}' requires at least one build artifact with an immutable digest`,
    );
  }
  const projectLeaf = project.split('/').at(-1)?.trim();
  const chosen =
    (target.container ? artifacts.find(item => item.name.trim() === target.container) : undefined) ??
    artifacts.find(item => item.name.trim() === target.workload) ??
    (projectLeaf ? artifacts.find(item => item.name.trim() === projectLeaf) : undefined) ??
    artifacts[0];
  return validateBuildArtifact(chosen, 0);
}

function formatImmutableImage(artifact: BuildArtifact): string {
  const cleanDigest = artifact.digest.trim().replace(/^@/, '');
  if (!isImmutableBuildDigest(cleanDigest)) {
    throw new Error(`Build artifact '${artifact.name}' has invalid immutable digest '${artifact.digest}'`);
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

export class RancherDeploymentProvider implements DeploymentProviderPort {
  private readonly apiUrl: string;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;
  private readonly deployments = new Map<string, Pick<RancherTarget, 'cluster' | 'namespace' | 'workload'>>();

  constructor(options: RancherDeploymentAdapterOptions) {
    const apiUrl = options.apiUrl?.trim().replace(/\/+$/, '');
    if (!apiUrl) {
      throw new Error('RancherDeploymentProvider requires a non-empty apiUrl');
    }
    const token = options.token?.trim();
    if (!token) {
      throw new Error('RancherDeploymentProvider requires a non-empty token');
    }
    this.apiUrl = apiUrl;
    this.token = token;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());
  }

  private headers(includeBody = false): HeaderMap {
    const headers: HeaderMap = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/json',
    };
    if (includeBody) {
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  private async fetchWorkload(url: string, actionLabel: string): Promise<RancherWorkloadResponse> {
    const response = await this.fetchFn(url, {
      method: 'GET',
      headers: this.headers(),
    });
    if (!response.ok) {
      const detail = await readResponseTextSafe(response);
      throw new Error(`Rancher ${actionLabel} failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
    }
    return parseJsonBody<RancherWorkloadResponse>(response, `Rancher ${actionLabel}`);
  }

  private async updateWorkloadImage(
    target: RancherTarget,
    nextImage: string,
    preferredContainer?: string,
  ): Promise<void> {
    const url = buildWorkloadUrl(this.apiUrl, target);
    const current = await this.fetchWorkload(url, `workload fetch '${target.workload}'`);
    const containers = current.containers ?? [];
    const index = findTargetContainerIndex(containers, target, preferredContainer);
    if (index < 0) {
      throw new Error(
        `Rancher workload '${target.workload}' in namespace '${target.namespace}' has no containers`,
      );
    }

    const updatedContainers = containers.map((container, idx) =>
      idx === index ? { ...container, image: nextImage } : container,
    );
    const payload: RancherWorkloadResponse = {
      ...current,
      containers: updatedContainers,
    };

    const putResponse = await this.fetchFn(url, {
      method: 'PUT',
      headers: this.headers(true),
      body: JSON.stringify(payload),
    });
    if (!putResponse.ok) {
      const detail = await readResponseTextSafe(putResponse);
      throw new Error(
        `Rancher workload update failed for '${target.workload}' with HTTP ${putResponse.status}${detail ? `: ${detail}` : ''}`,
      );
    }
  }

  async snapshot(input: DeploymentSnapshotInput): Promise<EnvironmentVersionSnapshot> {
    const target = resolveTarget(input.environment, input.project, input.recipe);
    const url = buildWorkloadUrl(this.apiUrl, target);
    const workload = await this.fetchWorkload(url, `snapshot '${target.workload}'`);
    const containers = workload.containers ?? [];
    const index = findTargetContainerIndex(containers, target);
    if (index < 0) {
      throw new Error(
        `Rancher workload '${target.workload}' in namespace '${target.namespace}' has no containers`,
      );
    }

    const image = containers[index]?.image?.trim();
    if (!image) {
      throw new Error(`Rancher workload '${target.workload}' container is missing an image`);
    }

    const digest = extractDigestFromImage(image);
    return {
      project: input.project,
      provider: input.recipe.deployment.provider || 'rancher',
      versionRef: image,
      ...(digest ? { digest } : {}),
      capturedAt: this.now().toISOString(),
    };
  }

  async deploy(input: DeploymentStartInput): Promise<{ deploymentId: string }> {
    const target = resolveTarget(input.environment, input.project, input.recipe);
    const artifact = selectArtifact(input.artifacts, input.project, target);
    const immutableImage = formatImmutableImage(artifact);

    await this.updateWorkloadImage(target, immutableImage, artifact.name.trim());

    const deploymentId = encodeDeploymentId(target);
    this.deployments.set(deploymentId, {
      cluster: target.cluster,
      namespace: target.namespace,
      workload: target.workload,
    });
    return { deploymentId };
  }

  async status(deploymentId: string): Promise<DeploymentStatusResult> {
    let target: Pick<RancherTarget, 'cluster' | 'namespace' | 'workload'>;
    try {
      target = decodeDeploymentId(deploymentId, this.deployments);
    } catch (error) {
      return { state: 'failed', error: errorMessage(error) };
    }

    const url = buildWorkloadUrl(this.apiUrl, target);
    try {
      const workload = await this.fetchWorkload(url, `status '${target.workload}'`);
      const state = String(workload.state ?? '').trim().toLowerCase();
      const transitioning = String(workload.transitioning ?? '').trim().toLowerCase();

      if (transitioning === 'error' || FAILED_STATES.has(state)) {
        return {
          state: 'failed',
          error:
            workload.transitioningMessage?.trim() ||
            `Rancher workload '${target.workload}' is in state '${state || 'error'}'`,
        };
      }

      if (state === 'active') {
        const selfUrl = workload.links?.self?.trim();
        return {
          state: 'succeeded',
          ...(selfUrl ? { url: selfUrl } : {}),
        };
      }

      if (RUNNING_STATES.has(state) || transitioning === 'yes') {
        return { state: 'running' };
      }

      return {
        state: 'failed',
        error: `Unexpected Rancher workload state '${state || 'unknown'}' for '${target.workload}'`,
      };
    } catch (error) {
      return {
        state: 'failed',
        error: errorMessage(error),
      };
    }
  }

  async rollback(input: DeploymentRollbackInput): Promise<DeploymentRollbackResult> {
    try {
      const target = resolveTarget(input.environment, input.project, input.recipe);
      const rollbackImage = resolveRollbackImage(input.snapshot);
      await this.updateWorkloadImage(target, rollbackImage);
      return { restored: true };
    } catch (error) {
      return {
        restored: false,
        error: errorMessage(error),
      };
    }
  }
}
