import type { MetadataField, ToolViewSchema } from './toolView.js';

const visibility = { public: 'Public', private: 'Private', internal: 'Internal' };
const forks = { field: 'forks_count', type: 'number', icon: 'git-fork', label: 'Forks' } as const;
const branch = { field: 'default_branch', type: 'text', icon: 'git-branch', label: '分支' } as const;
const updated = { field: 'updated_at', type: 'relativeTime', prefix: '更新于 ' } as const;
const archived = { field: 'archived', labels: { true: '已归档' } };

export const githubRepositories: ToolViewSchema = {
  match: 'search_repositories|list_repositories',
  view: 'list',
  root: 'items',
  listLabel: '仓库',
  totalField: 'total_count',
  titleSeparator: '/',
  fields: { title: 'full_name', url: 'html_url', summary: 'description', tags: 'topics' },
  badges: [
    { field: ['visibility', 'private'], labels: { ...visibility, true: 'Private', false: 'Public' } },
    archived,
    { field: 'fork', labels: { true: 'Fork' } },
  ],
  metadata: [
    { field: 'language', type: 'language' },
    { field: ['license.name', 'license.spdx_id', 'license'], type: 'text', icon: 'scale', label: '开源协议' },
    forks,
    { field: 'stargazers_count', type: 'number', icon: 'star', label: 'Stars' },
    branch,
    // GitHub includes open pull requests in open_issues_count.
    { field: 'open_issues_count', type: 'number', icon: 'circle-dot', label: 'Issues',
      subtract: 'open_pull_requests_count', combinedLabel: '未关闭的 Issue 和 PR 合计' },
    { field: 'open_pull_requests_count', type: 'number', icon: 'git-pull-request', label: 'Pull Requests',
      missingLink: { path: '/pulls', text: 'PR', title: '查看 Pull Requests' } },
    updated,
  ],
  paramLabels: { perPage: '每页数量', sort: '排序字段' },
  summaryTemplate: '找到 {{count}} 个仓库',
};

export const gitlabProjects: ToolViewSchema = {
  match: 'list_projects|search_projects',
  view: 'list',
  root: 'projects',
  listLabel: '项目',
  titleSeparator: ' / ',
  fields: { title: 'name_with_namespace', subtitle: 'path_with_namespace', url: 'web_url', summary: 'description', tags: 'topics' },
  badges: [{ field: 'visibility', labels: visibility }, archived],
  metadata: [
    forks,
    { field: 'star_count', type: 'number', icon: 'star', label: 'Stars' },
    branch,
    { field: 'open_issues_count', type: 'number', icon: 'circle-dot', label: 'Issues' },
    { ...updated, field: 'last_activity_at' },
  ],
  summaryTemplate: '找到 {{count}} 个项目',
};

// Historical traces can outlive their connector configuration.
export const defaultListViews = [githubRepositories, gitlabProjects];

// The repository browser receives normalized projects, unlike raw tool results.
export const projectMetadata: readonly MetadataField[] = [
  { field: 'language', type: 'language' },
  { field: 'license', type: 'text', icon: 'scale', label: '开源协议' },
  { field: 'forks', type: 'number', icon: 'git-fork', label: 'Forks' },
  { field: 'stars', type: 'number', icon: 'star', label: 'Stars' },
  { field: 'branchLabel', type: 'text', icon: 'git-branch', label: '分支' },
  { field: 'issueCount', type: 'number', icon: 'circle-dot', label: 'Issues' },
  { field: 'pullCount', type: 'number', icon: 'git-pull-request', label: 'Pull Requests' },
  { field: 'mergeCount', type: 'number', icon: 'git-pull-request', label: 'Merge Requests' },
  { ...updated, field: 'updatedAt' },
];
