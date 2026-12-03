import { describe, expect, it, vi } from 'vitest';
import { GitHubProviderCatalog, GeelibProviderCatalog, GitLabProviderCatalog } from './catalogs.js';

describe('provider catalogs', () => {
  it('enumerates GitHub repositories and issues across every page', async () => {
    const listProjectsPage = vi.fn(async (page: number) => page === 1 ? [
      { id: 1, fullName: 'acme/api', name: 'api', defaultBranch: 'main', webUrl: 'https://github.com/acme/api' },
      { id: 2, fullName: 'acme/web', name: 'web', defaultBranch: 'main', webUrl: 'https://github.com/acme/web' },
    ] : page === 2 ? [
      { id: 3, fullName: 'tools/cli', name: 'cli', defaultBranch: 'trunk', webUrl: 'https://github.com/tools/cli' },
    ] : []);
    const listIssuesPage = vi.fn(async (_project: string, page: number) => page === 1 ? [
      { number: 1, title: 'first', body: null, labels: ['bug'], state: 'open' as const, webUrl: 'https://example/1' },
      { number: 2, title: 'pull request', body: '', labels: [], state: 'open' as const, webUrl: 'https://example/2', pullRequest: true },
    ] : page === 2 ? [
      { number: 3, title: 'third', body: 'body', labels: [], state: 'closed' as const, webUrl: 'https://example/3' },
    ] : []);
    const catalog = new GitHubProviderCatalog({ listProjectsPage, listIssuesPage }, 2);

    const projects = await catalog.listProjects();
    const issues = await catalog.listIssues(projects[0]);

    expect(projects.map(project => project.projectKey)).toEqual(['acme/api', 'acme/web', 'tools/cli']);
    expect(issues.map(issue => issue.issueNumber)).toEqual([1, 3]);
    expect(listProjectsPage).toHaveBeenCalledTimes(2);
    expect(listIssuesPage).toHaveBeenCalledTimes(2);
  });

  it('continues pagination past a full page of disabled GitHub repositories', async () => {
    const listProjectsPage = vi.fn(async (page: number) => page === 1 ? [
      { id: 1, fullName: 'acme/disabled', name: 'disabled', disabled: true },
    ] : page === 2 ? [
      { id: 2, fullName: 'acme/available', name: 'available', disabled: false },
    ] : []);
    const catalog = new GitHubProviderCatalog({ listProjectsPage, listIssuesPage: vi.fn() }, 1);

    const projects = await catalog.listProjects();

    expect(projects.map(project => project.projectKey)).toEqual(['acme/available']);
    expect(listProjectsPage.mock.calls).toEqual([[1, 1], [2, 1], [3, 1]]);
  });

  it('enumerates membership projects and issues for an enterprise GitLab host', async () => {
    const listProjectsPage = vi.fn(async (page: number) => page === 1 ? [
      { id: 21, pathWithNamespace: 'platform/api', name: 'api', defaultBranch: 'main', webUrl: 'https://gitlab.corp/platform/api' },
    ] : []);
    const listIssuesPage = vi.fn(async (_projectId: string, page: number) => page === 1 ? [
      { iid: 4, title: 'first', description: null, labels: ['stage::rework', 'mode::afk'], state: 'opened' as const, webUrl: 'https://gitlab.corp/platform/api/-/issues/4' },
    ] : []);
    const catalog = new GitLabProviderCatalog('gitlab.corp', { listProjectsPage, listIssuesPage }, 100);

    const projects = await catalog.listProjects();
    const issues = await catalog.listIssues(projects[0]);

    expect(projects).toEqual([expect.objectContaining({
      platform: 'gitlab',
      projectKey: 'gitlab.corp/platform/api',
      providerHost: 'gitlab.corp',
      providerProjectId: '21',
    })]);
    expect(issues).toEqual([expect.objectContaining({ issueNumber: 4, state: 'opened' })]);
    expect(listProjectsPage).toHaveBeenCalledWith(1, 100);
    expect(listIssuesPage).toHaveBeenCalledWith('21', 1, 100);
  });

  it('preserves completed GitHub project and issue pages when a later page fails', async () => {
    const client = {
      listProjectsPage: vi.fn(async (page: number) => {
        if (page === 2) throw new Error('HTTP 503 projects');
        return [{ id: 1, fullName: 'acme/api', name: 'api' }];
      }),
      listIssuesPage: vi.fn(async (_key: string, page: number) => {
        if (page === 2) throw new Error('HTTP 503 issues');
        return [{ number: 4, title: 'first', body: null, labels: [], state: 'open' as const }];
      }),
    };
    const catalog = new GitHubProviderCatalog(client, 1);
    const projects = await catalog.listProjects();
    const issues = await catalog.listIssues(projects.items[0]);

    expect(projects.items.map(project => project.projectKey)).toEqual(['acme/api']);
    expect(projects.error).toMatchObject({ message: 'HTTP 503 projects' });
    expect(issues.items.map(issue => issue.issueNumber)).toEqual([4]);
    expect(issues.error).toMatchObject({ message: 'HTTP 503 issues' });
  });

  it('passes updatedAt from GitHub issues through to the domain layer', async () => {
    const listIssuesPage = vi.fn(async () => [
      { number: 5, title: 'Has updated_at', body: null, labels: [], state: 'open' as const, webUrl: 'https://github.com/acme/api/issues/5', updatedAt: '2026-09-01T00:00:00Z' },
    ]);
    const catalog = new GitHubProviderCatalog({ listProjectsPage: vi.fn(), listIssuesPage }, 50);
    const issues = await catalog.listIssues({ platform: 'github', projectKey: 'acme/api', name: 'api' });
    expect(issues[0]).toMatchObject({ issueNumber: 5, updatedAt: '2026-09-01T00:00:00Z' });
  });

  it('passes updatedAt from GitLab issues through to the domain layer', async () => {
    const listIssuesPage = vi.fn(async () => [
      { iid: 6, title: 'GitLab updated', description: null, labels: [], state: 'opened' as const, webUrl: 'https://gitlab.corp/api/-/issues/6', updatedAt: '2026-10-01T00:00:00Z' },
    ]);
    const catalog = new GitLabProviderCatalog('gitlab.corp', { listProjectsPage: vi.fn(), listIssuesPage }, 50);
    const issues = await catalog.listIssues({ platform: 'gitlab', projectKey: 'gitlab.corp/api', providerHost: 'gitlab.corp', name: 'api' });
    expect(issues[0]).toMatchObject({ issueNumber: 6, updatedAt: '2026-10-01T00:00:00Z' });
  });
});

describe('geelib provider catalog', () => {
  const catalogClient = {
    listCatalogProjects: vi.fn(async () => [
      { id: 6856, name: '示例项目', updatedAt: '2026-11-14 23:24:48' },
    ]),
    listCatalogIssues: vi.fn(async () => [
      { issueNumber: 1083121, title: '工作项', description: '正文', labels: ['BugTrace'], state: 'opened' as const, updatedAt: '2026-11-15 10:00:00', webUrl: 'https://geelib.example/geelib/project/matter/detail?subId=6856&id=1083121' },
    ]),
    accountIdentity: vi.fn(async () => ({ accountId: '73' })),
  };

  it('names projects by their numeric id under the instance host', async () => {
    const catalog = new GeelibProviderCatalog(catalogClient, 'geelib.qihoo.net');

    expect(catalog.platform).toBe('geelib');
    expect(catalog.scopeKey).toBe('geelib.qihoo.net');

    const projects = await catalog.listProjects();
    expect(projects).toEqual([
      { platform: 'geelib', projectKey: '6856', providerProjectId: '6856', name: '示例项目' },
    ]);
  });

  it('maps catalog issues into the inventory shape', async () => {
    const catalog = new GeelibProviderCatalog(catalogClient, 'geelib.qihoo.net');

    const issues = await catalog.listIssues({ platform: 'geelib', projectKey: '6856', providerProjectId: '6856', name: '示例项目' });

    expect(issues).toEqual([{
      issueNumber: 1083121,
      title: '工作项',
      description: '正文',
      labels: ['BugTrace'],
      state: 'opened',
      updatedAt: '2026-11-15 10:00:00',
      webUrl: 'https://geelib.example/geelib/project/matter/detail?subId=6856&id=1083121',
    }]);
    expect(catalogClient.listCatalogIssues).toHaveBeenCalledWith(6856);
  });

  it('verifies the account behind the credentials', async () => {
    const catalog = new GeelibProviderCatalog(catalogClient, 'geelib.qihoo.net');

    expect(await catalog.getAccountIdentity?.()).toEqual({
      platform: 'geelib',
      host: 'geelib.qihoo.net',
      accountId: '73',
    });
  });
});
