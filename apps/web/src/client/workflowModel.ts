export const providerOptions = [
  { value: '', label: '默认' },
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'opencode', label: 'OpenCode' },
] as const;

export const executionModeOptions = [
  { value: '', label: '默认' },
  { value: 'interactive', label: '交互', detail: 'tmux 会话' },
  { value: 'batch', label: '批处理', detail: 'stream-json' },
] as const;

export const rolePresets = [
  { value: 'implementer', label: '实现', detail: 'implementer' },
  { value: 'verifier', label: '验证', detail: 'verifier' },
  { value: 'reviewer', label: '审查', detail: 'reviewer' },
  { value: 'planner', label: '规划', detail: 'planner' },
  { value: 'custom', label: '自定义', detail: 'custom' },
] as const;

export const whenStatusOptions = [
  { value: 'completed', label: '成功', detail: 'completed' },
  { value: 'failed', label: '失败', detail: 'failed' },
  { value: 'aborted', label: '中止', detail: 'aborted' },
  { value: 'timed_out', label: '超时', detail: 'timed_out' },
] as const;

export const systemActionLabels: Record<string, string> = {
  'publish-change': '发布变更（PR / MR）',
  'queue-qa': '加入 QA 队列',
  'capability.invoke': '插件动作 / 部署',
};

export type WhenStatus = 'completed' | 'failed' | 'aborted' | 'timed_out';
export type WhenClause = { step: string; equals?: WhenStatus; notEquals?: WhenStatus };
export type StepPrompt = string | { file: string };
export type StepKind = 'agent' | 'system';

export type DeployMode = 'rolling' | 'blue-green' | 'recreate' | 'compose';
export type PluginCapability =
  | 'context.provider'
  | 'policy.provider'
  | 'verification.provider'
  | 'artifact.provider'
  | 'notification.provider'
  | 'host.connection';

export type PluginHook = {
  provider: string;
  capability?: PluginCapability;
  input?: Record<string, unknown>;
};

export type StepRuntime = {
  sandbox?: string;
  host?: string;
  deployMode?: DeployMode;
};

export type StepHooks = {
  before?: PluginHook[];
  after?: PluginHook[];
  onFailure?: PluginHook[];
};

export type WorkflowDefaults = {
  sandbox?: string;
  host?: string;
  deployMode?: DeployMode;
};

export type WorkflowNotifications = {
  onSuccess?: PluginHook[];
  onFailure?: PluginHook[];
};

export const deployModeOptions = [
  { value: '', label: '默认' },
  { value: 'rolling', label: '滚动更新', detail: 'rolling' },
  { value: 'blue-green', label: '蓝绿部署', detail: 'blue-green' },
  { value: 'recreate', label: '重建替换', detail: 'recreate' },
  { value: 'compose', label: 'Compose', detail: 'compose' },
] as const;

export const sandboxFallbackOptions = [
  { value: '', label: '默认' },
  { value: 'sandbox.local', label: '本地沙箱', detail: 'local' },
  { value: 'sandbox.docker', label: 'Docker 沙箱', detail: 'docker' },
  { value: 'sandbox.podman', label: 'Podman 沙箱', detail: 'podman' },
  { value: 'sandbox.remote-container', label: '远程容器沙箱', detail: 'remote-container' },
] as const;

export const hostFallbackOptions = [
  { value: '', label: '本地默认' },
  { value: 'host.ssh', label: 'SSH 主机', detail: 'ssh' },
  { value: 'host.jumpserver', label: 'JumpServer 堡垒机', detail: 'jumpserver' },
  { value: 'host.aws-ssm', label: 'AWS SSM', detail: 'aws-ssm' },
  { value: 'host.kubernetes-exec', label: 'Kubernetes Exec', detail: 'kubernetes-exec' },
] as const;

export const hookPluginFallbackOptions = [
  { value: 'policy.secret-scan', label: '敏感信息扫描', detail: '策略' },
  { value: 'policy.license-policy', label: '开源协议策略', detail: '策略' },
  { value: 'policy.compliance-policy', label: '合规策略', detail: '策略' },
  { value: 'verification.test-runner', label: '测试执行器', detail: '验证' },
  { value: 'verification.static-scan', label: '静态扫描', detail: '验证' },
  { value: 'verification.browser-check', label: '浏览器检查', detail: '验证' },
  { value: 'context.code', label: '代码上下文', detail: '上下文' },
  { value: 'context.project-memory', label: '项目记忆', detail: '上下文' },
  { value: 'notification.feishu', label: '飞书通知', detail: '通知' },
  { value: 'notification.slack', label: 'Slack 通知', detail: '通知' },
  { value: 'notification.gmail', label: 'Gmail 通知', detail: '通知' },
  { value: 'notification.desktop', label: '桌面通知', detail: '通知' },
  { value: 'artifact.test-report-local', label: '本地测试报告', detail: '产物' },
  { value: 'artifact.evidence-bundle', label: '证据包', detail: '产物' },
] as const;

export type WorkflowStep = {
  id: string;
  kind?: StepKind;
  role?: string;
  prompt?: StepPrompt;
  action?: string;
  input?: unknown;
  completion?: 'goal_complete';
  provider?: string;
  executionMode?: 'interactive' | 'batch';
  runtime?: StepRuntime;
  hooks?: StepHooks;
  branch?: unknown;
  dependsOn?: string[];
  when?: WhenClause;
  parallel?: string;
  timeoutMs?: number;
};

export type DeliveryMode = 'none' | 'push' | 'qa_pr';
export type DeliveryPolicy = {
  mode: DeliveryMode;
  qa?: {
    prompt?: string;
    conflictPrompt?: string;
  };
};

export const deliveryModeOptions = [
  { value: 'none', label: '仅产出', detail: '不自动推送或创建 PR' },
  { value: 'push', label: '仅推送分支', detail: '完成后推送代码到远端分支' },
  { value: 'qa_pr', label: 'QA 并提 PR', detail: '合并基线、集成验证、解冲突后自动提 PR' },
] as const;

export const DELIVERY_NODE_ID = '__delivery__';

export const deliveryModeLabels: Record<DeliveryMode, string> = {
  none: '仅产出',
  push: '仅推送分支',
  qa_pr: 'QA 并提 PR',
};

export type WorkflowTemplate = {
  name: string;
  version: 1;
  description?: string;
  purpose?: 'execution' | 'learning';
  defaults?: WorkflowDefaults;
  notifications?: WorkflowNotifications;
  delivery?: DeliveryPolicy;
  defaultBranch?: unknown;
  defaultProvider?: string;
  steps: WorkflowStep[];
};

export type WorkflowSource = 'user' | 'builtin';

export type WorkflowRecord = {
  name: string;
  source: WorkflowSource;
  overridesBuiltin: boolean;
  template: WorkflowTemplate;
  filePath?: string;
};

export type WorkflowDiagnostic = {
  file: string;
  message: string;
};

export type WorkflowListPayload = {
  workflows: WorkflowRecord[];
  systemActions: string[];
  directory: string;
  diagnostics?: WorkflowDiagnostic[];
};

export const WORKFLOW_NAME_PATTERN = /^[a-z0-9-]+$/;

export function isSystemStep(step: WorkflowStep): boolean {
  return step.kind === 'system';
}

export function promptText(prompt?: StepPrompt): string {
  if (!prompt) return '';
  return typeof prompt === 'string' ? prompt : '';
}

export function promptLabel(prompt?: StepPrompt): string {
  if (!prompt) return '';
  return typeof prompt === 'string' ? prompt : `文件：${prompt.file}`;
}

export function stepDisplayName(step: WorkflowStep): string {
  if (isSystemStep(step)) return systemActionLabels[step.action ?? ''] ?? step.action ?? step.id;
  return step.role ? `${step.id}` : step.id;
}

export function stepPluginCounts(step: WorkflowStep): { runtime: boolean; hooks: number; policies: number; verifications: number; notifications: number } {
  const all = [
    ...(step.hooks?.before ?? []),
    ...(step.hooks?.after ?? []),
    ...(step.hooks?.onFailure ?? []),
  ];
  let policies = 0;
  let verifications = 0;
  let notifications = 0;
  for (const hook of all) {
    const cap = hook.capability ?? (
      hook.provider.startsWith('policy.') ? 'policy.provider'
      : hook.provider.startsWith('verification.') ? 'verification.provider'
      : hook.provider.startsWith('notification.') ? 'notification.provider'
      : undefined
    );
    if (cap === 'policy.provider') policies += 1;
    else if (cap === 'verification.provider') verifications += 1;
    else if (cap === 'notification.provider') notifications += 1;
  }
  const runtime = Boolean(step.runtime?.sandbox || step.runtime?.host || step.runtime?.deployMode);
  return { runtime, hooks: all.length, policies, verifications, notifications };
}

function cleanHooks(list?: PluginHook[]): PluginHook[] | undefined {
  const cleaned = (list ?? [])
    .filter(item => item.provider?.trim())
    .map(item => ({
      provider: item.provider.trim(),
      ...(item.capability ? { capability: item.capability } : {}),
      ...(item.input && Object.keys(item.input).length > 0 ? { input: item.input } : {}),
    }));
  return cleaned.length > 0 ? cleaned : undefined;
}

function cleanRuntime(runtime?: StepRuntime | WorkflowDefaults): WorkflowDefaults | undefined {
  if (!runtime) return undefined;
  const cleaned: WorkflowDefaults = {
    ...(runtime.sandbox?.trim() ? { sandbox: runtime.sandbox.trim() } : {}),
    ...(runtime.host?.trim() ? { host: runtime.host.trim() } : {}),
    ...(runtime.deployMode ? { deployMode: runtime.deployMode } : {}),
  };
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

const roleLabels: Record<string, string> = Object.fromEntries(rolePresets.map(preset => [preset.value, preset.label]));

export function stepSummary(step: WorkflowStep): string {
  if (step.id === DELIVERY_NODE_ID) {
    return step.action === 'push' ? '仅推送分支' : 'QA 并提 PR';
  }
  if (isSystemStep(step)) {
    if (step.runtime?.deployMode) return `部署 · ${step.runtime.deployMode}`;
    if (step.action === 'capability.invoke') return '插件动作';
    return '系统动作';
  }
  const roleLabel = step.role ? (roleLabels[step.role] ?? step.role) : 'Agent';
  return step.provider ? `${roleLabel} · ${step.provider}` : roleLabel;
}

export function slugifyStepId(base: string, existing: Set<string>): string {
  const clean = base.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'step';
  if (!existing.has(clean)) return clean;
  let index = 2;
  while (existing.has(`${clean}-${index}`)) index += 1;
  return `${clean}-${index}`;
}

export function createBlankWorkflow(existingNames: Set<string>): WorkflowTemplate {
  let name = 'custom-workflow';
  let index = 2;
  while (existingNames.has(name)) {
    name = `custom-workflow-${index}`;
    index += 1;
  }
  return {
    name,
    version: 1,
    description: '',
    steps: [
      {
        id: 'implement',
        kind: 'agent',
        role: 'implementer',
        prompt: '实现任务需求并记录变更摘要与自测结果。',
      },
    ],
  };
}

export function cloneWorkflow(template: WorkflowTemplate, existingNames: Set<string>): WorkflowTemplate {
  const base = `${template.name}-copy`;
  let name = base;
  let index = 2;
  while (existingNames.has(name)) {
    name = `${base}-${index}`;
    index += 1;
  }
  return {
    ...structuredClone(template),
    name,
    version: 1,
  };
}

/** Kahn's algorithm assigns each step to its earliest valid graph column. */
export function inspectGraph(steps: WorkflowStep[]): { columns: WorkflowStep[][]; error?: string } {
  const byId = new Map(steps.map(step => [step.id, step]));
  if (byId.size !== steps.length) return { columns: [], error: '步骤标识重复。' };
  const successors = new Map(steps.map(step => [step.id, [] as WorkflowStep[]]));
  const counts = new Map<string, number>();
  const columns: WorkflowStep[][] = [];
  for (const step of steps) {
    const predecessors = new Set(step.dependsOn ?? []);
    if (predecessors.has(step.id)) return { columns: [], error: `「${step.id}」不能依赖自身。` };
    for (const id of predecessors) {
      if (!byId.has(id)) return { columns: [], error: `「${step.id}」引用了不存在的前置步骤「${id}」。` };
      successors.get(id)!.push(step);
    }
    counts.set(step.id, predecessors.size);
  }
  let ready = steps.filter(step => counts.get(step.id) === 0);
  let placed = 0;
  while (ready.length) {
    columns.push(ready);
    placed += ready.length;
    const next: WorkflowStep[] = [];
    for (const step of ready) {
      for (const successor of successors.get(step.id)!) {
        const remaining = counts.get(successor.id)! - 1;
        counts.set(successor.id, remaining);
        if (remaining === 0) next.push(successor);
      }
    }
    ready = next;
  }
  return placed === steps.length ? { columns } : { columns: [], error: '步骤依赖形成了循环。' };
}

export function validateWorkflow(template: WorkflowTemplate, systemActions: readonly string[]): string | undefined {
  if (!template.name.trim() || !WORKFLOW_NAME_PATTERN.test(template.name)) {
    return '工作流标识须为小写字母、数字和连字符（kebab-case）。';
  }
  if (!template.steps.length) return '至少需要保留一个步骤。';
  const ids = new Set<string>();
  for (const step of template.steps) {
    if (!step.id.trim() || !WORKFLOW_NAME_PATTERN.test(step.id)) {
      return `步骤标识「${step.id || '空'}」须为 kebab-case。`;
    }
    if (ids.has(step.id)) return `步骤标识「${step.id}」重复。`;
    ids.add(step.id);
  }
  const graphError = inspectGraph(template.steps).error;
  if (graphError) return graphError;
  for (const step of template.steps) {
    if (isSystemStep(step)) {
      if (!step.action || !systemActions.includes(step.action)) {
        return `步骤「${step.id}」的系统动作不可用。`;
      }
      continue;
    }
    if (!step.role?.trim()) return `请为步骤「${step.id}」填写角色（role）。`;
    if (!step.prompt || (typeof step.prompt === 'string' && !step.prompt.trim())) {
      return `请为步骤「${step.id}」填写提示词。`;
    }
    if (step.when) {
      if (!ids.has(step.when.step)) return `步骤「${step.id}」的条件引用了不存在的步骤「${step.when.step}」。`;
      if (step.when.equals === undefined && step.when.notEquals === undefined) {
        return `步骤「${step.id}」的条件须指定匹配状态。`;
      }
    }
    if (step.timeoutMs !== undefined && (!Number.isInteger(step.timeoutMs) || step.timeoutMs <= 0)) {
      return `步骤「${step.id}」的超时须为正整数（毫秒）。`;
    }
  }
  return undefined;
}

export function removeStep(steps: WorkflowStep[], id: string): WorkflowStep[] {
  return steps
    .filter(step => step.id !== id)
    .map(step => ({
      ...step,
      dependsOn: step.dependsOn?.filter(dep => dep !== id),
      when: step.when?.step === id ? undefined : step.when,
    }));
}

export function normalizeTemplateForSave(template: WorkflowTemplate): WorkflowTemplate {
  const deliveryMode = template.delivery?.mode ?? 'none';
  const qaPrompt = template.delivery?.qa?.prompt?.trim();
  const conflictPrompt = template.delivery?.qa?.conflictPrompt?.trim();
  const delivery: DeliveryPolicy = deliveryMode === 'qa_pr' && (qaPrompt || conflictPrompt)
    ? {
        mode: deliveryMode,
        qa: {
          ...(qaPrompt ? { prompt: qaPrompt } : {}),
          ...(conflictPrompt ? { conflictPrompt } : {}),
        },
      }
    : { mode: deliveryMode };
  const defaults = cleanRuntime(template.defaults);
  const onSuccess = cleanHooks(template.notifications?.onSuccess);
  const onFailure = cleanHooks(template.notifications?.onFailure);
  const notifications: WorkflowNotifications | undefined = onSuccess || onFailure
    ? { ...(onSuccess ? { onSuccess } : {}), ...(onFailure ? { onFailure } : {}) }
    : undefined;
  return {
    name: template.name.trim(),
    version: 1,
    ...(template.description?.trim() ? { description: template.description.trim() } : {}),
    ...(template.purpose ? { purpose: template.purpose } : {}),
    ...(defaults ? { defaults } : {}),
    ...(notifications ? { notifications } : {}),
    delivery,
    ...(template.defaultBranch !== undefined ? { defaultBranch: template.defaultBranch } : {}),
    ...(template.defaultProvider?.trim() ? { defaultProvider: template.defaultProvider.trim() } : {}),
    steps: template.steps.map(step => {
      const dependsOn = (step.dependsOn ?? []).filter(Boolean);
      const runtime = cleanRuntime(step.runtime);
      const before = cleanHooks(step.hooks?.before);
      const after = cleanHooks(step.hooks?.after);
      const stepOnFailure = cleanHooks(step.hooks?.onFailure);
      const hooks: StepHooks | undefined = before || after || stepOnFailure
        ? {
            ...(before ? { before } : {}),
            ...(after ? { after } : {}),
            ...(stepOnFailure ? { onFailure: stepOnFailure } : {}),
          }
        : undefined;
      const common = {
        id: step.id.trim(),
        ...(dependsOn.length ? { dependsOn } : {}),
        ...(step.when ? { when: step.when } : {}),
        ...(step.parallel?.trim() ? { parallel: step.parallel.trim() } : {}),
        ...(step.timeoutMs !== undefined && Number.isInteger(step.timeoutMs) && step.timeoutMs > 0 ? { timeoutMs: step.timeoutMs } : {}),
        ...(step.branch !== undefined ? { branch: step.branch } : {}),
        ...(runtime ? { runtime } : {}),
        ...(hooks ? { hooks } : {}),
      };
      if (isSystemStep(step)) {
        return {
          ...common,
          kind: 'system' as const,
          action: step.action?.trim() ?? '',
          ...(step.input !== undefined ? { input: step.input } : {}),
        };
      }
      return {
        ...common,
        kind: 'agent' as const,
        role: step.role?.trim() ?? '',
        prompt: typeof step.prompt === 'string' ? step.prompt : step.prompt!,
        ...(step.input !== undefined ? { input: step.input } : {}),
        ...(step.completion ? { completion: step.completion } : {}),
        ...(step.provider?.trim() ? { provider: step.provider.trim() } : {}),
        ...(step.executionMode ? { executionMode: step.executionMode } : {}),
      };
    }),
  };
}
