import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { inventoryNamespace, requireNodeSqlite } from '@afk/runtime/storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanItem } from '../chatTypes.js';
import { syncManifest } from './manifest.js';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), catalogs: vi.fn(), resolveIdentities: vi.fn(), listPluginInventory: vi.fn(), directory: '' }));
vi.mock('node:child_process', async () => ({
  execFile: Object.assign(() => { throw new Error('Unmocked CLI invocation'); }, { [promisify.custom]: mocks.invoke }),
}));
vi.mock('@afk/runtime/infrastructure/provider/tracker-provider-factory', () => ({
  createGlobalWorkItemCatalogs: mocks.catalogs,
  resolveProviderAccountIdentities: mocks.resolveIdentities,
}));
vi.mock('@afk/runtime/plugin-sdk', () => ({ listPluginInventory: mocks.listPluginInventory }));
vi.mock('@afk/runtime/storage', async importOriginal => ({
  ...await importOriginal<typeof import('@afk/runtime/storage')>(),
  localStoragePaths: () => ({ inventory: mocks.directory }),
}));

const parent: PlanItem = { ref: 'P', project: 'github:org/api', title: 'Parent', description: 'Body', dependsOn: [] };
const child: PlanItem = { ref: 'T1', project: 'github:org/web', title: 'Child', description: '# Body\n{{example}}', parentId: 'P', dependsOn: ['github:org/api#42'] };
const key = 'operation.12';
const github = { platform: 'github' as const, host: 'github.com', accountId: '100' };
const gitlab = { platform: 'gitlab' as const, host: 'gitlab.example.test', accountId: '200' };
const namespace = inventoryNamespace([github, gitlab]);
const connectorNamespace = inventoryNamespace([{ ...github, providerPluginId: 'tracker.github', connectorId: 'github-work' }]);
const secret = 'an-unstructured-provider-secret';

const { DatabaseSync } = requireNodeSqlite<typeof import('node:sqlite')>(createRequire(import.meta.url));

function mirror(kind = 'authenticated', identity = namespace, databaseNamespace = namespace) {
  const db = new DatabaseSync(join(mocks.directory, `${databaseNamespace}.sqlite`));
  try {
    db.exec('CREATE TABLE inventory_meta (singleton INTEGER, namespace_key TEXT, namespace_kind TEXT)');
    db.prepare('INSERT INTO inventory_meta VALUES (1, ?, ?)').run(identity, kind);
  } finally {
    db.close();
  }
}

function reply(records: unknown[], dryRun = false) {
  return { stdout: JSON.stringify({ ok: true, kind: 'backlog.sync.manifest', data: { records, ...(dryRun && { dryRun }) } }) };
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv('AFK_INVENTORY_NAMESPACE', namespace);
  vi.stubEnv('GITHUB_TOKEN', secret);
  vi.stubEnv('GH_TOKEN', '');
  vi.stubEnv('GITLAB_TOKEN', '');
  vi.stubEnv('GITLAB_URL', '');
  mocks.directory = await mkdtemp(join(tmpdir(), 'afk-web-manifest-test-'));
  mocks.catalogs.mockReturnValue([]);
  mocks.resolveIdentities.mockResolvedValue({ identities: [github, gitlab], failures: [] });
  mocks.listPluginInventory.mockResolvedValue([]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(mocks.directory, { recursive: true, force: true });
});

describe('syncManifest', () => {
  it('sends a private cross-repo HITL manifest as a dry run and removes it afterward', async () => {
    mocks.invoke.mockImplementationOnce(async (binary, args, options) => {
      const path = args[4];
      expect(binary).toBe(process.execPath);
      expect(args[0]).toMatch(/\/apps\/cli\/dist\/index\.js$/);
      expect(args.slice(1)).toEqual(['backlog', 'sync', 'manifest', path, '--idempotency-key', key, '--json', '--dry-run']);
      expect(basename(path)).toBe('manifest.yml');
      expect(options).toMatchObject({ cwd: dirname(path), timeout: 15_000, killSignal: 'SIGKILL' });
      expect(options.env).not.toHaveProperty('GITHUB_TOKEN');
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
      const items = JSON.parse(await readFile(path, 'utf8'));
      expect(items).toEqual([{ ...parent, executionMode: 'hitl', kind: 'prd' }, { ...child, executionMode: 'hitl' }]);
      return reply(items.map((item: PlanItem) => ({ item, project: item.project, planned: true })), true);
    });
    await expect(syncManifest([parent, child], key, true)).resolves.toMatchObject({
      status: 'preview', entries: [{ ref: 'P', status: 'planned' }, { ref: 'T1', status: 'planned' }],
    });
    expect(mocks.catalogs).not.toHaveBeenCalled();
    await expect(lstat(dirname(mocks.invoke.mock.calls[0][1][4]))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('writes a single normal HITL task with the verified credential and original key', async () => {
    mirror();
    vi.stubEnv('NODE_OPTIONS', '--require=untrusted-preload');
    vi.stubEnv('GELIB_TOKEN', 'unrelated-secret');
    mocks.invoke.mockImplementationOnce(async (_binary, args, options) => {
      expect(args.slice(5)).toEqual(['--idempotency-key', key, '--json']);
      expect(args).not.toContain(secret);
      expect(options.env).toMatchObject({ GITHUB_TOKEN: secret, AFK_INVENTORY_NAMESPACE: namespace });
      expect(options.env).not.toHaveProperty('NODE_OPTIONS');
      expect(options.env).not.toHaveProperty('GELIB_TOKEN');
      expect(options.timeout).toBe(120_000);
      expect(JSON.parse(await readFile(args[4], 'utf8'))).toEqual([{ ...parent, executionMode: 'hitl' }]);
      return reply([{ item: { ...parent, description: secret }, project: parent.project, id: 'github:org/api#43', url: secret }]);
    });
    const result = await syncManifest([parent], key, false);
    expect(result).toMatchObject({ status: 'created', entries: [{ ref: 'P', id: 'github:org/api#43', status: 'created' }] });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('passes the selected connector to the CLI and lets the plugin runtime resolve its credential', async () => {
    mirror('authenticated', connectorNamespace, connectorNamespace);
    vi.stubEnv('GITHUB_TOKEN', '');
    mocks.listPluginInventory.mockResolvedValueOnce([{
      id: 'github-work', connectorId: 'github-work', providerPluginId: 'tracker.github', providerHost: 'github.com',
      builtin: true, enabled: true, configuration: 'valid', capabilities: ['tracker.provider', 'backlog.provider'],
      credentialDependencies: ['credential.work'], externalTools: [], diagnostics: [],
    }]);
    mocks.catalogs.mockReturnValueOnce([{
      platform: 'github', providerPluginId: 'tracker.github', connectorId: 'github-work', scopeKey: 'github.com',
      getAccountIdentity: async () => github,
    }]);
    mocks.resolveIdentities.mockResolvedValueOnce({ identities: [{ ...github, providerPluginId: 'tracker.github', connectorId: 'github-work' }], failures: [] });
    mocks.invoke.mockImplementationOnce(async (_binary, args, options) => {
      expect(args.slice(5)).toEqual(['--idempotency-key', key, '--json', '--connector', 'github-work']);
      expect(options.env).not.toHaveProperty('NODE_OPTIONS');
      expect(options.env).not.toHaveProperty('NODE_PATH');
      expect(options.env).toMatchObject({ AFK_INVENTORY_NAMESPACE: connectorNamespace });
      expect(options.env.GITHUB_TOKEN).toBe('');
      return reply([{ item: parent, project: parent.project, id: 'github:org/api#43' }]);
    });
    await expect(syncManifest([parent], key, false, connectorNamespace, 'github-work', [{
      platform: 'github', providerPluginId: 'tracker.github', connectorId: 'github-work', scopeKey: 'github.com',
      getAccountIdentity: async () => github,
      listProjects: async () => [], listIssues: async () => [],
    }])).resolves.toMatchObject({
      status: 'created', entries: [{ ref: 'P', id: 'github:org/api#43', status: 'created' }],
    });
    expect(mocks.catalogs).toHaveBeenCalledWith('github', undefined, expect.any(Array));
    expect(mocks.resolveIdentities).toHaveBeenCalledTimes(1);
  });

  it('rejects an unavailable connector before launching the CLI', async () => {
    mirror();
    await expect(syncManifest([parent], key, false, namespace, 'github-missing')).resolves.toMatchObject({ status: 'failed' });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('uses the verified GitLab host across repositories', async () => {
    mirror();
    vi.stubEnv('GITLAB_TOKEN', secret);
    vi.stubEnv('GITLAB_URL', gitlab.host);
    const p = { ...parent, project: `gitlab:${gitlab.host}/org/api` };
    const t = { ...child, project: `gitlab:${gitlab.host}/org/web`, dependsOn: [`${p.project}#42`] };
    mocks.invoke.mockImplementationOnce(async (_binary, _args, options) => {
      expect(options.env).toMatchObject({ GITLAB_URL: `https://${gitlab.host}`, GITLAB_TOKEN: secret });
      return reply([p, t].map(item => ({ item, project: item.project, id: `${item.project}#7` })));
    });
    await expect(syncManifest([p, t], key, false)).resolves.toMatchObject({ status: 'created' });
  });

  it.each([
    [child], [parent, parent], [parent, { ...child, parentId: 'github:org/api#42' }],
    [parent, { ...child, dependsOn: ['42'] }], [parent, { ...child, project: 'gitlab:org/web' }],
    [{ ...parent, project: `gitlab:${gitlab.host}/org/api`, dependsOn: ['gitlab:org/web#42'] }],
  ])('rejects an invalid parent, ref or relationship scope before launching the CLI', async (...items) => {
    await expect(syncManifest(items, key, true)).resolves.toMatchObject({ status: 'failed' });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('requires an authenticated inventory and an explicit matching credential', async () => {
    await expect(syncManifest([parent], key, false)).resolves.toMatchObject({ status: 'failed' });
    mirror();
    vi.stubEnv('AFK_INVENTORY_NAMESPACE', '');
    await expect(syncManifest([parent], key, false)).resolves.toMatchObject({ status: 'failed' });
    vi.stubEnv('AFK_INVENTORY_NAMESPACE', namespace);
    vi.stubEnv('GITHUB_TOKEN', '');
    await expect(syncManifest([parent], key, false)).resolves.toMatchObject({ status: 'failed' });
    expect(mocks.catalogs).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('rejects unverified inventory metadata and a GitLab URL on another host', async () => {
    mirror('legacy_unverified');
    await expect(syncManifest([parent], key, false)).resolves.toMatchObject({ status: 'failed' });
    await rm(join(mocks.directory, `${namespace}.sqlite`));
    mirror();
    vi.stubEnv('GITLAB_TOKEN', secret);
    vi.stubEnv('GITLAB_URL', 'https://gitlab.com');
    await expect(syncManifest([{ ...parent, project: `gitlab:${gitlab.host}/org/api` }], key, false)).resolves.toMatchObject({ status: 'failed' });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('rejects an account mismatch and suppresses identity errors', async () => {
    mirror();
    mocks.resolveIdentities.mockResolvedValueOnce({ identities: [github], failures: [] });
    mocks.resolveIdentities.mockRejectedValueOnce(new Error(secret));
    for (let index = 0; index < 2; index++) {
      const result = await syncManifest([parent], key, false);
      expect(result).toMatchObject({ status: 'failed', entries: [{ ref: 'P', status: 'not_started' }] });
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('retains confirmed IDs from an incomplete success envelope', async () => {
    mirror();
    mocks.invoke.mockResolvedValueOnce(reply([
      { item: parent, project: parent.project, id: 'github:org/api#43' },
      { item: child, project: child.project, id: 'github:other/repo#1' },
    ]));
    await expect(syncManifest([parent, child], key, false)).resolves.toMatchObject({
      status: 'uncertain', entries: [{ ref: 'P', id: 'github:org/api#43', status: 'created' }, { ref: 'T1', status: 'uncertain' }],
    });
  });

  it.each([
    ['timeout', { signal: 'SIGKILL', killed: true }],
    ['provider rejection', { code: 1, stdout: JSON.stringify({ ok: false, kind: 'backlog.sync.manifest', data: null, error: { code: 'auth', message: secret } }) }],
    ['buffer overflow', { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }],
  ])('treats %s after invoking a write as uncertain and omits process details', async (_label, details) => {
    mirror();
    mocks.invoke.mockRejectedValueOnce(Object.assign(new Error(secret), { stderr: secret, ...details }));
    const result = await syncManifest([parent, child], key, false);
    expect(result).toMatchObject({ status: 'uncertain', entries: [{ ref: 'P', status: 'uncertain' }, { ref: 'T1', status: 'uncertain' }] });
    expect(JSON.stringify(result)).not.toContain(secret);
    await expect(lstat(dirname(mocks.invoke.mock.calls[0][1][4]))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports a missing CLI and failed dry run as failures', async () => {
    mirror();
    mocks.invoke.mockRejectedValueOnce(Object.assign(new Error(secret), { code: 'ENOENT' }));
    mocks.invoke.mockResolvedValueOnce({ stdout: secret });
    for (const dryRun of [false, true]) {
      const result = await syncManifest([parent], key, dryRun);
      expect(result.status).toBe('failed');
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });

  it('supports explicit afk executionMode when confirmed and falls back to hitl for unknown modes', async () => {
    mirror();
    mocks.invoke.mockImplementationOnce(async (_binary, args) => {
      expect(JSON.parse(await readFile(args[4], 'utf8'))).toEqual([{ ...parent, executionMode: 'afk' }]);
      return reply([{ item: { ...parent, executionMode: 'afk' }, project: parent.project, id: 'github:org/api#44' }]);
    });
    await expect(syncManifest([parent], key, false, undefined, undefined, [], 'afk')).resolves.toMatchObject({
      status: 'created',
      entries: [{ ref: 'P', id: 'github:org/api#44', status: 'created' }],
    });

    mocks.invoke.mockImplementationOnce(async (_binary, args) => {
      expect(JSON.parse(await readFile(args[4], 'utf8'))).toEqual([{ ...parent, executionMode: 'hitl' }]);
      return reply([{ item: { ...parent, executionMode: 'hitl' }, project: parent.project, id: 'github:org/api#45' }]);
    });
    await expect(syncManifest([parent], key, false, undefined, undefined, [], 'invalid' as 'hitl')).resolves.toMatchObject({
      status: 'created',
      entries: [{ ref: 'P', id: 'github:org/api#45', status: 'created' }],
    });
  });
});
