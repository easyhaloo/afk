import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectDefaultPrdConfig,
  inspectPrdConfig,
  loadPrdProjectConfig,
  parsePrdProjectConfig,
  renderPrdConfigYaml,
} from './prd-config.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'afk-prd-config-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('parsePrdProjectConfig', () => {
  it('parses valid YAML configuration with local and staging sections', () => {
    const yaml = `
e2eMode: local
integrationBranch: develop
maxConcurrent: 3
pollIntervalMs: 2500
maxIterations: 15
local:
  isolate: true
  startCommand:
    - node
    - server.js
  healthUrl: http://127.0.0.1:3000/health
  healthTimeoutMs: 10000
  verificationCommands:
    - - pnpm
      - test:e2e
  env:
    - key: NODE_ENV
      value: test
staging:
  environmentName: staging-us
  shared: true
  maxOccupancyMs: 600000
  baseUrl: https://staging.example.com
  recipes:
    - project: acme/api
      mode: build-then-deploy
      build:
        provider: jenkins
        job: api-build
      deployment:
        provider: k8s
        environment: staging-us
        namespace: checkout
  verificationCommands:
    - - pnpm
      - test:staging
`;
    const parsed = parsePrdProjectConfig(yaml, 'yaml');
    expect(parsed).toEqual({
      e2eMode: 'local',
      integrationBranch: 'develop',
      maxConcurrent: 3,
      pollIntervalMs: 2500,
      maxIterations: 15,
      local: {
        isolate: true,
        startCommand: ['node', 'server.js'],
        healthUrl: 'http://127.0.0.1:3000/health',
        healthTimeoutMs: 10000,
        verificationCommands: [['pnpm', 'test:e2e']],
        env: [{ key: 'NODE_ENV', value: 'test' }],
      },
      staging: {
        environmentName: 'staging-us',
        shared: true,
        maxOccupancyMs: 600000,
        baseUrl: 'https://staging.example.com',
        recipes: [
          {
            project: 'acme/api',
            mode: 'build-then-deploy',
            build: { provider: 'jenkins', job: 'api-build' },
            deployment: {
              provider: 'k8s',
              environment: 'staging-us',
              namespace: 'checkout',
            },
          },
        ],
        verificationCommands: [['pnpm', 'test:staging']],
      },
    });
  });

  it('parses valid JSON configuration and allows empty YAML documents', () => {
    const json = JSON.stringify({
      e2eMode: 'staging',
      maxConcurrent: 2,
      staging: {
        environmentName: 'qa-env',
        shared: false,
        recipes: [
          {
            project: 'acme/web',
            mode: 'pipeline-deploy',
            deployment: { provider: 'gitlab', environment: 'qa-env' },
          },
        ],
        verificationCommands: [['npx', 'playwright', 'test']],
      },
    });
    expect(parsePrdProjectConfig(json, 'json')).toMatchObject({
      e2eMode: 'staging',
      maxConcurrent: 2,
    });
    expect(parsePrdProjectConfig('# comment only\n', 'yaml')).toEqual({});
    expect(parsePrdProjectConfig('', 'yaml')).toEqual({});
    expect(parsePrdProjectConfig('---\n# empty document\n', 'yaml')).toEqual({});
  });

  it('rejects malformed syntax, non-object roots, and invalid schema fields', () => {
    expect(() => parsePrdProjectConfig('{ invalid json', 'json')).toThrow(/Invalid PRD config JSON/);
    expect(() => parsePrdProjectConfig('[]', 'json')).toThrow(/must be a JSON object/);
    expect(() => parsePrdProjectConfig('null', 'yaml')).toThrow(/must be a YAML object/);
    expect(() => parsePrdProjectConfig('just a string', 'yaml')).toThrow(/must be a YAML object/);
    expect(() => parsePrdProjectConfig('e2eMode: remote', 'yaml')).toThrow(/Invalid PRD config: e2eMode/);
    expect(() => parsePrdProjectConfig('maxConcurrent: 0', 'yaml')).toThrow(/maxConcurrent/);
    expect(() => parsePrdProjectConfig('unknownKey: true', 'yaml')).toThrow(/Invalid PRD config/);
    expect(() =>
      parsePrdProjectConfig(
        JSON.stringify({
          local: {
            startCommand: [''],
            verificationCommands: [['pnpm', 'test']],
          },
        }),
        'json',
      ),
    ).toThrow(/local\.startCommand/);
    expect(() =>
      parsePrdProjectConfig(
        JSON.stringify({
          staging: {
            environmentName: 'staging',
            shared: true,
            recipes: [
              {
                project: 'acme/api',
                mode: 'build-then-deploy',
                deployment: { provider: 'k8s', environment: 'staging' },
              },
            ],
            verificationCommands: [['pnpm', 'test']],
          },
        }),
        'json',
      ),
    ).toThrow(/build configuration is required/);
  });
});

describe('loadPrdProjectConfig', () => {
  it('returns undefined when no default config file exists in workspaceRoot', async () => {
    const root = await makeTempDir();
    await expect(loadPrdProjectConfig({ workspaceRoot: root })).resolves.toBeUndefined();
  });

  it('discovers .afk/prd.yml, .afk/prd.yaml, and .afk/prd.json in priority order', async () => {
    const root = await makeTempDir();
    const afkDir = join(root, '.afk');
    await mkdir(afkDir, { recursive: true });

    await writeFile(join(afkDir, 'prd.json'), JSON.stringify({ integrationBranch: 'from-json' }), 'utf8');
    await expect(loadPrdProjectConfig({ workspaceRoot: root })).resolves.toEqual({
      integrationBranch: 'from-json',
    });

    await writeFile(join(afkDir, 'prd.yaml'), 'integrationBranch: from-yaml\n', 'utf8');
    await expect(loadPrdProjectConfig({ workspaceRoot: root })).resolves.toEqual({
      integrationBranch: 'from-yaml',
    });

    await writeFile(join(afkDir, 'prd.yml'), 'integrationBranch: from-yml\n', 'utf8');
    await expect(loadPrdProjectConfig({ workspaceRoot: root })).resolves.toEqual({
      integrationBranch: 'from-yml',
    });
  });

  it('loads explicit configPath (supporting relative paths) and throws descriptive errors when missing or invalid', async () => {
    const root = await makeTempDir();
    const customPath = join(root, 'custom-prd.yaml');
    await writeFile(customPath, 'e2eMode: local\nmaxIterations: 8\n', 'utf8');

    await expect(
      loadPrdProjectConfig({ workspaceRoot: root, configPath: 'custom-prd.yaml' }),
    ).resolves.toEqual({
      e2eMode: 'local',
      maxIterations: 8,
    });

    await expect(
      loadPrdProjectConfig({ workspaceRoot: root, configPath: 'missing.yml' }),
    ).rejects.toThrow(/PRD config file not found.*missing\.yml/);

    const badExt = join(root, 'prd.toml');
    await writeFile(badExt, 'e2eMode = "local"', 'utf8');
    await expect(loadPrdProjectConfig({ configPath: badExt })).rejects.toThrow(/Unsupported PRD config extension/);

    const invalidYml = join(root, 'invalid.yml');
    await writeFile(invalidYml, 'maxIterations: -5\n', 'utf8');
    await expect(loadPrdProjectConfig({ configPath: invalidYml })).rejects.toThrow(/Failed to parse PRD config/);
  });
});

describe('detectDefaultPrdConfig & renderPrdConfigYaml', () => {
  it('detects package.json scripts with priority order for local defaults and round-trips through YAML', async () => {
    const root = await makeTempDir();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'checkout-web',
        scripts: {
          dev: 'vite dev',
          start: 'node server.js',
          'test:e2e': 'playwright test',
          e2e: 'cypress run',
          test: 'vitest run',
        },
      }),
      'utf8',
    );

    const detected = detectDefaultPrdConfig(root);
    expect(detected).toEqual({
      e2eMode: 'local',
      local: {
        startCommand: ['pnpm', 'dev'],
        healthTimeoutMs: 30_000,
        verificationCommands: [['pnpm', 'test:e2e']],
      },
    });

    const yaml = renderPrdConfigYaml(detected);
    expect(parsePrdProjectConfig(yaml, 'yaml')).toEqual(detected);

    await mkdir(join(root, '.afk'), { recursive: true });
    await writeFile(join(root, '.afk', 'prd.yml'), yaml, 'utf8');
    await expect(loadPrdProjectConfig({ workspaceRoot: root })).resolves.toEqual(detected);
  });

  it('falls back through e2e -> test -> default, start, and respects lockfile package manager', async () => {
    const npmRoot = await makeTempDir();
    await writeFile(join(npmRoot, 'package-lock.json'), '{}', 'utf8');
    await writeFile(
      join(npmRoot, 'package.json'),
      JSON.stringify({
        scripts: {
          start: 'node index.js',
          e2e: 'playwright test',
          test: 'jest',
        },
      }),
      'utf8',
    );
    expect(detectDefaultPrdConfig(npmRoot)).toEqual({
      e2eMode: 'local',
      local: {
        startCommand: ['npm', 'start'],
        healthTimeoutMs: 30_000,
        verificationCommands: [['npm', 'run', 'e2e']],
      },
    });

    const testOnlyRoot = await makeTempDir();
    await writeFile(
      join(testOnlyRoot, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run' } }),
      'utf8',
    );
    expect(detectDefaultPrdConfig(testOnlyRoot)).toEqual({
      e2eMode: 'local',
      local: {
        startCommand: ['pnpm', 'start'],
        healthTimeoutMs: 30_000,
        verificationCommands: [['pnpm', 'test']],
      },
    });

    const emptyRoot = await makeTempDir();
    await writeFile(join(emptyRoot, 'package.json'), '{invalid json', 'utf8');
    const fallback = detectDefaultPrdConfig(emptyRoot);
    expect(fallback).toEqual({
      e2eMode: 'local',
      local: {
        startCommand: ['pnpm', 'start'],
        healthTimeoutMs: 30_000,
        verificationCommands: [['pnpm', 'test']],
      },
    });
    expect(parsePrdProjectConfig(renderPrdConfigYaml(fallback), 'yaml')).toEqual(fallback);
  });

  it('generates valid staging configuration when modeOverride is staging and round-trips cleanly', async () => {
    const root = await makeTempDir();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'acme/checkout', scripts: { 'test:e2e': 'playwright test' } }),
      'utf8',
    );

    const staging = detectDefaultPrdConfig(root, 'staging');
    expect(staging).toEqual({
      e2eMode: 'staging',
      staging: {
        environmentName: 'staging',
        shared: true,
        maxOccupancyMs: 1_800_000,
        recipes: [
          {
            project: 'acme/checkout',
            mode: 'build-then-deploy',
            build: { provider: 'ci-pipeline' },
            deployment: {
              provider: 'k8s',
              environment: 'staging',
              namespace: 'default',
              workload: 'deployment/app',
            },
          },
        ],
        verificationCommands: [['pnpm', 'test:e2e']],
      },
    });

    const yaml = renderPrdConfigYaml(staging);
    const roundTripped = parsePrdProjectConfig(yaml, 'yaml');
    expect(roundTripped).toEqual(staging);

    const outPath = join(root, '.afk', 'prd.yml');
    await mkdir(join(root, '.afk'), { recursive: true });
    await writeFile(outPath, yaml, 'utf8');
    const loaded = await loadPrdProjectConfig({ workspaceRoot: root });
    expect(loaded).toEqual(staging);
    expect(await readFile(outPath, 'utf8')).toBe(yaml);
  });

  it('rejects invalid configs in renderPrdConfigYaml and invalid modeOverride', async () => {
    const root = await makeTempDir();
    expect(() => detectDefaultPrdConfig(root, 'prod' as 'local')).toThrow(/Unsupported E2E mode/);
    expect(() => renderPrdConfigYaml({ maxConcurrent: 0 })).toThrow(/Invalid PRD config/);
  });
});

describe('inspectPrdConfig', () => {
  it('reports missing default config with warning and valid rendered config without warnings', async () => {
    const root = await makeTempDir();
    const missing = inspectPrdConfig(root);
    expect(missing).toEqual({
      found: false,
      path: join(root, '.afk', 'prd.yml'),
      valid: false,
      errors: [],
      warnings: [expect.stringContaining('afk prd init')],
    });

    const config = detectDefaultPrdConfig(root);
    const configPath = join(root, '.afk', 'prd.yml');
    await mkdir(join(root, '.afk'), { recursive: true });
    await writeFile(configPath, renderPrdConfigYaml(config), 'utf8');

    expect(inspectPrdConfig(root)).toEqual({
      found: true,
      path: configPath,
      valid: true,
      e2eMode: 'local',
      errors: [],
      warnings: [],
    });
  });

  it('surfaces warnings for incomplete sections and shadowed files, and errors for invalid files', async () => {
    const root = await makeTempDir();
    const afkDir = join(root, '.afk');
    await mkdir(afkDir, { recursive: true });
    await writeFile(join(afkDir, 'prd.yml'), 'e2eMode: local\n', 'utf8');
    await writeFile(join(afkDir, 'prd.json'), JSON.stringify({ e2eMode: 'staging' }), 'utf8');

    const warned = inspectPrdConfig(root);
    expect(warned.found).toBe(true);
    expect(warned.valid).toBe(true);
    expect(warned.e2eMode).toBe('local');
    expect(warned.errors).toEqual([]);
    expect(warned.warnings).toHaveLength(2);
    expect(warned.warnings[0]).toContain("'local' E2E configuration is missing");
    expect(warned.warnings[1]).toContain('Multiple PRD config files found');

    const explicitMissing = inspectPrdConfig(root, 'missing.yml');
    expect(explicitMissing).toEqual({
      found: false,
      path: join(root, 'missing.yml'),
      valid: false,
      errors: [expect.stringContaining('PRD config file not found')],
      warnings: [],
    });

    const invalidFile = join(root, 'bad.yml');
    await writeFile(invalidFile, 'e2eMode: invalid\n', 'utf8');
    const invalidDiag = inspectPrdConfig(root, invalidFile);
    expect(invalidDiag.found).toBe(true);
    expect(invalidDiag.valid).toBe(false);
    expect(invalidDiag.errors[0]).toContain('Invalid PRD config');
  });
});
