import { useLayoutEffect, useState } from "react";
import type { WorkflowTemplateSummary } from "../../../shared/ipc-contract.js";
import { normalizeWorkflowSteps, summarizeWorkflowStep, workflowDependencies } from "../../../shared/workflow-steps.js";
import { WorkflowGraphPreview } from "./WorkflowGraphPreview.js";

type WorkflowTemplate = WorkflowTemplateSummary["definition"];
type Step = WorkflowTemplate["steps"][number];

const roles = ["agent", "implementer", "verifier", "reviewer", "planner"];
const statuses = ["completed", "failed", "aborted", "timed_out"] as const;

type Condition = NonNullable<Step["when"]>;

function availableDependencies(steps: Step[], stepId: string) {
  const downstream = new Set([stepId]);
  const dependents = new Map<string, string[]>();
  for (const step of steps) {
    for (const dependency of workflowDependencies(summarizeWorkflowStep(step))) {
      const list = dependents.get(dependency) ?? [];
      list.push(step.id);
      dependents.set(dependency, list);
    }
  }
  const queue = [stepId];
  for (const id of queue) {
    for (const next of dependents.get(id) ?? []) {
      if (downstream.has(next)) continue;
      downstream.add(next);
      queue.push(next);
    }
  }
  return steps.filter(step => !downstream.has(step.id));
}

function StepFields({ step, steps, onChange }: { step: Step; steps: Step[]; onChange: (patch: Partial<Step>) => void }) {
  const options = availableDependencies(steps, step.id);
  const allowed = new Set(options.map(item => item.id));
  const dependencies = step.dependsOn ?? [];
  const filePrompt = typeof step.prompt === "object";
  const condition = step.when;
  const setStatus = (field: "equals" | "notEquals", value: string) => {
    if (condition) onChange({ when: { ...condition, [field]: statuses.find(status => status === value) } });
  };
  return <div className="workflow-form-fields">
    {step.kind === "system" ? <label className="workflow-field"><span>系统动作</span><input readOnly value={step.action ?? ""} /></label> : <>
      <label className="workflow-field"><span>角色</span><select value={step.role ?? ""} onChange={event => onChange({ role: event.target.value })}>
        {step.role && !roles.includes(step.role) ? <option value={step.role}>{step.role}</option> : null}
        {roles.map(role => <option key={role}>{role}</option>)}
      </select></label>
      {filePrompt ? <label className="workflow-field"><span>Prompt 文件路径</span><input value={step.prompt && typeof step.prompt === "object" ? step.prompt.file : ""} onChange={event => onChange({ prompt: { file: event.target.value } })} /></label>
        : <label className="workflow-field"><span>Prompt</span><textarea rows={7} value={typeof step.prompt === "string" ? step.prompt : ""} onChange={event => onChange({ prompt: event.target.value })} /></label>}
    </>}
    <div className="workflow-field">
      <span>前置依赖</span>
      {dependencies.length ? <div className="workflow-dependency-list">{dependencies.map(id => <button type="button" className="workflow-dependency-chip" key={id} aria-label={`移除依赖 ${id}`} onClick={() => onChange({ dependsOn: dependencies.filter(item => item !== id) })}>{id} ×</button>)}</div> : null}
      <select aria-label="添加依赖" value="" disabled={!options.some(item => !dependencies.includes(item.id))} onChange={event => {
        if (allowed.has(event.target.value) && !dependencies.includes(event.target.value)) onChange({ dependsOn: [...dependencies, event.target.value] });
      }}>
        <option value="">选择前置步骤</option>
        {options.filter(item => !dependencies.includes(item.id)).map(item => <option key={item.id}>{item.id}</option>)}
      </select>
    </div>
    <label className="workflow-field"><span>条件来源步骤</span><select value={condition?.step ?? ""} onChange={event => {
      const id = event.target.value;
      if (!id || allowed.has(id)) onChange({ when: id ? { ...(condition ?? { equals: "completed" }), step: id } : undefined });
    }}>
      <option value="">无条件</option>
      {condition && !allowed.has(condition.step) ? <option value={condition.step} disabled>{condition.step}</option> : null}
      {options.map(item => <option key={item.id}>{item.id}</option>)}
    </select></label>
    {condition ? <div className="workflow-field-row">{([ ["equals", "状态等于"], ["notEquals", "状态不等于"] ] as const).map(([field, label]) =>
      <label className="workflow-field" key={field}><span>{label}</span><select value={condition[field] ?? ""} onChange={event => setStatus(field, event.target.value)}>
        <option value="">不限</option>{statuses.map(status => <option key={status}>{status}</option>)}
      </select></label>)}</div> : null}
  </div>;
}

export function TemplateDesigner({ workspace, template, saving, onDirty, onSaving, onSaved, onCopy }: {
  workspace: string;
  template?: WorkflowTemplateSummary;
  saving: boolean;
  onDirty: (dirty: boolean) => void;
  onSaving: (saving: boolean) => void;
  onSaved: (template: WorkflowTemplateSummary) => void;
  onCopy: (template: WorkflowTemplateSummary) => void;
}) {
  const [draft, setDraft] = useState<WorkflowTemplate>(() => template?.definition ?? { name: "", version: 1, steps: [{ id: "step-1", role: "agent", prompt: "" }] });
  const [selectedId, setSelectedId] = useState<string | undefined>(draft.steps[0]?.id);
  const [showGraph, setShowGraph] = useState(false);
  const [error, setError] = useState("");
  const readOnly = template?.source === "builtin" || template?.source === "user";
  const dirty = !readOnly && (!template || JSON.stringify(draft) !== JSON.stringify(template.definition));
  useLayoutEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  const step = draft.steps.find(item => item.id === selectedId) ?? draft.steps[0];
  const referenced = step && draft.steps.some(item => workflowDependencies(summarizeWorkflowStep(item)).includes(step.id));
  const patch = (changes: Partial<WorkflowTemplate>) => {
    setDraft(value => ({ ...value, ...changes }));
    setError("");
  };
  const addStep = () => {
    let index = draft.steps.length + 1;
    while (draft.steps.some(item => item.id === `step-${index}`)) index++;
    const id = `step-${index}`;
    patch({ steps: [...draft.steps, { id, role: "agent", prompt: "" }] });
    setSelectedId(id);
  };
  const save = async () => {
    if (!dirty || saving) return;
    const diagnostic = normalizeWorkflowSteps(draft.steps.map(summarizeWorkflowStep)).diagnostics[0];
    if (diagnostic) { setError(diagnostic.message); return; }
    if (draft.steps.some(item => item.when && !item.when.equals && !item.when.notEquals)) {
      setError("执行条件至少需要一个状态约束。");
      return;
    }
    onSaving(true);
    setError("");
    try {
      const request = { workspace, definition: draft };
      const saved = template
        ? await window.afkDesktop.updateTemplate({ ...request, templateId: template.id })
        : await window.afkDesktop.createTemplate(request);
      setDraft(saved.definition);
      onSaved(saved);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { onSaving(false); }
  };
  return <section className="workflow-designer" aria-label="模板设计器">
    <header className="workflow-entry-heading">
      <h1>{template?.name ?? "新建模板"}</h1>
      <div className="workflow-entry-actions">
        {readOnly && <span>只读</span>}
        {dirty && <span className="workflow-dirty">未保存</span>}
        {template ? <button className="workflow-reset" disabled={saving} onClick={() => setShowGraph(value => !value)}>{showGraph ? "返回步骤表单" : "查看依赖图"}</button> : null}
        {readOnly ? <button className="workflow-save" disabled={saving} onClick={() => onCopy(template)}>复制为项目模板</button>
          : <button className="workflow-save" disabled={!dirty || saving} onClick={() => void save()}>{saving ? "保存中…" : "保存模板"}</button>}
      </div>
    </header>
    {error && <p className="workflow-entry-error" role="alert">{error}</p>}
    {showGraph && template ? <WorkflowGraphPreview template={{ ...template, steps: draft.steps.map(summarizeWorkflowStep) }} /> : <div className="workflow-entry-form">
      <fieldset disabled={saving || readOnly} className="workflow-form-fields">
        <label className="workflow-field"><span>模板 ID</span><input value={template?.id ?? draft.name} readOnly={Boolean(template)} placeholder="my-project-workflow" onChange={event => patch({ name: event.target.value })} /></label>
        <label className="workflow-field"><span>说明</span><input value={draft.description ?? ""} onChange={event => patch({ description: event.target.value })} /></label>
      </fieldset>
      <div className="workflow-designer-steps">
        <div className="workflow-step-list">
          <h2>步骤</h2>
          {draft.steps.map(item => <button type="button" className="workflow-reset" aria-pressed={step?.id === item.id} key={item.id} onClick={() => setSelectedId(item.id)}>{item.id}</button>)}
          {!readOnly ? <button className="workflow-reset" type="button" disabled={saving} onClick={addStep}>添加步骤</button> : null}
        </div>
        {step && <fieldset className="workflow-step-form" disabled={saving || readOnly} aria-label={`步骤 ${step.id}`}>
          <StepFields step={step} steps={draft.steps} onChange={changes => patch({ steps: draft.steps.map(item => item.id === step.id ? { ...item, ...changes } : item) })} />
          {!readOnly ? <button type="button" className="workflow-reset destructive" disabled={draft.steps.length < 2 || referenced} title={referenced ? "先移除此步骤的依赖或条件引用" : undefined} onClick={() => {
            patch({ steps: draft.steps.filter(item => item.id !== step.id) });
            setSelectedId(undefined);
          }}>移除步骤</button> : null}
        </fieldset>}
      </div>
    </div>}
  </section>;
}
