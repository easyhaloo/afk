import { useEffect, useState } from "react";
import { Check, KeyRound, Plus, Save, Trash2 } from "lucide-react";
import type { AgentConfig, AgentConfigProvider, AgentConfigSaveInput } from "../../../shared/agent-config-contract.js";
import "./agent-config.css";

type Draft = Omit<AgentConfigSaveInput, "clearApiKey"> & { clearApiKey: boolean };

const providers: Array<{ value: AgentConfigProvider; label: string }> = [
  { value: "claude-code", label: "Claude Code" },
  { value: "codex", label: "Codex" },
  { value: "custom", label: "自定义 Agent" },
];

const emptyDraft = (): Draft => ({ id: "", label: "", provider: "custom", model: "", baseUrl: "", apiKey: "", clearApiKey: false });

function draftFromConfig(config: AgentConfig): Draft {
  return { id: config.id, label: config.label, provider: config.provider, model: config.model, baseUrl: config.baseUrl ?? "", apiKey: "", clearApiKey: false };
}

export function AgentConfigSettings() {
  const [configs, setConfigs] = useState<AgentConfig[]>([]);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [selectedId, setSelectedId] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = async () => {
    setLoading(true);
    try {
      const next = await window.afkDesktop.agents.list();
      setConfigs(next);
      if (selectedId) {
        const selected = next.find(config => config.id === selectedId);
        if (selected) setDraft(draftFromConfig(selected));
      } else if (next[0]) {
        setSelectedId(next[0].id);
        setDraft(draftFromConfig(next[0]));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const select = (config: AgentConfig) => {
    setSelectedId(config.id);
    setDraft(draftFromConfig(config));
    setError("");
    setNotice("");
  };

  const add = () => {
    setSelectedId("");
    setDraft(emptyDraft());
    setError("");
    setNotice("");
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const saved = await window.afkDesktop.agents.save({ ...draft, ...(draft.apiKey ? { apiKey: draft.apiKey } : {}), ...(draft.clearApiKey ? { clearApiKey: true } : {}) });
      setConfigs(current => [...current.filter(config => config.id !== saved.id), saved].sort((left, right) => left.label.localeCompare(right.label, "zh-CN")));
      setSelectedId(saved.id);
      setDraft(draftFromConfig(saved));
      setNotice("已保存");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!selectedId || !window.confirm("删除这个 Agent 配置？")) return;
    setError("");
    try {
      await window.afkDesktop.agents.remove(selectedId);
      const next = configs.filter(config => config.id !== selectedId);
      setConfigs(next);
      setSelectedId(next[0]?.id ?? "");
      setDraft(next[0] ? draftFromConfig(next[0]) : emptyDraft());
      setNotice("已删除");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return <section className="settings-section agent-config-settings" aria-label="Agent 配置">
    <header><b>Agent 配置</b><small>为对话和工作流保存模型连接参数。API Key 只在本机加密保存，不会回传到界面。</small></header>
    <div className="agent-config-layout">
      <div className="agent-config-list" aria-label="已配置 Agent">
        <div className="agent-config-list-heading"><span>{loading ? "正在读取…" : `${configs.length} 个配置`}</span><button type="button" className="icon-button" aria-label="新增 Agent 配置" title="新增 Agent 配置" onClick={add}><Plus size={15} /></button></div>
        {configs.map(config => <button type="button" key={config.id} className={`agent-config-row${selectedId === config.id ? " selected" : ""}`} onClick={() => select(config)}><span className={`agent-config-provider ${config.provider}`} aria-hidden="true" /> <span><b>{config.label}</b><small>{config.model}</small></span><em>{config.hasApiKey ? <KeyRound size={12} aria-label="已配置 API Key" /> : null}</em></button>)}
        {!configs.length && !loading ? <p className="agent-config-empty">还没有配置，点击右上角加号开始。</p> : null}
      </div>
      <form className="agent-config-form" onSubmit={save}>
        <div className="agent-config-form-heading"><div><b>{selectedId ? "编辑 Agent" : "新增 Agent"}</b><small>模型设置会用于后续对话和执行任务。</small></div>{selectedId ? <button type="button" className="icon-button danger" aria-label="删除当前 Agent 配置" title="删除当前 Agent 配置" onClick={() => void remove()}><Trash2 size={14} /></button> : null}</div>
        <label>配置 ID<input value={draft.id} disabled={!!selectedId} placeholder="例如 claude-main" onChange={event => setDraft(current => ({ ...current, id: event.target.value }))} /></label>
        <label>显示名称<input value={draft.label} placeholder="例如 Claude 主账号" onChange={event => setDraft(current => ({ ...current, label: event.target.value }))} /></label>
        <label>Agent 类型<select value={draft.provider} onChange={event => setDraft(current => ({ ...current, provider: event.target.value as AgentConfigProvider }))}>{providers.map(provider => <option key={provider.value} value={provider.value}>{provider.label}</option>)}</select></label>
        <label>模型<input value={draft.model} placeholder="例如 claude-sonnet-4-5" onChange={event => setDraft(current => ({ ...current, model: event.target.value }))} /></label>
        <label>Base URL <span>可选</span><input type="url" value={draft.baseUrl} placeholder="https://api.example.com/v1" onChange={event => setDraft(current => ({ ...current, baseUrl: event.target.value }))} /></label>
        <label>API Key <span>留空表示保持当前值</span><input type="password" value={draft.apiKey} autoComplete="new-password" placeholder={selectedId && configs.find(config => config.id === selectedId)?.hasApiKey ? "已安全保存，输入新值可替换" : "输入 API Key"} onChange={event => setDraft(current => ({ ...current, apiKey: event.target.value, clearApiKey: false }))} /></label>
        {selectedId && configs.find(config => config.id === selectedId)?.hasApiKey ? <label className="agent-config-checkbox"><input type="checkbox" checked={draft.clearApiKey} onChange={event => setDraft(current => ({ ...current, clearApiKey: event.target.checked, apiKey: "" }))} />移除已保存的 API Key</label> : null}
        {error ? <p className="agent-config-feedback error" role="alert">{error}</p> : null}
        {notice ? <p className="agent-config-feedback success" role="status"><Check size={13} />{notice}</p> : null}
        <button type="submit" className="agent-config-save" disabled={saving}><Save size={14} />{saving ? "保存中…" : "保存配置"}</button>
      </form>
    </div>
  </section>;
}
