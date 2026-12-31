import { useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { Bell, Bot, Database, Monitor, Search, Server, Settings2, UserRound, Wrench, X } from 'lucide-react';
import type { Connector, Snapshot } from '../../model.js';
import { updateConnector } from '../api.js';
import { parseSettings, useSettingsRaw } from '../pluginSettings.js';
import type { Agent, AgentConfig, BrowserSettings } from '../pluginSettings.js';
import { SearchSelect } from '../SearchSelect.js';
import { ConsoleIcon } from '../ConsoleIcon.js';
import { Badge, ToggleSwitch } from '../ui/index.js';
import { connectorCleanTitle, connectorIconKind, type HealthTone } from './connectorHelpers.js';

export const NAV = [
  {
    group: '个人设置',
    items: [
      { id: 'profile', label: '个人资料', icon: UserRound },
      { id: 'appearance', label: '界面偏好', icon: Monitor },
      { id: 'notifications', label: '通知设置', icon: Bell },
    ],
  },
  { group: '智能体', items: [{ id: 'agents', label: 'Agent 配置', icon: Bot }] },
  {
    group: '系统设置',
    items: [
      { id: 'execution', label: '执行与规划', icon: Settings2 },
      { id: 'sources', label: '数据源', icon: Database },
      { id: 'connectors', label: '连接器', icon: () => <ConsoleIcon name="connectors" /> },
      { id: 'service', label: 'Web 服务', icon: Server },
      { id: 'plugins', label: '插件管理', icon: Wrench },
    ],
  },
] as const;

export type NavItem = (typeof NAV)[number]['items'][number];
export type Page = NavItem['id'];
export type SettingsPage = Page;
export const PAGE_ITEMS = NAV.flatMap<NavItem>(group => group.items);

export const EVENTS = [
  { key: 'review_requested', label: '待我评审', detail: '任务等待人工确认或 PR 评审时通知' },
  { key: 'run_failed', label: '运行失败', detail: '执行异常中断或超时时通知' },
  { key: 'run_completed', label: '执行完成', detail: '任务执行完毕并产出结果时通知' },
] as const;

export const AGENT_OPTIONS = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
] as const;

export const THEME_OPTIONS = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
] as const;

export const PERSONAL_SCOPE = 'self';

export interface LocalAgentDef {
  id: string;
  label: string;
  command: string;
  defaultModel?: string;
  detected: boolean;
  tone: 'codex' | 'claude' | 'opencode' | 'cursor' | 'pi' | 'copilot';
}

export const LOCAL_AGENTS: readonly LocalAgentDef[] = [
  { id: 'codex', label: 'Codex', command: 'codex', defaultModel: 'gpt-5-codex', detected: true, tone: 'codex' },
  { id: 'claude', label: 'Claude Code', command: 'claude', defaultModel: 'claude-sonnet-4-5', detected: true, tone: 'claude' },
  { id: 'opencode', label: 'OpenCode', command: 'opencode', defaultModel: 'open-code-default', detected: true, tone: 'opencode' },
  { id: 'cursor', label: 'Cursor', command: 'cursor-agent', detected: false, tone: 'cursor' },
  { id: 'pi', label: 'Pi', command: 'pi', detected: false, tone: 'pi' },
  { id: 'copilot', label: 'Copilot', command: 'copilot', detected: false, tone: 'copilot' },
] as const;

export function AgentGlyph({ id }: { id: string }) {
  switch (id) {
    case 'codex':
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4z" />
          <path d="m9.2 9.4 2.6 2.6-2.6 2.6" />
          <path d="M13 14.6h2.6" />
        </svg>
      );
    case 'claude':
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m12 3 2.1 6.3L20.5 11.4l-6.4 2.1L12 20l-2.1-6.5L3.5 11.4l6.4-2.1z" />
        </svg>
      );
    case 'opencode':
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m8.5 8-4 4 4 4" />
          <path d="m15.5 8 4 4-4 4" />
          <path d="m13.5 5.5-3 13" />
        </svg>
      );
    case 'cursor':
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m12 3 7.5 4.3v9.4L12 21l-7.5-4.3V7.3z" />
          <path d="m12 12 7.5-4.7M12 12v9M12 12 4.5 7.3" />
        </svg>
      );
    case 'pi':
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M5 7h14" />
          <path d="M9 7v11" />
          <path d="M15 7v8.5a2.5 2.5 0 0 0 2.5 2.5" />
        </svg>
      );
    case 'copilot':
      return (
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M7.5 10.5A4.5 4.5 0 0 1 12 6a4.5 4.5 0 0 1 4.5 4.5v1a3.5 3.5 0 0 1 3 3.5 2.5 2.5 0 0 1-2.5 2.5H7A2.5 2.5 0 0 1 4.5 15a3.5 3.5 0 0 1 3-3.5z" />
          <circle cx="9.8" cy="13.5" r="1" fill="currentColor" stroke="none" />
          <circle cx="14.2" cy="13.5" r="1" fill="currentColor" stroke="none" />
        </svg>
      );
    default:
      return null;
  }
}

export function getAgentConfig(settings: BrowserSettings, agent: LocalAgentDef): AgentConfig {
  const existing = settings.agentConfigs?.[agent.id];
  return {
    model: existing?.model ?? '',
    baseUrl: existing?.baseUrl ?? '',
    apiKey: existing?.apiKey ?? '',
    command: existing?.command ?? '',
    args: existing?.args ?? '',
    enabled: existing?.enabled ?? agent.detected,
  };
}

/** Planning preference for a new conversation. Existing conversation and manual choices belong to Chat. */
export function useDefaultPlannerAgent(_snapshot: Snapshot): Agent {
  return parseSettings(useSettingsRaw()).planner;
}

export function StatusBadge({ tone, children }: { tone: HealthTone; children: ReactNode }) {
  return <Badge tone={tone} showToneIcon>{children}</Badge>;
}

export function ConnectorGlyph({
  connector,
}: {
  connector: Pick<Connector, 'provider' | 'providerPluginId' | 'host' | 'connectorKind'>;
}) {
  const kind = connectorIconKind(connector);
  return (
    <span className="afk-connector-icon" data-kind={kind} aria-hidden="true">
      {kind !== 'other' && kind !== 'mcp'
        ? <ConsoleIcon name={kind} size={18} />
        : kind === 'mcp'
          ? <Wrench size={15} />
          : <ConsoleIcon name="connectors" size={15} />}
    </span>
  );
}

export function SettingsSearch({
  label,
  placeholder,
  value,
  onChange,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="afk-search">
      <Search size={16} aria-hidden="true" />
      <input
        ref={input}
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={event => onChange(event.target.value)}
      />
      {value && (
        <button
          type="button"
          className="afk-icon"
          aria-label={`清空${label}`}
          onClick={() => {
            onChange('');
            input.current?.focus();
          }}
        >
          <X size={14} />
        </button>
      )}
    </div>
  );
}

export type SetConnectors = Dispatch<SetStateAction<Connector[]>>;

export function ConnectorToggle({
  connector,
  setConnectors,
  onError,
  onEnabled,
}: {
  connector: Connector;
  setConnectors: SetConnectors;
  onError: (error?: string) => void;
  onEnabled?: () => void;
}) {
  const [saving, setSaving] = useState(false);
  async function toggle(enabled: boolean) {
    setSaving(true);
    onError();
    const replace = (next: Connector) => setConnectors(list => list.map(item => (item.id === next.id ? next : item)));
    if (!enabled) replace({ ...connector, enabled });
    try {
      const updated = await updateConnector(connector.id, { enabled });
      replace(updated);
      if (enabled && updated.enabled) onEnabled?.();
    } catch {
      if (!enabled) replace(connector);
      onError('更新连接器状态失败，请重试。');
    } finally {
      setSaving(false);
    }
  }
  return (
    <ToggleSwitch
      checked={connector.enabled !== false}
      disabled={saving}
      ariaLabel={`启用 ${connectorCleanTitle(connector)}`}
      onChange={toggle}
    />
  );
}

export function SettingsPicker(props: Parameters<typeof SearchSelect>[0]) {
  return (
    <div className="afk-settings-picker">
      <span>{props.label}</span>
      <SearchSelect {...props} />
    </div>
  );
}

export function AgentPicker({
  label,
  value,
  onChange,
}: {
  label: string;
  value: Agent;
  onChange: (agent: Agent) => void;
}) {
  return (
    <SettingsPicker
      label={label}
      options={AGENT_OPTIONS}
      value={value}
      onChange={next => {
        const agent = AGENT_OPTIONS.find(option => option.value === next);
        if (agent) onChange(agent.value);
      }}
    />
  );
}
