export interface NormalizedToolIdentity {
  connectorId: string;
  connectorName: string;
  action: string;
  label: string;
}

const CONNECTOR_DISPLAY_NAMES: Record<string, string> = {
  gmail: 'Gmail',
  notion: 'Notion',
  calendar: 'Google Calendar',
  'google-calendar': 'Google Calendar',
  drive: 'Google Drive',
  'google-drive': 'Google Drive',
  github: 'GitHub',
  gitlab: 'GitLab',
  slack: 'Slack',
  linear: 'Linear',
  jira: 'Jira',
  confluence: 'Confluence',
  vercel: 'Vercel',
  cloudflare: 'Cloudflare',
};

const BUILTIN_LABELS: Record<string, string> = {
  bash: '执行命令',
  command: '执行命令',
  file_change: '修改文件',
  edit: '修改文件',
  multiedit: '修改文件',
  read: '读取文件',
  write: '写入文件',
  glob: '检索文件',
  grep: '检索文件',
  ls: '检索文件',
  websearch: '联网检索',
  webfetch: '联网检索',
  tool_result: '工具执行结果',
};

function resolveConnectorName(slug: string, fallback: string): string {
  const key = slug.trim().toLowerCase();
  return CONNECTOR_DISPLAY_NAMES[key] ?? (key ? key.charAt(0).toUpperCase() + key.slice(1) : fallback);
}

function formatConnectorActionLabel(connectorName: string, action: string): string {
  const trimmed = action.trim();
  const normalized = trimmed.toLowerCase();
  if (connectorName === '内置工具') {
    return BUILTIN_LABELS[normalized] ?? trimmed;
  }
  if (normalized === 'tools/list') return `读取 ${connectorName} 可用能力`;
  if (normalized.includes('list_messages') || normalized.includes('search_messages')) return `检索 ${connectorName} 邮件`;
  if (normalized.includes('get_message') || normalized.includes('read_message')) return `读取 ${connectorName} 邮件内容`;
  if (normalized.includes('send_message')) return `发送 ${connectorName} 邮件`;
  if (normalized === 'get_me' || normalized === 'whoami') return `读取 ${connectorName} 账号信息`;
  if (normalized.includes('pull_request')) return normalized.includes('get') || normalized.includes('read') ? `读取 ${connectorName} PR` : `查询 ${connectorName} PR`;
  if (normalized.includes('merge_request')) return normalized.includes('get') || normalized.includes('read') ? `读取 ${connectorName} MR` : `查询 ${connectorName} MR`;
  if (normalized.includes('workflow')) return `查询 ${connectorName} 工作流`;
  if (normalized.includes('pipeline')) return `查询 ${connectorName} 流水线`;
  if (normalized.includes('issue')) return normalized.includes('search') ? `检索 ${connectorName} Issue` : `查询 ${connectorName} Issue`;
  if (normalized.includes('repo')) return normalized.includes('search') ? `检索 ${connectorName} 仓库` : `查询 ${connectorName} 仓库`;
  if (normalized.includes('notion-search') || normalized.includes('search')) return `检索 ${connectorName} 内容`;
  if (normalized.includes('fetch') || normalized.includes('get_page')) return `读取 ${connectorName} 页面`;
  if (normalized.includes('calendar') || normalized.includes('event')) return `查询 ${connectorName} 日程`;
  if (normalized.includes('drive') || normalized.includes('file')) return `检索 ${connectorName} 文件`;
  if (normalized.includes('sandbox')) return normalized.includes('create') || normalized.includes('write') ? `操作 ${connectorName} 沙箱` : `查询 ${connectorName} 沙箱`;
  if (normalized.includes('deploy')) return normalized.includes('create') ? `创建 ${connectorName} 部署` : `查询 ${connectorName} 部署`;
  if (normalized.includes('project')) return normalized.includes('create') ? `创建 ${connectorName} 项目` : `查询 ${connectorName} 项目`;
  if (normalized.includes('build')) return `查询 ${connectorName} 构建`;
  if (normalized.includes('log')) return `读取 ${connectorName} 日志`;
  if (normalized.includes('domain')) return `查询 ${connectorName} 域名`;
  if (normalized.includes('team')) return `查询 ${connectorName} 团队`;
  if (normalized.includes('env')) return `读取 ${connectorName} 环境变量`;
  if (/^[a-z0-9_./:-]+$/i.test(trimmed)) return `调用 ${connectorName}`;
  return `${connectorName} · ${trimmed}`;
}

export function normalizeToolCall(input: {
  connectorId?: string;
  displayName?: string;
  action: string;
}): NormalizedToolIdentity {
  const rawAction = input.action.trim();
  const mcpMatch = rawAction.match(/^mcp__(.+?)__(.+)$/);
  if (mcpMatch) {
    const [, serverId, innerAction] = mcpMatch;
    const slug = serverId.replace(/^connector-/, '').replace(/-[0-9a-f]{6,}$/i, '');
    const connectorName = resolveConnectorName(slug, input.displayName || serverId);
    return {
      connectorId: serverId,
      connectorName,
      action: innerAction,
      label: formatConnectorActionLabel(connectorName, innerAction),
    };
  }
  const connectorName = input.displayName?.trim() || (input.connectorId === 'builtin' ? '内置工具' : input.connectorId || '工具');
  return {
    connectorId: input.connectorId || 'builtin',
    connectorName,
    action: rawAction,
    label: formatConnectorActionLabel(connectorName, rawAction),
  };
}
