import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { dump as dumpYaml, load as loadYaml } from 'js-yaml';
import { z } from 'zod';
import type {
  DeploymentBuildConfig,
  DeploymentPipelineVar,
  DeploymentRecipe,
  DeploymentTargetConfig,
  StagingEnvironmentConfig,
} from '../environment/deployment.js';
import type { PrdLocalE2eConfig } from './prd-lifecycle.js';

/**
 * Project-level PRD execution and E2E verification settings loaded from
 * `.afk/prd.yml`, `.afk/prd.yaml`, or `.afk/prd.json`.
 */
export interface PrdProjectConfig {
  e2eMode?: 'local' | 'staging';
  integrationBranch?: string;
  maxConcurrent?: number;
  pollIntervalMs?: number;
  maxIterations?: number;
  local?: PrdLocalE2eConfig;
  staging?: StagingEnvironmentConfig;
}

const DEFAULT_CONFIG_CANDIDATES: ReadonlyArray<{ relativePath: string; format: 'yaml' | 'json' }> = [
  { relativePath: join('.afk', 'prd.yml'), format: 'yaml' },
  { relativePath: join('.afk', 'prd.yaml'), format: 'yaml' },
  { relativePath: join('.afk', 'prd.json'), format: 'json' },
];

function nonEmptyTrimmedString(label: string) {
  return z
    .string()
    .refine(value => value.trim().length > 0, { message: `${label} must be a non-empty string` })
    .transform(value => value.trim());
}

const commandArgvSchema = z
  .array(z.string())
  .min(1, 'command must contain at least one element')
  .refine(argv => argv[0]!.trim().length > 0, {
    message: 'command executable (first element) must be non-empty',
  });

const envVarEntrySchema: z.ZodType<DeploymentPipelineVar> = z
  .object({
    key: nonEmptyTrimmedString('key'),
    value: z.string(),
  })
  .strict();

const prdLocalE2eConfigSchema: z.ZodType<PrdLocalE2eConfig> = z
  .object({
    isolate: z.boolean().optional(),
    startCommand: commandArgvSchema,
    healthUrl: nonEmptyTrimmedString('healthUrl').optional(),
    healthTimeoutMs: z.number().finite().positive().optional(),
    verificationCommands: z.array(commandArgvSchema).min(1, 'verificationCommands must contain at least one command'),
    env: z.array(envVarEntrySchema).optional(),
  })
  .strict();

const deploymentBuildConfigSchema: z.ZodType<DeploymentBuildConfig> = z
  .object({
    provider: nonEmptyTrimmedString('build.provider'),
    job: nonEmptyTrimmedString('build.job').optional(),
    artifactFile: nonEmptyTrimmedString('build.artifactFile').optional(),
  })
  .strict();

const deploymentTargetConfigSchema: z.ZodType<DeploymentTargetConfig> = z
  .object({
    provider: nonEmptyTrimmedString('deployment.provider'),
    environment: nonEmptyTrimmedString('deployment.environment'),
    cluster: nonEmptyTrimmedString('deployment.cluster').optional(),
    namespace: nonEmptyTrimmedString('deployment.namespace').optional(),
    workload: nonEmptyTrimmedString('deployment.workload').optional(),
    pipelineVars: z.array(envVarEntrySchema).optional(),
  })
  .strict();

const deploymentRecipeSchema: z.ZodType<DeploymentRecipe> = z
  .object({
    project: nonEmptyTrimmedString('recipe.project'),
    mode: z.enum(['pipeline-deploy', 'build-then-deploy']),
    build: deploymentBuildConfigSchema.optional(),
    deployment: deploymentTargetConfigSchema,
  })
  .strict()
  .superRefine((recipe, ctx) => {
    if (recipe.mode === 'build-then-deploy' && !recipe.build) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['build'],
        message: "build configuration is required when recipe mode is 'build-then-deploy'",
      });
    }
  });

const stagingEnvironmentConfigSchema: z.ZodType<StagingEnvironmentConfig> = z
  .object({
    environmentName: nonEmptyTrimmedString('environmentName'),
    shared: z.boolean(),
    maxOccupancyMs: z.number().finite().positive().optional(),
    recipes: z.array(deploymentRecipeSchema).min(1, 'recipes must contain at least one deployment recipe'),
    verificationCommands: z.array(commandArgvSchema).min(1, 'verificationCommands must contain at least one command'),
    baseUrl: nonEmptyTrimmedString('baseUrl').optional(),
  })
  .strict();

const prdProjectConfigSchema: z.ZodType<PrdProjectConfig> = z
  .object({
    e2eMode: z.enum(['local', 'staging']).optional(),
    integrationBranch: nonEmptyTrimmedString('integrationBranch').optional(),
    maxConcurrent: z.number().int().positive().optional(),
    pollIntervalMs: z.number().finite().positive().optional(),
    maxIterations: z.number().int().positive().optional(),
    local: prdLocalE2eConfigSchema.optional(),
    staging: stagingEnvironmentConfigSchema.optional(),
  })
  .strict();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPlainObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatFromExtension(filePath: string): 'yaml' | 'json' {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.yml' || ext === '.yaml') return 'yaml';
  if (ext === '.json') return 'json';
  throw new Error(`Unsupported PRD config extension '${ext || '(none)'}' for '${filePath}' (expected .yml, .yaml, or .json)`);
}

function isEmptyYamlDocument(raw: string): boolean {
  return raw
    .split(/\r?\n/)
    .every(line => /^\s*(?:#.*)?$/.test(line) || /^\s*(?:---|\.\.\.)\s*(?:#.*)?$/.test(line));
}

function parseRawContent(raw: string, format: 'yaml' | 'json'): unknown {
  if (format === 'json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Invalid PRD config JSON: ${errorMessage(error)}`);
    }
    if (!isPlainObject(parsed)) {
      throw new Error('Invalid PRD config JSON: top-level value must be a JSON object');
    }
    return parsed;
  }

  if (format === 'yaml') {
    if (isEmptyYamlDocument(raw)) {
      return {};
    }
    let parsed: unknown;
    try {
      parsed = loadYaml(raw);
    } catch (error) {
      throw new Error(`Invalid PRD config YAML: ${errorMessage(error)}`);
    }
    if (parsed === undefined) {
      return {};
    }
    if (!isPlainObject(parsed)) {
      throw new Error('Invalid PRD config YAML: top-level value must be a YAML object');
    }
    return parsed;
  }

  throw new Error(`Unsupported PRD config format: ${String(format)}`);
}

/**
 * Parse and validate a raw YAML or JSON `.afk/prd` project configuration string.
 */
export function parsePrdProjectConfig(raw: string, format: 'yaml' | 'json'): PrdProjectConfig {
  if (typeof raw !== 'string') {
    throw new Error('PRD config content must be a string');
  }
  const parsed = parseRawContent(raw, format);
  const validated = prdProjectConfigSchema.safeParse(parsed);
  if (!validated.success) {
    const details = validated.error.issues
      .map(issue => {
        const path = issue.path.length > 0 ? issue.path.join('.') : '<root>';
        return `${path}: ${issue.message}`;
      })
      .join('; ');
    throw new Error(`Invalid PRD config: ${details}`);
  }
  return validated.data;
}

/**
 * Load `.afk/prd.yml`, `.afk/prd.yaml`, or `.afk/prd.json` from a workspace root,
 * or read and validate an explicit `configPath` (throwing a descriptive error when missing or invalid).
 */
export async function loadPrdProjectConfig(
  input?: { configPath?: string; workspaceRoot?: string },
): Promise<PrdProjectConfig | undefined> {
  const workspaceRoot = input?.workspaceRoot ? resolve(input.workspaceRoot) : process.cwd();

  if (input?.configPath !== undefined) {
    const trimmed = input.configPath.trim();
    if (!trimmed) {
      throw new Error('PRD config path must not be empty');
    }
    const resolvedPath = isAbsolute(trimmed) ? trimmed : resolve(workspaceRoot, trimmed);
    const format = formatFromExtension(resolvedPath);
    let raw: string;
    try {
      raw = await readFile(resolvedPath, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        throw new Error(`PRD config file not found: ${resolvedPath}`);
      }
      throw new Error(`Failed to read PRD config '${resolvedPath}': ${errorMessage(error)}`);
    }
    try {
      return parsePrdProjectConfig(raw, format);
    } catch (error) {
      throw new Error(`Failed to parse PRD config '${resolvedPath}': ${errorMessage(error)}`);
    }
  }

  for (const candidate of DEFAULT_CONFIG_CANDIDATES) {
    const candidatePath = join(workspaceRoot, candidate.relativePath);
    let raw: string;
    try {
      raw = await readFile(candidatePath, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') continue;
      throw new Error(`Failed to read PRD config '${candidatePath}': ${errorMessage(error)}`);
    }
    try {
      return parsePrdProjectConfig(raw, candidate.format);
    } catch (error) {
      throw new Error(`Failed to parse PRD config '${candidatePath}': ${errorMessage(error)}`);
    }
  }

  return undefined;
}

/**
 * Diagnostic summary returned by {@link inspectPrdConfig} for `afk prd init`
 * and `afk system doctor --prd`.
 */
export interface PrdConfigDiagnostic {
  found: boolean;
  path: string;
  valid: boolean;
  e2eMode?: 'local' | 'staging';
  errors: string[];
  warnings: string[];
}

type PackageManagerKind = 'pnpm' | 'yarn' | 'npm' | 'bun';

interface PackageJsonScripts {
  'test:e2e'?: unknown;
  e2e?: unknown;
  test?: unknown;
  dev?: unknown;
  start?: unknown;
}

interface PackageJsonManifest {
  name?: unknown;
  scripts?: unknown;
}

function detectPackageManager(workspaceRoot: string): PackageManagerKind {
  if (existsSync(join(workspaceRoot, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(workspaceRoot, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(workspaceRoot, 'package-lock.json'))) return 'npm';
  if (existsSync(join(workspaceRoot, 'bun.lockb')) || existsSync(join(workspaceRoot, 'bun.lock'))) return 'bun';
  return 'pnpm';
}

function buildPackageScriptCommand(pm: PackageManagerKind, script: string): string[] {
  if (pm === 'npm') {
    return script === 'test' || script === 'start' ? ['npm', script] : ['npm', 'run', script];
  }
  if (pm === 'bun') {
    return script === 'test' ? ['bun', 'test'] : ['bun', 'run', script];
  }
  return [pm, script];
}

function readPackageJsonManifest(workspaceRoot: string): PackageJsonManifest | undefined {
  const packageJsonPath = join(workspaceRoot, 'package.json');
  if (!existsSync(packageJsonPath)) return undefined;
  try {
    const raw = readFileSync(packageJsonPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return undefined;
    return parsed as PackageJsonManifest;
  } catch {
    return undefined;
  }
}

function hasNonEmptyScript(scripts: PackageJsonScripts | undefined, key: keyof PackageJsonScripts): boolean {
  if (!scripts) return false;
  const value = scripts[key];
  return typeof value === 'string' && value.trim().length > 0;
}

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(item => stripUndefinedDeep(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const cleanedEntries = Object.entries(value)
      .filter(([, entryValue]) => entryValue !== undefined)
      .map(([entryKey, entryValue]) => [entryKey, stripUndefinedDeep(entryValue)]);
    return Object.fromEntries(cleanedEntries) as T;
  }
  return value;
}

function collectConfigWarnings(config: PrdProjectConfig, shadowedPaths: readonly string[] = []): string[] {
  const warnings: string[] = [];
  if (!config.e2eMode) {
    warnings.push("e2eMode is not set; set e2eMode to 'local' or 'staging' before PRD verification");
  } else if (config.e2eMode === 'local' && !config.local) {
    warnings.push("e2eMode is 'local' but 'local' E2E configuration is missing");
  } else if (config.e2eMode === 'staging' && !config.staging) {
    warnings.push("e2eMode is 'staging' but 'staging' E2E configuration is missing");
  }
  if (shadowedPaths.length > 0) {
    warnings.push(`Multiple PRD config files found; ignoring ${shadowedPaths.join(', ')}`);
  }
  return warnings;
}

/**
 * Inspect `workspaceRoot` (and `package.json` scripts when present) to produce
 * sensible default `.afk/prd.yml` settings for `'local'` or `'staging'` mode.
 */
export function detectDefaultPrdConfig(
  workspaceRoot: string,
  modeOverride?: 'local' | 'staging',
): PrdProjectConfig {
  if (modeOverride !== undefined && modeOverride !== 'local' && modeOverride !== 'staging') {
    throw new Error(`Unsupported E2E mode '${String(modeOverride)}' (expected 'local' or 'staging')`);
  }

  const root = resolve(workspaceRoot || process.cwd());
  const pm = detectPackageManager(root);
  const manifest = readPackageJsonManifest(root);
  const scripts = manifest && isPlainObject(manifest.scripts)
    ? (manifest.scripts as PackageJsonScripts)
    : undefined;

  if (modeOverride === 'staging') {
    const projectName =
      typeof manifest?.name === 'string' && manifest.name.trim().length > 0
        ? manifest.name.trim()
        : 'default/app';
    const stagingVerificationCommand = hasNonEmptyScript(scripts, 'test:e2e')
      ? buildPackageScriptCommand(pm, 'test:e2e')
      : hasNonEmptyScript(scripts, 'e2e')
        ? buildPackageScriptCommand(pm, 'e2e')
        : buildPackageScriptCommand(pm, 'test:e2e');

    return {
      e2eMode: 'staging',
      staging: {
        environmentName: 'staging',
        shared: true,
        maxOccupancyMs: 1_800_000,
        recipes: [
          {
            project: projectName,
            mode: 'build-then-deploy',
            build: {
              provider: 'ci-pipeline',
            },
            deployment: {
              provider: 'k8s',
              environment: 'staging',
              namespace: 'default',
              workload: 'deployment/app',
            },
          },
        ],
        verificationCommands: [stagingVerificationCommand],
      },
    };
  }

  const startCommand = hasNonEmptyScript(scripts, 'dev')
    ? buildPackageScriptCommand(pm, 'dev')
    : hasNonEmptyScript(scripts, 'start')
      ? buildPackageScriptCommand(pm, 'start')
      : buildPackageScriptCommand(pm, 'start');

  const verificationCommand = hasNonEmptyScript(scripts, 'test:e2e')
    ? buildPackageScriptCommand(pm, 'test:e2e')
    : hasNonEmptyScript(scripts, 'e2e')
      ? buildPackageScriptCommand(pm, 'e2e')
      : hasNonEmptyScript(scripts, 'test')
        ? buildPackageScriptCommand(pm, 'test')
        : buildPackageScriptCommand(pm, 'test');

  return {
    e2eMode: 'local',
    local: {
      startCommand,
      healthTimeoutMs: 30_000,
      verificationCommands: [verificationCommand],
    },
  };
}

/**
 * Serialize a validated {@link PrdProjectConfig} into canonical YAML compatible
 * with {@link loadPrdProjectConfig} and {@link parsePrdProjectConfig}.
 */
export function renderPrdConfigYaml(config: PrdProjectConfig): string {
  const validated = prdProjectConfigSchema.safeParse(config);
  if (!validated.success) {
    const details = validated.error.issues
      .map(issue => {
        const path = issue.path.length > 0 ? issue.path.join('.') : '<root>';
        return `${path}: ${issue.message}`;
      })
      .join('; ');
    throw new Error(`Invalid PRD config: ${details}`);
  }

  const normalized = stripUndefinedDeep(validated.data);
  const rendered = dumpYaml(normalized, { noRefs: true, lineWidth: 100 });
  return rendered.endsWith('\n') ? rendered : `${rendered}\n`;
}

/**
 * Inspect and validate `.afk/prd.*` (or an explicit `configPath`) inside
 * `workspaceRoot` without throwing on missing or malformed configs.
 */
export function inspectPrdConfig(workspaceRoot: string, configPath?: string): PrdConfigDiagnostic {
  const root = resolve(workspaceRoot || process.cwd());

  if (configPath !== undefined) {
    const trimmed = configPath.trim();
    if (!trimmed) {
      return {
        found: false,
        path: root,
        valid: false,
        errors: ['PRD config path must not be empty'],
        warnings: [],
      };
    }

    const resolvedPath = isAbsolute(trimmed) ? trimmed : resolve(root, trimmed);
    if (!existsSync(resolvedPath)) {
      return {
        found: false,
        path: resolvedPath,
        valid: false,
        errors: [`PRD config file not found: ${resolvedPath}`],
        warnings: [],
      };
    }

    try {
      const format = formatFromExtension(resolvedPath);
      const raw = readFileSync(resolvedPath, 'utf8');
      const parsed = parsePrdProjectConfig(raw, format);
      return {
        found: true,
        path: resolvedPath,
        valid: true,
        ...(parsed.e2eMode !== undefined ? { e2eMode: parsed.e2eMode } : {}),
        errors: [],
        warnings: collectConfigWarnings(parsed),
      };
    } catch (error) {
      return {
        found: true,
        path: resolvedPath,
        valid: false,
        errors: [errorMessage(error)],
        warnings: [],
      };
    }
  }

  const existingCandidates = DEFAULT_CONFIG_CANDIDATES
    .map(candidate => ({ ...candidate, fullPath: join(root, candidate.relativePath) }))
    .filter(candidate => existsSync(candidate.fullPath));

  if (existingCandidates.length === 0) {
    return {
      found: false,
      path: join(root, DEFAULT_CONFIG_CANDIDATES[0]!.relativePath),
      valid: false,
      errors: [],
      warnings: [
        "No PRD config found (.afk/prd.yml, .afk/prd.yaml, or .afk/prd.json); run 'afk prd init' to create one",
      ],
    };
  }

  const primary = existingCandidates[0]!;
  const shadowedPaths = existingCandidates.slice(1).map(candidate => candidate.fullPath);

  try {
    const raw = readFileSync(primary.fullPath, 'utf8');
    const parsed = parsePrdProjectConfig(raw, primary.format);
    return {
      found: true,
      path: primary.fullPath,
      valid: true,
      ...(parsed.e2eMode !== undefined ? { e2eMode: parsed.e2eMode } : {}),
      errors: [],
      warnings: collectConfigWarnings(parsed, shadowedPaths),
    };
  } catch (error) {
    return {
      found: true,
      path: primary.fullPath,
      valid: false,
      errors: [errorMessage(error)],
      warnings: shadowedPaths.length > 0
        ? [`Multiple PRD config files found; ignoring ${shadowedPaths.join(', ')}`]
        : [],
    };
  }
}
