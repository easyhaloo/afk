import { ArrowUp, Check, ChevronRight, GitBranch, ListChecks, Paperclip, Plus, Puzzle, Search, ShieldCheck, Square, Terminal, X } from 'lucide-react';
import type { Connector, Project, Task } from '../../model.js';
import type { AgentToolMode, Conversation, PlanItem } from '../../chatTypes.js';
import { ConsoleIcon } from '../ConsoleIcon.js';
import { SearchSelect } from '../SearchSelect.js';
import type { SetConnectors } from '../Settings.js';
import { ConnectorIcon, ConnectorSubmenu, ProviderIcon } from './ConnectorMenu.js';
import {
  agentOptions,
  BUILTIN_SKILLS,
  connectorDisplayName,
  displayRepoId,
  referenceId,
  shouldSubmitOnEnter,
  suggestions,
  type ChatRequest,
  type Selection,
} from './helpers.js';

export function ComposerAction({ canSend, onStop }: { canSend: boolean; onStop?: () => void }) {
  const state = onStop ? 'running' : canSend ? 'ready' : 'disabled';
  return onStop ? (
    <button
      type="button"
      className="afk-chat-send"
      data-state={state}
      aria-busy="true"
      aria-label="停止生成"
      title="停止生成"
      onClick={event => {
        // React reuses this node as a submit button before the click's default action.
        event.preventDefault();
        onStop();
      }}
    >
      <Square size={14} fill="currentColor" aria-hidden="true" />
    </button>
  ) : (
    <button
      type="submit"
      className="afk-chat-send"
      data-state={state}
      aria-label="发送"
      title="Enter 发送，Shift + Enter 换行"
      disabled={!canSend}
    >
      <ArrowUp size={21} aria-hidden="true" />
    </button>
  );
}

export function Composer({
  conversation,
  selection,
  setSelection,
  landing,
  digest,
  items,
  draft,
  setDraft,
  busy,
  checkingOutcome,
  locked,
  canSend,
  request,
  agent,
  inputRef,
  messageId,
  settingsId,
  scopeAnchorRef,
  fileInputRef,
  settings,
  setSettings,
  scopeView,
  setScopeView,
  allProjects,
  projects,
  matchingProjects,
  chosen,
  references,
  scopedTasks,
  matchingIssues,
  issueInput,
  setIssueInput,
  issueError,
  setIssueError,
  projectSearch,
  setProjectSearch,
  skillSearch,
  setSkillSearch,
  matchingSkills,
  selectedSkills,
  toggleSkill,
  attachedFiles,
  setAttachedFiles,
  allConnectors,
  connectors,
  activeConnectors,
  connectorIds,
  toggleConnector,
  setConnectors,
  toolMode,
  setToolMode,
  toolModeOpen,
  setToolModeOpen,
  toolModeRef,
  changeProject,
  addReference,
  onSend,
  onStop,
  onNavigate,
  onOpenSettings,
}: {
  conversation: Conversation;
  selection: Selection;
  setSelection: (next: Selection) => void;
  landing: boolean;
  digest?: string;
  items: PlanItem[];
  draft: string;
  setDraft: (value: string) => void;
  busy: boolean;
  checkingOutcome: boolean;
  locked: boolean;
  canSend: boolean;
  request: ChatRequest['action'] | null;
  agent: 'claude' | 'codex';
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  messageId: string;
  settingsId: string;
  scopeAnchorRef: React.RefObject<HTMLDivElement | null>;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  settings: boolean;
  setSettings: (open: boolean) => void;
  scopeView: 'root' | 'repos' | 'issues' | 'skills' | 'connectors' | 'picker';
  setScopeView: (view: 'root' | 'repos' | 'issues' | 'skills' | 'connectors' | 'picker') => void;
  allProjects: Project[];
  projects: Project[];
  matchingProjects: Project[];
  chosen: string[];
  references: string[];
  scopedTasks: Task[];
  matchingIssues: Task[];
  issueInput: string;
  setIssueInput: (value: string) => void;
  issueError: string;
  setIssueError: (value: string) => void;
  projectSearch: string;
  setProjectSearch: (value: string) => void;
  skillSearch: string;
  setSkillSearch: (value: string) => void;
  matchingSkills: readonly (typeof BUILTIN_SKILLS)[number][];
  selectedSkills: string[];
  toggleSkill: (id: string) => void;
  attachedFiles: Array<{ name: string; size: number }>;
  setAttachedFiles: React.Dispatch<React.SetStateAction<Array<{ name: string; size: number }>>>;
  allConnectors: Connector[];
  connectors: Connector[];
  activeConnectors: Connector[];
  connectorIds: string[];
  toggleConnector: (id: string) => void;
  setConnectors: SetConnectors;
  toolMode: AgentToolMode;
  setToolMode: (mode: AgentToolMode) => void;
  toolModeOpen: boolean;
  setToolModeOpen: React.Dispatch<React.SetStateAction<boolean>>;
  toolModeRef: React.RefObject<HTMLDivElement | null>;
  changeProject: (project: string, checked: boolean) => void;
  addReference: (id: string) => void;
  onSend: () => void;
  onStop: () => void;
  onNavigate?: (page: 'tasks' | 'projects' | 'workflow' | 'connectors') => void;
  onOpenSettings?: (section: string, connector?: Connector) => void;
}) {
  const activeSubmenu = scopeView !== 'root' ? scopeView : undefined;
  const picker = scopeView === 'picker';
  const hasContextChips = Boolean(chosen.length || references.length || selectedSkills.length || attachedFiles.length);
  const placeholder = landing
    ? '描述你想完成的任务，或点 + 添加仓库、技能与文件…'
    : digest
      ? '补充修改，或直接发送“确认创建”授权写入…'
      : items.length
        ? '继续讨论、修改卡片，或让 AI 调整方案…'
        : '回复选择题或补充细节…';

  const scopeCard = settings && (
    <div
      id={settingsId}
      className="afk-chat-popover-wrap"
      role="dialog"
      aria-label={picker ? '连接器' : '添加上下文与能力'}
      onMouseLeave={picker ? undefined : () => setScopeView('root')}
    >
      {!picker && (
        <div className="afk-chat-menu-panel" role="menu">
          <button
            type="button"
            className="afk-chat-menu-item"
            role="menuitem"
            data-active={activeSubmenu === 'repos' || undefined}
            onMouseEnter={() => { setProjectSearch(''); setScopeView('repos'); }}
            onFocus={() => { setProjectSearch(''); setScopeView('repos'); }}
            onClick={() => { setProjectSearch(''); setScopeView('repos'); }}
          >
            <GitBranch size={16} aria-hidden="true" />
            <span>代码仓库</span>
            {chosen.length > 0 && <small className="afk-chat-menu-count">{chosen.length}</small>}
            <ChevronRight size={14} className="afk-chat-menu-arrow" aria-hidden="true" />
          </button>
          <button
            type="button"
            className="afk-chat-menu-item"
            role="menuitem"
            data-active={activeSubmenu === 'connectors' || undefined}
            onMouseEnter={() => setScopeView('connectors')}
            onFocus={() => setScopeView('connectors')}
            onClick={() => setScopeView('connectors')}
          >
            <ConsoleIcon name="connectors" />
            <span>连接器</span>
            {(activeConnectors.length > 0 || connectors.length > 0) && (
              <small className="afk-chat-menu-count">{activeConnectors.length || connectors.length}</small>
            )}
            <ChevronRight size={14} className="afk-chat-menu-arrow" aria-hidden="true" />
          </button>
          <div className="afk-chat-menu-sep" role="separator" />
          <button
            type="button"
            className="afk-chat-menu-item"
            role="menuitem"
            data-active={activeSubmenu === 'skills' || undefined}
            onMouseEnter={() => { setSkillSearch(''); setScopeView('skills'); }}
            onFocus={() => { setSkillSearch(''); setScopeView('skills'); }}
            onClick={() => { setSkillSearch(''); setScopeView('skills'); }}
          >
            <Puzzle size={16} aria-hidden="true" />
            <span>使用技能</span>
            {selectedSkills.length > 0 && <small className="afk-chat-menu-count">{selectedSkills.length}</small>}
            <ChevronRight size={14} className="afk-chat-menu-arrow" aria-hidden="true" />
          </button>
          <button
            type="button"
            className="afk-chat-menu-item"
            role="menuitem"
            data-active={activeSubmenu === 'issues' || undefined}
            disabled={!chosen.length}
            onMouseEnter={() => { if (chosen.length) setScopeView('issues'); }}
            onFocus={() => { if (chosen.length) setScopeView('issues'); }}
            onClick={() => setScopeView('issues')}
          >
            <ListChecks size={16} aria-hidden="true" />
            <span>引用已有 Issue</span>
            {references.length > 0 && <small className="afk-chat-menu-count">{references.length}</small>}
            <ChevronRight size={14} className="afk-chat-menu-arrow" aria-hidden="true" />
          </button>
          <div className="afk-chat-menu-sep" role="separator" />
          <button
            type="button"
            className="afk-chat-menu-item"
            role="menuitem"
            onMouseEnter={() => setScopeView('root')}
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip size={16} aria-hidden="true" />
            <span>本地文件</span>
          </button>
        </div>
      )}
      {activeSubmenu === 'repos' && (
        <div key="repos" className="afk-chat-submenu-panel" aria-label="代码仓库列表">
          <div className="afk-chat-submenu-scroll">
            {matchingProjects.length ? (
              <ul className="afk-list afk-chat-submenu-list">
                {matchingProjects.map(project => {
                  const checked = chosen.includes(project.id);
                  const lockedProject = items.length > 0 && conversation.projects.includes(project.id);
                  return (
                    <li key={project.id}>
                      <button
                        type="button"
                        className="afk-chat-popover-row"
                        data-checked={checked || undefined}
                        title={project.id}
                        disabled={lockedProject}
                        onClick={() => changeProject(project.id, !checked)}
                      >
                        <ProviderIcon platform={project.platform} />
                        <span className="afk-chat-popover-row-text">
                          <strong>{project.name}</strong>
                          <small>{displayRepoId(project.id)}</small>
                        </span>
                        {checked && <Check size={14} className="afk-chat-popover-check" aria-hidden="true" />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="afk-subtle afk-chat-popover-empty" role="status">
                {projects.length ? '没有匹配的仓库。' : '当前没有可用的 GitHub 或 GitLab 仓库。'}
              </p>
            )}
          </div>
          {items.length > 0 && <p className="afk-chat-popover-foot">已有方案可扩大范围，缩小范围请新开会话。</p>}
          {projects.length > 0 && (
            <div className="afk-chat-bottom-search">
              <Search size={14} aria-hidden="true" />
              <input
                type="search"
                aria-label="搜索仓库范围"
                placeholder="搜索仓库"
                value={projectSearch}
                onChange={event => setProjectSearch(event.target.value)}
              />
            </div>
          )}
        </div>
      )}
      {activeSubmenu === 'skills' && (
        <div key="skills" className="afk-chat-submenu-panel" aria-label="使用技能">
          <div className="afk-chat-submenu-scroll">
            {matchingSkills.length ? (
              <ul className="afk-list afk-chat-submenu-list">
                {matchingSkills.map(skill => {
                  const checked = selectedSkills.includes(skill.id);
                  return (
                    <li key={skill.id}>
                      <button
                        type="button"
                        className="afk-chat-popover-row"
                        data-checked={checked || undefined}
                        onClick={() => toggleSkill(skill.id)}
                      >
                        <Puzzle size={15} aria-hidden="true" />
                        <span className="afk-chat-popover-row-text">
                          <strong>{skill.label}</strong>
                          <small>{skill.detail}</small>
                        </span>
                        {checked && <Check size={14} className="afk-chat-popover-check" aria-hidden="true" />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="afk-subtle afk-chat-popover-empty">没有匹配的技能。</p>
            )}
          </div>
          <div className="afk-chat-bottom-search">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label="搜索技能"
              placeholder="搜索技能"
              value={skillSearch}
              onChange={event => setSkillSearch(event.target.value)}
            />
          </div>
        </div>
      )}
      {activeSubmenu === 'issues' && (
        <div key="issues" className="afk-chat-submenu-panel" aria-label="引用已有 Issue">
          <div className="afk-chat-submenu-scroll">
            {issueError && <p className="afk-chat-error afk-chat-popover-msg" role="alert">{issueError}</p>}
            {references.length > 0 && (
              <div className="afk-chat-popover-section">
                <span className="afk-chat-popover-label">已引用</span>
                <ul className="afk-list afk-chat-submenu-list">
                  {references.map(ref => (
                    <li key={ref} className="afk-chat-popover-row" data-checked="true">
                      <code className="afk-chat-popover-code">{ref}</code>
                      <button
                        type="button"
                        className="afk-chat-popover-close"
                        aria-label={`移除引用 ${ref}`}
                        disabled={items.length > 0 && conversation.references.includes(ref)}
                        onClick={() => setSelection({ ...selection, references: references.filter(id => id !== ref) })}
                      >
                        <X size={13} aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {matchingIssues.length > 0 ? (
              <ul className="afk-list afk-chat-submenu-list">
                {matchingIssues.map(task => (
                  <li key={task.id}>
                    <button type="button" className="afk-chat-popover-row" onClick={() => addReference(task.id)}>
                      <span className="afk-chat-popover-row-text">
                        <strong>{task.title}</strong>
                        <small>{task.id}</small>
                      </span>
                      <Plus size={14} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              !issueInput.trim() && <p className="afk-subtle afk-chat-popover-empty">输入关键词搜索或直接粘贴 Issue 链接。</p>
            )}
          </div>
          <form
            className="afk-chat-bottom-search"
            onSubmit={event => {
              event.preventDefault();
              const id = referenceId(issueInput, scopedTasks);
              if (id) addReference(id);
              else setIssueError('请从所选仓库中选择可读取的 Issue，或输入其规范 ID。');
            }}
          >
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label="查找已有 Issue"
              value={issueInput}
              placeholder="搜索 Issue 或粘贴链接"
              onChange={event => {
                setIssueInput(event.target.value);
                setIssueError('');
              }}
            />
            {issueInput.trim() && <button type="submit" className="afk-chat-popover-apply">引用</button>}
          </form>
        </div>
      )}
      {(picker || activeSubmenu === 'connectors') && (
        <ConnectorSubmenu
          connectors={allConnectors}
          selectedIds={connectorIds}
          onToggle={toggleConnector}
          setConnectors={setConnectors}
          onAdd={() => { setSettings(false); onNavigate?.('connectors'); }}
          onManage={connector => { setSettings(false); onOpenSettings?.('connectors', connector); }}
        />
      )}
    </div>
  );

  return (
    <div className={landing ? 'afk-chat-composer afk-chat-landing-composer' : 'afk-chat-composer'}>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="afk-chat-sr"
        aria-label="上传本地文件"
        onChange={event => {
          const files = Array.from(event.target.files ?? []).map(file => ({ name: file.name, size: file.size }));
          if (files.length > 0) setAttachedFiles(previous => [...previous, ...files]);
          event.target.value = '';
          setSettings(false);
          setScopeView('root');
        }}
      />
      <form
        onSubmit={event => {
          event.preventDefault();
          onSend();
        }}
      >
        {hasContextChips && (
          <div className="afk-chat-context-bar" aria-label="已选上下文">
            {chosen.map(id => {
              const project = allProjects.find(item => item.id === id);
              if (!project) return null;
              const lockedProject = items.length > 0 && conversation.projects.includes(id);
              return (
                <span className="afk-chat-ctx-chip" key={id} title={id}>
                  <ProviderIcon platform={project.platform} />
                  <span>{project.name}</span>
                  {!lockedProject && (
                    <button
                      type="button"
                      aria-label={`移除仓库 ${project.name}`}
                      disabled={locked}
                      onClick={() => changeProject(id, false)}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  )}
                </span>
              );
            })}
            {references.map(ref => {
              const lockedRef = items.length > 0 && conversation.references.includes(ref);
              return (
                <span className="afk-chat-ctx-chip" key={ref} title={ref}>
                  <code>{ref}</code>
                  {!lockedRef && (
                    <button
                      type="button"
                      aria-label={`移除引用 ${ref}`}
                      disabled={locked}
                      onClick={() => setSelection({ ...selection, references: references.filter(id => id !== ref) })}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  )}
                </span>
              );
            })}
            {selectedSkills.map(id => {
              const skill = BUILTIN_SKILLS.find(item => item.id === id);
              return (
                <span className="afk-chat-ctx-chip" key={`skill:${id}`}>
                  <Puzzle size={12} aria-hidden="true" />
                  <span>{skill?.label ?? id}</span>
                  <button
                    type="button"
                    aria-label={`移除技能 ${skill?.label ?? id}`}
                    disabled={locked}
                    onClick={() => toggleSkill(id)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </span>
              );
            })}
            {attachedFiles.map((file, index) => (
              <span className="afk-chat-ctx-chip" key={`file:${file.name}:${index}`}>
                <Paperclip size={12} aria-hidden="true" />
                <span>{file.name}</span>
                <button
                  type="button"
                  aria-label={`移除文件 ${file.name}`}
                  disabled={locked}
                  onClick={() => setAttachedFiles(previous => previous.filter((_, i) => i !== index))}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        )}
        <label className="afk-chat-sr" htmlFor={messageId}>{landing ? '需求描述' : '对话消息'}</label>
        <textarea
          ref={inputRef}
          id={messageId}
          rows={landing ? 3 : 2}
          value={draft}
          onChange={event => setDraft(event.target.value)}
          placeholder={placeholder}
          readOnly={busy || checkingOutcome}
          onKeyDown={event => {
            if (shouldSubmitOnEnter(event)) {
              event.preventDefault();
              onSend();
            }
          }}
        />
        <div className="afk-chat-tools">
          <div className="afk-chat-tool-anchor" ref={scopeAnchorRef}>
            {scopeCard}
            <button
              type="button"
              className="afk-chat-plus-btn"
              aria-label="添加上下文与能力"
              title="添加上下文、技能或文件"
              aria-controls={settings && !picker ? settingsId : undefined}
              aria-expanded={settings && !picker}
              disabled={locked}
              onClick={() => {
                setProjectSearch('');
                setScopeView('root');
                setSettings(!settings || picker);
              }}
            >
              <Plus size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="afk-chat-plus-btn afk-chat-connector-pill"
              aria-label="连接器"
              aria-expanded={settings && picker}
              aria-controls={settings && picker ? settingsId : undefined}
              title={connectors.map(connectorDisplayName).join('、') || '连接器'}
              disabled={locked}
              onClick={() => {
                setScopeView('picker');
                setSettings(!settings || !picker);
              }}
            >
              {connectors.length
                ? connectors.slice(0, 4).map(connector => <ConnectorIcon key={connector.id} connector={connector} />)
                : <ConsoleIcon name="connectors" size={15} />}
              {connectors.length > 4 && <small>+{connectors.length - 4}</small>}
            </button>
          </div>
          <div className="afk-chat-toolmode" ref={toolModeRef}>
            <button
              type="button"
              className="afk-chat-toolmode-btn"
              data-mode={toolMode}
              aria-haspopup="menu"
              aria-expanded={toolModeOpen}
              aria-label={toolMode === 'full' ? '工具权限：全部工具' : '工具权限：仅连接器'}
              title={toolMode === 'full' ? '已开启全部内置工具权限（文件 / Bash 等）' : '仅允许调用已启用的 MCP 连接器（默认安全）'}
              disabled={locked}
              onClick={() => setToolModeOpen(open => !open)}
            >
              {toolMode === 'full' ? <Terminal size={13} aria-hidden="true" /> : <ShieldCheck size={13} aria-hidden="true" />}
              <span>{toolMode === 'full' ? '全部工具' : '仅连接器'}</span>
            </button>
            {toolModeOpen && (
              <div className="afk-chat-toolmode-menu" role="menu" aria-label="工具权限模式">
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={toolMode === 'safe'}
                  className="afk-chat-toolmode-option"
                  data-active={toolMode === 'safe' || undefined}
                  onClick={() => { setToolMode('safe'); setToolModeOpen(false); }}
                >
                  <ShieldCheck size={15} aria-hidden="true" />
                  <span className="afk-chat-toolmode-option-copy">
                    <strong>仅连接器</strong>
                    <small>仅调用已启用的 MCP 连接器，禁止文件写入与命令执行</small>
                  </span>
                  {toolMode === 'safe' && <Check size={14} aria-hidden="true" className="afk-chat-toolmode-check" />}
                </button>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={toolMode === 'full'}
                  className="afk-chat-toolmode-option"
                  data-active={toolMode === 'full' || undefined}
                  data-warn="true"
                  onClick={() => { setToolMode('full'); setToolModeOpen(false); }}
                >
                  <Terminal size={15} aria-hidden="true" />
                  <span className="afk-chat-toolmode-option-copy">
                    <strong>全部工具</strong>
                    <small>允许文件读写、Bash、命令执行与联网等全部内置工具</small>
                  </span>
                  {toolMode === 'full' && <Check size={14} aria-hidden="true" className="afk-chat-toolmode-check" />}
                </button>
              </div>
            )}
          </div>
          <fieldset className="afk-chat-agent" disabled={locked}>
            <SearchSelect
              label={landing ? '配置规划 Agent' : '规划 Agent'}
              options={agentOptions}
              value={agent}
              disabled={locked}
              onChange={nextAgent => {
                if (!locked && (nextAgent === 'claude' || nextAgent === 'codex')) {
                  setSelection({ ...selection, agentOverride: nextAgent });
                }
              }}
            />
          </fieldset>
          <ComposerAction canSend={canSend} onStop={request === 'send' ? onStop : undefined} />
        </div>
      </form>
      {landing && (
        <div className="afk-chat-suggestions" aria-label="对话灵感">
          {suggestions.map(suggestion => (
            <button
              key={suggestion}
              type="button"
              className="afk-button"
              disabled={locked}
              onClick={() => {
                setDraft(suggestion);
                inputRef.current?.focus();
              }}
            >
              {suggestion}
            </button>
          ))}
        </div>
      )}
      {landing && (
        <div className="afk-chat-start-links">
          <button type="button" className="afk-text-button" onClick={() => onNavigate?.('tasks')}>
            <ConsoleIcon name="tasks" />查看任务
          </button>
          <button type="button" className="afk-text-button" onClick={() => onNavigate?.('projects')}>
            <ConsoleIcon name="projects" />浏览仓库
          </button>
          <button type="button" className="afk-text-button" onClick={() => onNavigate?.('workflow')}>
            <ConsoleIcon name="workflow" />编排工作流
          </button>
        </div>
      )}
    </div>
  );
}
