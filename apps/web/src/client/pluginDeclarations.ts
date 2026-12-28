import { googleApps, oauthProviders } from '../builtinOAuthSpecs.js';
import type { BackendPluginCatalogEntry } from './api.js';
import type { SchemaFieldDescriptor, SchemaFormDescriptor } from './cards/SchemaForm.js';

export type Slot = 'personal' | 'task' | 'step' | 'repository';
export const SLOT_LABELS: Record<Slot, string> = { personal: '个人通知', task: '任务', step: '工作流步骤', repository: '仓库' };
export const PLUGIN_KIND_LABELS = { provider: 'Provider 插件', capability: '能力插件' } as const;

export function pluginKindLabel(kind: PluginDeclaration['kind']) {
  return PLUGIN_KIND_LABELS[kind];
}

export function pluginScopeLabels(plugin: Pick<PluginDeclaration, 'slots'>) {
  return plugin.slots.map(slot => SLOT_LABELS[slot]);
}
export type FieldValue = string | number | boolean;
export type FieldValues = Record<string, FieldValue>;
export type Field = { key: string; label: string; required?: boolean } & (
  | { type: 'text' }
  | { type: 'number'; initial: number; min: number; max: number }
  | { type: 'boolean'; initial: boolean }
  | { type: 'enum' | 'credentialRef'; options: readonly string[] }
);
export interface PluginDeclaration {
  id: string;
  kind: 'provider' | 'capability';
  title: string;
  description?: string;
  category: string;
  uiVersion: number;
  view: 'collection' | 'settings';
  unit: string;
  slots: readonly Slot[];
  fields: readonly Field[];
  testLabel?: string;
  formSchema?: SchemaFormDescriptor;
  builtin?: boolean;
  enabled?: boolean;
  configuration?: BackendPluginCatalogEntry['configuration'];
  diagnostics?: BackendPluginCatalogEntry['diagnostics'];
}

export const PLUGIN_CATEGORY_ORDER = ['执行环境', '验证', '通知', '智能学习', '策略', '产物', '触发器', '其他'] as const;

const PLUGIN_DISPLAY_META: Readonly<Record<string, { title: string; description: string; category?: string }>> = {
  'host.ssh': { title: 'SSH 主机', description: '通过 SSH 远程连接构建机或开发机执行任务', category: '执行环境' },
  'host.jumpserver': { title: 'JumpServer 堡垒机', description: '通过 JumpServer 会话代理访问受控主机', category: '执行环境' },
  'host.aws-ssm': { title: 'AWS SSM', description: '通过 AWS Systems Manager 免密连接实例', category: '执行环境' },
  'host.kubernetes-exec': { title: 'Kubernetes Exec', description: '在指定集群 Pod 内直接执行任务命令', category: '执行环境' },
  'sandbox.local': { title: '本地沙箱', description: '在本地隔离环境执行命令与脚本', category: '执行环境' },
  'sandbox.docker': { title: 'Docker 沙箱', description: '在 Docker 容器内安全运行构建与测试', category: '执行环境' },
  'sandbox.podman': { title: 'Podman 沙箱', description: '使用 Podman 无守护进程容器运行任务', category: '执行环境' },
  'verification.test-runner': { title: '测试执行器', description: '运行单元测试与集成测试并记录结果证据', category: '验证' },
  'verification.static-scan': { title: '静态扫描', description: '执行 Lint、类型检查或安全静态扫描', category: '验证' },
  'verification.browser-check': { title: '浏览器检查', description: '使用 Playwright 验证页面渲染与交互流程', category: '验证' },
  'notification.desktop': { title: '桌面通知', description: '在本机系统发送任务状态变更提醒', category: '通知' },
  'notification.feishu': { title: '飞书通知', description: '向指定飞书群聊推送任务摘要或通知', category: '通知' },
  'learning.distiller': { title: '经验蒸馏', description: '从历史执行记录中提炼可复用的工作经验', category: '智能学习' },
  'policy.secret-scan': { title: '敏感信息扫描', description: '检测密钥与凭证泄露，必要时阻止后续流程', category: '策略' },
  'artifact.team-report': { title: '团队报告', description: '生成包含验证证据的标准化团队报告模板', category: '产物' },
  'trigger.issue-event': { title: 'Issue 事件', description: '监听 Issue 新建或更新事件并触发自动化', category: '触发器' },
};

const name = (label: string): Field => ({ key: 'name', label, type: 'text', required: true });

// These bundled UI declarations contain only data and never execute plugin code.
export const PLUGINS: readonly PluginDeclaration[] = [
  {
    id: 'tracker.github', kind: 'provider', title: 'GitHub', category: '代码托管',
    uiVersion: 1, view: 'collection', unit: '连接器', slots: ['repository', 'task'],
    fields: [name('连接器名称'),
      { key: 'credential', label: '凭据引用', type: 'credentialRef', required: true, options: ['GITHUB_TOKEN'] }],
  },
  {
    id: 'tracker.gitlab', kind: 'provider', title: 'GitLab', category: '代码托管',
    uiVersion: 1, view: 'collection', unit: '连接器', slots: ['repository', 'task'],
    fields: [name('连接器名称'), { key: 'host', label: '服务地址', type: 'text', required: true },
      { key: 'credential', label: '凭据引用', type: 'credentialRef', required: true, options: ['GITLAB_TOKEN'] }],
  },
  {
    id: 'tracker.linear', kind: 'provider', title: 'Linear', category: '需求同步',
    uiVersion: 1, view: 'collection', unit: '连接器', slots: ['repository', 'task'],
    fields: [name('连接器名称'),
      { key: 'credential', label: '凭据引用', type: 'credentialRef', required: true, options: ['LINEAR_API_KEY'] }],
  },
  {
    id: 'tracker.jira', kind: 'provider', title: 'Jira', category: '需求同步',
    uiVersion: 1, view: 'collection', unit: '连接器', slots: ['repository', 'task'],
    fields: [name('连接器名称'), { key: 'host', label: '服务地址', type: 'text', required: true },
      { key: 'credential', label: '凭据引用', type: 'credentialRef', required: true, options: ['JIRA_API_TOKEN'] }],
  },
  {
    id: 'connector.gmail', kind: 'provider', title: 'Gmail', category: '连接器', testLabel: '检查登录状态',
    uiVersion: 1, view: 'collection', unit: '连接器', slots: ['task', 'step'],
    fields: [name('连接器名称'),
      { key: 'clientFile', label: 'Google OAuth 客户端 JSON 路径', type: 'text' }],
  },
  {
    id: 'connector.notion', kind: 'provider', title: 'Notion', category: '连接器', testLabel: '检查登录状态',
    uiVersion: 1, view: 'collection', unit: '连接器', slots: ['task', 'step'],
    fields: [name('连接器名称')],
  },
  {
    id: 'connector.github', kind: 'provider', title: 'GitHub MCP', category: '连接器', testLabel: '检查登录状态',
    uiVersion: 1, view: 'collection', unit: '连接器', slots: ['task', 'step'],
    fields: [name('连接器名称'),
      { key: 'url', label: '企业/自定义 MCP 端点（留空默认官方远端 MCP）', type: 'text' },
      { key: 'clientId', label: 'OAuth App Client ID（可选，直连授权无需 /register）', type: 'text' },
      { key: 'credential', label: '凭据引用', type: 'credentialRef', options: ['GITHUB_TOKEN'] }],
  },
  {
    id: 'connector.gitlab', kind: 'provider', title: 'GitLab MCP', category: '连接器', testLabel: '检查登录状态',
    uiVersion: 1, view: 'collection', unit: '连接器', slots: ['task', 'step'],
    fields: [name('连接器名称'),
      { key: 'host', label: '服务地址或 MCP 端点（如 wisgit.qihoo.net 或 https://gitlab.com/api/v4/mcp）', type: 'text' },
      { key: 'clientId', label: 'OAuth App Client ID（可选，直连授权无需 /register）', type: 'text' },
      { key: 'credential', label: '凭据引用', type: 'credentialRef', options: ['GITLAB_TOKEN'] }],
  },
  ...[...googleApps, ...oauthProviders]
    .filter(p => !new Set<string>(['connector.github', 'connector.gitlab']).has(p.pluginId))
    .map<PluginDeclaration>(p => ({
      id: p.pluginId, kind: 'provider', title: p.name, category: '连接器', testLabel: '检查登录状态',
      uiVersion: 1, view: 'collection', unit: '连接器', slots: ['task', 'step'], fields: [name('连接器名称')],
    })),
  {
    id: 'mcp.custom', kind: 'provider', title: '自定义连接器', category: '连接器', testLabel: '测试连接',
    uiVersion: 1, view: 'collection', unit: '连接器', slots: ['task', 'step'],
    fields: [name('连接器名称'),
      { key: 'transport', label: '传输方式', type: 'enum', options: ['http', 'stdio'] },
      { key: 'url', label: '服务地址', type: 'text' },
      { key: 'command', label: '启动命令', type: 'text' },
      { key: 'args', label: '启动参数（空格分隔）', type: 'text' },
      { key: 'credential', label: '凭据引用', type: 'credentialRef', options: ['MCP_API_KEY'] }],
  },
  {
    id: 'host.ssh', kind: 'capability', title: 'SSH 主机', description: '通过 SSH 远程连接构建机或开发机执行任务', category: '执行环境', testLabel: '测试连接',
    uiVersion: 1, view: 'collection', unit: '主机', slots: ['task', 'step'],
    fields: [name('主机别名'), { key: 'host', label: '主机地址', type: 'text', required: true },
      { key: 'port', label: '端口', type: 'number', initial: 22, min: 1, max: 65535 },
      { key: 'user', label: '登录用户', type: 'text', required: true },
      { key: 'credential', label: 'SSH 凭据引用', type: 'credentialRef', required: true, options: ['SSH_BUILD', 'SSH_STAGING'] }],
  },
  {
    id: 'notification.feishu', kind: 'capability', title: '飞书通知', description: '向指定飞书群聊推送任务摘要或通知', category: '通知', testLabel: '测试通知',
    uiVersion: 1, view: 'collection', unit: '渠道', slots: ['personal', 'step'],
    fields: [name('群聊名称'),
      { key: 'webhook', label: 'Webhook 凭据引用', type: 'credentialRef', required: true, options: ['FEISHU_WEBHOOK'] },
      { key: 'format', label: '消息格式', type: 'enum', options: ['任务摘要', '仅标题'] }],
  },
  {
    id: 'verification.test-runner', kind: 'capability', title: '测试执行器', description: '运行单元测试与集成测试并记录结果证据', category: '验证',
    uiVersion: 1, view: 'collection', unit: '验证配置', slots: ['task', 'step'],
    fields: [name('配置名称'), { key: 'timeout', label: '超时（秒）', type: 'number', initial: 300, min: 1, max: 3600 }],
  },
  {
    id: 'policy.secret-scan', kind: 'capability', title: '敏感信息扫描', description: '检测密钥与凭证泄露，必要时阻止后续流程', category: '策略',
    uiVersion: 1, view: 'settings', unit: '策略', slots: ['repository'],
    fields: [{ key: 'block', label: '发现敏感信息时阻止后续流程', type: 'boolean', initial: true }],
  },
  {
    id: 'artifact.team-report', kind: 'capability', title: '团队报告', description: '生成包含验证证据的标准化团队报告模板', category: '产物',
    uiVersion: 1, view: 'collection', unit: '模板', slots: ['step', 'repository'],
    fields: [name('模板名称'), { key: 'includeEvidence', label: '包含验证证据', type: 'boolean', initial: true }],
  },
  {
    id: 'trigger.issue-event', kind: 'capability', title: 'Issue 事件', description: '监听 Issue 新建或更新事件并触发自动化', category: '触发器',
    uiVersion: 1, view: 'collection', unit: '规则', slots: ['repository'],
    fields: [name('规则名称'), { key: 'event', label: '事件', type: 'enum', options: ['新建', '更新'] }],
  },
];

export function initialFields(plugin: PluginDeclaration): FieldValues {
  return Object.fromEntries(plugin.fields.map(field => {
    if (field.type === 'enum') return [field.key, field.options[0] ?? ''];
    return [field.key, 'initial' in field ? field.initial : ''];
  }));
}

export const ENV_VAR_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

export function validateFields(plugin: PluginDeclaration, values: FieldValues): string | undefined {
  for (const field of plugin.fields) {
    const value = values[field.key];
    if (field.type === 'number' && (!Number.isInteger(value) || Number(value) < field.min || Number(value) > field.max)) {
      return `${field.label}须为 ${field.min} 到 ${field.max} 的整数。`;
    }
    if (field.type === 'text' && (typeof value !== 'string' || (field.required && !value.trim()) || value.length > 200)) {
      return `请填写有效的${field.label}（最多 200 字）。`;
    }
    if (field.type === 'credentialRef') {
      const trimmed = typeof value === 'string' ? value.trim() : '';
      if (!trimmed && field.required) return `请填写${field.label}。`;
      if (trimmed && !ENV_VAR_PATTERN.test(trimmed)) return `${field.label}须为合法的环境变量名（大写字母、数字和下划线，如 ${field.options[0] ?? 'API_TOKEN'}）。`;
    }
    if (field.type === 'enum' && !field.options.some(option => option === value)) {
      return `请选择${field.label}。`;
    }
    if (field.type === 'boolean' && typeof value !== 'boolean') return `${field.label}须为开关值。`;
  }
}

const VALID_SLOTS = new Set<Slot>(['personal', 'task', 'step', 'repository']);

function isValidSlot(slot: string): slot is Slot {
  return VALID_SLOTS.has(slot as Slot);
}

function schemaFieldToField(field: SchemaFieldDescriptor): Field {
  if (field.type === 'boolean') {
    return {
      key: field.key,
      label: field.label,
      required: field.required,
      type: 'boolean',
      initial: typeof field.defaultValue === 'boolean' ? field.defaultValue : false,
    };
  }
  if (field.type === 'number') {
    return {
      key: field.key,
      label: field.label,
      required: field.required,
      type: 'number',
      initial: typeof field.defaultValue === 'number' ? field.defaultValue : (field.min ?? 0),
      min: field.min ?? 0,
      max: field.max ?? Number.MAX_SAFE_INTEGER,
    };
  }
  if (field.type === 'select') {
    return {
      key: field.key,
      label: field.label,
      required: field.required,
      type: 'enum',
      options: (field.options ?? []).map(option => option.value),
    };
  }
  if (field.type === 'secret' && field.envVar) {
    return {
      key: field.key,
      label: field.label,
      required: field.required,
      type: 'credentialRef',
      options: [field.envVar],
    };
  }
  return {
    key: field.key,
    label: field.label,
    required: field.required,
    type: 'text',
  };
}

function inferPluginKind(entry: BackendPluginCatalogEntry): PluginDeclaration['kind'] {
  if (
    entry.id.startsWith('tracker.') ||
    entry.id.startsWith('connector.') ||
    entry.id.startsWith('mcp.') ||
    entry.capabilities.some(cap =>
      cap.startsWith('tracker.') ||
      cap.startsWith('backlog.') ||
      cap === 'mcp.provider' ||
      cap === 'agent.provider' ||
      cap === 'sandbox.provider',
    )
  ) {
    return 'provider';
  }
  return 'capability';
}

function inferPluginCategory(entry: BackendPluginCatalogEntry, kind: PluginDeclaration['kind']): string {
  if (kind === 'provider') {
    if (entry.id.startsWith('tracker.')) return '代码托管';
    return '连接器';
  }
  const meta = PLUGIN_DISPLAY_META[entry.id];
  if (meta?.category) return meta.category;
  if (entry.id.startsWith('host.') || entry.id.startsWith('sandbox.')) return '执行环境';
  if (entry.id.startsWith('notification.')) return '通知';
  if (entry.id.startsWith('verification.')) return '验证';
  if (entry.id.startsWith('learning.')) return '智能学习';
  if (entry.id.startsWith('policy.')) return '策略';
  if (entry.id.startsWith('artifact.')) return '产物';
  if (entry.id.startsWith('trigger.')) return '触发器';
  return '其他';
}

export function fromBackendPluginCatalog(entry: BackendPluginCatalogEntry): PluginDeclaration {
  const kind = inferPluginKind(entry);
  const meta = PLUGIN_DISPLAY_META[entry.id];
  const fields = entry.formSchema ? entry.formSchema.fields.map(schemaFieldToField) : [];
  const slots = (entry.slots ?? []).filter(isValidSlot);
  const hasNameField = fields.some(field => field.key === 'name');
  const rawTitle = entry.title?.trim() || entry.formSchema?.title?.trim();
  const title = (rawTitle && rawTitle !== entry.id ? rawTitle : undefined) ?? meta?.title ?? entry.id;
  const description = entry.description?.trim() || entry.formSchema?.description?.trim() || meta?.description;
  return {
    id: entry.id,
    kind,
    title,
    ...(description ? { description } : {}),
    category: inferPluginCategory(entry, kind),
    uiVersion: entry.formSchema?.schemaVersion ?? 1,
    view: kind === 'provider' || hasNameField ? 'collection' : 'settings',
    unit: kind === 'provider' ? '连接器' : '配置',
    slots,
    fields,
    ...(entry.formSchema ? { formSchema: entry.formSchema } : {}),
    builtin: entry.builtin,
    enabled: entry.enabled,
    configuration: entry.configuration,
    diagnostics: entry.diagnostics,
  };
}

export function mergePluginDeclarations(
  backend: readonly BackendPluginCatalogEntry[],
  fallback: readonly PluginDeclaration[] = PLUGINS,
): PluginDeclaration[] {
  const fallbackMap = new Map(fallback.map(plugin => [plugin.id, plugin]));
  const merged: PluginDeclaration[] = [];
  const seen = new Set<string>();

  for (const entry of backend) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    const converted = fromBackendPluginCatalog(entry);
    const base = fallbackMap.get(entry.id);
    if (!base) {
      merged.push(converted);
      continue;
    }
    merged.push({
      ...base,
      title: converted.title !== entry.id ? converted.title : base.title,
      ...(converted.description || base.description
        ? { description: converted.description ?? base.description }
        : {}),
      category: converted.category || base.category,
      slots: entry.slots ? converted.slots : base.slots,
      fields: entry.formSchema ? converted.fields : base.fields,
      ...(entry.formSchema ?? base.formSchema ? { formSchema: entry.formSchema ?? base.formSchema } : {}),
      builtin: entry.builtin,
      enabled: entry.enabled,
      configuration: entry.configuration,
      diagnostics: entry.diagnostics,
    });
  }

  for (const plugin of fallback) {
    if (!seen.has(plugin.id)) merged.push(plugin);
  }
  return merged;
}
