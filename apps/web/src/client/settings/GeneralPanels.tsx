import { CheckCircle2 } from 'lucide-react';
import { PLUGINS } from '../pluginDeclarations.js';
import { pluginConfig } from '../pluginSettings.js';
import type { BrowserSettings, Theme } from '../pluginSettings.js';
import { SearchSelect } from '../SearchSelect.js';
import { ToggleSwitch } from '../ui/index.js';
import { SlotControls } from './PluginPanel.js';
import { EVENTS, PERSONAL_SCOPE, THEME_OPTIONS, type Page } from './shared.js';

export function ProfilePanel({
  draft,
  update,
  timezone,
  setTimezone,
  mobilePaired,
  setMobilePaired,
}: {
  draft: BrowserSettings;
  update: (next: BrowserSettings) => void;
  timezone: string;
  setTimezone: (tz: string) => void;
  mobilePaired: boolean;
  setMobilePaired: (paired: boolean) => void;
}) {
  return (
    <div className="afk-settings-stack">
      <div className="afk-ms-identity">
        <div className="afk-ms-identity-main">
          <span className="afk-ms-avatar" aria-hidden="true">SS</span>
          <div className="afk-ms-row-text">
            <strong>Shenggang Shu</strong>
            <small>@shenggangshu · 当前用户</small>
          </div>
        </div>
        <span className="afk-ms-identity-badge">当前账户</span>
      </div>
      <div className="afk-ms-section">
        <p className="afk-ms-section-label">基本偏好</p>
        <div className="afk-ms-card">
          <label className="afk-ms-row">
            <span className="afk-ms-row-text">
              <strong>显示名称</strong>
              <small>用于任务、通知和运行记录中的署名</small>
            </span>
            <input
              maxLength={80}
              value={draft.displayName}
              placeholder="输入显示名称"
              onChange={event => update({ ...draft, displayName: event.target.value })}
            />
          </label>
          <div className="afk-ms-row">
            <span className="afk-ms-row-text">
              <strong>显示时区</strong>
              <small>用于查看运行记录和通知时间</small>
            </span>
            <SearchSelect
              label="显示时区"
              align="end"
              value={timezone}
              onChange={setTimezone}
              options={[
                { value: 'Asia/Shanghai', label: 'Asia/Shanghai' },
                { value: 'UTC', label: 'UTC' },
                { value: 'America/New_York', label: 'America/New_York' },
              ]}
            />
          </div>
        </div>
      </div>
      <div className="afk-ms-section">
        <p className="afk-ms-section-label">设备</p>
        <div className="afk-ms-card">
          <div className="afk-ms-row">
            <span className="afk-ms-row-text">
              <strong>当前设备</strong>
              <small>Desktop · 此设备</small>
            </span>
            <span className="afk-ms-row-value">在线</span>
          </div>
          <div className="afk-ms-row">
            <span className="afk-ms-row-text">
              <strong>移动端配对</strong>
              <small>示例配对设备 · 手机</small>
            </span>
            <ToggleSwitch checked={mobilePaired} onChange={setMobilePaired} ariaLabel="移动端配对" />
          </div>
        </div>
      </div>
    </div>
  );
}

export function AppearancePanel({
  theme,
  draftTheme,
  setDraftTheme,
}: {
  theme: Theme;
  draftTheme?: Theme;
  setDraftTheme: (next?: Theme) => void;
}) {
  const activeTheme = draftTheme ?? theme;
  return (
    <div className="afk-ms-section">
      <p className="afk-ms-section-label">主题外观</p>
      <div className="afk-theme-grid" role="radiogroup" aria-label="主题">
        {THEME_OPTIONS.map(option => {
          const selected = activeTheme === option.value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              className="afk-theme-card"
              onClick={() => setDraftTheme(option.value === theme ? undefined : option.value)}
            >
              <div className="afk-theme-preview" data-mode={option.value} aria-hidden="true">
                <div className="afk-theme-preview-side"><span /><span /><span /></div>
                <div className="afk-theme-preview-body"><span /><span /><span /></div>
              </div>
              <div className="afk-theme-card-foot">
                <strong>{option.label}</strong>
                {selected && <CheckCircle2 size={14} aria-hidden="true" />}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function NotificationsPanel({
  draft,
  update,
  onNavigate,
}: {
  draft: BrowserSettings;
  update: (next: BrowserSettings) => void;
  onNavigate: (page: Page) => void;
}) {
  const hasPersonalChannel = PLUGINS.some(
    plugin => plugin.slots.includes('personal') && pluginConfig(draft, plugin).enabled,
  );
  return (
    <div className="afk-settings-stack">
      <div className="afk-ms-section">
        <p className="afk-ms-section-label">订阅事件</p>
        <div className="afk-ms-card">
          {EVENTS.map(item => (
            <div className="afk-ms-row" key={item.key}>
              <span className="afk-ms-row-text">
                <strong>{item.label}</strong>
                <small>{item.detail}</small>
              </span>
              <ToggleSwitch
                checked={draft.events.includes(item.key)}
                ariaLabel={item.label}
                onChange={checked =>
                  update({
                    ...draft,
                    events: checked
                      ? [...draft.events, item.key]
                      : draft.events.filter(existing => existing !== item.key),
                  })
                }
              />
            </div>
          ))}
        </div>
      </div>
      <div className="afk-ms-section">
        <p className="afk-ms-section-label">通知渠道</p>
        {hasPersonalChannel ? (
          <div className="afk-ms-card" style={{ padding: '12px 15px' }}>
            <SlotControls slot="personal" scope={PERSONAL_SCOPE} settings={draft} update={update} />
          </div>
        ) : (
          <div className="afk-ms-card">
            <div className="afk-ms-row">
              <span className="afk-ms-row-text">
                <strong>暂未启用通知渠道</strong>
                <small>可在插件管理中启用飞书等通知渠道</small>
              </span>
              <button type="button" className="afk-agents-text-action" onClick={() => onNavigate('plugins')}>
                插件管理
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function ExecutionPanel({
  draft,
  update,
  onNavigate,
}: {
  draft: BrowserSettings;
  update: (next: BrowserSettings) => void;
  onNavigate: (page: Page) => void;
}) {
  return (
    <div className="afk-ms-section">
      <p className="afk-ms-section-label">执行策略</p>
      <div className="afk-ms-card">
        <div className="afk-ms-row">
          <span className="afk-ms-row-text">
            <strong>执行前需要人工确认</strong>
            <small>启动 Agent 执行任务前暂停并等待确认</small>
          </span>
          <ToggleSwitch
            checked={draft.reviewBeforeRun}
            ariaLabel="执行前需要人工确认"
            onChange={reviewBeforeRun => update({ ...draft, reviewBeforeRun })}
          />
        </div>
        <div className="afk-ms-row">
          <span className="afk-ms-row-text">
            <strong>默认规划与执行 Agent</strong>
            <small>新对话的默认值可在 Agent 配置中调整</small>
          </span>
          <button type="button" className="afk-agents-text-action" onClick={() => onNavigate('agents')}>
            前往配置
          </button>
        </div>
      </div>
    </div>
  );
}
