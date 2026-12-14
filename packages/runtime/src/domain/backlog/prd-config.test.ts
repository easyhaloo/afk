import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadPrdProjectConfig, parsePrdProjectConfig } from './prd-config.js';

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
