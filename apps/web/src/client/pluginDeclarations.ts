export type Slot = 'personal' | 'task' | 'step' | 'repository';
export const SLOT_LABELS: Record<Slot, string> = { personal: '个人通知', task: '任务', step: '工作流步骤', repository: '仓库' };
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
  title: string;
  category: string;
  uiVersion: number;
  view: 'collection' | 'settings';
  unit: string;
  slots: readonly Slot[];
  fields: readonly Field[];
  testLabel?: string;
}

const name = (label: string): Field => ({ key: 'name', label, type: 'text', required: true });

// These bundled UI declarations contain only data and never execute plugin code.
export const PLUGINS: readonly PluginDeclaration[] = [
  {
    id: 'host.ssh', title: 'SSH 主机', category: '执行环境', testLabel: '测试连接',
    uiVersion: 1, view: 'collection', unit: '主机', slots: ['task', 'step'],
    fields: [name('主机别名'), { key: 'host', label: '主机地址', type: 'text', required: true },
      { key: 'port', label: '端口', type: 'number', initial: 22, min: 1, max: 65535 },
      { key: 'user', label: '登录用户', type: 'text', required: true },
      { key: 'credential', label: 'SSH 凭据引用', type: 'credentialRef', required: true, options: ['SSH_BUILD', 'SSH_STAGING'] }],
  },
  {
    id: 'notification.feishu', title: '飞书通知', category: '通知', testLabel: '测试通知',
    uiVersion: 1, view: 'collection', unit: '渠道', slots: ['personal', 'step'],
    fields: [name('群聊名称'),
      { key: 'webhook', label: 'Webhook 凭据引用', type: 'credentialRef', required: true, options: ['FEISHU_WEBHOOK'] },
      { key: 'format', label: '消息格式', type: 'enum', options: ['任务摘要', '仅标题'] }],
  },
  {
    id: 'verification.test-runner', title: '测试执行器', category: '验证',
    uiVersion: 1, view: 'collection', unit: '验证配置', slots: ['task', 'step'],
    fields: [name('配置名称'), { key: 'timeout', label: '超时（秒）', type: 'number', initial: 300, min: 1, max: 3600 }],
  },
  {
    id: 'policy.secret-scan', title: '敏感信息扫描', category: '策略',
    uiVersion: 1, view: 'settings', unit: '策略', slots: ['repository'],
    fields: [{ key: 'block', label: '发现敏感信息时阻止后续流程', type: 'boolean', initial: true }],
  },
  {
    id: 'artifact.team-report', title: '团队报告', category: '产物',
    uiVersion: 1, view: 'collection', unit: '模板', slots: ['step', 'repository'],
    fields: [name('模板名称'), { key: 'includeEvidence', label: '包含验证证据', type: 'boolean', initial: true }],
  },
  {
    id: 'trigger.issue-event', title: 'Issue 事件', category: '触发器',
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

export function validateFields(plugin: PluginDeclaration, values: FieldValues): string | undefined {
  for (const field of plugin.fields) {
    const value = values[field.key];
    if (field.type === 'number' && (!Number.isInteger(value) || Number(value) < field.min || Number(value) > field.max)) {
      return `${field.label}须为 ${field.min} 到 ${field.max} 的整数。`;
    }
    if (field.type === 'text' && (typeof value !== 'string' || (field.required && !value.trim()) || value.length > 200)) {
      return `请填写有效的${field.label}（最多 200 字）。`;
    }
    if ((field.type === 'credentialRef' || field.type === 'enum') && !field.options.some(option => option === value)) {
      return `请选择${field.label}。`;
    }
    if (field.type === 'boolean' && typeof value !== 'boolean') return `${field.label}须为开关值。`;
  }
}
