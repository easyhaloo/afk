import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { loadPrdProjectConfig, type PrdLocalE2eConfig, type StagingEnvironmentConfig } from '@afk/runtime/execution';

interface RawLocalE2eConfig {
  isolate?: unknown;
  startCommand?: unknown;
  healthUrl?: unknown;
  healthTimeoutMs?: unknown;
  verificationCommands?: unknown;
  env?: unknown;
}

/** Parsed CLI flags for `afk prd verify`. */
export interface VerifyCommandOptions {
  id: string;
  mode: string;
  config?: string;
  sha?: string;
  start?: string;
  healthUrl?: string;
  healthTimeoutMs?: number;
  verify?: string[];
  isolate?: boolean;
  worktree?: string;
  json?: boolean;
}

/** Split a shell-style command string into argv tokens respecting quotes and escapes. */
export function splitShellWords(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: '\'' | '"' | null = null;
  let escaped = false;

  for (let index = 0; index < input.length; index++) {
    const char = input[index]!;

    if (escaped) {
      current += char;
      hasToken = true;
      escaped = false;
      continue;
    }

    if (quote === '\'') {
      if (char === '\'') {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }

    if (quote === '"') {
      if (char === '"') {
        quote = null;
      } else if (char === '\\') {
        const next = input[index + 1];
        if (next === '"' || next === '\\') {
          escaped = true;
        } else {
          current += char;
        }
      } else {
        current += char;
      }
      continue;
    }

    if (char === '\\') {
      escaped = true;
      hasToken = true;
      continue;
    }

    if (char === '\'' || char === '"') {
      quote = char;
      hasToken = true;
      continue;
    }

    if (/\s/.test(char)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }

    current += char;
    hasToken = true;
  }

  if (escaped) {
    throw new Error('Trailing backslash in command string');
  }
  if (quote !== null) {
    throw new Error(`Unterminated ${quote === '\'' ? 'single' : 'double'} quote in command string`);
  }
  if (hasToken) {
    tokens.push(current);
  }

  return tokens;
}

/** Validate that a command value is a non-empty array of strings with a non-blank executable. */
export function validateCommandTokens(tokens: unknown, label: string): string[] {
  if (
    !Array.isArray(tokens) ||
    tokens.length === 0 ||
    !tokens.every((part): part is string => typeof part === 'string') ||
    tokens[0].trim().length === 0
  ) {
    throw new Error(`${label} must be a non-empty array of strings`);
  }
  return tokens;
}

/** Parse a CLI command flag supplied as either a JSON array or shell-quoted command string. */
export function parseCommandSpec(raw: string, sourceLabel: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${sourceLabel} command cannot be empty`);
  }

  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`${sourceLabel} JSON array is invalid`);
    }
    return validateCommandTokens(parsed, `${sourceLabel} JSON array`);
  }

  const tokens = splitShellWords(trimmed);
  if (tokens.length === 0 || tokens[0]!.trim().length === 0) {
    throw new Error(`${sourceLabel} command cannot be empty`);
  }
  return tokens;
}

/** Validate an array of `{ key, value }` environment or pipeline variable entries. */
export function parseKeyValueEntries(rawEntries: unknown, label: string): Array<{ key: string; value: string }> {
  if (!Array.isArray(rawEntries)) {
    throw new Error(`${label} must be an array of { key, value } entries`);
  }

  return rawEntries.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`${label}[${index}] must be an object`);
    }
    const candidate = entry as { key?: unknown; value?: unknown };
    if (typeof candidate.key !== 'string' || candidate.key.trim().length === 0) {
      throw new Error(`${label}[${index}].key must be a non-empty string`);
    }
    if (typeof candidate.value !== 'string') {
      throw new Error(`${label}[${index}].value must be a string`);
    }
    return { key: candidate.key, value: candidate.value };
  });
}

/** Require a non-empty trimmed string value. */
export function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

/** Require a finite positive numeric value. */
export function requirePositiveNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number`);
  }
  return value;
}

/** Validate an optional positive integer CLI flag when provided. */
export function requirePositiveIntOption(value: number | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return value;
}

/** Validate an optional positive finite numeric CLI flag when provided. */
export function requirePositiveNumberOption(value: number | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  return requirePositiveNumber(value, flag);
}

async function readJsonObjectFile(configPath: string, label: string): Promise<Record<string, unknown>> {
  const content = await readFile(configPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(`Invalid JSON in ${label} '${configPath}'`);
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${label} '${configPath}' must contain a JSON object`);
  }

  return parsed as Record<string, unknown>;
}

/** Load and validate a partial `PrdLocalE2eConfig` JSON file. */
export async function readLocalE2eConfigFile(configPath: string): Promise<Partial<PrdLocalE2eConfig>> {
  const raw = await readJsonObjectFile(configPath, 'E2E config file') as RawLocalE2eConfig;
  const config: Partial<PrdLocalE2eConfig> = {};

  if (raw.isolate !== undefined) {
    if (typeof raw.isolate !== 'boolean') {
      throw new Error('E2E config isolate must be a boolean');
    }
    config.isolate = raw.isolate;
  }

  if (raw.startCommand !== undefined) {
    config.startCommand = validateCommandTokens(raw.startCommand, 'E2E config startCommand');
  }

  if (raw.healthUrl !== undefined) {
    config.healthUrl = requireNonEmptyString(raw.healthUrl, 'E2E config healthUrl');
  }

  if (raw.healthTimeoutMs !== undefined) {
    config.healthTimeoutMs = requirePositiveNumber(raw.healthTimeoutMs, 'E2E config healthTimeoutMs');
  }

  if (raw.verificationCommands !== undefined) {
    if (!Array.isArray(raw.verificationCommands)) {
      throw new Error('E2E config verificationCommands must be an array of commands');
    }
    config.verificationCommands = raw.verificationCommands.map((entry, index) =>
      validateCommandTokens(entry, `E2E config verificationCommands[${index}]`),
    );
  }

  if (raw.env !== undefined) {
    config.env = parseKeyValueEntries(raw.env, 'E2E config env');
  }

  return config;
}

function parseStagingRecipe(rawRecipe: unknown, index: number): StagingEnvironmentConfig['recipes'][number] {
  if (typeof rawRecipe !== 'object' || rawRecipe === null || Array.isArray(rawRecipe)) {
    throw new Error(`Staging E2E config recipes[${index}] must be an object`);
  }
  const recipe = rawRecipe as Record<string, unknown>;
  const project = requireNonEmptyString(recipe.project, `Staging E2E config recipes[${index}].project`);
  if (recipe.mode !== 'pipeline-deploy' && recipe.mode !== 'build-then-deploy') {
    throw new Error(`Staging E2E config recipes[${index}].mode must be 'pipeline-deploy' or 'build-then-deploy'`);
  }

  let build: StagingEnvironmentConfig['recipes'][number]['build'];
  if (recipe.build !== undefined) {
    if (typeof recipe.build !== 'object' || recipe.build === null || Array.isArray(recipe.build)) {
      throw new Error(`Staging E2E config recipes[${index}].build must be an object`);
    }
    const rawBuild = recipe.build as Record<string, unknown>;
    build = {
      provider: requireNonEmptyString(rawBuild.provider, `Staging E2E config recipes[${index}].build.provider`),
      ...(rawBuild.job !== undefined
        ? { job: requireNonEmptyString(rawBuild.job, `Staging E2E config recipes[${index}].build.job`) }
        : {}),
      ...(rawBuild.artifactFile !== undefined
        ? { artifactFile: requireNonEmptyString(rawBuild.artifactFile, `Staging E2E config recipes[${index}].build.artifactFile`) }
        : {}),
    };
  }

  if (typeof recipe.deployment !== 'object' || recipe.deployment === null || Array.isArray(recipe.deployment)) {
    throw new Error(`Staging E2E config recipes[${index}].deployment must be an object`);
  }
  const rawDeployment = recipe.deployment as Record<string, unknown>;
  const deployment: StagingEnvironmentConfig['recipes'][number]['deployment'] = {
    provider: requireNonEmptyString(rawDeployment.provider, `Staging E2E config recipes[${index}].deployment.provider`),
    environment: requireNonEmptyString(rawDeployment.environment, `Staging E2E config recipes[${index}].deployment.environment`),
    ...(rawDeployment.cluster !== undefined
      ? { cluster: requireNonEmptyString(rawDeployment.cluster, `Staging E2E config recipes[${index}].deployment.cluster`) }
      : {}),
    ...(rawDeployment.namespace !== undefined
      ? { namespace: requireNonEmptyString(rawDeployment.namespace, `Staging E2E config recipes[${index}].deployment.namespace`) }
      : {}),
    ...(rawDeployment.workload !== undefined
      ? { workload: requireNonEmptyString(rawDeployment.workload, `Staging E2E config recipes[${index}].deployment.workload`) }
      : {}),
    ...(rawDeployment.pipelineVars !== undefined
      ? {
          pipelineVars: parseKeyValueEntries(
            rawDeployment.pipelineVars,
            `Staging E2E config recipes[${index}].deployment.pipelineVars`,
          ),
        }
      : {}),
  };

  return {
    project,
    mode: recipe.mode,
    ...(build !== undefined ? { build } : {}),
    deployment,
  };
}

async function loadProjectSection(
  configPath: string | undefined,
  mode: 'local',
): Promise<PrdLocalE2eConfig | undefined>;
async function loadProjectSection(
  configPath: string | undefined,
  mode: 'staging',
): Promise<StagingEnvironmentConfig | undefined>;
async function loadProjectSection(configPath: string | undefined, mode: 'local' | 'staging') {
  const project = await loadPrdProjectConfig(configPath
    ? { configPath }
    : { workspaceRoot: process.cwd() });
  return mode === 'local' ? project?.local : project?.staging;
}

/** Load and validate a `StagingEnvironmentConfig` JSON or project config file. */
export async function readStagingE2eConfigFile(configPath: string): Promise<StagingEnvironmentConfig> {
  const isJson = extname(configPath).toLowerCase() === '.json';
  try {
    const projectConfig = await loadProjectSection(configPath, 'staging');
    if (projectConfig) return projectConfig;
    if (!isJson) {
      throw new Error(`PRD config '${configPath}' does not define a staging E2E configuration`);
    }
  } catch (error) {
    if (!isJson) throw error;
  }

  const raw = await readJsonObjectFile(configPath, 'staging E2E config file');
  const environmentName = requireNonEmptyString(raw.environmentName, 'Staging E2E config environmentName');

  if (raw.shared !== undefined && typeof raw.shared !== 'boolean') {
    throw new Error('Staging E2E config shared must be a boolean');
  }
  const shared = raw.shared ?? true;

  const maxOccupancyMs = raw.maxOccupancyMs !== undefined
    ? requirePositiveNumber(raw.maxOccupancyMs, 'Staging E2E config maxOccupancyMs')
    : undefined;

  const baseUrl = raw.baseUrl !== undefined
    ? requireNonEmptyString(raw.baseUrl, 'Staging E2E config baseUrl')
    : undefined;

  if (!Array.isArray(raw.recipes) || raw.recipes.length === 0) {
    throw new Error('Staging E2E config recipes must be a non-empty array');
  }
  const recipes = raw.recipes.map((entry, index) => parseStagingRecipe(entry, index));

  if (!Array.isArray(raw.verificationCommands) || raw.verificationCommands.length === 0) {
    throw new Error('Staging E2E config verificationCommands must be a non-empty array of commands');
  }
  const verificationCommands = raw.verificationCommands.map((entry, index) =>
    validateCommandTokens(entry, `Staging E2E config verificationCommands[${index}]`),
  );

  return {
    environmentName,
    shared,
    ...(maxOccupancyMs !== undefined ? { maxOccupancyMs } : {}),
    recipes,
    verificationCommands,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
  };
}

/** Load staging settings from an explicit file or an auto-discovered project config. */
export async function resolveStagingE2eConfig(configPath?: string): Promise<StagingEnvironmentConfig> {
  if (configPath) return readStagingE2eConfigFile(configPath);
  const config = await loadProjectSection(undefined, 'staging');
  if (!config) {
    throw new Error('Staging E2E requires --config <path> or a staging section in .afk/prd.yml, .afk/prd.yaml, or .afk/prd.json');
  }
  return config;
}

/** Merge config-file or auto-discovered project values with explicit CLI flag overrides. */
export async function resolveLocalE2eConfig(options: VerifyCommandOptions): Promise<PrdLocalE2eConfig> {
  let fileConfig: Partial<PrdLocalE2eConfig>;
  if (options.config) {
    const isJson = extname(options.config).toLowerCase() === '.json';
    try {
      const projectConfig = await loadProjectSection(options.config, 'local');
      if (projectConfig) {
        fileConfig = projectConfig;
      } else if (!isJson) {
        throw new Error(`PRD config '${options.config}' does not define a local E2E configuration`);
      } else {
        fileConfig = await readLocalE2eConfigFile(options.config);
      }
    } catch (error) {
      if (!isJson) throw error;
      fileConfig = await readLocalE2eConfigFile(options.config);
    }
  } else {
    fileConfig = (await loadProjectSection(undefined, 'local')) ?? {};
  }

  const isolate: boolean | undefined = options.isolate !== undefined
    ? Boolean(options.isolate)
    : fileConfig.isolate;
  const startCommand: string[] | undefined = options.start !== undefined
    ? parseCommandSpec(options.start, '--start')
    : fileConfig.startCommand;
  const verificationCommands: string[][] | undefined = options.verify !== undefined
    ? options.verify.map(command => parseCommandSpec(command, '--verify'))
    : fileConfig.verificationCommands;

  const healthUrl: string | undefined = options.healthUrl !== undefined
    ? options.healthUrl.trim()
    : fileConfig.healthUrl;
  if (options.healthUrl !== undefined && !healthUrl) {
    throw new Error('--health-url must be a non-empty string');
  }

  const healthTimeoutMs: number | undefined = options.healthTimeoutMs !== undefined
    ? options.healthTimeoutMs
    : fileConfig.healthTimeoutMs;
  requirePositiveNumberOption(healthTimeoutMs, '--health-timeout-ms');

  if (!startCommand?.length) {
    throw new Error('Local E2E requires a non-empty startCommand (provide --start or --config)');
  }
  if (!verificationCommands?.length || verificationCommands.some(command => command.length === 0)) {
    throw new Error('Local E2E requires at least one non-empty verification command (provide --verify or --config)');
  }

  return {
    startCommand,
    verificationCommands,
    ...(isolate !== undefined ? { isolate } : {}),
    ...(healthUrl !== undefined ? { healthUrl } : {}),
    ...(healthTimeoutMs !== undefined ? { healthTimeoutMs } : {}),
    ...(fileConfig.env !== undefined ? { env: fileConfig.env } : {}),
  };
}
