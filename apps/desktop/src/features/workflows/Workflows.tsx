import { useLayoutEffect, useState, type RefObject } from "react";
import { Plus } from "lucide-react";
import type { Snapshot, WorkflowConfigSummary, WorkflowTemplateSummary } from "../../../shared/ipc-contract.js";
import { Empty } from "../../components/EmptyState.js";
import { ResourceSearch } from "../../components/ResourceSearch.js";
import { SegmentedControl } from "../../components/SegmentedControl.js";
import { TemplateDesigner } from "./TemplateDesigner.js";
import { WorkflowStudio } from "./WorkflowStudio.js";

const categories = [
  { value: "all", label: "全部" },
  { value: "implementation", label: "实现" },
  { value: "review", label: "审查" },
  { value: "planning", label: "规划" },
  { value: "operations", label: "运维" },
  { value: "custom", label: "自定义" },
];

const builtinCategories: Readonly<Record<string, string>> = {
  "issue-implementation": "implementation",
  "pre-merge-qa-verification": "review",
  "sequential-review": "review",
  "merge-conflict-resolution": "operations",
  "simple-loop": "operations",
  "parallel-planner": "planning",
  "planner-with-review": "planning",
};

function sourceLabel(source: WorkflowTemplateSummary["source"]) {
  if (source === "builtin") return "AFK 内置";
  return source === "user" ? "用户模板" : "项目模板";
}

function TemplateLibrary({ templates, active, busy, onOpen, onCreate, onCopy }: {
  templates: WorkflowTemplateSummary[];
  active?: string;
  busy: boolean;
  onOpen: (id: string) => void;
  onCreate: () => void;
  onCopy: (template: WorkflowTemplateSummary) => void;
}) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const matching = templates.filter(template => {
    const type = template.source === "builtin" ? builtinCategories[template.id] ?? "custom" : "custom";
    return (category === "all" || category === type)
      && `${template.id} ${template.name} ${template.description}`.toLowerCase().includes(query.trim().toLowerCase());
  });
  return <section className="workflow-library" aria-label="模板库">
    <header className="workflow-entry-heading">
      <h1>模板库</h1>
      <button className="workflow-save" onClick={onCreate} disabled={busy}><Plus size={15} />新建模板</button>
    </header>
    <div className="resource-toolbar">
      <SegmentedControl label="模板分类" value={category} options={categories} onChange={setCategory} />
      <ResourceSearch label="搜索模板" value={query} onChange={setQuery} />
    </div>
    <div className="workflow-library-grid">
      {matching.map(template => {
        const readOnly = template.source === "builtin" || template.source === "user";
        return <article key={template.id} aria-label={template.name} className={"workflow-library-card" + (active === template.id ? " active" : "")}>
          <div className="workflow-library-card-header">
            <b>{template.name}</b>
            {active === template.id ? <span className="workflow-library-card-tag active-tag">当前模板</span> : null}
          </div>
          <p>{template.description}</p>
          <span className="steps-label">{sourceLabel(template.source)}{readOnly ? " · 只读" : ""} · {template.steps.length} 个步骤</span>
          <div className="workflow-entry-actions">
            <button type="button" className="workflow-reset" onClick={() => onOpen(template.id)} disabled={busy}>{readOnly ? "预览" : "编辑"}</button>
            <button type="button" className="workflow-reset" onClick={() => onCopy(template)} disabled={busy}>复制为项目模板</button>
          </div>
        </article>;
      })}
    </div>
    {matching.length === 0 ? <p role="status">没有匹配的模板</p> : null}
  </section>;
}

type Entry = "library" | "designer" | "settings";
export type WorkflowLeaveState = { dirty: boolean; saving: boolean };

export function Workflows({ snapshot, focusTemplateId, leaveState, onLeave, onTemplateSaved, onSettingsSaved }: {
  snapshot: Snapshot | null;
  focusTemplateId?: string;
  leaveState: RefObject<WorkflowLeaveState>;
  onLeave: (action: () => void) => void;
  onTemplateSaved: (workspace: string, template: WorkflowTemplateSummary) => void;
  onSettingsSaved: (workspace: string, settings: WorkflowConfigSummary) => void;
}) {
  const [entry, setEntry] = useState<Entry>(focusTemplateId && snapshot?.workflowTemplates.some(item => item.id === focusTemplateId) ? "designer" : "library");
  const [templateId, setTemplateId] = useState(focusTemplateId);
  const [newTemplate, setNewTemplate] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copyError, setCopyError] = useState("");
  // The reload/close guard must see the committed form state before paint.
  useLayoutEffect(() => {
    leaveState.current = { dirty, saving };
    return () => { leaveState.current = { dirty: false, saving: false }; };
  }, [leaveState, dirty, saving]);
  if (!snapshot) return <Empty />;
  const workspace = snapshot.workspace.root;
  const templates = snapshot.workflowTemplates;
  const template = templates.find(item => item.id === templateId);
  const openDesigner = (id: string | undefined, create = false) => {
    setCopyError("");
    setTemplateId(id);
    setNewTemplate(create);
    setEntry("designer");
  };
  const copy = async (source: WorkflowTemplateSummary) => {
    setCopyError("");
    setSaving(true);
    try {
      const base = `${source.id.slice(0, 88)}-copy`;
      let id = base;
      for (let suffix = 2; templates.some(item => item.id === id); suffix++) id = `${base}-${suffix}`;
      const created = await window.afkDesktop.duplicateTemplate({ workspace, templateId: source.id, newTemplateId: id });
      onTemplateSaved(workspace, created);
      openDesigner(created.id);
    } catch (error) {
      setCopyError(error instanceof Error ? error.message : String(error));
    } finally { setSaving(false); }
  };
  return <div className="workflow-entry-page">
    <div className="workflow-entry-tabs">
      <SegmentedControl<Entry> label="工作流入口" value={entry} options={[
        { value: "library", label: "模板库" }, { value: "designer", label: "模板设计器" }, { value: "settings", label: "运行设置" },
      ]} disabled={saving} onChange={next => {
        if (next === entry) return;
        onLeave(() => {
          setCopyError("");
          setDirty(false);
          setNewTemplate(false);
          setEntry(next);
        });
      }} />
    </div>
    {copyError ? <p className="workflow-entry-error" role="alert">{copyError}</p> : null}
    {entry === "library" && <>
      {focusTemplateId && !template ? <p role="status">找不到定义 {focusTemplateId}。实例快照仍保留原始内容。</p> : null}
      <TemplateLibrary templates={templates} active={snapshot.workflow.templateName} busy={saving} onOpen={openDesigner} onCreate={() => openDesigner(undefined, true)} onCopy={item => void copy(item)} />
    </>}
    {entry === "designer" && (template || newTemplate ? <TemplateDesigner key={template?.id ?? "new"} workspace={workspace} template={template} saving={saving}
      onDirty={setDirty} onSaving={setSaving} onCopy={item => void copy(item)} onSaved={saved => {
        onTemplateSaved(workspace, saved);
        setDirty(false);
        openDesigner(saved.id);
      }} /> : <section className="workflow-entry-form"><p>从模板库打开模板，或新建一个项目模板。</p><button className="workflow-save" onClick={() => openDesigner(undefined, true)}>新建模板</button></section>)}
    {entry === "settings" && <WorkflowStudio workspace={workspace} settings={snapshot.workflow} templates={templates.map(item => ({ id: item.id, name: item.name }))}
      agentProviders={snapshot.registeredAgentProviders ?? snapshot.agentRuntimes.map(runtime => runtime.id === "claude" ? "claude-code" : runtime.id)}
      saving={saving} onDirty={setDirty} onSaving={setSaving} onSaved={saved => onSettingsSaved(workspace, saved)} />}
  </div>;
}
