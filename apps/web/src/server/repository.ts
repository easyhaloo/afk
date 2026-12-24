import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { listGlabTokens } from '@afk/runtime/infrastructure/gitlab/glab-config';
import type { Project, RepoCommit, RepoLanguage, RepoPull, RepositoryDetails, RepoTag } from '../model.js';

const execFileAsync = promisify(execFile);
const CACHE_TTL_MS = 60_000;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_README_BYTES = 48 * 1024;
const WEEKS = 52;

const EXTENSION_LANGUAGES: Record<string, string> = {
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript',
  '.mts': 'TypeScript',
  '.cts': 'TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.py': 'Python',
  '.rs': 'Rust',
  '.go': 'Go',
  '.java': 'Java',
  '.kt': 'Kotlin',
  '.swift': 'Swift',
  '.vue': 'Vue',
  '.html': 'HTML',
  '.css': 'CSS',
  '.scss': 'CSS',
  '.sh': 'Shell',
  '.bash': 'Shell',
  '.zsh': 'Shell',
  '.c': 'C',
  '.h': 'C',
  '.cc': 'C++',
  '.cpp': 'C++',
  '.hpp': 'C++',
  '.cs': 'C#',
  '.rb': 'Ruby',
  '.php': 'PHP',
  '.yml': 'YAML',
  '.yaml': 'YAML',
};

const cache = new Map<string, { expiresAt: number; data: RepositoryDetails }>();

export function normalizeRemotePath(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim().replace(/\.git$/i, '');
  if (!trimmed) return undefined;
  const sshMatch = trimmed.match(/^git@([^:]+):(.+)$/i);
  if (sshMatch) return `${sshMatch[1].toLowerCase()}/${sshMatch[2].replace(/^\/+/, '').toLowerCase()}`;
  try {
    const url = new URL(trimmed);
    return `${url.hostname.toLowerCase()}/${url.pathname.replace(/^\/+/, '').toLowerCase()}`;
  } catch {
    return undefined;
  }
}

export function bucketWeeklyCommits(timestampsSec: readonly number[], nowMs = Date.now(), weeks = WEEKS): number[] {
  const buckets = new Array<number>(weeks).fill(0);
  const weekMs = 7 * 24 * 60 * 60 * 1000;
  const startMs = nowMs - weeks * weekMs;
  for (const ts of timestampsSec) {
    if (!Number.isFinite(ts)) continue;
    const ms = ts * 1000;
    if (ms < startMs || ms > nowMs + weekMs) continue;
    const idx = Math.min(weeks - 1, Math.max(0, Math.floor((ms - startMs) / weekMs)));
    buckets[idx] += 1;
  }
  return buckets;
}

export function summarizeLanguageCounts(counts: Map<string, number>, limit = 6): RepoLanguage[] {
  const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
  if (!total) return [];
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const top = sorted.slice(0, limit);
  const rest = sorted.slice(limit).reduce((sum, [, n]) => sum + n, 0);
  const entries = rest > 0 ? [...top, ['Other', rest] as const] : top;
  return entries.map(([name, value]) => ({
    name,
    bytes: value,
    percent: Math.round((value / total) * 1000) / 10,
  }));
}

async function runGit(cwd: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', [...args], {
      cwd,
      timeout: 4_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

function projectRemoteKey(project: Project): string | undefined {
  const host = project.host || (project.platform.toLowerCase() === 'github' ? 'github.com' : project.platform.toLowerCase() === 'gitlab' ? 'gitlab.com' : undefined);
  const path = project.path;
  if (!host || !path) return undefined;
  return `${host.toLowerCase()}/${path.toLowerCase()}`;
}

async function readLocalRepository(project: Project): Promise<Partial<RepositoryDetails> | undefined> {
  const expectedKey = projectRemoteKey(project);
  if (!expectedKey) return undefined;
  const cwd = process.cwd();
  const top = await runGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!top) return undefined;
  const remoteUrl = await runGit(top, ['remote', 'get-url', 'origin']);
  if (!remoteUrl || normalizeRemotePath(remoteUrl) !== expectedKey) return undefined;

  const [commitRaw, tagName, branchRaw, logRaw, filesRaw, defaultBranchRaw] = await Promise.all([
    runGit(top, ['log', '-1', '--format=%H%x00%h%x00%s%x00%an%x00%aI']),
    runGit(top, ['describe', '--tags', '--abbrev=0']),
    runGit(top, ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes/origin']),
    runGit(top, ['log', '--since=364 days ago', '--format=%ct']),
    runGit(top, ['ls-files']),
    runGit(top, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']),
  ]);

  let latestCommit: RepoCommit | undefined;
  if (commitRaw) {
    const [fullSha, shortSha, message, author, date] = commitRaw.split('\0');
    if (shortSha && message) {
      latestCommit = {
        sha: shortSha,
        message,
        author: author || 'Unknown',
        date: date || '',
        ...(project.webUrl && fullSha ? { url: `${project.webUrl}/commit/${fullSha}` } : {}),
      };
    }
  }

  let latestTag: RepoTag | undefined;
  if (tagName) {
    const tagSha = await runGit(top, ['rev-parse', '--short', tagName]);
    latestTag = {
      name: tagName,
      ...(tagSha ? { sha: tagSha } : {}),
      ...(project.webUrl ? { url: `${project.webUrl}/releases/tag/${encodeURIComponent(tagName)}` } : {}),
    };
  }

  const branchNames = new Set<string>();
  if (branchRaw) {
    for (const line of branchRaw.split('\n')) {
      const cleaned = line.trim().replace(/^origin\//, '');
      if (cleaned && cleaned !== 'HEAD') branchNames.add(cleaned);
    }
  }

  const weeklyCommits = logRaw
    ? bucketWeeklyCommits(logRaw.split('\n').map(line => Number(line.trim())).filter(Number.isFinite))
    : undefined;

  const langCounts = new Map<string, number>();
  if (filesRaw) {
    for (const file of filesRaw.split('\n')) {
      const lang = EXTENSION_LANGUAGES[extname(file).toLowerCase()];
      if (lang) langCounts.set(lang, (langCounts.get(lang) ?? 0) + 1);
    }
  }
  const languages = summarizeLanguageCounts(langCounts);

  let readme: string | undefined;
  for (const name of ['README.md', 'readme.md', 'README.MD', 'README']) {
    try {
      const content = await readFile(join(top, name), 'utf8');
      if (content.trim()) {
        readme = content.length > MAX_README_BYTES ? `${content.slice(0, MAX_README_BYTES)}\n\n…（内容过长，已截断）` : content;
        break;
      }
    } catch { /* try next candidate */ }
  }

  return {
    source: 'local',
    ...(defaultBranchRaw ? { defaultBranch: defaultBranchRaw.replace(/^origin\//, '') } : {}),
    ...(branchNames.size > 0 ? { branchCount: branchNames.size } : {}),
    ...(latestCommit ? { latestCommit, updatedAt: latestCommit.date } : {}),
    ...(latestTag ? { latestTag } : {}),
    ...(languages.length > 0 ? { languages } : {}),
    ...(weeklyCommits ? { weeklyCommits } : {}),
    ...(readme ? { readme } : {}),
  };
}

async function fetchJson(url: string, headers: Record<string, string>): Promise<{ data: unknown; headers: Headers } | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers, redirect: 'manual', signal: controller.signal });
    if (!response.ok) return undefined;
    return { data: await response.json(), headers: response.headers };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function parseLastPageFromLink(linkHeader: string | null): number | undefined {
  if (!linkHeader) return undefined;
  const match = linkHeader.match(/[?&]page=(\d+)[^>]*>;\s*rel="last"/i);
  return match ? Number(match[1]) : undefined;
}

async function readGitHubRemote(project: Project, needFull: boolean): Promise<Partial<RepositoryDetails> | undefined> {
  if (!project.path || !project.path.includes('/')) return undefined;
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'afk-web-console',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const base = `https://api.github.com/repos/${project.path}`;
  const [repoRes, pullsRes, branchesRes, langsRes, commitsRes, tagsRes, statsRes, readmeRes] = await Promise.all([
    fetchJson(base, headers),
    fetchJson(`${base}/pulls?state=all&sort=updated&direction=desc&per_page=5`, headers),
    needFull ? fetchJson(`${base}/branches?per_page=1`, headers) : Promise.resolve(undefined),
    needFull ? fetchJson(`${base}/languages`, headers) : Promise.resolve(undefined),
    needFull ? fetchJson(`${base}/commits?per_page=1`, headers) : Promise.resolve(undefined),
    needFull ? fetchJson(`${base}/tags?per_page=1`, headers) : Promise.resolve(undefined),
    needFull ? fetchJson(`${base}/stats/commit_activity`, headers) : Promise.resolve(undefined),
    needFull ? fetchJson(`${base}/readme`, headers) : Promise.resolve(undefined),
  ]);
  if (!repoRes && !pullsRes && !commitsRes) return undefined;
  const out: Partial<RepositoryDetails> = { source: 'github' };

  if (repoRes && repoRes.data && typeof repoRes.data === 'object') {
    const r = repoRes.data as Record<string, unknown>;
    if (typeof r.description === 'string' && r.description) out.description = r.description;
    if (typeof r.default_branch === 'string' && r.default_branch) out.defaultBranch = r.default_branch;
    if (typeof r.private === 'boolean') out.visibility = r.private ? 'private' : 'public';
    if (typeof r.stargazers_count === 'number') out.stars = r.stargazers_count;
    if (typeof r.forks_count === 'number') out.forks = r.forks_count;
    if (typeof r.pushed_at === 'string') out.updatedAt = r.pushed_at;
    const lic = r.license as { spdx_id?: string; name?: string } | null | undefined;
    if (lic?.spdx_id && lic.spdx_id !== 'NOASSERTION') out.license = lic.spdx_id;
    else if (lic?.name) out.license = lic.name;
  }

  if (pullsRes && Array.isArray(pullsRes.data)) {
    out.recentPulls = pullsRes.data.slice(0, 5).map((item: Record<string, unknown>) => {
      const merged = Boolean(item.merged_at);
      const user = item.user as { login?: string } | null | undefined;
      return {
        number: Number(item.number),
        title: String(item.title ?? ''),
        state: merged ? 'merged' : item.state === 'closed' ? 'closed' : 'open',
        ...(user?.login ? { author: user.login } : {}),
        ...(typeof item.html_url === 'string' ? { url: item.html_url } : {}),
        ...(typeof item.updated_at === 'string' ? { updatedAt: item.updated_at } : {}),
      } satisfies RepoPull;
    });
  }

  if (branchesRes) {
    const last = parseLastPageFromLink(branchesRes.headers.get('link'));
    if (last) out.branchCount = last;
    else if (Array.isArray(branchesRes.data)) out.branchCount = branchesRes.data.length;
  }

  if (langsRes && langsRes.data && typeof langsRes.data === 'object' && !Array.isArray(langsRes.data)) {
    const counts = new Map<string, number>();
    for (const [k, v] of Object.entries(langsRes.data as Record<string, unknown>)) {
      if (typeof v === 'number' && v > 0) counts.set(k, v);
    }
    const summarized = summarizeLanguageCounts(counts);
    if (summarized.length > 0) out.languages = summarized;
  }

  if (commitsRes && Array.isArray(commitsRes.data) && commitsRes.data[0]) {
    const c = commitsRes.data[0] as { sha?: string; html_url?: string; commit?: { message?: string; author?: { name?: string; date?: string } } };
    if (c.sha && c.commit?.message) {
      out.latestCommit = {
        sha: c.sha.slice(0, 7),
        message: c.commit.message.split('\n')[0] ?? '',
        author: c.commit.author?.name ?? 'Unknown',
        date: c.commit.author?.date ?? '',
        ...(c.html_url ? { url: c.html_url } : {}),
      };
    }
  }

  if (tagsRes && Array.isArray(tagsRes.data) && tagsRes.data[0]) {
    const t = tagsRes.data[0] as { name?: string; commit?: { sha?: string } };
    if (t.name) {
      out.latestTag = {
        name: t.name,
        ...(t.commit?.sha ? { sha: t.commit.sha.slice(0, 7) } : {}),
        ...(project.webUrl ? { url: `${project.webUrl}/releases/tag/${encodeURIComponent(t.name)}` } : {}),
      };
    }
  }

  if (statsRes && Array.isArray(statsRes.data)) {
    const weeks = statsRes.data
      .map(entry => (entry && typeof entry === 'object' && typeof (entry as { total?: unknown }).total === 'number') ? (entry as { total: number }).total : 0);
    if (weeks.length > 0) out.weeklyCommits = weeks.slice(-WEEKS);
  }

  if (readmeRes && readmeRes.data && typeof readmeRes.data === 'object') {
    const rm = readmeRes.data as { content?: string; encoding?: string };
    if (rm.encoding === 'base64' && typeof rm.content === 'string') {
      const decoded = Buffer.from(rm.content, 'base64').toString('utf8');
      if (decoded.trim()) {
        out.readme = decoded.length > MAX_README_BYTES ? `${decoded.slice(0, MAX_README_BYTES)}\n\n…（内容过长，已截断）` : decoded;
      }
    }
  }

  return out;
}

function resolveGitLabAuth(targetHost: string): { baseUrl: string; token: string } | undefined {
  const normalizedTarget = targetHost.trim().toLowerCase();
  const envToken = process.env.GITLAB_TOKEN;
  if (envToken) {
    try {
      const envUrl = new URL(process.env.GITLAB_URL ?? 'https://gitlab.com');
      if (envUrl.host.toLowerCase() === normalizedTarget) {
        return { baseUrl: envUrl.origin, token: envToken };
      }
    } catch { /* ignore malformed GITLAB_URL */ }
  }
  try {
    const match = listGlabTokens().find(entry => entry.host.toLowerCase() === normalizedTarget || entry.apiHost.toLowerCase() === normalizedTarget);
    if (match) {
      const proto = match.apiProtocol === 'http' ? 'http' : 'https';
      return { baseUrl: `${proto}://${match.apiHost}`, token: match.token };
    }
  } catch { /* ignore unreadable glab config */ }
  return undefined;
}

async function fetchText(url: string, headers: Record<string, string>): Promise<string | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers, redirect: 'manual', signal: controller.signal });
    if (!response.ok) return undefined;
    return await response.text();
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBinary(url: string, headers: Record<string, string>): Promise<{ contentType: string; content: Buffer } | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers, redirect: 'manual', signal: controller.signal });
    if (!response.ok) return undefined;
    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength > MAX_ASSET_BYTES) return undefined;
    return {
      contentType: response.headers.get('content-type') || 'application/octet-stream',
      content: Buffer.from(arrayBuffer),
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function readGitLabRemote(project: Project, needFull: boolean): Promise<Partial<RepositoryDetails> | undefined> {
  if (!project.path || !project.path.includes('/')) return undefined;
  const host = (project.host || project.providerHost || 'gitlab.com').trim();
  const auth = resolveGitLabAuth(host);
  if (!auth) return undefined;

  const headers: Record<string, string> = { 'PRIVATE-TOKEN': auth.token };
  const encodedProject = encodeURIComponent(project.path);
  const base = `${auth.baseUrl}/api/v4/projects/${encodedProject}`;
  const sinceIso = new Date(Date.now() - 364 * 24 * 60 * 60 * 1000).toISOString();

  const [repoRes, mrsRes, branchesRes, langsRes, commitsRes, tagsRes, historyRes] = await Promise.all([
    fetchJson(base, headers),
    fetchJson(`${base}/merge_requests?state=all&order_by=updated_at&sort=desc&per_page=5`, headers),
    needFull ? fetchJson(`${base}/repository/branches?per_page=1`, headers) : Promise.resolve(undefined),
    needFull ? fetchJson(`${base}/languages`, headers) : Promise.resolve(undefined),
    needFull ? fetchJson(`${base}/repository/commits?per_page=1`, headers) : Promise.resolve(undefined),
    needFull ? fetchJson(`${base}/repository/tags?per_page=1`, headers) : Promise.resolve(undefined),
    needFull ? fetchJson(`${base}/repository/commits?since=${encodeURIComponent(sinceIso)}&per_page=100`, headers) : Promise.resolve(undefined),
  ]);

  if (!repoRes && !mrsRes && !commitsRes) return undefined;
  const out: Partial<RepositoryDetails> = { source: 'gitlab' };

  if (repoRes && repoRes.data && typeof repoRes.data === 'object') {
    const r = repoRes.data as Record<string, unknown>;
    if (typeof r.description === 'string' && r.description) out.description = r.description;
    if (typeof r.default_branch === 'string' && r.default_branch) out.defaultBranch = r.default_branch;
    if (r.visibility === 'public' || r.visibility === 'private' || r.visibility === 'internal') out.visibility = r.visibility;
    if (typeof r.star_count === 'number') out.stars = r.star_count;
    if (typeof r.forks_count === 'number') out.forks = r.forks_count;
    if (typeof r.last_activity_at === 'string') out.updatedAt = r.last_activity_at;
  }

  if (mrsRes && Array.isArray(mrsRes.data)) {
    out.recentPulls = mrsRes.data.slice(0, 5).map((item: Record<string, unknown>) => {
      const author = item.author as { username?: string; name?: string } | null | undefined;
      return {
        number: Number(item.iid ?? item.id),
        title: String(item.title ?? ''),
        state: item.state === 'merged' ? 'merged' : item.state === 'closed' ? 'closed' : 'open',
        ...(author?.username || author?.name ? { author: author.username ?? author.name } : {}),
        ...(typeof item.web_url === 'string' ? { url: item.web_url } : {}),
        ...(typeof item.updated_at === 'string' ? { updatedAt: item.updated_at } : {}),
      } satisfies RepoPull;
    });
  }

  if (branchesRes) {
    const total = Number(branchesRes.headers.get('x-total'));
    if (Number.isFinite(total) && total > 0) out.branchCount = total;
    else if (Array.isArray(branchesRes.data)) out.branchCount = branchesRes.data.length;
  }

  if (langsRes && langsRes.data && typeof langsRes.data === 'object' && !Array.isArray(langsRes.data)) {
    const entries = Object.entries(langsRes.data as Record<string, unknown>)
      .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] > 0)
      .sort((a, b) => b[1] - a[1]);
    if (entries.length > 0) {
      out.languages = entries.slice(0, 6).map(([name, percent]) => ({
        name,
        percent: Math.round(percent * 10) / 10,
      }));
    }
  }

  if (commitsRes && Array.isArray(commitsRes.data) && commitsRes.data[0]) {
    const c = commitsRes.data[0] as { id?: string; short_id?: string; title?: string; author_name?: string; authored_date?: string; web_url?: string };
    if ((c.short_id || c.id) && c.title) {
      out.latestCommit = {
        sha: c.short_id ?? c.id!.slice(0, 7),
        message: c.title,
        author: c.author_name ?? 'Unknown',
        date: c.authored_date ?? '',
        ...(c.web_url ? { url: c.web_url } : {}),
      };
    }
  }

  if (tagsRes && Array.isArray(tagsRes.data) && tagsRes.data[0]) {
    const t = tagsRes.data[0] as { name?: string; target?: string; commit?: { short_id?: string; id?: string } };
    if (t.name) {
      out.latestTag = {
        name: t.name,
        ...(t.commit?.short_id || t.commit?.id ? { sha: t.commit.short_id ?? t.commit.id!.slice(0, 7) } : {}),
        ...(project.webUrl ? { url: `${project.webUrl}/-/tags/${encodeURIComponent(t.name)}` } : {}),
      };
    }
  }

  if (historyRes && Array.isArray(historyRes.data)) {
    const timestamps = historyRes.data
      .map(entry => (entry && typeof entry === 'object' && typeof (entry as { authored_date?: unknown }).authored_date === 'string')
        ? Date.parse((entry as { authored_date: string }).authored_date) / 1000
        : Number.NaN)
      .filter(Number.isFinite);
    if (timestamps.length > 0) out.weeklyCommits = bucketWeeklyCommits(timestamps);
  }

  if (needFull) {
    const ref = out.defaultBranch ?? project.defaultBranch ?? 'main';
    for (const fileName of ['README.md', 'readme.md', 'README.MD', 'README']) {
      const content = await fetchText(`${base}/repository/files/${encodeURIComponent(fileName)}/raw?ref=${encodeURIComponent(ref)}`, headers);
      if (content && content.trim()) {
        out.readme = content.length > MAX_README_BYTES ? `${content.slice(0, MAX_README_BYTES)}\n\n…（内容过长，已截断）` : content;
        break;
      }
    }
  }

  return out;
}

export async function readRepositoryDetails(project: Project): Promise<RepositoryDetails> {
  const now = Date.now();
  const cached = cache.get(project.id);
  if (cached && cached.expiresAt > now) return cached.data;

  const local = await readLocalRepository(project);
  const platform = project.platform.toLowerCase();
  const remote = platform === 'github'
    ? await readGitHubRemote(project, !local)
    : platform === 'gitlab'
      ? await readGitLabRemote(project, !local)
      : undefined;

  const source: RepositoryDetails['source'] = local && remote
    ? 'hybrid'
    : local
      ? 'local'
      : remote?.source ?? 'unavailable';

  const result: RepositoryDetails = {
    id: project.id,
    source,
    defaultBranch: remote?.defaultBranch ?? local?.defaultBranch ?? project.defaultBranch,
    branchCount: local?.branchCount ?? remote?.branchCount ?? project.branchCount,
    description: remote?.description ?? project.description,
    visibility: remote?.visibility ?? project.visibility,
    license: remote?.license ?? project.license,
    stars: remote?.stars ?? project.stars,
    forks: remote?.forks ?? project.forks,
    updatedAt: local?.updatedAt ?? remote?.updatedAt ?? project.updatedAt,
    latestCommit: local?.latestCommit ?? remote?.latestCommit,
    latestTag: local?.latestTag ?? remote?.latestTag,
    languages: local?.languages ?? remote?.languages,
    weeklyCommits: local?.weeklyCommits ?? remote?.weeklyCommits,
    recentPulls: remote?.recentPulls,
    readme: local?.readme ?? remote?.readme,
  };

  cache.set(project.id, { expiresAt: now + CACHE_TTL_MS, data: result });
  return result;
}

const IMAGE_MIME: Record<string, string> = {
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};
const MAX_ASSET_BYTES = 5 * 1024 * 1024;

export async function readRepositoryAsset(project: Project, relativePath: string): Promise<{ contentType: string; content: Buffer } | undefined> {
  const cleaned = relativePath.trim().replace(/^\.\//, '').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0') || cleaned.split('/').some(seg => seg === '..')) return undefined;
  const contentType = IMAGE_MIME[extname(cleaned).toLowerCase()];
  if (!contentType) return undefined;

  const expectedKey = projectRemoteKey(project);
  if (expectedKey) {
    const top = await runGit(process.cwd(), ['rev-parse', '--show-toplevel']);
    if (top) {
      const remoteUrl = await runGit(top, ['remote', 'get-url', 'origin']);
      if (remoteUrl && normalizeRemotePath(remoteUrl) === expectedKey) {
        const resolvedRoot = resolve(top);
        const resolvedFile = resolve(resolvedRoot, cleaned);
        if (resolvedFile === resolvedRoot || resolvedFile.startsWith(resolvedRoot + sep)) {
          try {
            const content = await readFile(resolvedFile);
            if (content.byteLength <= MAX_ASSET_BYTES) return { contentType, content };
          } catch { /* fall through to remote */ }
        }
      }
    }
  }

  if (project.platform.toLowerCase() === 'gitlab' && project.path) {
    const host = (project.host || project.providerHost || 'gitlab.com').trim();
    const auth = resolveGitLabAuth(host);
    if (auth) {
      const ref = project.defaultBranch ?? 'main';
      const asset = await fetchBinary(
        `${auth.baseUrl}/api/v4/projects/${encodeURIComponent(project.path)}/repository/files/${encodeURIComponent(cleaned)}/raw?ref=${encodeURIComponent(ref)}`,
        { 'PRIVATE-TOKEN': auth.token },
      );
      if (asset) return { contentType, content: asset.content };
    }
  }
  return undefined;
}
