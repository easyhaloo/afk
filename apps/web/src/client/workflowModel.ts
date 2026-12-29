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
};

export type WhenStatus = 'completed' | 'failed' | 'aborted' | 'timed_out';
export type WhenClause = { step: string; equals?: WhenStatus; notEquals?: WhenStatus };
export type StepPrompt = string | { file: string };
export type StepKind = 'agent' | 'system';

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

const roleLabels: Record<string, string> = Object.fromEntries(rolePresets.map(preset => [preset.value, preset.label]));

export function stepSummary(step: WorkflowStep): string {
  if (step.id === DELIVERY_NODE_ID) {
    return step.action === 'push' ? '仅推送分支' : 'QA 并提 PR';
  }
  if (isSystemStep(step)) return '系统动作';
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
  return {
    name: template.name.trim(),
    version: 1,
    ...(template.description?.trim() ? { description: template.description.trim() } : {}),
    ...(template.purpose ? { purpose: template.purpose } : {}),
    delivery,
    ...(template.defaultBranch !== undefined ? { defaultBranch: template.defaultBranch } : {}),
    ...(template.defaultProvider?.trim() ? { defaultProvider: template.defaultProvider.trim() } : {}),
    steps: template.steps.map(step => {
      const dependsOn = (step.dependsOn ?? []).filter(Boolean);
      const common = {
        id: step.id.trim(),
        ...(dependsOn.length ? { dependsOn } : {}),
        ...(step.when ? { when: step.when } : {}),
        ...(step.parallel?.trim() ? { parallel: step.parallel.trim() } : {}),
        ...(step.timeoutMs !== undefined && Number.isInteger(step.timeoutMs) && step.timeoutMs > 0 ? { timeoutMs: step.timeoutMs } : {}),
        ...(step.branch !== undefined ? { branch: step.branch } : {}),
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
