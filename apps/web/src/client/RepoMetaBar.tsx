import { CircleDot, GitBranch, GitFork, GitPullRequest, Scale, Star } from 'lucide-react';
import { resolveMetadata, type MetadataItem } from '../toolView.js';
import { projectMetadata } from '../toolViewPresets.js';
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

const icons = {
  'circle-dot': CircleDot, 'git-branch': GitBranch, 'git-fork': GitFork,
  'git-pull-request': GitPullRequest, scale: Scale, star: Star,
} satisfies Record<NonNullable<MetadataItem['icon']>, typeof Star>;

export function MetadataBar({ items }: { items: readonly MetadataItem[] }) {
  if (!items.length) return null;
  return <div className="afk-repo-meta">
    {items.map(({ type, icon, label, value, href, prefix }, index) => {
      const Icon = icon && Object.hasOwn(icons, icon) ? icons[icon] : undefined;
      const time = type === 'relativeTime' ? formatRelativeTime(String(value)) : undefined;
      if (type === 'relativeTime' && !time) return null;
      const content = <>
        {Icon && <Icon size={13} aria-hidden="true" />}
        {type === 'language' && <i className="afk-repo-lang-dot" style={{ backgroundColor: languageColor(String(value)) }} aria-hidden="true" />}
        {time ? (time === '刚刚更新' ? time : (prefix ?? '') + time) : value}
      </>;
      if (href) return <a key={index} className="afk-repo-meta-item" href={href} target="_blank" rel="noopener noreferrer" title={label}>{content}</a>;
      return <span key={index} className={time ? 'afk-repo-meta-item afk-repo-updated' : 'afk-repo-meta-item'}
        title={label} aria-label={label ? `${label} ${value}` : undefined} data-empty={value === 0 || undefined}>{content}</span>;
    })}
  </div>;
}

export function RepoMetaBar({ project, issueCount, pullCount, branchLabel }: {
  project: Project;
  issueCount: number;
  pullCount: number;
  branchLabel?: string;
}) {
  const gitlab = repoIconKind(project.platform) === 'gitlab';
  return <MetadataBar items={resolveMetadata({
    ...project, branchLabel, issueCount, pullCount: gitlab ? undefined : pullCount, mergeCount: gitlab ? pullCount : undefined,
  }, projectMetadata)} />;
}
