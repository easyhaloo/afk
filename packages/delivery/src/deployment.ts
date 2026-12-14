export interface BuildArtifact {
  name: string;
  image: string;
  digest: string;
}

export interface EnvironmentVersionSnapshot {
  project: string;
  provider: string;
  versionRef: string;
  digest?: string;
  capturedAt: string;
}

export interface DeploymentBuildConfig {
  provider: string;
  job?: string;
  artifactFile?: string;
}

export interface DeploymentPipelineVar {
  key: string;
  value: string;
}

export interface DeploymentTargetConfig {
  provider: string;
  environment: string;
  cluster?: string;
  namespace?: string;
  workload?: string;
  pipelineVars?: DeploymentPipelineVar[];
}

export interface DeploymentRecipe {
  project: string;
  mode: 'pipeline-deploy' | 'build-then-deploy';
  build?: DeploymentBuildConfig;
  deployment: DeploymentTargetConfig;
}

export interface StagingEnvironmentConfig {
  environmentName: string;
  shared: boolean;
  maxOccupancyMs?: number;
  recipes: DeploymentRecipe[];
  verificationCommands: string[][];
  baseUrl?: string;
}

export interface BuildStartInput {
  project: string;
  ref: string;
  sha: string;
  job?: string;
  artifactFile?: string;
}

export interface BuildStatusResult {
  state: 'running' | 'succeeded' | 'failed';
  artifacts?: BuildArtifact[];
  error?: string;
  failureClass?: 'work' | 'environment';
}

export interface BuildProviderPort {
  build(input: BuildStartInput): Promise<{ buildId: string }>;
  status(buildId: string): Promise<BuildStatusResult>;
}

export interface DeploymentSnapshotInput {
  environment: string;
  project: string;
  recipe: DeploymentRecipe;
}

export interface DeploymentStartInput {
  environment: string;
  project: string;
  sha: string;
  artifacts?: BuildArtifact[];
  recipe: DeploymentRecipe;
}

export interface DeploymentStatusResult {
  state: 'running' | 'succeeded' | 'failed';
  url?: string;
  error?: string;
}

export interface DeploymentRollbackInput {
  environment: string;
  project: string;
  snapshot: EnvironmentVersionSnapshot;
  recipe: DeploymentRecipe;
}

export interface DeploymentRollbackResult {
  restored: boolean;
  error?: string;
}

export interface DeploymentProviderPort {
  snapshot(input: DeploymentSnapshotInput): Promise<EnvironmentVersionSnapshot>;
  deploy(input: DeploymentStartInput): Promise<{ deploymentId: string }>;
  status(deploymentId: string): Promise<DeploymentStatusResult>;
  rollback(input: DeploymentRollbackInput): Promise<DeploymentRollbackResult>;
}

export interface EnvironmentInterferenceDiff {
  project: string;
  expectedDigest?: string;
  actualDigest?: string;
  expectedRef: string;
  actualRef: string;
}

export interface EnvironmentInterferenceResult {
  interfered: boolean;
  diffs: EnvironmentInterferenceDiff[];
}

interface RawArtifactsEnvelope {
  artifacts?: unknown;
}

interface RawBuildArtifact {
  name?: unknown;
  image?: unknown;
  digest?: unknown;
}

const IMMUTABLE_DIGEST_PATTERN = /^@?sha(?:256|384|512):[0-9a-f]+$/i;

function isPlainObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Returns true when `digest` uses an immutable cryptographic digest format
 * such as `sha256:<hex>` or `@sha256:<hex>` (rejecting mutable tag-only refs).
 */
export function isImmutableBuildDigest(digest: string): boolean {
  return IMMUTABLE_DIGEST_PATTERN.test(digest.trim());
}

/**
 * Validate a single raw artifact entry and normalize trimmed fields.
 */
export function validateBuildArtifact(raw: unknown, index: number): BuildArtifact {
  if (!isPlainObject(raw)) {
    throw new Error(`Build artifact at index ${index} must be an object`);
  }
  const candidate = raw as RawBuildArtifact;

  if (typeof candidate.name !== 'string' || candidate.name.trim().length === 0) {
    throw new Error(`Build artifact at index ${index} must declare a non-empty "name"`);
  }
  const name = candidate.name.trim();

  if (typeof candidate.image !== 'string' || candidate.image.trim().length === 0) {
    throw new Error(`Build artifact "${name}" at index ${index} must declare a non-empty "image"`);
  }
  const image = candidate.image.trim();

  if (typeof candidate.digest !== 'string' || candidate.digest.trim().length === 0) {
    throw new Error(
      `Build artifact "${name}" (${image}) at index ${index} is missing an immutable "digest"; mutable tag-only entries are not allowed`,
    );
  }
  const digest = candidate.digest.trim();

  if (!isImmutableBuildDigest(digest)) {
    throw new Error(
      `Build artifact "${name}" (${image}) at index ${index} has invalid or mutable digest "${digest}"; expected immutable format such as "sha256:<hex>" or "@sha256:<hex>"`,
    );
  }

  return { name, image, digest };
}

/**
 * Parse and validate build artifacts from a JSON file content string.
 * Accepts either a JSON array `[...]` or an object `{ artifacts: [...] }`.
 */
export function parseBuildArtifactsFromFileContent(rawJson: string): BuildArtifact[] {
  if (typeof rawJson !== 'string' || rawJson.trim().length === 0) {
    throw new Error('Build artifacts JSON content must not be empty');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid build artifacts JSON: ${message}`);
  }

  let entries: unknown[];
  if (Array.isArray(parsed)) {
    entries = parsed;
  } else if (isPlainObject(parsed) && 'artifacts' in parsed) {
    const envelope = parsed as RawArtifactsEnvelope;
    if (!Array.isArray(envelope.artifacts)) {
      throw new Error('Build artifacts JSON "artifacts" field must be an array');
    }
    entries = envelope.artifacts;
  } else {
    throw new Error('Build artifacts JSON must be an array or an object with an "artifacts" array');
  }

  return entries.map((entry, index) => validateBuildArtifact(entry, index));
}

/**
 * Compare expected post-deploy environment snapshots against actual observed
 * snapshots to detect concurrent out-of-band deployments or tampering.
 */
export function detectEnvironmentInterference(
  expected: readonly EnvironmentVersionSnapshot[],
  actual: readonly EnvironmentVersionSnapshot[],
): EnvironmentInterferenceResult {
  const expectedByProject = new Map<string, EnvironmentVersionSnapshot>();
  for (const snapshot of expected) {
    expectedByProject.set(snapshot.project, snapshot);
  }

  const actualByProject = new Map<string, EnvironmentVersionSnapshot>();
  for (const snapshot of actual) {
    actualByProject.set(snapshot.project, snapshot);
  }

  const diffs: EnvironmentInterferenceDiff[] = [];

  for (const exp of expectedByProject.values()) {
    const act = actualByProject.get(exp.project);
    if (!act) {
      diffs.push({
        project: exp.project,
        ...(exp.digest !== undefined ? { expectedDigest: exp.digest } : {}),
        expectedRef: exp.versionRef,
        actualRef: '',
      });
      continue;
    }

    const refChanged = exp.versionRef !== act.versionRef;
    const digestChanged = exp.digest !== act.digest;
    if (refChanged || digestChanged) {
      diffs.push({
        project: exp.project,
        ...(exp.digest !== undefined ? { expectedDigest: exp.digest } : {}),
        ...(act.digest !== undefined ? { actualDigest: act.digest } : {}),
        expectedRef: exp.versionRef,
        actualRef: act.versionRef,
      });
    }
  }

  for (const act of actualByProject.values()) {
    if (expectedByProject.has(act.project)) continue;
    diffs.push({
      project: act.project,
      ...(act.digest !== undefined ? { actualDigest: act.digest } : {}),
      expectedRef: '',
      actualRef: act.versionRef,
    });
  }

  return {
    interfered: diffs.length > 0,
    diffs,
  };
}
