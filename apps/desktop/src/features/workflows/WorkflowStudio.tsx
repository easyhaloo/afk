import { useLayoutEffect, useState } from "react";
import type { WorkflowConfigSummary, WorkflowRunSettings } from "../../../shared/ipc-contract.js";
import { SelectMenu } from "../../components/SelectMenu.js";

function runSettings({ canvasNodes: _legacyCanvas, ...settings }: WorkflowConfigSummary): WorkflowRunSettings {
  return settings;
}

export function WorkflowStudio({ workspace, settings, templates, agentProviders, saving, onDirty, onSaving, onSaved }: {
  workspace: string;
  settings: WorkflowConfigSummary;
  templates: { id: string; name: string }[];
  agentProviders: string[];
  saving: boolean;
  onDirty: (dirty: boolean) => void;
  onSaving: (saving: boolean) => void;
  onSaved: (settings: WorkflowConfigSummary) => void;
}) {
  const baseline = runSettings(settings);
  const [draft, setDraft] = useState<WorkflowRunSettings>(() => baseline);
  const [error, setError] = useState("");
  const dirty = JSON.stringify(draft) !== JSON.stringify(baseline);
  useLayoutEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  const patch = (changes: Partial<WorkflowRunSettings>) => {
    setDraft(value => ({ ...value, ...changes }));
    setError("");
  };
  const codex = (changes: Partial<WorkflowRunSettings["codex"]>) => patch({ codex: { ...draft.codex, ...changes } });
  const save = async () => {
    onSaving(true);
    setError("");
    try {
      const saved = await window.afkDesktop.saveWorkflow(workspace, draft);
      setDraft(runSettings(saved));
      onSaved(saved);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { onSaving(false); }
  };
  const text = (label: string, value: string | undefined, onChange: (value: string) => void) =>
    <label className="workflow-field"><span>{label}</span><input value={value ?? ""} onChange={event => onChange(event.target.value)} /></label>;
  const number = (label: string, value: number, onChange: (value: number) => void) =>
    <label className="workflow-field"><span>{label}</span><input type="number" step="any" value={value} onChange={event => onChange(Number(event.target.value))} /></label>;
  const select = (label: string, value: string, options: { value: string; label: string }[], onChange: (value: string) => void, search?: string) =>
    <div className="workflow-field"><span>{label}</span><SelectMenu label={label} value={value} options={options} onChange={onChange} disabled={saving} search={search ? { label: search } : undefined} /></div>;
  const values = (options: string[]) => options.map(value => ({ value, label: value }));
  const providers = values([...new Set([...agentProviders, draft.agentDefault])]);
  const templateOptions = [{ value: "", label: "自动选择" }, ...templates.map(item => ({ value: item.id, label: item.name }))];
  if (draft.templateName && !templateOptions.some(option => option.value === draft.templateName)) {
    templateOptions.push({ value: draft.templateName, label: `${draft.templateName}（未找到）` });
  }
  return <section aria-label="运行设置">
    <header className="workflow-entry-heading">
      <h1>运行设置</h1>
      <div className="workflow-entry-actions">
        {dirty && <span className="workflow-dirty">未保存</span>}
        <button className="workflow-reset" disabled={!dirty || saving} onClick={() => { setDraft(baseline); setError(""); }}>还原</button>
        <button className="workflow-save" disabled={!dirty || saving} onClick={() => void save()}>{saving ? "保存中…" : "保存运行设置"}</button>
      </div>
    </header>
    {error && <p className="workflow-entry-error" role="alert">{error}</p>}
    <div className="workflow-entry-form">
      <fieldset className="workflow-form-fields" disabled={saving}>
        <legend>执行环境</legend>
        {select("默认模板", draft.templateName ?? "", templateOptions, value => patch({ templateName: value || undefined }), "搜索运行模板")}
        {select("默认 Agent", draft.agentDefault, providers, value => patch({ agentDefault: value }), "搜索默认 Agent")}
        {text("tmux 会话", draft.tmuxSession, value => patch({ tmuxSession: value }))}
        <div className="workflow-field-row">{text("目标分支", draft.targetBranch, value => patch({ targetBranch: value }))}{text("基准分支", draft.baseBranch, value => patch({ baseBranch: value }))}</div>
      </fieldset>
      <fieldset className="workflow-form-fields" disabled={saving}>
        <legend>重试与超时</legend>
        {number("最大重试", draft.maxRetries, value => patch({ maxRetries: value }))}
        {number("工作流超时（分钟）", draft.hardTimeoutMs / 60_000, value => patch({ hardTimeoutMs: Math.round(value * 60_000) }))}
        {number("完成等待（ms）", draft.completionTimeoutMs, value => patch({ completionTimeoutMs: value }))}
        {number("单次执行 Token 阈值", draft.contextThreshold, value => patch({ contextThreshold: value }))}
        {number("最大交接次数", draft.maxHandoffs, value => patch({ maxHandoffs: value }))}
      </fieldset>
      <fieldset className="workflow-form-fields" disabled={saving}>
        <legend>Codex</legend>
        {select("Codex 传输", draft.codex.transport, values(["auto", "exec", "app-server"]), value => codex({ transport: value }))}
        {select("Codex 鉴权", draft.codex.auth, values(["auto", "chatgpt", "api"]), value => codex({ auth: value }))}
        {text("模型提供方", draft.codex.provider, value => codex({ provider: value }))}
        {text("Profile", draft.codex.profile, value => codex({ profile: value || undefined }))}
        {text("App Server", draft.codex.endpoint, value => codex({ endpoint: value || undefined }))}
        {text("Token 环境变量", draft.codex.authTokenEnv, value => codex({ authTokenEnv: value || undefined }))}
        {number("Codex 启动超时（ms）", draft.codex.startupTimeoutMs, value => codex({ startupTimeoutMs: value }))}
      </fieldset>
    </div>
  </section>;
}
