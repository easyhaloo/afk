import { useEffect, useRef, useState } from 'react';
import { Check, ChevronRight, Copy, FileDown, ListChecks, Plus, RotateCw } from 'lucide-react';
import type { Project, Task } from '../../model.js';
import type { Command, Conversation, MessageSegment, PlanItem, StreamStage } from '../../chatTypes.js';
import { projectTurnBlocks } from '../../chatSegments.js';
import { CardRenderer } from '../cards/CardRenderer.js';
import { MarkdownContent } from '../MarkdownContent.js';
import { SearchSelect, type SelectOption } from '../SearchSelect.js';
import {
  agentIcon,
  agentLabel,
  dependencyConflict,
  exportElementToPdf,
  formatDurationLabel,
  formatMessageDayLabel,
  formatMessageTime,
  receiptStatus,
  shouldShowDayDivider,
  type ChatRequest,
  type ConnectorTrace,
} from './helpers.js';
import { ConnectorTraces, ThinkingBlock, type InspectedTraceSelection } from './TraceDrawer.js';

export function AgentAvatar({ agent }: { agent: 'claude' | 'codex' }) {
  return (
    <span className="afk-chat-avatar" data-agent={agent} title={agentLabel[agent]}>
      <img src={agentIcon[agent]} alt={agentLabel[agent]} width={16} height={16} />
    </span>
  );
}

export function MessageActions({
  text,
  createdAt,
  role,
  onRetry,
  disabled,
}: {
  text: string;
  createdAt?: string;
  role: 'user' | 'assistant';
  onRetry?: () => void;
  disabled?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const time = formatMessageTime(createdAt);
  async function handleCopy() {
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }
  return (
    <div className="afk-chat-msg-actions" data-role={role}>
      <button
        type="button"
        className="afk-chat-msg-action-btn"
        aria-label={copied ? '已复制' : '复制'}
        title={copied ? '已复制' : '复制'}
        data-copied={copied || undefined}
        onClick={() => void handleCopy()}
      >
        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      </button>
      {role === 'assistant' && (
        <button
          type="button"
          className="afk-chat-msg-action-btn"
          aria-label="导出 PDF"
          title="导出 PDF"
          onClick={event => {
            const target = event.currentTarget.closest('.afk-chat-entry-body')?.querySelector<HTMLElement>('.afk-markdown') ?? null;
            exportElementToPdf(target);
          }}
        >
          <FileDown size={14} aria-hidden="true" />
        </button>
      )}
      {onRetry && (
        <button
          type="button"
          className="afk-chat-msg-action-btn"
          aria-label="重新生成"
          title="重新生成"
          disabled={disabled}
          onClick={onRetry}
        >
          <RotateCw size={13} aria-hidden="true" />
        </button>
      )}
      {time && <time className="afk-chat-msg-time" dateTime={createdAt}>{time}</time>}
    </div>
  );
}

export function Receipt({ receipt, digest }: { receipt: NonNullable<Conversation['receipt']>; digest?: string }) {
  const [copyStatus, setCopyStatus] = useState('');
  async function copyKey(key: string) {
    try {
      await navigator.clipboard.writeText(key);
      setCopyStatus('已复制幂等键。');
    } catch {
      setCopyStatus('请手动选中幂等键并复制。');
    }
  }
  const title = { preview: '预检结果', created: '创建回执', uncertain: '创建结果待核实', failed: '创建失败' };
  return (
    <section className="afk-chat-receipt" data-status={receipt.status} aria-label={title[receipt.status]}>
      <strong>{title[receipt.status]}</strong>
      {receipt.text && <MarkdownContent source={receipt.text} className="afk-chat-text" />}
      {receipt.status === 'uncertain' && digest && (
        <div className="afk-chat-digest">
          <div className="afk-chat-actions">
            <strong>幂等键</strong>
            <button type="button" className="afk-button" onClick={() => void copyKey(digest)}>
              <Copy size={14} aria-hidden="true" /> 复制幂等键
            </button>
          </div>
          <code>{digest}</code>
          <span className="afk-subtle" role="status">{copyStatus}</span>
        </div>
      )}
      {receipt.entries.length > 0 && (
        <ul className="afk-list">
          {receipt.entries.map(({ ref, id, status }, index) => (
            <li key={`${ref}-${index}`}>
              <code>{ref}</code>
              <span>{receiptStatus.get(status) ?? status}</span>
              {id && <code>{id}</code>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function ItemEditor({
  item,
  items,
  projects,
  references,
  onChange,
  onCancel,
  formId,
  onApply,
  disabled,
}: {
  item: PlanItem;
  items: PlanItem[];
  projects: Project[];
  references: Task[];
  onChange: (item: PlanItem) => void;
  onCancel: () => void;
  formId: string;
  onApply: () => void;
  disabled: boolean;
}) {
  const title = useRef<HTMLInputElement>(null);
  useEffect(() => {
    title.current?.focus();
  }, [item.ref]);
  const projectOptions: SelectOption[] = projects.map(project => ({ value: project.id, label: project.name, detail: project.id }));
  if (item.project && !projects.some(project => project.id === item.project)) {
    projectOptions.unshift({ value: item.project, label: `${item.project} · 范围外`, disabled: true });
  }
  const choices = [
    ...items.map(row => ({ ref: row.ref, label: row.title, existing: false })),
    ...references.map(task => ({ ref: task.id, label: task.title, existing: true })),
  ];
  const known = new Set(choices.map(choice => choice.ref));
  for (const ref of item.dependsOn) {
    if (!known.has(ref)) choices.push({ ref, label: '范围外引用', existing: true });
  }
  return (
    <form
      id={formId}
      className="afk-chat-editor"
      onSubmit={event => {
        event.preventDefault();
        onApply();
      }}
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && !disabled) {
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <fieldset disabled={disabled}>
        <legend>{item.ref === 'P' ? '编辑 P' : `编辑子任务 ${item.ref} · 父任务 P`}</legend>
        <label className="afk-chat-field">
          任务标题
          <input ref={title} value={item.title} required maxLength={256} onChange={event => onChange({ ...item, title: event.target.value })} />
        </label>
        <div className="afk-chat-field">
          目标仓库
          <SearchSelect
            label="目标仓库"
            options={projectOptions}
            value={item.project}
            missingLabel="选择仓库"
            align="end"
            disabled={disabled}
            onChange={project => {
              if (!disabled && projects.some(option => option.id === project)) onChange({ ...item, project });
            }}
          />
        </div>
        <fieldset className="afk-chat-deps">
          <legend>前置依赖</legend>
          <p className="afk-subtle">可多选。所有前置完成后开始。已有 Issue 仅引用。</p>
          <div className="afk-chat-choices">
            {choices.map(choice => {
              const checked = item.dependsOn.includes(choice.ref);
              const conflict = known.has(choice.ref) ? dependencyConflict(items, item.ref, choice.ref) : '不在已引用范围内';
              return (
                <label className="afk-chat-choice" key={choice.ref}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={Boolean(conflict) && !checked}
                    onChange={event => {
                      const dependsOn = event.target.checked
                        ? [...item.dependsOn, choice.ref]
                        : item.dependsOn.filter(ref => ref !== choice.ref);
                      onChange({ ...item, dependsOn });
                    }}
                  />
                  <span>
                    <code>{choice.ref}</code> {choice.label}
                    {(conflict || choice.existing) && <small>{conflict ?? '已有 Issue · 仅引用'}</small>}
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
        <label className="afk-chat-field">
          描述与验收条件
          <textarea
            value={item.description}
            rows={4}
            required
            maxLength={16000}
            onChange={event => onChange({ ...item, description: event.target.value })}
          />
        </label>
      </fieldset>
    </form>
  );
}

function AssistantSegments({
  segments,
  groupPrefix,
  streaming = false,
  hasRunningConnector = false,
  activeTraceKey,
  onInspectTrace,
}: {
  segments: readonly MessageSegment[];
  groupPrefix: string;
  streaming?: boolean;
  hasRunningConnector?: boolean;
  activeTraceKey?: string;
  onInspectTrace?: (selection: InspectedTraceSelection) => void;
}) {
  const blocks = projectTurnBlocks(segments);
  return (
    <div className="afk-chat-segments">
      {blocks.map((block, idx) => {
        const isLast = idx === blocks.length - 1;
        if (block.type === 'prose') {
          return (
            <MarkdownContent
              key={`prose-${idx}`}
              source={block.text}
              streaming={streaming && isLast}
              className={streaming && isLast ? 'afk-chat-text afk-chat-stream-text' : 'afk-chat-text'}
            />
          );
        }
        // Preserve exact interleaved order of thoughts (inline) and consecutive tool runs (grouped).
        const runs: Array<
          | { type: 'thought'; text: string }
          | { type: 'tools'; calls: ConnectorTrace[] }
        > = [];
        for (const step of block.steps) {
          if (step.type === 'thought') {
            const prev = runs[runs.length - 1];
            if (prev?.type === 'thought') {
              if (prev.text !== step.text) prev.text = `${prev.text}\n\n${step.text}`;
            } else {
              runs.push({ type: 'thought', text: step.text });
            }
          } else {
            const prev = runs[runs.length - 1];
            if (prev?.type === 'tools') {
              prev.calls.push(step.call);
            } else {
              runs.push({ type: 'tools', calls: [step.call] });
            }
          }
        }
        return (
          <div key={`activity-${idx}`} className="afk-chat-activity">
            {runs.map((run, runIdx) => {
              const isLastRun = isLast && runIdx === runs.length - 1;
              if (run.type === 'thought') {
                return (
                  <ThinkingBlock
                    key={`thought-${runIdx}`}
                    text={run.text}
                    defaultOpen={streaming && isLastRun ? undefined : false}
                    running={streaming && isLastRun && !hasRunningConnector}
                  />
                );
              }
              const isGroupRunning = streaming && run.calls.some(call => call.status === 'running');
              return (
                <ConnectorTraces
                  key={`tools-${runIdx}`}
                  groupKey={`${groupPrefix}-b${idx}-r${runIdx}`}
                  traces={run.calls}
                  defaultOpen={isGroupRunning ? undefined : false}
                  activeTraceKey={activeTraceKey}
                  onInspectTrace={onInspectTrace}
                />
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

export function MessageList({
  conversation,
  agent,
  pendingMessage,
  regenerating,
  streamStage,
  streamStageText,
  streamThinking,
  streamText,
  streamSegments = [],
  connectorTraces,
  canPlan,
  shrinkingScope,
  busy,
  activeTraceKey,
  onInspectTrace,
  onSendText,
}: {
  conversation?: Conversation;
  agent: 'claude' | 'codex';
  pendingMessage: string;
  regenerating: boolean;
  streamStage: StreamStage;
  streamStageText: string;
  streamThinking: string;
  streamText: string;
  streamSegments?: MessageSegment[];
  connectorTraces: ConnectorTrace[];
  canPlan: boolean;
  shrinkingScope: boolean;
  busy: boolean;
  activeTraceKey?: string;
  onInspectTrace?: (selection: InspectedTraceSelection) => void;
  onSendText: (rawText: string, options?: { regenerate?: boolean }) => void;
}) {
  const history = conversation?.history ?? [];
  const visibleHistory = pendingMessage && regenerating && history.length >= 2
    ? history.slice(0, -2)
    : history;
  const hasRunningConnector = connectorTraces.some(trace => trace.status === 'running');
  const stageLabel = (streamStageText || '').replace(/^(Claude Code|Codex|OpenCode)\s+/, '').trim()
    || (streamStage === 'planning' ? '正在回复…' : '思考中…');

  return (
    <>
      {visibleHistory.map((entry, index) => {
        const entryAgent = entry.agent ?? conversation?.agent ?? agent;
        const previous = visibleHistory[index - 1];
        const showDivider = shouldShowDayDivider(entry.createdAt, previous?.createdAt);
        const dayLabel = showDivider ? formatMessageDayLabel(entry.createdAt) : undefined;
        const isLastAssistant = !pendingMessage
          && entry.role === 'assistant'
          && index === visibleHistory.length - 1;
        const entryTraces = entry.role === 'assistant'
          ? (entry.toolCalls?.length ? entry.toolCalls : (isLastAssistant ? connectorTraces : []))
          : [];
        const hasTraces = entryTraces.length > 0;
        const durationLabel = entry.role === 'assistant' ? formatDurationLabel(entry.durationMs) : undefined;
        const retryText = isLastAssistant && previous?.role === 'user' ? previous.text : undefined;

        return (
          <div key={index} className="afk-chat-turn">
            {dayLabel && <div className="afk-chat-time-divider" role="separator"><span>{dayLabel}</span></div>}
            <article className="afk-chat-entry" data-role={entry.role}>
              <span className="afk-chat-sr">{entry.role === 'user' ? '你' : agentLabel[entryAgent]}</span>
              {entry.role === 'assistant' ? (
                <div className="afk-chat-entry-body">
                  <div className="afk-chat-assistant-head">
                    <AgentAvatar agent={entryAgent} />
                    <span className="afk-chat-assistant-name">{agentLabel[entryAgent]}</span>
                    {durationLabel && !hasTraces && <span className="afk-chat-duration-pill">{durationLabel}</span>}
                  </div>
                  {entry.segments?.length ? (
                    <AssistantSegments
                      segments={entry.segments}
                      groupPrefix={`msg-${index}`}
                      activeTraceKey={activeTraceKey}
                      onInspectTrace={onInspectTrace}
                    />
                  ) : (
                    <>
                      {entry.thinking && <ThinkingBlock text={entry.thinking} defaultOpen={false} />}
                      {hasTraces && (
                        <ConnectorTraces
                          groupKey={`msg-${index}-legacy`}
                          traces={entryTraces}
                          defaultOpen={false}
                          activeTraceKey={activeTraceKey}
                          onInspectTrace={onInspectTrace}
                        />
                      )}
                      <MarkdownContent source={entry.text} className="afk-chat-text" />
                    </>
                  )}
                  {entry.cards && entry.cards.length > 0 && (
                    <div className="afk-chat-entry-cards">
                      {entry.cards.map(card => (
                        <CardRenderer
                          key={card.id}
                          card={card}
                          handlers={{
                            disabled: !canPlan || shrinkingScope,
                            replyText: visibleHistory[index + 1]?.role === 'user' ? visibleHistory[index + 1]?.text : undefined,
                            onClarifySubmit: answer => onSendText(answer),
                          }}
                        />
                      ))}
                    </div>
                  )}
                  <MessageActions
                    role="assistant"
                    text={entry.text}
                    createdAt={entry.createdAt}
                    disabled={!canPlan || busy}
                    onRetry={retryText ? () => onSendText(retryText, { regenerate: true }) : undefined}
                  />
                </div>
              ) : (
                <div className="afk-chat-user-wrap">
                  <div className="afk-chat-user-bubble"><MarkdownContent source={entry.text} className="afk-chat-text" /></div>
                  <MessageActions role="user" text={entry.text} createdAt={entry.createdAt} />
                </div>
              )}
            </article>
          </div>
        );
      })}
      {pendingMessage && (
        <div className="afk-chat-entry" data-role="user">
          <div className="afk-chat-user-wrap">
            <div className="afk-chat-user-bubble"><MarkdownContent source={pendingMessage} className="afk-chat-text" /></div>
          </div>
        </div>
      )}
      {pendingMessage && (
        <article className="afk-chat-entry" data-role="assistant" aria-live="polite">
          <div className="afk-chat-entry-body">
            <div className="afk-chat-assistant-head">
              <AgentAvatar agent={agent} />
              <span className="afk-chat-assistant-name">{agentLabel[agent]}</span>
            </div>
            {streamSegments.length > 0 ? (
              <AssistantSegments
                segments={streamSegments}
                groupPrefix="stream"
                streaming
                hasRunningConnector={hasRunningConnector}
                activeTraceKey={activeTraceKey}
                onInspectTrace={onInspectTrace}
              />
            ) : (
              <>
                {streamThinking && (
                  <ThinkingBlock text={streamThinking} running={!streamText && !hasRunningConnector} />
                )}
                {connectorTraces.length > 0 && (
                  <ConnectorTraces
                    groupKey="stream-legacy"
                    traces={connectorTraces}
                    activeTraceKey={activeTraceKey}
                    onInspectTrace={onInspectTrace}
                  />
                )}
                {streamText && <MarkdownContent source={streamText} streaming className="afk-chat-text afk-chat-stream-text" />}
              </>
            )}
            {!hasRunningConnector && !streamThinking && !streamText && streamSegments.length === 0 && (
              <div className="afk-chat-plan-progress" role="status">
                <div className="afk-chat-thinking">
                  <span className="afk-chat-thinking-dot" aria-hidden="true" />
                  <span className="afk-chat-shimmer">{stageLabel}</span>
                </div>
              </div>
            )}
          </div>
        </article>
      )}
    </>
  );
}

export function PlanPanel({
  conversation,
  items,
  editor,
  setEditor,
  editedItems,
  editProblem,
  downstream,
  savedProjects,
  savedReferences,
  inScope,
  problem,
  shrinkingScope,
  canPlan,
  busy,
  request,
  writeFinished,
  checkingOutcome,
  digest,
  receipt,
  editorForm,
  onCloseEditor,
  onEdit,
  onCreateChild,
  onSubmit,
  onCloseSettings,
}: {
  conversation: Conversation;
  items: PlanItem[];
  editor?: PlanItem;
  setEditor: (item?: PlanItem) => void;
  editedItems: PlanItem[];
  editProblem?: string;
  downstream: string[];
  savedProjects: Project[];
  savedReferences: Task[];
  inScope: boolean;
  problem?: string;
  shrinkingScope: boolean;
  canPlan: boolean;
  busy: boolean;
  request: ChatRequest['action'] | null;
  writeFinished: boolean;
  checkingOutcome: boolean;
  digest?: string;
  receipt?: Conversation['receipt'];
  editorForm: string;
  onCloseEditor: () => void;
  onEdit: (next: PlanItem[]) => void;
  onCreateChild: () => void;
  onSubmit: (command: Command) => Promise<void>;
  onCloseSettings: () => void;
}) {
  const inlineEditorActions = editor && (
    <div
      className="afk-chat-inline-edit-actions"
      onKeyDown={event => {
        if (event.key === 'Escape' && !busy) {
          event.stopPropagation();
          onCloseEditor();
        }
      }}
    >
      {editProblem && <p className="afk-chat-error">{editProblem}</p>}
      {downstream.length > 0 && (
        <p className="afk-subtle">{downstream.join('、')} 仍依赖 {editor.ref}。移除前置引用后可删除该项。</p>
      )}
      <div className="afk-chat-actions">
        {editor.ref !== 'P' && items.some(item => item.ref === editor.ref) && (
          <button
            type="button"
            className="afk-text-button afk-chat-delete"
            disabled={!canPlan || !inScope || downstream.length > 0}
            onClick={() => onEdit(items.filter(item => item.ref !== editor.ref))}
          >
            删除子任务
          </button>
        )}
        <button type="button" className="afk-button" disabled={busy} onClick={onCloseEditor}>取消</button>
        <button
          type="submit"
          form={editorForm}
          className="afk-button afk-chat-primary"
          disabled={!canPlan || !inScope || Boolean(editProblem)}
        >
          {request === 'edit' ? '正在应用…' : '应用修改'}
        </button>
      </div>
    </div>
  );

  return (
    <section className="afk-chat-plan" aria-label="任务方案">
      <header>
        <ListChecks size={19} aria-hidden="true" />
        <h2>任务方案</h2>
        <small>版本 {conversation.revision}</small>
      </header>
      <ul className="afk-list afk-chat-rows">
        {items.map((item, index) => (
          <li key={`${item.ref}-${index}`}>
            {editor?.ref === item.ref && index === items.findIndex(row => row.ref === item.ref) ? (
              <div className="afk-chat-inline-editor">
                <ItemEditor
                  item={editor}
                  items={editedItems}
                  projects={savedProjects}
                  references={savedReferences}
                  onChange={setEditor}
                  onCancel={onCloseEditor}
                  formId={editorForm}
                  onApply={() => onEdit(editedItems)}
                  disabled={!canPlan}
                />
                {inlineEditorActions}
              </div>
            ) : (
              <button
                type="button"
                className="afk-chat-row"
                aria-label={`编辑 ${item.ref} ${item.title}`}
                disabled={!canPlan || !inScope || Boolean(editor)}
                onClick={() => {
                  onCloseSettings();
                  setEditor({ ...item });
                }}
              >
                <code>{item.ref}</code>
                <span>
                  <strong>{item.title}</strong>
                  <small>
                    {savedProjects.find(project => project.id === item.project)?.name ?? item.project}
                    {item.dependsOn.length > 0 && <> · 前置 {item.dependsOn.join('、')}</>}
                  </small>
                </span>
                {!writeFinished && !checkingOutcome && <ChevronRight size={16} aria-hidden="true" />}
              </button>
            )}
          </li>
        ))}
      </ul>
      {editor && !items.some(item => item.ref === editor.ref) && (
        <div className="afk-chat-inline-editor">
          <ItemEditor
            item={editor}
            items={editedItems}
            projects={savedProjects}
            references={savedReferences}
            onChange={setEditor}
            onCancel={onCloseEditor}
            formId={editorForm}
            onApply={() => onEdit(editedItems)}
            disabled={!canPlan}
          />
          {inlineEditorActions}
        </div>
      )}
      {!editor && !writeFinished && !checkingOutcome && (
        <div className="afk-chat-plan-actions">
          {inScope && problem && <p className="afk-chat-error">{problem}</p>}
          {!inScope && (
            <p className="afk-subtle">
              {shrinkingScope
                ? '当前仓库或引用已不可用。请开始新对话，重新选择范围。'
                : '范围或引用已变更。请发送一条消息，用当前范围更新方案。'}
            </p>
          )}
          <div className="afk-chat-actions">
            <button
              className="afk-text-button"
              disabled={!canPlan || !inScope || Boolean(problem) || items.length >= 100 || (items.length === 1 && Boolean(items[0]?.dependsOn.length))}
              onClick={onCreateChild}
            >
              <Plus size={15} aria-hidden="true" /> 添加子任务
            </button>
            {!digest && (
              <button
                className="afk-button"
                disabled={!canPlan || !inScope || Boolean(problem)}
                onClick={() => void onSubmit({ action: 'preview', revision: conversation.revision })}
              >
                {request === 'preview' ? '正在预检…' : '预检方案'}
              </button>
            )}
          </div>
          {items.length === 1 && items[0]?.dependsOn.length > 0 && (
            <p className="afk-subtle">拆分前请先移除 P 的前置，再将它们分配给子任务。</p>
          )}
        </div>
      )}
      {digest && (
        <div className="afk-chat-approval">
          <details>
            <summary>核对写入范围和任务关系</summary>
            <p className="afk-subtle">目标仓库 {Array.from(new Set(items.map(item => item.project))).join('、')}</p>
            <ul className="afk-list">
              {items.map(item => (
                <li key={item.ref}>
                  <strong>{item.ref} · {item.title}</strong>
                  <p className="afk-subtle">
                    {item.project}
                    {item.parentId && ` · 父任务 ${item.parentId}`}
                    {item.dependsOn.length > 0 && ` · 前置 ${item.dependsOn.join('、')}`}
                  </p>
                  {item.description && <MarkdownContent source={item.description} className="afk-chat-text" />}
                </li>
              ))}
            </ul>
          </details>
          {receipt && <Receipt receipt={receipt} />}
          <div className="afk-chat-actions">
            <button
              className="afk-button afk-chat-primary"
              onClick={() => void onSubmit({ action: 'confirm', revision: conversation.revision, digest })}
            >
              <Check size={16} aria-hidden="true" /> 确认创建 {items.length} 项
            </button>
          </div>
        </div>
      )}
      {request === 'confirm' && <p className="afk-chat-plan-actions" role="status">正在提交已确认的方案…</p>}
    </section>
  );
}
