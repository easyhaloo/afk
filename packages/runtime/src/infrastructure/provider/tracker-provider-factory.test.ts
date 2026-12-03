import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  resolveRemoteTarget: vi.fn(async (): Promise<{ platform: 'github' | 'gitlab'; projectId: string } | null> => null),
}));

vi.mock('../tracker/resolver.js', () => ({
  resolveGitHubRepository: vi.fn(async () => null),
  resolveGitLabProject: vi.fn(async () => null),
  resolveRemoteTarget: mocks.resolveRemoteTarget,
}));

import { createGlobalWorkItemCatalogs, createGeelibChangesTracker, createTracker, resolveProviderAccountIdentities } from './tracker-provider-factory.js';
import type { ProviderCatalog } from '../../domain/work-item/provider-types.js';
import { toGlobalWorkItem } from '../../domain/work-item/metadata.js';
import { readWorkItemById } from './inventory.js';
import { createCrossProjectBacklogGraphSource } from './backlog-graph.js';
import type { TrackerProvider } from '../../domain/tracker/types.js';

const { listForRepo, getRepo, getIssue, listForAuthenticatedUser } = vi.hoisted(() => ({
  listForRepo: vi.fn(), getRepo: vi.fn(), getIssue: vi.fn(), listForAuthenticatedUser: vi.fn(),
}));
vi.mock('@octokit/rest', () => ({
  Octokit: vi.fn(function () {
    return { repos: { get: getRepo, listForAuthenticatedUser }, issues: { listForRepo, get: getIssue } };
  }),
}));
vi.mock('../gitlab/glab-config.js', async importOriginal => ({
  ...await importOriginal<typeof import('../gitlab/glab-config.js')>(),
  listGlabTokens: () => [],
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  listForRepo.mockReset();
  listForAuthenticatedUser.mockReset();
  getRepo.mockReset();
  getIssue.mockReset();
});

describe('global provider catalog factory', () => {
  it('reads an exact GitHub issue and repository without listing the inventory', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
    getRepo.mockResolvedValue({ data: { id: 45, full_name: 'acme/api', name: 'api', default_branch: 'trunk' } });
    getIssue.mockResolvedValue({ data: { number: 7, title: 'Work', labels: ['stage::ready-for-issues', 'mode::afk'], state: 'open' } });
    await expect(readWorkItemById('github:acme/api#7', createGlobalWorkItemCatalogs('github'))).resolves.toMatchObject({
      id: 'github:acme/api#7', managed: true, executionEligible: true,
      project: { providerProjectId: '45', defaultBranch: 'trunk' },
    });
    expect(getRepo).toHaveBeenCalledTimes(1);
    expect(getRepo).toHaveBeenCalledWith({ owner: 'acme', repo: 'api' });
    expect(getIssue).toHaveBeenCalledTimes(1);
    expect(getIssue).toHaveBeenCalledWith({ owner: 'acme', repo: 'api', issue_number: 7 });
    expect(listForRepo).not.toHaveBeenCalled();

    getIssue.mockResolvedValue({ data: { number: 7, pull_request: {} } });
    await expect(readWorkItemById('github:acme/api#7', createGlobalWorkItemCatalogs('github'))).rejects.toThrow('is a pull request');
  });

  it('finds cross-repository children after a disabled repository in the GitHub inventory', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
    listForAuthenticatedUser.mockResolvedValue({ data: [
      { id: 1, full_name: 'acme/disabled', name: 'disabled', disabled: true },
      { id: 2, full_name: 'acme/child', name: 'child', disabled: false },
    ] });
    const trackerFor = vi.fn(async (project: { projectKey: string }) => {
      if (project.projectKey === 'acme/disabled') throw new Error('Repository access blocked');
      const tracker: Pick<TrackerProvider, 'listIssues'> = {
        async listIssues() {
          return [{ id: 7, platform: 'github', title: 'Child', description: '',
            labels: ['parent::github:acme/parent#1'], state: 'opened', url: 'https://example.test/7',
            projectId: project.projectKey }];
        },
      };
      return tracker as TrackerProvider;
    });
    const graph = createCrossProjectBacklogGraphSource({ platform: 'github', trackerFor });

    await expect(graph.childrenOf('github:acme/parent#1')).resolves.toMatchObject([{ id: 'github:acme/child#7' }]);
    expect(trackerFor).toHaveBeenCalledTimes(1);
    expect(trackerFor).toHaveBeenCalledWith(expect.objectContaining({ projectKey: 'acme/child' }));
  });

  it('uses the GitLab instance and encoded project path from the canonical work item id', async () => {
    vi.stubEnv('GITLAB_TOKEN', 'test-token');
    vi.stubEnv('GITLAB_URL', 'https://gitlab.example');
    const paths: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: URL) => {
      paths.push(url.href);
      return new Response(JSON.stringify(url.pathname.endsWith('/issues/7')
        ? { iid: 7, title: 'Work', labels: [], state: 'closed' }
        : { id: 45, path_with_namespace: 'acme/api', name: 'api', default_branch: 'trunk' }));
    }));
    await expect(readWorkItemById('gitlab:gitlab.example/acme/api#7', createGlobalWorkItemCatalogs('gitlab'))).resolves.toMatchObject({
      id: 'gitlab:gitlab.example/acme/api#7', state: 'done', project: { providerProjectId: '45', defaultBranch: 'trunk' },
    });
    expect(paths).toEqual(['https://gitlab.example/api/v4/projects/acme%2Fapi', 'https://gitlab.example/api/v4/projects/acme%2Fapi/issues/7']);
  });
  it.each(['github', 'gitlab'] as const)('carries raw %s updated_at through the catalog into the work item', async platform => {
    const updatedAt = '2026-10-15T08:00:00Z';
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
    vi.stubEnv('GITLAB_TOKEN', 'test-token');
    vi.stubEnv('GITLAB_URL', 'https://gitlab.example');
    const raw = { number: 7, iid: 7, title: 'Timestamp', body: null, description: null,
      labels: [], state: platform === 'github' ? 'open' : 'opened', updated_at: updatedAt };
    listForRepo.mockResolvedValue({ data: [raw] });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify([raw]))));
    const catalog = createGlobalWorkItemCatalogs(platform)[0];
    const project = { platform, projectKey: platform === 'github' ? 'acme/api' : 'gitlab.example/acme/api',
      providerHost: platform === 'gitlab' ? 'gitlab.example' : undefined, name: 'api' };
    const issues = await catalog.listIssues(project);
    expect(Array.isArray(issues)).toBe(true);
    if (!Array.isArray(issues)) throw new Error('Unexpected partial catalog response');
    expect(issues[0]).toMatchObject({ updatedAt });
    expect(toGlobalWorkItem(project, issues[0])).toMatchObject({ updatedAt });
  });

  it('creates a GitHub catalog from credentials without consulting cwd or git remotes', () => {
    const githubCatalog = { platform: 'github', scopeKey: 'github.com' } as ProviderCatalog;
    const createGitHubCatalog = vi.fn(() => githubCatalog);

    const catalogs = createGlobalWorkItemCatalogs('github', {
      env: { GITHUB_TOKEN: 'token' },
      readGhToken: vi.fn(() => null),
      listGlabTokens: vi.fn(() => []),
      createGitHubCatalog,
      createGitLabCatalog: vi.fn(),
    });

    expect(catalogs).toEqual([githubCatalog]);
    expect(createGitHubCatalog).toHaveBeenCalledWith('token');
  });

  it('creates one GitLab catalog for every configured token host', () => {
    const createGitLabCatalog = vi.fn((host: string) => ({ platform: 'gitlab', scopeKey: host } as ProviderCatalog));

    const catalogs = createGlobalWorkItemCatalogs('gitlab', {
      env: {},
      readGhToken: vi.fn(() => null),
      listGlabTokens: vi.fn(() => [
        { host: 'gitlab.com', apiHost: 'gitlab.com', apiProtocol: 'https', token: 'one' },
        { host: 'corp', apiHost: 'gitlab.corp', apiProtocol: 'https', token: 'two' },
      ]),
      createGitHubCatalog: vi.fn(),
      createGitLabCatalog,
    });

    expect(catalogs.map(catalog => catalog.scopeKey)).toEqual(['corp', 'gitlab.com']);
    expect(createGitLabCatalog).toHaveBeenNthCalledWith(1, 'corp', 'https://gitlab.corp', 'two');
    expect(createGitLabCatalog).toHaveBeenNthCalledWith(2, 'gitlab.com', 'https://gitlab.com', 'one');
  });

  it('uses the configured GitLab host as the canonical identity when api_host differs', async () => {
    const catalogs = createGlobalWorkItemCatalogs('gitlab', {
      env: {}, readGhToken: vi.fn(() => null),
      listGlabTokens: vi.fn(() => [{ host: 'git.corp', apiHost: 'api.corp', apiProtocol: 'https', token: 'token' }]),
      createGitHubCatalog: vi.fn(),
      createGitLabCatalog: (host, url) => ({ platform: 'gitlab', scopeKey: host,
        async listProjects() { return [{ platform: 'gitlab', projectKey: `${host}/team/api`, name: url }]; },
        async listIssues() { return []; },
      }),
    });
    expect((await catalogs[0].listProjects())[0].projectKey).toBe('git.corp/team/api');
  });

  it('fails with an authentication error when the requested platform has no credentials', () => {
    expect(() => createGlobalWorkItemCatalogs('github', {
      env: {},
      readGhToken: vi.fn(() => null),
      listGlabTokens: vi.fn(() => []),
      createGitHubCatalog: vi.fn(),
      createGitLabCatalog: vi.fn(),
    })).toThrow('GitHub authentication is required');
  });
});

describe('provider account identity resolution', () => {
  function catalog(overrides: Partial<ProviderCatalog> & Pick<ProviderCatalog, 'platform' | 'scopeKey'>): ProviderCatalog {
    return {
      async listProjects() { return []; },
      async listIssues() { return []; },
      ...overrides,
    } as ProviderCatalog;
  }

  it('keeps the other accounts when one catalog cannot be verified', async () => {
    const resolution = await resolveProviderAccountIdentities([
      catalog({
        platform: 'github',
        scopeKey: 'github.com',
        getAccountIdentity: async () => { throw new Error('GitLab API HTTP 500: Internal Server Error'); },
      }),
      catalog({
        platform: 'gitlab',
        scopeKey: 'gitlab.example',
        getAccountIdentity: async () => ({ platform: 'gitlab', host: 'gitlab.example', accountId: '456' }),
      }),
    ]);

    expect(resolution.identities[0]).toBeUndefined();
    expect(resolution.identities[1]).toEqual({ platform: 'gitlab', host: 'gitlab.example', accountId: '456' });
    expect(resolution.failures).toEqual([
      { platform: 'github', scopeKey: 'github.com', message: 'GitLab API HTTP 500: Internal Server Error' },
    ]);
  });

  it('reports a catalog without an identity resolver as a failure instead of throwing', async () => {
    const resolution = await resolveProviderAccountIdentities([catalog({ platform: 'github', scopeKey: 'github.com' })]);

    expect(resolution.identities).toEqual([undefined]);
    expect(resolution.failures).toEqual([
      { platform: 'github', scopeKey: 'github.com', message: expect.stringContaining('identity is unavailable') },
    ]);
  });

  it('keeps the identities aligned with the catalog order', async () => {
    const resolution = await resolveProviderAccountIdentities([
      catalog({ platform: 'github', scopeKey: 'github.com', getAccountIdentity: async () => ({ platform: 'github', host: 'github.com', accountId: '123' }) }),
      catalog({ platform: 'gitlab', scopeKey: 'gitlab.example' }),
      catalog({ platform: 'gitlab', scopeKey: 'corp.example', getAccountIdentity: async () => ({ platform: 'gitlab', host: 'corp.example', accountId: '789' }) }),
    ]);

    expect(resolution.identities).toEqual([
      { platform: 'github', host: 'github.com', accountId: '123' },
      undefined,
      { platform: 'gitlab', host: 'corp.example', accountId: '789' },
    ]);
    expect(resolution.failures.map(failure => failure.scopeKey)).toEqual(['gitlab.example']);
  });
});

describe('tracker target resolution outside a git repository', () => {
  let workspace: string;
  let previousWorkspace: string | undefined;

  beforeEach(() => {
    // The local tracker index is workspace state; the tests must not read it.
    workspace = mkdtempSync(join(tmpdir(), 'afk-tracker-factory-'));
    previousWorkspace = process.env.AFK_WORKSPACE;
    process.env.AFK_WORKSPACE = workspace;
  });

  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
    if (previousWorkspace === undefined) delete process.env.AFK_WORKSPACE;
    else process.env.AFK_WORKSPACE = previousWorkspace;
    delete process.env.GITHUB_TOKEN;
    delete process.env.AFK_TRACKER_PROJECT;
    mocks.resolveRemoteTarget.mockReset();
    mocks.resolveRemoteTarget.mockResolvedValue(null);
  });

  it('creates a tracker from an explicit project when the directory has no remote', async () => {
    process.env.GITHUB_TOKEN = 'token';

    const tracker = await createTracker('owner/repo', '/nowhere');

    expect(tracker).toMatchObject({ platform: 'github', projectId: 'owner/repo' });
  });

  it('creates a tracker from AFK_TRACKER_PROJECT when the directory has no remote', async () => {
    process.env.GITHUB_TOKEN = 'token';
    process.env.AFK_TRACKER_PROJECT = 'owner/repo';

    const tracker = await createTracker(undefined, '/nowhere');

    expect(tracker).toMatchObject({ platform: 'github', projectId: 'owner/repo' });
  });

  it('reports the remote target when the directory is a git repository', async () => {
    process.env.GITHUB_TOKEN = 'token';
    mocks.resolveRemoteTarget.mockResolvedValue({ platform: 'github', projectId: 'team/repo' });

    const tracker = await createTracker(undefined, '/repo');

    expect(tracker).toMatchObject({ platform: 'github', projectId: 'team/repo' });
  });

  it('requires geelib credentials before it creates a geelib tracker', async () => {
    await expect(createTracker('6856', '/nowhere', 'geelib')).rejects.toThrow(/Geelib authentication is required/i);
  });

  it('creates a geelib catalog from credentials and refuses the platform without them', () => {
    const geelibCatalog = { platform: 'geelib', scopeKey: 'geelib.qihoo.net' } as ProviderCatalog;
    const createGeelibCatalog = vi.fn(() => geelibCatalog);

    const catalogs = createGlobalWorkItemCatalogs('geelib', {
      env: { GELIB_TOKEN: 'geelib-token', GELIB_USER_MAIL: 'afk@example.com', GELIB_URL: 'https://geelib.example' },
      readGhToken: vi.fn(() => null),
      listGlabTokens: vi.fn(() => []),
      createGitHubCatalog: vi.fn(),
      createGitLabCatalog: vi.fn(),
      createGeelibCatalog,
    });

    expect(catalogs).toEqual([geelibCatalog]);
    expect(createGeelibCatalog).toHaveBeenCalledWith({ userMail: 'afk@example.com', token: 'geelib-token', baseUrl: 'https://geelib.example' });

    expect(() => createGlobalWorkItemCatalogs('geelib', {
      env: {},
      readGhToken: vi.fn(() => null),
      listGlabTokens: vi.fn(() => []),
      createGitHubCatalog: vi.fn(),
      createGitLabCatalog: vi.fn(),
      createGeelibCatalog,
    })).toThrow(/Geelib authentication is required/i);
  });

  it('creates a geelib tracker from GELIB_TOKEN and GELIB_USER_MAIL', async () => {
    process.env.GELIB_TOKEN = 'geelib-token';
    process.env.GELIB_USER_MAIL = 'afk@example.com';
    process.env.GELIB_URL = 'https://geelib.example';

    const tracker = await createTracker('6856', '/nowhere', 'geelib');

    expect(tracker).toMatchObject({ platform: 'geelib', projectId: '6856', providerHost: 'geelib.example' });
  });
});

describe('createGeelibChangesTracker', () => {
  afterEach(() => {
    delete process.env.GITHUB_TOKEN;
    delete process.env.GITLAB_TOKEN;
    delete process.env.GITLAB_URL;
    mocks.resolveRemoteTarget.mockReset();
    mocks.resolveRemoteTarget.mockResolvedValue(null);
  });

  it('resolves the change-channel tracker from the execution repository remote', async () => {
    process.env.GITHUB_TOKEN = 'token';
    mocks.resolveRemoteTarget.mockImplementation(async (cwd?: string) =>
      cwd === '/workspace/repositories/api' ? { platform: 'github', projectId: 'acme/api', host: 'github.com' } : null);

    const tracker = await createGeelibChangesTracker('/workspace/repositories/api', '/invocation');

    expect(tracker).toMatchObject({ platform: 'github', projectId: 'acme/api' });
    expect(mocks.resolveRemoteTarget).toHaveBeenCalledWith('/workspace/repositories/api');
  });

  it('falls back to the invocation directory when the execution checkout has no remote yet', async () => {
    process.env.GITLAB_TOKEN = 'token';
    process.env.GITLAB_URL = 'https://gitlab.example';
    mocks.resolveRemoteTarget.mockImplementation(async (cwd?: string) =>
      cwd === '/invocation/repo' ? { platform: 'gitlab', projectId: 'team/api', host: 'gitlab.example' } : null);

    const tracker = await createGeelibChangesTracker('/workspace/repositories/api', '/invocation/repo');

    expect(tracker).toMatchObject({ platform: 'gitlab', projectId: 'team/api' });
    expect(mocks.resolveRemoteTarget).toHaveBeenCalledWith('/invocation/repo');
  });

  it('fails with a readable error when no directory has a git platform remote', async () => {
    mocks.resolveRemoteTarget.mockResolvedValue(null);

    await expect(createGeelibChangesTracker('/workspace/repositories/api', '/invocation'))
      .rejects.toThrow(/geelib.*change requests.*git platform.*GitHub or GitLab/s);
  });
});
