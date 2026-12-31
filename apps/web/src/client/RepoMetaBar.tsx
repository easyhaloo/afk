import { CircleDot, GitBranch, GitFork, GitPullRequest, Scale, Star } from 'lucide-react';
import type { Project } from '../model.js';

export function repoIconKind(platform: string): 'github' | 'gitlab' | 'other' {
  const normalized = platform.toLowerCase();
  return normalized.includes('gitlab') ? 'gitlab' : normalized.includes('github') ? 'github' : 'other';
}

const LANGUAGE_COLORS: Record<string, string> = {
  typescript: '#3178c6',
  javascript: '#f1e05a',
  python: '#3572a5',
  rust: '#dea584',
  go: '#00add8',
  java: '#b07219',
  kotlin: '#a97bff',
  swift: '#f05138',
  vue: '#41b883',
  html: '#e34c26',
  css: '#563d7c',
  shell: '#89e051',
  c: '#555555',
  'c++': '#f34b7d',
  'c#': '#178600',
  ruby: '#701516',
  php: '#4f5d95',
  yaml: '#cb171e',
};

export function languageColor(language: string): string {
  return LANGUAGE_COLORS[language.trim().toLowerCase()] ?? 'var(--muted)';
}

export function visibilityLabel(visibility: NonNullable<Project['visibility']>): string {
  return visibility === 'public' ? 'Public' : visibility === 'internal' ? 'Internal' : 'Private';
}

export function formatRelativeTime(value: string | undefined, nowMs = Date.now()): string | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return undefined;
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return '刚刚更新';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} 天前`;
  if (diffDay < 30) return `${Math.floor(diffDay / 7)} 周前`;
  const date = new Date(parsed);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function RepoMetaBar({ project, issueCount, pullCount, combinedCount, pullsUrl, branchLabel, updated }: {
  project: Pick<Project, 'language' | 'license' | 'stars' | 'forks'> & { platform?: string };
  issueCount?: number;
  pullCount?: number;
  combinedCount?: number;
  pullsUrl?: string;
  branchLabel?: string;
  updated?: string;
}) {
  const isGitLab = repoIconKind(project.platform ?? '') === 'gitlab';
  const pullTitle = isGitLab ? 'Merge Requests' : 'Pull Requests';
  return <div className="afk-repo-meta">
    {project.language && <span className="afk-repo-meta-item">
      <i className="afk-repo-lang-dot" style={{ backgroundColor: languageColor(project.language) }} aria-hidden="true" />
      {project.language}
    </span>}
    {project.license && <span className="afk-repo-meta-item" title="开源协议">
      <Scale size={13} aria-hidden="true" />
      {project.license}
    </span>}
    {typeof project.forks === 'number' && <span className="afk-repo-meta-item" title="Forks" aria-label={`Forks ${project.forks}`}>
      <GitFork size={13} aria-hidden="true" />
      {project.forks}
    </span>}
    {typeof project.stars === 'number' && <span className="afk-repo-meta-item" title="Stars" aria-label={`Stars ${project.stars}`}>
      <Star size={13} aria-hidden="true" />
      {project.stars}
    </span>}
    {branchLabel && <span className="afk-repo-meta-item" title="分支">
      <GitBranch size={13} aria-hidden="true" />
      {branchLabel}
    </span>}
    {issueCount !== undefined && <span className="afk-repo-meta-item" data-empty={issueCount === 0 || undefined} title="Issues" aria-label={`Issues ${issueCount}`}>
      <CircleDot size={13} aria-hidden="true" />
      {issueCount}
    </span>}
    {combinedCount !== undefined && <span className="afk-repo-meta-item" title="未关闭的 Issue 和 PR 合计">
      <CircleDot size={13} aria-hidden="true" />
      Issue + PR {combinedCount}
    </span>}
    {pullCount !== undefined && <span className="afk-repo-meta-item" data-empty={pullCount === 0 || undefined} title={pullTitle} aria-label={`${pullTitle} ${pullCount}`}>
      <GitPullRequest size={13} aria-hidden="true" />
      {pullCount}
    </span>}
    {pullCount === undefined && pullsUrl && <a className="afk-repo-meta-item" href={pullsUrl} target="_blank" rel="noopener noreferrer" title="查看 Pull Requests">
      <GitPullRequest size={13} aria-hidden="true" />PR
    </a>}
    {updated && <span className="afk-repo-meta-item afk-repo-updated">{updated === '刚刚更新' ? updated : `更新于 ${updated}`}</span>}
  </div>;
}
