import { ArrowLeft, Eye, EyeOff } from 'lucide-react';
import type { AgentConfig, BrowserSettings } from '../pluginSettings.js';
import { ToggleSwitch } from '../ui/index.js';
import {
  AgentGlyph,
  AgentPicker,
  getAgentConfig,
  LOCAL_AGENTS,
  StatusBadge,
  type LocalAgentDef,
  type Page,
} from './shared.js';

export function ServicePanel() {
  return (
    <div className="afk-ms-section">
      <p className="afk-ms-section-label">服务状态</p>
      <div className="afk-ms-card">
        <div className="afk-ms-row">
          <span className="afk-ms-row-text">
            <strong>运行模式</strong>
            <small>启动方式、监听地址及认证状态</small>
          </span>
          <StatusBadge tone="off">未检测</StatusBadge>
        </div>
        <div className="afk-ms-row">
          <span className="afk-ms-row-text">
            <strong>远程访问</strong>
            <small>Web 服务远程访问配置</small>
          </span>
          <span className="afk-ms-row-value">未启用</span>
        </div>
      </div>
    </div>
  );
}

export function AgentsPanel({
  draft,
  update,
  editingAgentId,
  setEditingAgentId,
  showApiKey,
  setShowApiKey,
  onNavigate,
}: {
  draft: BrowserSettings;
  update: (next: BrowserSettings) => void;
  editingAgentId?: string;
  setEditingAgentId: (id?: string) => void;
  showApiKey: boolean;
  setShowApiKey: (value: boolean | ((prev: boolean) => boolean)) => void;
  onNavigate: (page: Page) => void;
}) {
  const availableCount = LOCAL_AGENTS.filter(item => item.detected).length;
  const selectedAgent = editingAgentId ? LOCAL_AGENTS.find(item => item.id === editingAgentId) : undefined;

  const updateAgentConfig = (agent: LocalAgentDef, patch: Partial<AgentConfig>) => {
    const current = getAgentConfig(draft, agent);
    update({
      ...draft,
      agentConfigs: {
        ...(draft.agentConfigs ?? {}),
        [agent.id]: { ...current, ...patch },
      },
    });
  };

  const resetAgentConfig = (agent: LocalAgentDef) => {
    const nextConfigs = { ...(draft.agentConfigs ?? {}) };
    delete nextConfigs[agent.id];
    update({ ...draft, agentConfigs: nextConfigs });
  };

  if (selectedAgent) {
    const cfg = getAgentConfig(draft, selectedAgent);
    return (
      <section className="afk-agent-detail" aria-label={`${selectedAgent.label} 配置`}>
        <div className="afk-settings-page-head afk-settings-subhead">
          <button
            type="button"
            className="afk-settings-head-back"
            onClick={() => {
              setEditingAgentId(undefined);
              setShowApiKey(false);
            }}
          >
            <ArrowLeft size={15} aria-hidden="true" />
            <span>Agent 配置</span>
          </button>
          <span className="afk-settings-subhead-sep" aria-hidden="true">/</span>
          <span className="afk-settings-subhead-title">{selectedAgent.label}</span>
        </div>
        <div className="afk-agent-detail-head">
          <span className="afk-agent-icon afk-agent-icon-lg" data-tone={selectedAgent.tone} aria-hidden="true">
            <AgentGlyph id={selectedAgent.id} />
          </span>
          <div className="afk-agent-detail-title">
            <h4>{selectedAgent.label}</h4>
            <small>
              <code>{cfg.command.trim() || selectedAgent.command}</code> ·{' '}
              {cfg.model.trim() || selectedAgent.defaultModel || '使用默认模型'}
            </small>
          </div>
          <span className="afk-agent-status" data-available={selectedAgent.detected || undefined}>
            <i aria-hidden="true" />
            {selectedAgent.detected ? '可用' : '未发现'}
          </span>
        </div>
        <div className="afk-agent-detail-card">
          <div className="afk-agent-config-grid">
            <label>
              默认模型
              <input
                type="text"
                maxLength={120}
                placeholder={selectedAgent.defaultModel ?? '使用默认模型'}
                value={cfg.model}
                onChange={event => updateAgentConfig(selectedAgent, { model: event.target.value })}
              />
            </label>
            <label>
              CLI 命令路径
              <input
                type="text"
                maxLength={200}
                placeholder={selectedAgent.command}
                value={cfg.command}
                onChange={event => updateAgentConfig(selectedAgent, { command: event.target.value })}
              />
            </label>
            <label className="afk-agent-config-wide">
              Base URL
              <input
                type="url"
                maxLength={300}
                placeholder="https://api.example.com/v1（留空使用默认端点）"
                value={cfg.baseUrl}
                onChange={event => updateAgentConfig(selectedAgent, { baseUrl: event.target.value })}
              />
            </label>
            <label className="afk-agent-config-wide">
              API Key
              <div className="afk-agent-secret-input">
                <input
                  type={showApiKey ? 'text' : 'password'}
                  autoComplete="off"
                  maxLength={256}
                  placeholder="填写 API Key 或环境变量引用"
                  value={cfg.apiKey}
                  onChange={event => updateAgentConfig(selectedAgent, { apiKey: event.target.value })}
                />
                <button
                  type="button"
                  className="afk-icon"
                  aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                  onClick={() => setShowApiKey(value => !value)}
                >
                  {showApiKey ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                </button>
              </div>
            </label>
            <label className="afk-agent-config-wide">
              额外启动参数
              <input
                type="text"
                maxLength={400}
                placeholder="例如：--model gpt-5-codex"
                value={cfg.args}
                onChange={event => updateAgentConfig(selectedAgent, { args: event.target.value })}
              />
            </label>
          </div>
          <div className="afk-agent-config-foot">
            <ToggleSwitch
              checked={cfg.enabled}
              label="启用此 Agent"
              onChange={enabled => updateAgentConfig(selectedAgent, { enabled })}
            />
            <button type="button" className="afk-agents-text-action" onClick={() => resetAgentConfig(selectedAgent)}>
              恢复默认
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <div className="afk-agents-view">
      <div className="afk-agents-defaults">
        <AgentPicker label="任务规划 Agent" value={draft.planner} onChange={planner => update({ ...draft, planner })} />
        <AgentPicker label="默认执行 Agent" value={draft.executor} onChange={executor => update({ ...draft, executor })} />
      </div>
      <div className="afk-agents-section-head">
        <div className="afk-agents-section-title">
          <h4>本机 Agent</h4>
          <small>{availableCount} / {LOCAL_AGENTS.length} 可用</small>
        </div>
        <button type="button" className="afk-agents-text-action" onClick={() => onNavigate('plugins')}>
          插件管理
        </button>
      </div>
      <ul className="afk-list afk-agents-list" aria-label="本机 Agent 列表">
        {LOCAL_AGENTS.map(agent => {
          const cfg = getAgentConfig(draft, agent);
          const displayedCommand = cfg.command.trim() || agent.command;
          const displayedModel = cfg.model.trim() || agent.defaultModel || '使用默认模型';
          return (
            <li key={agent.id} className="afk-agent-item">
              <div className="afk-agent-row">
                <span className="afk-agent-icon" data-tone={agent.tone} aria-hidden="true">
                  <AgentGlyph id={agent.id} />
                </span>
                <div className="afk-agent-info">
                  <strong>{agent.label}</strong>
                  <span className="afk-agent-meta">
                    <code>{displayedCommand}</code> · {displayedModel}
                  </span>
                </div>
                <span className="afk-agent-status" data-available={agent.detected || undefined}>
                  <i aria-hidden="true" />
                  {agent.detected ? '可用' : '未发现'}
                </span>
                <button
                  type="button"
                  className="afk-agents-text-action afk-agent-action"
                  onClick={() => {
                    setShowApiKey(false);
                    setEditingAgentId(agent.id);
                  }}
                >
                  {agent.detected ? '配置' : '详情'}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
