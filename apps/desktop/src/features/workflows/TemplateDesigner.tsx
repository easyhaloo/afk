import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { BUILTIN_SYSTEM_ACTIONS } from "@afk/workflow-graph/template/compiler";
import { WorkflowTemplateSchema, type Step, type WorkflowTemplate } from "@afk/workflow-graph/template/types";
import type { WorkflowTemplateSummary } from "../../../shared/ipc-contract.js";
import { inspectWorkflowDraft, replaceStepReferences, summarizeWorkflowStep, workflowDependencies } from "../../../shared/workflow-steps.js";
import { SshConfirmDialog } from "../ssh/SshConfirmDialog.js";
import { WorkflowGraphPreview } from "./WorkflowGraphPreview.js";

const roles = ["agent", "implementer", "verifier", "reviewer", "planner"];
const statuses = ["completed", "failed", "aborted", "timed_out"] as const;
const categories = WorkflowTemplateSchema.innerType().shape.category.unwrap().options;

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

function StepFields({ step, steps, variables, onChange }: {
  step: Step;
  steps: Step[];
  variables?: readonly string[];
  onChange: (patch: Partial<Step>) => void;
}) {
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const insertVariable = (variable: string) => {
    const prompt = promptRef.current;
    if (!prompt) return;
    prompt.setRangeText(`{${variable}}`, prompt.selectionStart, prompt.selectionEnd, "end");
    onChange({ prompt: prompt.value });
    prompt.focus();
  };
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
      <label className="workflow-field"><span>推荐角色</span><select aria-label="推荐角色" value={roles.includes(step.role ?? "") ? step.role : ""} onChange={event => {
        if (event.target.value) onChange({ role: event.target.value });
      }}>
        <option value="" disabled>选择推荐角色</option>
        {roles.map(role => <option key={role} value={role}>{role}</option>)}
      </select></label>
      <label className="workflow-field"><span>角色</span><input value={step.role ?? ""} onChange={event => onChange({ role: event.target.value })} /></label>
      {filePrompt ? <label className="workflow-field"><span>Prompt 文件路径</span><input value={step.prompt && typeof step.prompt === "object" ? step.prompt.file : ""} onChange={event => onChange({ prompt: { file: event.target.value } })} /></label>
        : <>
          <label className="workflow-field"><span>Prompt</span><textarea ref={promptRef} rows={7} value={typeof step.prompt === "string" ? step.prompt : ""} onChange={event => onChange({ prompt: event.target.value })} /></label>
          {variables?.length ? <div className="workflow-field" role="group" aria-label="插入 Prompt 变量">
            <span>插入变量</span>
            <div className="workflow-dependency-list">{[...new Set(variables)].map(variable =>
              <button type="button" className="workflow-reset" key={variable} onClick={() => insertVariable(variable)}>{`{${variable}}`}</button>)}</div>
          </div> : null}
        </>}
    </>}
    <label className="workflow-field"><span>并行分组标签</span><input value={step.parallel ?? ""} onChange={event => onChange({ parallel: event.target.value || undefined })} /></label>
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

function StepIdentityFields({ id, steps, onChange }: { id: string; steps: Step[]; onChange: (replacement?: string) => void }) {
  const [nextId, setNextId] = useState(id);
  const [confirm, setConfirm] = useState<"rename" | "remove">();
  const validRename = /^[a-z0-9-]+$/.test(nextId) && !steps.some(step => step.id === nextId);
  const dependencies = steps.reduce((count, step) => count + (step.dependsOn?.filter(dependency => dependency === id).length ?? 0), 0);
  const conditions = steps.filter(step => step.when?.step === id).length;
  const verb = confirm === "remove" ? "移除" : "重命名";
  return <div className="workflow-form-fields workflow-step-identity">
    <label className="workflow-field"><span>步骤 ID</span><input value={nextId} onChange={event => setNextId(event.target.value)} /></label>
    {nextId !== id && !validRename && <small>步骤 ID 必须唯一，且只包含小写字母、数字和连字符。</small>}
    <div className="workflow-entry-actions">
      <button type="button" className="workflow-reset" disabled={!validRename} onClick={() => setConfirm("rename")}>重命名步骤</button>
      <button type="button" className="workflow-reset destructive" disabled={steps.length < 2} onClick={() => setConfirm("remove")}>移除步骤</button>
    </div>
    {confirm && <SshConfirmDialog title={`${verb}步骤 ${id}？`}
      description={`${confirm === "remove" ? "将移除步骤" : `将步骤改名为 ${nextId}`}，并${confirm === "remove" ? "移除" : "更新"} ${dependencies} 处依赖引用和 ${conditions} 处条件引用。`}
      confirmLabel={`确认${verb}`} confirmAriaLabel={`确认${verb}步骤 ${id}`} onCancel={() => setConfirm(undefined)}
      onConfirm={() => { setConfirm(undefined); onChange(confirm === "remove" ? undefined : nextId); }} />}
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
  const [variableInput, setVariableInput] = useState("");
  const variable = variableInput.trim();
  const variables = draft.variables ?? [];
  const variableIssue = !variable ? undefined : variables.includes(variable) ? "该变量已声明。"
    : !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(variable) ? "变量名须以英文字母或下划线开头，且只包含英文字母、数字和下划线。"
    : undefined;
  const readOnly = template?.source === "builtin" || template?.source === "user";
  const dirty = !readOnly && (Boolean(variable) || !template || JSON.stringify(draft) !== JSON.stringify(template.definition));
  useLayoutEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  const step = draft.steps.find(item => item.id === selectedId) ?? draft.steps[0];
  const inspection = useMemo(() => inspectWorkflowDraft(draft), [draft]);
  const [failedAction, setFailedAction] = useState<{ action: string; message: string }>();
  const graph = failedAction ? { ...inspection, diagnostics: [...inspection.diagnostics,
    ...draft.steps.filter(item => item.kind === "system" && item.action === failedAction.action)
      .map(item => ({ code: "compile" as const, stepId: item.id, message: failedAction.message }))] } : inspection;
  const templateIssues = graph.diagnostics.filter(issue => !issue.stepId);
  const patch = (changes: Partial<WorkflowTemplate>) => {
    setDraft(value => ({ ...value, ...changes }));
    setError("");
    setFailedAction(undefined);
  };
  const addStep = (type: string) => {
    if (!type) return;
    let index = draft.steps.length + 1;
    while (draft.steps.some(item => item.id === `step-${index}`)) index++;
    const id = `step-${index}`;
    const action = BUILTIN_SYSTEM_ACTIONS.find(action => action === type);
    const added: Step = action ? { id, kind: "system", action } : { id, role: "agent", prompt: "" };
    if (type === "conditional" && step) added.when = { step: step.id, equals: "completed" };
    patch({ steps: [...draft.steps, added] });
    setSelectedId(id);
  };
  const save = async () => {
    if (!dirty || saving || variable || inspection.diagnostics.length) return;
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
      const message = cause instanceof Error ? cause.message : String(cause);
      const action = draft.steps.find(item => item.kind === "system" && message.includes(`unknown system action '${item.action}'`))?.action;
      if (action) { setFailedAction({ action, message }); setShowGraph(true); }
      else setError(message);
    } finally { onSaving(false); }
  };
  const stepControls = (id: string) => <StepIdentityFields key={id} id={id} steps={draft.steps} onChange={replacement => {
    patch({ steps: replaceStepReferences(draft.steps, id, replacement) });
    setSelectedId(replacement);
  }} />;
  return <section className="workflow-designer" aria-label="模板设计器">
    <header className="workflow-entry-heading">
      <h1>{template?.name ?? "新建模板"}</h1>
      <div className="workflow-entry-actions">
        {readOnly && <span>只读</span>}
        {dirty && <span className="workflow-dirty">未保存</span>}
        <button className="workflow-reset" disabled={saving} onClick={() => setShowGraph(value => !value)}>{showGraph ? "返回步骤表单" : "查看依赖图"}</button>
        {readOnly ? <button className="workflow-save" disabled={saving} onClick={() => onCopy(template)}>复制为项目模板</button>
          : <button className="workflow-save" disabled={!dirty || saving || Boolean(variable) || inspection.diagnostics.length > 0} onClick={() => void save()}>{saving ? "保存中…" : "保存模板"}</button>}
      </div>
    </header>
    {error && <p className="workflow-entry-error" role="alert">{error}</p>}
    {showGraph && variable && <p className="workflow-entry-error">请返回步骤表单，添加或清空待输入的变量后再保存。</p>}
    {dirty && templateIssues.length > 0 && <ul className="workflow-node-issues" aria-label="模板校验问题">
      {templateIssues.map((issue, index) => <li key={index}>{issue.message}</li>)}
    </ul>}
    {showGraph ? <WorkflowGraphPreview name={draft.name} graph={graph} editor={readOnly || saving ? undefined : {
      stepControls,
      editStep: (id) => { setSelectedId(id); setShowGraph(false); },
      connect: (from, to) => {
        setSelectedId(to);
        patch({ steps: draft.steps.map(item => item.id === to && !item.dependsOn?.includes(from)
          ? { ...item, dependsOn: [...(item.dependsOn ?? []), from] } : item) });
      },
      disconnect: (from, to, condition) => patch({ steps: draft.steps.map(item => item.id === to
        ? condition ? { ...item, when: undefined } : { ...item, dependsOn: item.dependsOn?.filter(id => id !== from) }
        : item) }),
    }} /> : <div className="workflow-entry-form">
      <fieldset disabled={saving || readOnly} className="workflow-form-fields">
        <label className="workflow-field"><span>模板 ID</span><input value={template?.id ?? draft.name} readOnly={Boolean(template)} placeholder="my-project-workflow" onChange={event => patch({ name: event.target.value })} /></label>
        <label className="workflow-field"><span>说明</span><input value={draft.description ?? ""} onChange={event => patch({ description: event.target.value })} /></label>
      </fieldset>
      <fieldset disabled={saving || readOnly} className="workflow-form-fields">
        <legend>模板元数据</legend>
        <label className="workflow-field"><span>分类</span><select value={draft.category ?? ""} onChange={event => patch({ category: categories.find(category => category === event.target.value) })}>
          <option value="">未分类</option>
          {categories.map(category => <option key={category}>{category}</option>)}
        </select></label>
        <label className="workflow-field"><span>适用场景</span><input value={draft.useCase ?? ""} onChange={event => patch({ useCase: event.target.value || undefined })} /></label>
        <div className="workflow-field" role="group" aria-label="变量声明">
          <span>变量声明</span>
          <div className="workflow-dependency-list">
            {variables.map((name, index) => <span className="workflow-dependency-chip" key={index}>{`{${name}}`}
              {!readOnly && <button type="button" className="workflow-reset" aria-label={`移除变量 ${name}`} onClick={() => patch({ variables: variables.filter((_, position) => position !== index) })}><X size={12} /></button>}
            </span>)}
            {variables.length === 0 && <small>未声明变量</small>}
          </div>
        </div>
        {!readOnly && <form className="workflow-field" onSubmit={event => {
          event.preventDefault();
          if (!variable || variableIssue || saving) return;
          patch({ variables: [...variables, variable] });
          setVariableInput("");
        }}>
          <label className="workflow-field"><span>新变量名</span><input value={variableInput} onChange={event => setVariableInput(event.target.value)}
            aria-invalid={Boolean(variableIssue)} aria-describedby={variable ? "workflow-variable-hint" : undefined} /></label>
          {variable && <small id="workflow-variable-hint">{variableIssue ?? "添加或清空此变量名后即可保存。"}</small>}
          <div className="workflow-entry-actions"><button type="submit" className="workflow-reset" aria-label="添加变量" disabled={!variable || Boolean(variableIssue)}><Plus size={14} /></button></div>
        </form>}
      </fieldset>
      <div className="workflow-designer-steps">
        <div className="workflow-step-list">
          <h2>步骤</h2>
          {draft.steps.map(item => <button type="button" className="workflow-reset" aria-pressed={step?.id === item.id} key={item.id} onClick={() => setSelectedId(item.id)}>{item.id}</button>)}
          {!readOnly && <label className="workflow-field">
            <span>添加步骤</span>
            <select value="" disabled={saving} onChange={event => addStep(event.target.value)}>
              <option value="">选择步骤类型</option>
              <option value="agent">Agent 步骤</option>
              <optgroup label="系统动作">
                {BUILTIN_SYSTEM_ACTIONS.map(action => <option key={action} value={action}>{action}</option>)}
              </optgroup>
              <option value="conditional" disabled={!step}>条件分支步骤</option>
            </select>
          </label>}
        </div>
        {step && <fieldset className="workflow-step-form" disabled={saving || readOnly} aria-label={`步骤 ${step.id}`}>
          <StepFields step={step} steps={draft.steps} variables={draft.variables} onChange={changes => patch({ steps: draft.steps.map(item => item.id === step.id ? { ...item, ...changes } : item) })} />
          {graph.diagnostics.filter(issue => issue.stepId === step.id).map((issue, index) => <p className="workflow-node-issues" key={index}>{issue.message}</p>)}
          {!readOnly && stepControls(step.id)}
        </fieldset>}
      </div>
    </div>}
  </section>;
}
