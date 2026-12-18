import { preferenceKey } from './api.js';
export const roles = {
  implementation: '实现',
  test: '回归测试',
  review: '代码审查',
  publish: '发布 PR / MR',
  human: '人工评审',
  other: '辅助步骤',
} as const;

export const agents = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' } as const;
type Agent = keyof typeof agents | '';
export type WorkflowRole = keyof typeof roles;
export type Step = { id: string; name: string; role: WorkflowRole; agent: Agent; dependsOn: string[]; prompt: string };
export type Draft = { name: string; steps: Step[] };
export type Version = Draft & { number: number; savedAt?: string };
export type Template = { id: string; versions: Version[] };
export type Settings = { defaultTemplateId: string; agent: Agent; baseline: string; retries: number; timeout: number };
export type Library = { templates: Template[]; settings: Settings };

export const builtin: Template = {
  id: 'builtin:parallel-verification',
  versions: [{ number: 1, name: '开发与并行验证', steps: [
    { id: 'implement', name: '实现代码', role: 'implementation', agent: '', dependsOn: [], prompt: '实现已确认的需求，并记录变更和自测范围。' },
    { id: 'test', name: '运行回归测试', role: 'test', agent: '', dependsOn: ['implement'], prompt: '独立运行回归测试并记录结果。' },
    { id: 'review', name: '审查代码', role: 'review', agent: '', dependsOn: ['implement'], prompt: '独立审查实现变更并记录问题。' },
    { id: 'publish', name: '发布 PR / MR', role: 'publish', agent: '', dependsOn: ['test', 'review'], prompt: '汇总验证结果，发布变更请求供人工评审。' },
    { id: 'human', name: '人工评审与合并', role: 'human', agent: '', dependsOn: ['publish'], prompt: '' },
  ] }],
};

export const storageKey = (projectId: string) => preferenceKey(`afk.web.workflow.v1:${projectId}`);
const defaultSettings: Settings = { defaultTemplateId: builtin.id, agent: '', baseline: '', retries: 0, timeout: 30 };
export const emptyLibrary = (): Library => ({ templates: [], settings: { ...defaultSettings } });
export const latest = (template: Template) => template.versions[template.versions.length - 1];
export const toDraft = ({ name, steps }: Draft): Draft => ({ name, steps });

/** Kahn's algorithm also assigns each step to the first viable graph column. */
export function inspectGraph(steps: Step[]): { columns: Step[][]; error?: string } {
  const byId = new Map(steps.map(step => [step.id, step]));
  if (byId.size !== steps.length) return { columns: [], error: '步骤标识重复。' };
  const successors = new Map(steps.map(step => [step.id, [] as Step[]]));
  const counts = new Map<string, number>();
  const columns: Step[][] = [];
  for (const step of steps) {
    const predecessors = new Set(step.dependsOn);
    if (predecessors.has(step.id)) return { columns: [], error: '步骤不能依赖自身。' };
    for (const id of predecessors) {
      if (!byId.has(id)) return { columns: [], error: `「${step.name}」引用了不存在的前置步骤。` };
      successors.get(id)!.push(step);
    }
    counts.set(step.id, predecessors.size);
  }
  let ready = steps.filter(step => counts.get(step.id) === 0);
  let placed = 0;
  while (ready.length) {
    columns.push(ready);
    placed += ready.length;
    const next: Step[] = [];
    for (const step of ready) for (const successor of successors.get(step.id)!) {
      const remaining = counts.get(successor.id)! - 1;
      counts.set(successor.id, remaining);
      if (remaining === 0) next.push(successor);
    }
    ready = next;
  }
  return placed === steps.length ? { columns } : { columns: [], error: '此依赖会形成循环。' };
}

export function removeStep(steps: Step[], id: string): Step[] {
  return steps.filter(step => step.id !== id).map(step => ({ ...step, dependsOn: step.dependsOn.filter(dep => dep !== id) }));
}

function ancestors(step: Step, byId: Map<string, Step>): Set<string> {
  const found = new Set<string>();
  const remaining = [...step.dependsOn];
  while (remaining.length) {
    const id = remaining.pop()!;
    if (found.has(id)) continue;
    found.add(id);
    for (const dep of byId.get(id)!.dependsOn) remaining.push(dep);
  }
  return found;
}

const isVerification = (step: Step) => step.role === 'test' || step.role === 'review';
export function validateDraft(draft: Draft): string | undefined {
  if (!draft.name.trim()) return '请填写模板名称。';
  const { steps } = draft;
  const graphError = inspectGraph(steps).error;
  if (graphError) return graphError;
  for (const step of steps) {
    if (!step.name.trim()) return '请为每个步骤填写名称。';
    if (/\{\{|\$\{/.test(step.prompt)) return `「${step.name}」的提示词包含未支持的模板变量。`;
    if (step.role !== 'human' && /(?:自动\s*(?:合并|并入)|auto[ -]?merge|\b(?:gh|glab)\s+(?:pr|mr)\s+merge\b)/i.test(`${step.name}\n${step.prompt}`)) {
      return '合并必须由人工完成。请移除自动合并步骤或指令。';
    }
    if (step.role === 'human' && (step.agent || step.prompt)) return '人工评审步骤只由人工负责。';
    if (step.agent && !Object.hasOwn(agents, step.agent)) return `「${step.name}」的 Agent 选项不可用。`;
  }
  const implementations = steps.filter(step => step.role === 'implementation');
  const verifications = steps.filter(isVerification);
  const publications = steps.filter(step => step.role === 'publish');
  const gates = steps.filter(step => step.role === 'human');
  if (!implementations.length || !verifications.length || !publications.length || gates.length !== 1) {
    return '编排须包含实现、独立验证、发布和一个最终人工评审步骤。';
  }
  const byId = new Map(steps.map(step => [step.id, step]));
  const gate = gates[0];
  if (ancestors(gate, byId).size !== steps.length - 1) return '所有步骤必须汇入最终的人工评审。';
  const verified = verifications.map(step => ancestors(step, byId));
  if (verified.some(deps => implementations.every(step => !deps.has(step.id))) ||
      implementations.some(step => !verified.some(deps => deps.has(step.id)))) {
    return '每个实现须有后续独立验证；每个验证也须置于它所验证的实现之后。';
  }
  if (publications.some(step => {
    const deps = ancestors(step, byId);
    return verifications.some(verification => !deps.has(verification.id));
  })) return '每个发布步骤必须等待所有独立验证完成。';
}

export function saveVersion(library: Library, id: string, draft: Draft, savedAt: string): Library {
  const error = validateDraft(draft);
  if (error) throw new Error(error);
  if (id === builtin.id) throw new Error('请先复制内置模板。');
  const previous = library.templates.find(template => template.id === id);
  const record: Template = {
    id,
    versions: [...(previous?.versions ?? []), {
      ...structuredClone(toDraft(draft)), name: draft.name.trim(), number: previous ? latest(previous).number + 1 : 1, savedAt,
    }],
  };
  return { ...library, templates: previous ? library.templates.map(template => template.id === id ? record : template) : [...library.templates, record] };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const isAgent = (value: unknown): value is Agent => value === '' || (typeof value === 'string' && Object.hasOwn(agents, value));
function isStep(value: unknown): value is Step {
  return isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string' && typeof value.prompt === 'string' &&
    typeof value.role === 'string' && Object.hasOwn(roles, value.role) && isAgent(value.agent) &&
    Array.isArray(value.dependsOn) && value.dependsOn.every(id => typeof id === 'string');
}

function isTemplate(value: unknown): value is Template {
  return isRecord(value) && typeof value.id === 'string' && value.id !== builtin.id &&
    Array.isArray(value.versions) && value.versions.length > 0 && value.versions.every((version: unknown, index: number) => (
      isRecord(version) && version.number === index + 1 && typeof version.name === 'string' && typeof version.savedAt === 'string' &&
      Array.isArray(version.steps) && version.steps.every(isStep) && !inspectGraph(version.steps).error
    ));
}

export function readLibrary(raw: string | null): Library {
  if (raw === null) return emptyLibrary();
  const data: unknown = JSON.parse(raw);
  if (!isRecord(data) || !Array.isArray(data.templates) || !data.templates.every(isTemplate) || !isRecord(data.settings)) {
    throw new Error('浏览器中的模板数据格式不可用。');
  }
  const { templates } = data;
  const settings = { ...defaultSettings, ...data.settings };
  if (!isAgent(settings.agent) || typeof settings.baseline !== 'string' ||
      !Number.isInteger(settings.retries) || settings.retries < 0 || settings.retries > 10 ||
      !Number.isInteger(settings.timeout) || settings.timeout < 1 || settings.timeout > 1440 ||
      ![builtin, ...templates].some(template => template.id === settings.defaultTemplateId)) {
    throw new Error('浏览器中的运行设置格式不可用。');
  }
  return { templates, settings };
}
