import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowDown, CircleAlert, RotateCw } from 'lucide-react';
import { isChatConnector } from '../model.js';
import type { Connector, Snapshot } from '../model.js';
import type { AgentToolMode, Command, Conversation, MessageSegment, PlanItem, StreamStage } from '../chatTypes.js';
import { applyStreamEventToSegments } from '../chatSegments.js';
import { post, query, streamConversation } from './api.js';
import { parseSettings, useSettingsRaw } from './pluginSettings.js';
import { type SetConnectors, useDefaultPlannerAgent } from './Settings.js';
import type { WorkflowTemplateSelection } from './Workflow.js';
import { Composer } from './chat/Composer.js';
import { ChatSkeleton } from './Skeleton.js';
import { MessageList, PlanPanel, Receipt } from './chat/MessageList.js';
import {
  BUILTIN_SKILLS,
  canRetryPlanning,
  childRef,
  composeChatMessage,
  confirmationDigest,
  conversationError,
  hasConversationContent,
  isConfirmationMessage,
  isTrackerConnector,
  MAX_CHAT_MESSAGE_LENGTH,
  normalizeConnectors,
  planProblem,
  projectMatchesConnectors,
  resolvePlannerAgent,
  retryAfterFailure,
  retryPlanningCommand,
  runtimeAgentConfig,
  sameSelection,
  selectionOf,
  templateDraft,
  upsertConnectorTrace,
  withItem,
  type ChatRequest,
  type ConnectorTrace,
  type Selection,
  type SessionSummary,
} from './chat/helpers.js';
import './chat.css';

// Re-export all public symbols so existing imports remain 100% compatible.
export {
  canRetryPlanning,
  composeChatMessage,
  confirmationDigest,
  connectorDisplayName,
  connectorStatusText,
  connectorSubtitleText,
  connectorTraceActionLabel,
  connectorTraceSummary,
  conversationError,
  dependencyConflict,
  displayRepoId,
  formatDurationLabel,
  formatMessageDayLabel,
  formatMessageTime,
  formatTraceDuration,
  isConfirmationMessage,
  isTrackerConnector,
  MAX_CHAT_MESSAGE_LENGTH,
  normalizeConnectors,
  planProblem,
  projectMatchesConnectors,
  referenceId,
  resolvePlannerAgent,
  retryAfterFailure,
  retryPlanningCommand,
  runtimeAgentConfig,
  shouldSubmitOnEnter,
  templateDraft,
  upsertConnectorTrace,
  type ConnectorTrace,
  type SessionSummary,
} from './chat/helpers.js';
import { TraceInspector, type InspectedTraceSelection } from './chat/TraceDrawer.js';
export { ConnectorTraces, ThinkingBlock, TraceInspector, type InspectedTraceSelection } from './chat/TraceDrawer.js';
export { ConnectorSubmenu, GoogleAccounts } from './chat/ConnectorMenu.js';
export { MessageActions, Receipt } from './chat/MessageList.js';
export { ComposerAction } from './chat/Composer.js';

export function Chat({
  snapshot,
  onConnectors,
  template,
  tryConnector,
  resetSignal = 0,
  onSessionArchive,
  onSessionChange,
  restoredSession,
  onNavigate,
  onOpenSettings,
}: {
  snapshot: Snapshot;
  template?: WorkflowTemplateSelection;
  tryConnector?: { id: string; prompt?: string };
  resetSignal?: number;
  onSessionArchive?: (session: SessionSummary) => void;
  onSessionChange?: (sessionId?: string) => void;
  restoredSession?: SessionSummary;
  onConnectors?: SetConnectors;
  onNavigate?: (page: 'tasks' | 'projects' | 'workflow' | 'connectors') => void;
  onOpenSettings?: (section: string, connector?: Connector) => void;
}) {
  const settingsRaw = useSettingsRaw();
  const browserSettings = parseSettings(settingsRaw);
  const defaultPlannerAgent = useDefaultPlannerAgent(snapshot);
  const [conversation, setConversation] = useState<Conversation>();
  const [selection, setSelection] = useState<Selection>();
  const [request, setRequest] = useState<ChatRequest['action'] | null>('read');
  const [draft, setDraft] = useState('');
  const [pendingMessage, setPendingMessage] = useState('');
  const [regenerating, setRegenerating] = useState(false);
  const [streamStage, setStreamStage] = useState<StreamStage>('context');
  const [streamStageText, setStreamStageText] = useState('');
  const [streamThinking, setStreamThinking] = useState('');
  const [streamText, setStreamText] = useState('');
  const [streamSegments, setStreamSegments] = useState<MessageSegment[]>([]);
  const [connectorTraces, setConnectorTraces] = useState<ConnectorTrace[]>([]);
  const [settings, setSettings] = useState(false);
  const [scopeView, setScopeView] = useState<'root' | 'repos' | 'issues' | 'skills' | 'connectors' | 'picker'>('root');
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [selectedConnectors, setSelectedConnectors] = useState<string[]>([]);
  const [attachedFiles, setAttachedFiles] = useState<Array<{ name: string; size: number }>>([]);
  const [skillSearch, setSkillSearch] = useState('');
  const [projectSearch, setProjectSearch] = useState('');
  const [issueInput, setIssueInput] = useState('');
  const [issueError, setIssueError] = useState('');
  const [editor, setEditor] = useState<PlanItem>();
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();
  const [failedSend, setFailedSend] = useState<Extract<Command, { action: 'send' }>>();
  const [verifyConfirm, setVerifyConfirm] = useState<Extract<Command, { action: 'confirm' }>>();
  const [needsSync, setNeedsSync] = useState(false);
  const [localConnectors, setLocalConnectors] = useState(snapshot.connectors ?? []);
  const [toolMode, setToolMode] = useState<AgentToolMode>(() => (conversation?.toolMode === 'full' ? 'full' : 'safe'));
  const [toolModeOpen, setToolModeOpen] = useState(false);
  const [inspectedTrace, setInspectedTrace] = useState<InspectedTraceSelection>();
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const scopeAnchor = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const toolModeRef = useRef<HTMLDivElement>(null);
  const active = useRef<ChatRequest | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const scrollBox = useRef<HTMLDivElement>(null);
  const tail = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);
  const appliedConnector = useRef<typeof tryConnector>(undefined);
  const appliedTemplate = useRef<WorkflowTemplateSelection | undefined>(undefined);
  const lastResetSignal = useRef(resetSignal);
  const defaultConnectorsApplied = useRef(false);
  const pendingResetRef = useRef(false);
  const needsFreshResetRef = useRef(false);
  const editorForm = useId();
  const messageId = useId();
  const settingsId = useId();

  useEffect(() => {
    if (conversation?.toolMode === 'full' || conversation?.toolMode === 'safe') setToolMode(conversation.toolMode);
  }, [conversation?.toolMode]);

  useEffect(() => {
    if (!toolModeOpen) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !toolModeRef.current?.contains(event.target)) setToolModeOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') setToolModeOpen(false);
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [toolModeOpen]);

  const allConnectors = onConnectors ? snapshot.connectors ?? [] : localConnectors;
  const toolViewSchemas = useMemo(
    () => allConnectors.flatMap(connector => connector.toolViews ?? []),
    [allConnectors],
  );
  const connectors = normalizeConnectors(allConnectors.filter(isChatConnector));
  const activeConnectors = connectors.filter(connector => selectedConnectors.includes(connector.id));
  const connectorIds = activeConnectors.map(connector => connector.id);

  useEffect(() => {
    if (defaultConnectorsApplied.current || !conversation) return;
    if (conversation.connectorIds?.length) {
      defaultConnectorsApplied.current = true;
      return;
    }
    const verifiedChatIds = connectors.filter(connector => connector.authStatus === 'verified').map(connector => connector.id);
    if (verifiedChatIds.length > 0) {
      defaultConnectorsApplied.current = true;
      setSelectedConnectors(verifiedChatIds);
    }
  }, [conversation, connectors]);

  useEffect(() => {
    if (connectorIds.length !== selectedConnectors.length) setSelectedConnectors(connectorIds);
  }, [allConnectors, selectedConnectors]);

  const toggleConnector = (id: string) =>
    setSelectedConnectors(previous => (previous.includes(id) ? previous.filter(item => item !== id) : [...previous, id]));

  const allProjects = snapshot.projects.filter(project => project.platform === 'github' || project.platform === 'gitlab');
  const projects = allProjects.filter(project => projectMatchesConnectors(project, activeConnectors));
  const selectable = new Set(allProjects.map(project => project.id));
  const chosen = selection?.projects.filter(project => selectable.has(project)) ?? [];
  const filteredChosen = chosen.filter(id => {
    const proj = allProjects.find(item => item.id === id);
    return proj ? projectMatchesConnectors(proj, activeConnectors) : true;
  });
  const issueScopeIds = activeConnectors.some(isTrackerConnector) ? filteredChosen : chosen;
  const scopedTasks = snapshot.tasks.filter(task => issueScopeIds.includes(task.projectId));
  const availableReferences = new Set(snapshot.tasks.filter(task => chosen.includes(task.projectId)).map(task => task.id));
  const references = selection?.references.filter(ref => availableReferences.has(ref)) ?? [];
  const savedProjects = allProjects.filter(project => conversation?.projects.includes(project.id));
  const savedReferences = snapshot.tasks.filter(
    task => conversation?.references.includes(task.id) && savedProjects.some(project => project.id === task.projectId),
  );
  const inScope = Boolean(
    conversation && selection && sameSelection(chosen, conversation.projects) && sameSelection(references, conversation.references),
  );
  const items = conversation?.items ?? [];
  const problem = planProblem(items, savedProjects.map(project => project.id), savedReferences.map(task => task.id));
  const editedItems = editor ? withItem(items, { ...editor, title: editor.title.trim(), description: editor.description.trim() }) : items;
  const editProblem = editor && planProblem(editedItems, savedProjects.map(project => project.id), savedReferences.map(task => task.id));
  const downstream = editor ? items.filter(item => item.dependsOn.includes(editor.ref)).map(item => item.ref) : [];
  const receipt = conversation?.receipt;
  const writeFinished = receipt?.status === 'created' || (receipt?.status === 'failed' && Boolean(conversation?.digest));
  const checkingOutcome = Boolean(verifyConfirm) || receipt?.status === 'uncertain';
  const busy = request !== null;
  const locked = busy || checkingOutcome || needsSync;
  const canPlan = !locked && !writeFinished;
  const digest = conversation && inScope && !editor && !locked ? confirmationDigest(conversation, inScope, problem) : undefined;
  const landing = !pendingMessage && (!conversation || !hasConversationContent(conversation));
  const shrinkingScope = Boolean(
    items.length && conversation && (conversation.projects.some(id => !chosen.includes(id)) || conversation.references.some(id => !references.includes(id))),
  );
  const composedDraft = composeChatMessage(draft, selectedSkills, attachedFiles);
  const canSend = canPlan && !shrinkingScope && Boolean(composedDraft) && composedDraft.length <= MAX_CHAT_MESSAGE_LENGTH;
  const agent = resolvePlannerAgent(defaultPlannerAgent, conversation, selection?.agentOverride);

  useEffect(() => {
    if (!settings) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !scopeAnchor.current?.contains(event.target)) setSettings(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return;
      setSettings(false);
      input.current?.focus();
    }
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape);
    };
  }, [settings]);

  function begin(action: ChatRequest['action']) {
    if (active.current) return;
    const operation: ChatRequest = { action, controller: new AbortController() };
    active.current = operation;
    setRequest(action);
    return operation;
  }

  function finish(operation: ChatRequest) {
    if (active.current !== operation) return;
    active.current = null;
    setRequest(null);
    setPendingMessage('');
    setRegenerating(false);
    setStreamStage('context');
    setStreamStageText('');
    setStreamThinking('');
    setStreamText('');
    setStreamSegments([]);
    if (operation.action === 'reset') setConnectorTraces([]);
  }

  async function load(initial: boolean) {
    const operation = begin('read');
    if (!operation) return;
    setMessage(undefined);
    try {
      let next = await query<Conversation>('conversation', operation.controller.signal);
      if (active.current !== operation) return;
      if (initial && hasConversationContent(next) && next.receipt?.status !== 'uncertain') {
        needsFreshResetRef.current = true;
        next = {
          ...next,
          history: [],
          items: [],
          digest: undefined,
          receipt: undefined,
          references: [],
          connectorIds: undefined,
          sessionId: undefined,
        };
        setConnectorTraces([]);
        onSessionChange?.(undefined);
      } else {
        needsFreshResetRef.current = false;
      }
      setConversation(next);
      if (initial) {
        setSelection(selectionOf(next));
        if (next.connectorIds?.length) setSelectedConnectors(next.connectorIds);
      } else if (conversation) {
        setSelection(previous => previous && {
          projects: sameSelection(previous.projects, conversation.projects) ? next.projects : previous.projects,
          references: sameSelection(previous.references, conversation.references) ? next.references : previous.references,
          agentOverride: next.revision !== conversation.revision && !hasConversationContent(next) ? undefined : previous.agentOverride,
        });
      }
      setNeedsSync(false);
      setVerifyConfirm(previous => {
        if (!previous || next.receipt?.status === 'created' || next.receipt?.status === 'failed') return undefined;
        if (next.revision > previous.revision && next.digest !== previous.digest) return undefined;
        return previous;
      });
      if (!initial && next.revision !== conversation?.revision) {
        if (editor) {
          setEditor(undefined);
          setMessage({ text: '已载入新版方案。当前编辑基于旧版本，请在新版中重新应用修改。' });
        } else {
          setMessage({ text: '已载入新版对话。请核对最新方案和回执。' });
        }
      }
    } catch (error) {
      if (active.current === operation) setMessage({ text: conversationError(checkingOutcome ? 'receipt' : 'read', error), error: true });
    } finally {
      finish(operation);
    }
  }

  useEffect(() => {
    void load(true);
    return () => {
      const operation = active.current;
      active.current = null;
      if (operation?.action !== 'confirm') operation?.controller.abort();
    };
    // Loading the session is a mount operation. Later reads are explicit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!template) {
      appliedTemplate.current = undefined;
      return;
    }
    if (!conversation || !canPlan || appliedTemplate.current === template) return;
    appliedTemplate.current = template;
    setDraft(previous => [templateDraft(template), previous].filter(Boolean).join('\n\n'));
  }, [template, conversation, canPlan]);

  useEffect(() => {
    if (!inspectedTrace || settings || toolModeOpen || editor) return;
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.isComposing) setInspectedTrace(undefined);
    }
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [inspectedTrace, settings, toolModeOpen, editor]);

  const scrollBoxNode = scrollBox.current;
  useEffect(() => {
    const box = scrollBox.current;
    if (!box) return;
    const onScroll = () => {
      const distance = box.scrollHeight - box.scrollTop - box.clientHeight;
      setShowScrollBottom(distance > 180);
    };
    box.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => box.removeEventListener('scroll', onScroll);
  }, [scrollBoxNode, landing]);

  const liveInspectedTrace = inspectedTrace && inspectedTrace.groupKey.startsWith('stream')
    ? (() => {
        const matched = connectorTraces.find(
          (trace, idx) =>
            (inspectedTrace.trace.callId && trace.callId === inspectedTrace.trace.callId)
            || (!inspectedTrace.trace.callId && idx === inspectedTrace.index && trace.connectorId === inspectedTrace.trace.connectorId),
        );
        if (!matched) return inspectedTrace;
        return { ...inspectedTrace, trace: matched };
      })()
    : inspectedTrace;

  useEffect(() => {
    if (!restoredSession) return;
    needsFreshResetRef.current = false;
    setConnectorTraces([]);
    setInspectedTrace(undefined);
    setConversation(restoredSession.conversation);
    setSelection(selectionOf(restoredSession.conversation));
    setSelectedConnectors(restoredSession.conversation.connectorIds ?? []);
    setEditor(undefined);
    setFailedSend(undefined);
    setSettings(false);
    setMessage(undefined);
  }, [restoredSession]);

  useEffect(() => {
    if (!conversation || !tryConnector || appliedConnector.current === tryConnector) return;
    appliedConnector.current = tryConnector;
    const { id, prompt } = tryConnector;
    setSelectedConnectors(previous => (previous.includes(id) ? previous : [...previous, id]));
    if (prompt) setDraft(previous => [prompt, previous].filter(Boolean).join('\n\n'));
  }, [conversation, tryConnector]);

  useEffect(() => {
    if (resetSignal === lastResetSignal.current) return;
    lastResetSignal.current = resetSignal;
    pendingResetRef.current = true;
    const operation = active.current;
    if (operation?.action === 'send') {
      finish(operation);
      operation.controller.abort();
    }
  }, [resetSignal]);

  useEffect(() => {
    if (!pendingResetRef.current || !conversation || busy) return;
    pendingResetRef.current = false;
    if (hasConversationContent(conversation) && !checkingOutcome && !needsSync) {
      const titleSource = conversation.items.find(item => item.ref === 'P')?.title
        ?? conversation.history.find(entry => entry.role === 'user')?.text
        ?? '未命名会话';
      const title = titleSource.trim().replace(/\s+/g, ' ').slice(0, 28);
      onSessionArchive?.({
        id: `session-r${conversation.revision}-${Date.now()}`,
        title,
        revision: conversation.revision,
        updatedAt: new Date().toISOString(),
        conversation,
      });
      void submit({ action: 'reset', revision: conversation.revision });
    } else {
      input.current?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetSignal, conversation, busy, checkingOutcome, needsSync]);

  useEffect(() => {
    if (!pendingMessage && !streamText && !connectorTraces.length && !conversation?.history.length && !receipt) return;
    const box = scrollBox.current;
    if (streamText && box) {
      const distanceToBottom = box.scrollHeight - box.scrollTop - box.clientHeight;
      if (distanceToBottom > 180) return;
    }
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      tail.current?.scrollIntoView({ block: 'end' });
    });
  }, [conversation?.history.length, pendingMessage, streamText, connectorTraces.length, receipt]);

  useEffect(() => () => {
    if (scrollRafRef.current !== null) window.cancelAnimationFrame(scrollRafRef.current);
  }, []);

  async function submit(command: Command) {
    const operation = begin(command.action);
    if (!operation) return;
    setMessage(undefined);
    setFailedSend(undefined);
    if (command.action === 'send') {
      if (!command.regenerate && command.message === composedDraft) {
        operation.submittedDraft = draft;
        setDraft('');
      }
      setPendingMessage(command.message);
      setRegenerating(Boolean(command.regenerate));
      setStreamStage('context');
      setStreamStageText('正在整理所选仓库与引用…');
      setStreamThinking('');
      setStreamText('');
      setStreamSegments([]);
      setConnectorTraces([]);
    }
    try {
      let effectiveCommand = command;
      if (command.action === 'send' && needsFreshResetRef.current) {
        const latest = await query<Conversation>('conversation', operation.controller.signal);
        if (active.current !== operation) return;
        let baseRevision = latest.revision;
        if (hasConversationContent(latest) && latest.receipt?.status !== 'uncertain') {
          const fresh = await post<Conversation>('conversation', { action: 'reset', revision: latest.revision }, operation.controller.signal);
          if (active.current !== operation) return;
          baseRevision = fresh.revision;
        }
        needsFreshResetRef.current = false;
        effectiveCommand = { ...command, revision: baseRevision };
      } else if (command.action === 'reset') {
        needsFreshResetRef.current = false;
      }
      const next = effectiveCommand.action === 'send'
        ? await streamConversation(effectiveCommand, operation.controller.signal, event => {
            if (active.current !== operation) return;
            if (event.type === 'stage') {
              setStreamStage(event.stage);
              setStreamStageText(event.message);
            } else {
              setStreamSegments(previous => applyStreamEventToSegments(previous, event));
              if (event.type === 'thinking') {
                setStreamThinking(event.text);
              } else if (event.type === 'connector') {
                setConnectorTraces(previous => upsertConnectorTrace(previous, event));
              } else if (event.type === 'delta') {
                setStreamText(event.text);
              }
            }
          })
        : await post<Conversation>('conversation', command, operation.controller.signal);
      if (active.current !== operation) return;
      setConversation(next);
      onSessionChange?.(next.sessionId);
      if (command.action === 'send' || command.action === 'reset') setSelection(selectionOf(next));
      if (command.action === 'edit' || command.action === 'reset') setEditor(undefined);
      if (command.action === 'reset') {
        setDraft('');
        setIssueInput('');
        setIssueError('');
        setInspectedTrace(undefined);
        defaultConnectorsApplied.current = false;
        setSelectedConnectors([]);
        setSettings(false);
      }
      if (command.action === 'confirm' && (!next.receipt || next.receipt.status === 'preview')) setVerifyConfirm(command);
    } catch (error) {
      if (active.current !== operation) return;
      if (operation.submittedDraft) setDraft(operation.submittedDraft);
      setMessage({ text: conversationError(command.action, error), error: true });
      if (command.action === 'confirm') {
        setVerifyConfirm(command);
      } else {
        setFailedSend(retryAfterFailure(command, error));
        setNeedsSync(!canRetryPlanning(command.action, error));
      }
    } finally {
      finish(operation);
    }
  }

  function stop() {
    const operation = active.current;
    if (operation?.action !== 'send') return;
    if (operation.submittedDraft) setDraft(operation.submittedDraft);
    finish(operation);
    operation.controller.abort();
    setMessage({ text: '已停止生成。输入与上一个完整方案已保留。' });
    input.current?.focus();
  }

  function changeProject(project: string, checked: boolean) {
    if (!selection) return;
    const next = checked ? [...chosen, project] : chosen.filter(id => id !== project);
    setSelection({
      ...selection,
      projects: next,
      references: references.filter(id => scopedTasks.some(task => task.id === id && next.includes(task.projectId))),
    });
    setIssueError('');
  }

  function addReference(id: string) {
    if (!selection) return;
    if (!availableReferences.has(id)) {
      setIssueError('请从所选仓库中选择可读取的 Issue，或输入其规范 ID。');
      return;
    }
    setSelection({ ...selection, references: [...new Set([...references, id])] });
    setIssueError('');
    setIssueInput('');
  }

  function sendText(rawText: string, options?: { regenerate?: boolean }) {
    const text = rawText.trim();
    const messageToSend = options?.regenerate ? text : composeChatMessage(rawText, selectedSkills, attachedFiles);
    if (!conversation || !canPlan || shrinkingScope || !messageToSend || messageToSend.length > MAX_CHAT_MESSAGE_LENGTH) return;
    setSettings(false);
    setScopeView('root');
    if (!options?.regenerate && digest && isConfirmationMessage(text)) {
      setDraft('');
      void submit({ action: 'confirm', revision: conversation.revision, digest });
      return;
    }
    const agentConfig = runtimeAgentConfig(browserSettings, agent);
    void submit({
      action: 'send',
      revision: conversation.revision,
      message: messageToSend,
      agent,
      projects: chosen,
      references,
      connectorIds,
      toolMode,
      ...(agentConfig ? { agentConfig } : {}),
      ...(options?.regenerate ? { regenerate: true } : {}),
    });
  }

  function send() {
    if (!canSend) return;
    sendText(draft);
  }

  function closeEditor() {
    setEditor(undefined);
    requestAnimationFrame(() => input.current?.focus());
  }

  function edit(next: PlanItem[]) {
    if (!conversation || !editor || !canPlan || !inScope || planProblem(next, savedProjects.map(project => project.id), savedReferences.map(task => task.id))) return;
    void submit({ action: 'edit', revision: conversation.revision, items: next });
  }

  function createChild() {
    const next = 1 + Math.max(0, ...items.filter(item => childRef.test(item.ref)).map(item => Number(item.ref.slice(1))));
    setEditor({ ref: `T${next}`, parentId: 'P', project: items.find(item => item.ref === 'P')?.project ?? '', title: '', description: '', dependsOn: [] });
  }

  const projectFilter = projectSearch.trim().toLowerCase();
  const matchingProjects = projects.filter(project => `${project.name} ${project.id}`.toLowerCase().includes(projectFilter));
  const issueSearch = issueInput.trim().toLowerCase();
  const matchingIssues = issueSearch
    ? scopedTasks.filter(task => !references.includes(task.id) && `${task.id} ${task.title}`.toLowerCase().includes(issueSearch)).slice(0, 8)
    : [];
  const skillFilter = skillSearch.trim().toLowerCase();
  const matchingSkills = BUILTIN_SKILLS.filter(skill => `${skill.label} ${skill.detail}`.toLowerCase().includes(skillFilter));
  const toggleSkill = (id: string) =>
    setSelectedSkills(previous => (previous.includes(id) ? previous.filter(item => item !== id) : [...previous, id]));

  const reloadLabel = checkingOutcome ? '刷新回执' : needsSync ? '同步对话' : !conversation && !busy ? '重新加载' : undefined;
  const retryCommand = failedSend && conversation && canSend
    ? retryPlanningCommand(failedSend, {
        revision: conversation.revision,
        agent,
        message: composedDraft,
        projects: chosen,
        references,
        connectorIds,
        agentConfig: runtimeAgentConfig(browserSettings, agent),
      })
    : undefined;

  const composer = conversation && selection && !writeFinished && receipt?.status !== 'uncertain' && (
    <Composer
      conversation={conversation}
      selection={selection}
      setSelection={setSelection}
      landing={landing}
      digest={digest}
      items={items}
      draft={draft}
      setDraft={setDraft}
      busy={busy}
      checkingOutcome={checkingOutcome}
      locked={locked}
      canSend={canSend}
      request={request}
      agent={agent}
      inputRef={input}
      messageId={messageId}
      settingsId={settingsId}
      scopeAnchorRef={scopeAnchor}
      fileInputRef={fileInput}
      settings={settings}
      setSettings={setSettings}
      scopeView={scopeView}
      setScopeView={setScopeView}
      allProjects={allProjects}
      projects={projects}
      matchingProjects={matchingProjects}
      chosen={chosen}
      references={references}
      scopedTasks={scopedTasks}
      matchingIssues={matchingIssues}
      issueInput={issueInput}
      setIssueInput={setIssueInput}
      issueError={issueError}
      setIssueError={setIssueError}
      projectSearch={projectSearch}
      setProjectSearch={setProjectSearch}
      skillSearch={skillSearch}
      setSkillSearch={setSkillSearch}
      matchingSkills={matchingSkills}
      selectedSkills={selectedSkills}
      toggleSkill={toggleSkill}
      attachedFiles={attachedFiles}
      setAttachedFiles={setAttachedFiles}
      allConnectors={allConnectors}
      connectors={connectors}
      activeConnectors={activeConnectors}
      connectorIds={connectorIds}
      toggleConnector={toggleConnector}
      setConnectors={onConnectors ?? setLocalConnectors}
      toolMode={toolMode}
      setToolMode={setToolMode}
      toolModeOpen={toolModeOpen}
      setToolModeOpen={setToolModeOpen}
      toolModeRef={toolModeRef}
      changeProject={changeProject}
      addReference={addReference}
      onSend={send}
      onStop={stop}
      onNavigate={onNavigate}
      onOpenSettings={onOpenSettings}
    />
  );

  return (
    <section
      className="afk-chat"
      data-landing={landing}
      data-inspector-open={liveInspectedTrace ? 'true' : undefined}
      aria-label="对话创建任务"
    >
      <div className="afk-chat-main">
        <div className="afk-chat-scroll" ref={scrollBox}>
          <div className="afk-chat-width afk-chat-thread">
            {landing && <header className="afk-chat-welcome"><h1>今天想完成什么任务？</h1></header>}
            <MessageList
              conversation={conversation}
              agent={agent}
              pendingMessage={pendingMessage}
              regenerating={regenerating}
              streamStage={streamStage}
              streamStageText={streamStageText}
              streamThinking={streamThinking}
              streamText={streamText}
              streamSegments={streamSegments}
              connectorTraces={connectorTraces}
              canPlan={canPlan}
              shrinkingScope={shrinkingScope}
              busy={busy}
              activeTraceKey={liveInspectedTrace?.traceKey}
              schemas={toolViewSchemas}
              onInspectTrace={selection => setInspectedTrace(prev => (prev?.traceKey === selection.traceKey ? undefined : selection))}
              onSendText={sendText}
            />
            {conversation && items.length > 0 && (
              <PlanPanel
                conversation={conversation}
                items={items}
                editor={editor}
                setEditor={setEditor}
                editedItems={editedItems}
                editProblem={editProblem}
                downstream={downstream}
                savedProjects={savedProjects}
                savedReferences={savedReferences}
                inScope={inScope}
                problem={problem}
                shrinkingScope={shrinkingScope}
                canPlan={canPlan}
                busy={busy}
                request={request}
                writeFinished={writeFinished}
                checkingOutcome={checkingOutcome}
                digest={digest}
                receipt={receipt}
                editorForm={editorForm}
                onCloseEditor={closeEditor}
                onEdit={edit}
                onCreateChild={createChild}
                onSubmit={submit}
                onCloseSettings={() => setSettings(false)}
              />
            )}
            {receipt && receipt.status !== 'preview' && <Receipt key={conversation?.digest} receipt={receipt} digest={conversation?.digest} />}
            <div ref={tail} />
          </div>
        </div>
        <div className="afk-chat-footer">
          {!landing && showScrollBottom && (
            <button
              type="button"
              className="afk-chat-scroll-bottom"
              aria-label="回到底部"
              title="回到底部"
              onClick={() => tail.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })}
            >
              <ArrowDown size={15} aria-hidden="true" />
            </button>
          )}
          <div className="afk-chat-width">
            {!conversation && request === 'read' && <ChatSkeleton />}
            {message?.error || reloadLabel ? (
              <div className="afk-chat-feedback">
                {request !== 'read' && <CircleAlert size={16} aria-hidden="true" />}
                <p role={message?.error ? 'alert' : 'status'}>
                  {request === 'read'
                    ? (checkingOutcome ? '正在查询创建结果…' : '正在同步对话…')
                    : message?.text ?? '任务创建结果待确认，请勿重复提交。'}
                </p>
                {reloadLabel && (
                  <button type="button" className="afk-text-button" disabled={busy} onClick={() => void load(!conversation)}>
                    <RotateCw size={14} aria-hidden="true" />
                    {reloadLabel}
                  </button>
                )}
                {!reloadLabel && canPlan && retryCommand && (
                  <button
                    type="button"
                    className="afk-text-button"
                    disabled={busy}
                    onClick={() => {
                      setFailedSend(undefined);
                      void submit(retryCommand);
                    }}
                  >
                    <RotateCw size={14} aria-hidden="true" /> 重发消息
                  </button>
                )}
              </div>
            ) : (
              message && <p className="afk-subtle" role="status">{message.text}</p>
            )}
            {template && composer && !editor && <p className="afk-subtle">已引入工作流「{template.name}」，可按当前任务继续编辑。</p>}
            {composedDraft.length > MAX_CHAT_MESSAGE_LENGTH && (
              <p className="afk-chat-error" role="alert">消息超过 16000 字符，请缩短后发送。</p>
            )}
            {composer}
          </div>
        </div>
      </div>
      <TraceInspector
        selection={liveInspectedTrace}
        schemas={toolViewSchemas}
        onSelect={setInspectedTrace}
        onClose={() => setInspectedTrace(undefined)}
      />
    </section>
  );
}
