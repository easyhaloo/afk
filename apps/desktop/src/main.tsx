import { useEffect, useMemo, useRef, useState } from "react";
/** AFK Control design: quiet local-operations shell; runtime cards are secondary to Timeline evidence and stay concise. */
import { Overlay } from "./overlay.js";
import { createRoot } from "react-dom/client";
import {
  Activity, Archive, Bot, Boxes, Braces, Check, ChevronDown, ChevronRight, CircleCheck, CircleDashed, CircleX,
  ClipboardList, Clock3, Container, FolderOpen, GitBranch, LayoutList, Plus, RefreshCw, ChevronLeft,
  Send, Settings2, Terminal, TerminalSquare, TriangleAlert, Workflow, X,
} from "lucide-react";
import "./tokens.css";
import "./styles.css";
import "./timeline.css";
import "./runtime.css";
import "./replay.css";
import "./layout.css";
import "./control.css";
import "./chrome.css";
import "./selection.css";
import "./features/run-center/execution.css";
import "./features/workflows/workflow-studio.css";
import claudeIcon from "./assets/runtime-icons/claude-official.ico";
import codexIcon from "./assets/runtime-icons/codex-openai-official.png";
import geminiIcon from "./assets/runtime-icons/gemini-cli-official.png";
import openCodeIcon from "./assets/runtime-icons/opencode-official.svg";
import { presentationSnapshot } from "./mock-data.js";
import { Empty } from "./components/EmptyState.js";
import { ProviderIcon } from "./components/ProviderIcon.js";
import { SelectMenu } from "./components/SelectMenu.js";
import { SegmentedControl } from "./components/SegmentedControl.js";
import { ResourceSearch } from "./components/ResourceSearch.js";
import { Settings } from "./features/settings/SettingsPage.js";
import { SshHostsPage } from "./features/ssh/SshHostsPage.js";
import { BacklogPage } from "./features/backlog/BacklogPage.js";
import { WorkItemsPage } from "./features/work-items/WorkItemsPage.js";
import { TerminalSheet } from "./features/terminal/TerminalSheet.js";
import { applySshSessionEvents, createEarlySshSessionBuffer, type SshTerminalState } from "./features/terminal/ssh-session-buffer.js";
import { groupRuntimeEvents, parseRuntimeSource, runtimeEventTitle, runtimeStateMeta, runtimeWorkspacePath, searchRuntimeEvents, type RuntimeVisualState } from "./features/run-center/runtime-presentation.js";
import { executionHistoryEvents } from "./features/run-center/execution-events.js";
import { useExecutionHistory } from "./features/run-center/use-execution-history.js";
import { RunTimelineSection } from "./features/run-center/RunTimelineView.js";
import { Workflows, type WorkflowLeaveState } from "./features/workflows/Workflows.js";
import { SshConfirmDialog } from "./features/ssh/SshConfirmDialog.js";
import { WorkflowInstancesPage, type ExecutionSelection } from "./features/workflows/WorkflowInstancesPage.js";
import type { ProviderProjectRef } from "../shared/backlog-contract.js";
import type { DesktopUpdateStatus } from "../shared/ipc-contract.js";
import type { ExecutionRunDetail, ExecutionSummary } from "../shared/execution-contract.js";
import type { SshSession } from "../shared/ssh-contract.js";

type Phase = "ready" | "active" | "verify" | "attention";
type RecordStatus = "queued" | "running" | "waiting_confirmation" | "completed" | "failed";
type View = "queue" | "board" | "workflows" | "workflowInstances" | "agents" | "repositories" | "containers" | "events" | "ssh" | "backlog" | "projectBacklog" | "settings";
type NavigationItem = [View, string, typeof LayoutList];

const label: Record<Phase, string> = {
  ready: "待执行",
  active: "执行中",
  verify: "已完成",
  attention: "待处理",
};

const recordStatusLabel: Record<RecordStatus, string> = {
  queued: "待执行",
  running: "运行中",
  waiting_confirmation: "待确认",
  completed: "已完成",
  failed: "失败",
};

const defaultAppearance: AppearancePreferences = { locale: "system", fontFamily: "system", fontScale: "medium", handDrawnHeaders: true, theme: "dark" };

function eventStatus(event: RuntimeEvent): RecordStatus {
  const structured = String(event.status ?? "").trim().toLowerCase().replaceAll("-", "_");
  if (["waiting_confirmation", "awaiting_confirmation", "attention_required", "hitl_requested", "blocked", "needs_confirmation"].includes(structured)) return "waiting_confirmation";
  if (["running", "active", "agent_exec", "tool_start", "in_progress"].includes(structured)) return "running";
  if (["completed", "complete", "success", "verify_pass", "passed", "done", "tool_result"].includes(structured)) return "completed";
  if (["failed", "error", "cancelled", "aborted", "timed_out"].includes(structured)) return "failed";
  if (["queued", "pending", "created"].includes(structured)) return "queued";

  const text = (event.status + " " + event.result + " " + event.nextStep + " " + event.raw).toLowerCase();
  if (/等待确认|待确认|需要确认|配置异常|attention_required|hitl|handoff/.test(text)) return "waiting_confirmation";
  if (/失败|错误|异常|无法|error|fail|blocked|timeout/.test(text)) return "failed";
  if (/已完成|完成|已通过|通过|success|pass|completed/.test(text)) return "completed";
  if (/正在|执行中|运行中|agent|exec|validate|分析中/.test(text)) return "running";
  return "queued";
}

function phaseOf(event: RuntimeEvent): Phase {
  const status = eventStatus(event);
  if (status === "running") return "active";
  if (status === "completed") return "verify";
  if (status === "waiting_confirmation" || status === "failed") return "attention";
  return "ready";
}

function Track({ phase, index, variant = "full", live = false, fresh = false }: { phase: Phase; index: number; variant?: "compact" | "card" | "full" | "archive"; live?: boolean; fresh?: boolean }) {
  const position = phase === "active" ? 61 : phase === "verify" ? 83 : phase === "attention" ? 45 : 18;
  return (
    <div className={`track track-${phase} track-${variant}${live ? " is-live" : ""}${fresh ? " is-fresh" : ""}`} aria-label={`${label[phase]} Timeline${live ? "，当前正在运行" : ""}`} role="img">
      <span className="track-stage prepare">准备</span><span className="track-stage execute">执行</span><span className="track-stage verify">验证</span>
      <i className="track-rail" />
      <i className="track-segment first" />
      <i className="track-segment second" />
      <i className="track-segment third" />
      <i className="track-check first" />
      <i className="track-check second" />
      <i className="track-check third" />
      <i className="track-playhead" style={{ left: `${Math.min(92, position + (index % 4) * 2)}%` }} />
      <i className="track-focus-ring" style={{ left: `${Math.min(92, position + (index % 4) * 2)}%` }} />
    </div>
  );
}

function StateGlyph({ phase, size = 15, muted = false }: { phase: RuntimeVisualState; size?: number; muted?: boolean }) {
  const meta = runtimeStateMeta(phase);
  const Icon = phase === "active" ? Activity : phase === "verify" ? Check : phase === "failed" ? CircleX : phase === "attention" ? Clock3 : CircleDashed;
  return <span className={`state-glyph ${phase}${muted ? " muted" : ""}`} title={meta.ariaLabel} aria-label={meta.ariaLabel}><Icon size={size} strokeWidth={phase === "active" ? 2.1 : 1.8} aria-hidden="true" /></span>;
}

function RuntimeSource({ source }: { source: string }) {
  const parsed = parseRuntimeSource(source);
  return <span className="runtime-source" title={source}>{parsed.provider ? <ProviderIcon provider={parsed.provider} size={14} /> : <FolderOpen size={14} aria-hidden="true" />}<span className="runtime-repository">{parsed.repository}</span>{parsed.workItem ? <span className="runtime-work-item">{parsed.workItem}</span> : null}</span>;
}

function App() {
  const [view, setCurrentView] = useState<View>("backlog");
  const [focusWorkItemId, setFocusWorkItemId] = useState<string | undefined>();
  const [backlogRefreshVersion, setBacklogRefreshVersion] = useState(0);
  const [workflowSelection, setWorkflowSelection] = useState<ExecutionSelection>();
  const [focusTemplateId, setFocusTemplateId] = useState<string>();
  const [environmentSelection, setEnvironmentSelection] = useState<ExecutionSelection>();
  const [runMode, setRunMode] = useState<"queue" | "board">("queue");
  const [runFilter, setRunFilter] = useState<"all" | "open" | "fail">("all");
  const [runQuery, setRunQuery] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [workItemTitles, setWorkItemTitles] = useState<Record<string, string>>({});
  const { executions: auditedExecutions, error: auditError, find: findExecution, cancelLookup, nextCursor: executionCursor, loadMore: loadMoreExecutions } = useExecutionHistory(view === "queue" || view === "board" || view === "workflowInstances");
  const workflowLeave = useRef<WorkflowLeaveState>({ dirty: false, saving: false });
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false);
  const [pendingWorkflowLeave, setPendingWorkflowLeave] = useState<(() => void) | null>(null);
  const requestWorkflowLeave = (action: () => void) => {
    if (workflowLeave.current.saving) return;
    if (workflowLeave.current.dirty) setPendingWorkflowLeave(() => action);
    else action();
  };
  const setView = (nextView: View) => {
    const navigate = () => { cancelLookup(); setCurrentView(nextView); };
    if (nextView === view) navigate();
    else requestWorkflowLeave(navigate);
  };
  const [selected, setSelected] = useState<RuntimeEvent | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [session, setSession] = useState("");
  const [sessionWorkspace, setSessionWorkspace] = useState("");
  const [terminal, setTerminal] = useState<SshTerminalState>({ open: false, pane: "", mode: "tmux" });
  const [line, setLine] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [freshIds, setFreshIds] = useState<Set<string>>(new Set());
  const [replayRun, setReplayRun] = useState("");
  const [inspectorCollapsed, setInspectorCollapsed] = useState(true);
  const [lastCheckedAt, setLastCheckedAt] = useState<number | null>(null);
  const [appearance, setAppearance] = useState<AppearancePreferences>(defaultAppearance);
  const [updateStatus, setUpdateStatus] = useState<DesktopUpdateStatus>({ state: "idle" });
  const freshTimer = useRef<number | null>(null);
  const refreshInFlight = useRef(false);
  const activeSshSessionId = useRef<string | null>(null);
  const earlySshSessionBuffer = useRef(createEarlySshSessionBuffer());

  const refresh = async (target = workspace) => {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    setLoading(true);
    setError(null);
    try {
      const liveSnapshot = await window.afkDesktop.snapshot(target);
      const { snapshot: next } = presentationSnapshot(liveSnapshot);
      const priorIds = new Set(snapshot?.events.map((item) => item.id) ?? []);
      const addedIds = snapshot ? next.events.filter((item) => !priorIds.has(item.id)).map((item) => item.id) : [];
      setSnapshot(next);
      if (addedIds.length) {
        setFreshIds(new Set(addedIds));
        if (freshTimer.current) window.clearTimeout(freshTimer.current);
        freshTimer.current = window.setTimeout(() => setFreshIds(new Set()), 1400);
      }
      if (next.workspace.root !== workspace) setFocusTemplateId(undefined);
      setWorkspace(next.workspace.root);
      setSelected((current) => current ? next.events.find((item) => item.id === current.id) ?? current : null);
      setReplayRun((current) => next.events.some((item) => item.source === current) ? current : next.events[0]?.source ?? "");
      if (!session && next.sessions[0]) {
        setSession(next.sessions[0].name);
        setSessionWorkspace(next.sessions[0].workspace);
      }
      setLastCheckedAt(Date.now());
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      refreshInFlight.current = false;
      setLoading(false);
    }
  };

  const chooseWorkspace = () => requestWorkflowLeave(() => {
    setSwitchingWorkspace(true);
    void (async () => {
      try {
        const target = await window.afkDesktop.chooseWorkspace();
        if (target && target !== workspace) await refresh(target);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setSwitchingWorkspace(false);
      }
    })();
  });

  useEffect(() => {
    const preventUnload = (event: BeforeUnloadEvent) => {
      if (!workflowLeave.current.dirty && !workflowLeave.current.saving) return;
      event.preventDefault();
      event.returnValue = false;
    };
    window.addEventListener("beforeunload", preventUnload);
    return () => window.removeEventListener("beforeunload", preventUnload);
  }, []);
  useEffect(() => () => { if (freshTimer.current) window.clearTimeout(freshTimer.current); }, []);
  useEffect(() => { void refresh(""); }, []);
  useEffect(() => {
    if (view !== "queue" && view !== "board" && view !== "events") return;
    let current = true;
    void window.afkDesktop.workItems.list().then(inventory => {
      if (!current) return;
      setWorkItemTitles(Object.fromEntries(inventory.items.map(item => [item.id, item.title])));
    }).catch(() => undefined);
    return () => { current = false; };
  }, [view]);
  useEffect(() => {
    if (view !== "containers") return;
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 5000);
    return () => { window.clearInterval(timer); };
  }, [view, workspace]);
  useEffect(() => { void window.afkDesktop.appearance().then(setAppearance).catch(() => setAppearance(defaultAppearance)); }, []);
  useEffect(() => { const off = window.afkDesktop.update.onStatus(setUpdateStatus); void window.afkDesktop.update.getStatus().then(setUpdateStatus).catch(error => setUpdateStatus({ state: "error", message: error instanceof Error ? error.message : String(error) })); return off; }, []);
  useEffect(() => {
    const buffer = earlySshSessionBuffer.current;
    const offData = window.afkDesktop.ssh.onData((sessionId, data) => {
      if (activeSshSessionId.current === sessionId) setTerminal((current) => applySshSessionEvents(current, sessionId, [{ type: "data", data }]));
      else buffer.pushData(sessionId, data);
    });
    const offExit = window.afkDesktop.ssh.onExit((sessionId, code) => {
      if (activeSshSessionId.current === sessionId) {
        setTerminal((current) => applySshSessionEvents(current, sessionId, [{ type: "exit", code }]));
        activeSshSessionId.current = null;
        buffer.close(sessionId);
      } else buffer.pushExit(sessionId, code);
    });
    return () => { offData(); offExit(); buffer.clearAll(); };
  }, []);
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.afkTheme = appearance.theme;
    root.dataset.afkHand = appearance.handDrawnHeaders ? "1" : "0";
    root.dataset.afkFont = appearance.fontFamily;
    root.dataset.afkScale = appearance.fontScale;
  }, [appearance]);

  const events = useMemo(() => {
    const source = view === "events" ? snapshot?.events ?? [] : executionHistoryEvents(auditedExecutions, snapshot?.workItemRuns ?? []);
    return source.map(event => ({ ...event, title: workItemTitles[event.source] }));
  }, [snapshot, auditedExecutions, view, workItemTitles]);
  const visibleRunEvents = useMemo(() => {
    const searched = searchRuntimeEvents(events, runQuery);
    if (runFilter === "all") return searched;
    if (runFilter === "open") return searched.filter(e => { const s = eventStatus(e); return s === "running" || s === "waiting_confirmation"; });
    return searched.filter(e => eventStatus(e) === "failed");
  }, [events, runQuery, runFilter]);

  const runStats = useMemo(() => {
    // Compute from auditedExecutions (which has accurate run status) rather than
    // snapshot.events, which only carries queued/initial statuses from the snapshot pipeline.
    // "pending" is a queued work item, not a run in flight — the prototype
    // gives 排队中 its own state and counts it in none of the five tiles, so
    // folding it in here made every queued item read as 运行中.
    const running = auditedExecutions.filter(ex => ex.status === "running").length;
    const waiting = auditedExecutions.filter(ex => ex.status === "awaiting_human").length;
    const failed = auditedExecutions.filter(ex => ex.status === "failed" || ex.status === "cancelled").length;
    const done = auditedExecutions.filter(ex => ex.status === "succeeded").length;
    const tokens = auditedExecutions.reduce((sum, ex) => sum + (ex.usage?.totalTokens ?? 0), 0);
    return { running, waiting, failed, done, tokens };
  }, [auditedExecutions]);

  const groups = useMemo(() => {
    const value: Record<Phase, RuntimeEvent[]> = { ready: [], active: [], verify: [], attention: [] };
    groupRuntimeEvents(visibleRunEvents).forEach((group) => value[phaseOf(group.events[0])].push(group.events[0]));
    return value;
  }, [visibleRunEvents]);
  const selectedHistory = useMemo(() => {
    if (!selected) return [];
    return groupRuntimeEvents(events).find((group) => group.source === selected.source)?.events ?? [selected];
  }, [events, selected]);

  const openSession = async (name: string, targetWorkspace = workspace) => {
    activeSshSessionId.current = null;
    setSession(name);
    setSessionWorkspace(targetWorkspace);
    setConfirmed(false);
    setTerminal({ open: true, pane: "正在读取 tmux 窗格…", mode: "tmux" });
    try {
      const pane = await window.afkDesktop.tmuxPane(targetWorkspace, name);
      setTerminal({ open: true, pane, mode: "tmux" });
    } catch (cause) {
      setTerminal({ open: true, pane: `无法读取会话：${String(cause)}`, mode: "tmux" });
    }
  };

  const openEventTerminal = async (event: RuntimeEvent) => {
    await openExecutionTerminal(event.id);
  };

  const openExecutionTerminal = async (runId: string, resourceId?: string) => {
    setSession("");
    setConfirmed(false);
    try {
      const resolved = await window.afkDesktop.workItems.resolveAttachTarget({ runId, resourceId });
      if (!resolved.available) {
        setTerminal({ open: true, pane: `无法接管运行\n\n${resolved.unavailable.reason}`, mode: "notice" });
        return;
      }
      const attached = await window.afkDesktop.workItems.attach({ runId, resourceId: resolved.environment.resourceId });
      setTerminal({ open: true, pane: "", mode: "attach", attachId: attached.attachId });
    } catch (cause) {
      setTerminal({ open: true, pane: `无法接管运行\n\n${cause instanceof Error ? cause.message : String(cause)}`, mode: "notice" });
    }
  };

  useEffect(() => {
    const onData = window.afkDesktop.workItems.onAttachData((attachId, data) => {
      setTerminal(current => current.attachId === attachId ? { ...current, pane: current.pane + data } : current);
    });
    const onExit = window.afkDesktop.workItems.onAttachExit((attachId, code) => {
      setTerminal(current => current.attachId === attachId ? { ...current, pane: `${current.pane}\n\n[接管终端已断开，退出码 ${code}]` } : current);
    });
    return () => { onData(); onExit(); };
  }, []);

  const openSshSession = (sshSession: SshSession, publicKeyPath?: string) => {
    activeSshSessionId.current = sshSession.id;
    const bufferedEvents = earlySshSessionBuffer.current.open(sshSession.id);
    setTerminal(applySshSessionEvents({ open: true, pane: "", mode: "ssh", sshSession, publicKeyPath }, sshSession.id, bufferedEvents));
    if (bufferedEvents.some((event) => event.type === "exit")) {
      activeSshSessionId.current = null;
      earlySshSessionBuffer.current.close(sshSession.id);
    }
  };
  const closeTerminal = () => {
    if (terminal.mode === "attach" && terminal.attachId) void window.afkDesktop.workItems.detach(terminal.attachId);
    if (terminal.mode === "ssh" && terminal.sshSession) {
      activeSshSessionId.current = null;
      earlySshSessionBuffer.current.close(terminal.sshSession.id);
      if (terminal.sshSession.state !== "closed") void window.afkDesktop.ssh.close(terminal.sshSession.id);
    }
    setTerminal((current) => ({ ...current, open: false }));
  };

  const sendInput = async () => {
    if (!confirmed || !session || !line.trim()) return;
    try {
      const targetWorkspace = sessionWorkspace || workspace;
      await window.afkDesktop.tmuxSend(targetWorkspace, session, line);
      setTerminal({ open: true, pane: await window.afkDesktop.tmuxPane(targetWorkspace, session), mode: "tmux" });
      setLine("");
      setConfirmed(false);
    } catch (cause) {
      setTerminal((current) => ({ ...current, pane: `${current.pane}\n\n[发送失败] ${String(cause)}` }));
    }
  };

  const navGroups: Array<{ label: string; title: string; items: NavigationItem[] }> = [
    { label: "Work", title: "工作", items: [["backlog", "工作项", ClipboardList], ["queue", "运行中心", Workflow]] },
    { label: "Automation", title: "自动化", items: [["workflows", "工作流", Boxes], ["agents", "Agents", Activity]] },
    { label: "Resources", title: "资源", items: [["repositories", "代码仓库", FolderOpen], ["containers", "执行环境", Container], ["ssh", "SSH 主机", Terminal]] },
    { label: "System", title: "系统", items: [["events", "活动记录", Archive]] },
  ];
  /* 设置 is a global entry, not a business page: it renders in the sidebar's
     bottom constant area (PRD-2026-10-22-001) but stays in the nav list so
     快速查找 can still reach it. */
  const globalNav: NavigationItem = ["settings", "设置", Settings2];
  const nav = [...navGroups.flatMap((group) => group.items), globalNav];
  const navGroupTitles = new Map(navGroups.flatMap((group) => group.items.map(([key]) => [key, group.title] as const)));
  navGroupTitles.set("settings", "系统");
  const activeNav = view === "board" ? "queue" : view === "workflowInstances" ? "workflows" : view;
  const title = nav.find(([key]) => key === activeNav)?.[1] ?? "运行";
  const subtitle = view === "workflowInstances" ? "每次运行的工作流快照与执行记录" : activeNav === "queue" ? "本机正在跑的任务，按最近更新排序" : activeNav === "workflows" ? "模板库与项目级可执行模板" : activeNav === "repositories" ? "已授权 Provider 中可访问的仓库" : "";
  const runtimes = snapshot?.agentRuntimes ?? [];
  const availableRuntimeCount = runtimes.filter((runtime) => runtime.available).length;
  const runtimeTotal = runtimes.length || 4;
  const unavailableRuntimeCount = runtimes.filter((runtime) => !runtime.available).length;
  const activateView = (nextView: View) => {
    setView(nextView);
    if (nextView === "events" && selected) setReplayRun(selected.source);
    setSelected(null);
    if (nextView === "containers") setEnvironmentSelection(undefined);
    if (nextView === "workflows" && view !== "workflows") setFocusTemplateId(undefined);
  };
  const openWorkflowInstance = (runId: string, workItemId: string) => {
    setWorkflowSelection({ runId, workItemId });
    setView("workflowInstances");
  };
  const openRun = async (selection: ExecutionSelection) => {
    const execution = await findExecution(selection.runId, selection.workItemId);
    if (!execution) return;
    setSelected(executionHistoryEvents([execution], [])[0]);
    setRunQuery(selection.runId);
    setInspectorCollapsed(false);
    setView("queue");
  };
  const openEnvironmentWorkflow = async (runId: string) => {
    if (environmentSelection?.runId === runId) { openWorkflowInstance(runId, environmentSelection.workItemId); return; }
    const execution = await findExecution(runId);
    if (execution) openWorkflowInstance(runId, execution.workItemId);
  };
  const openDefinition = async (detail: ExecutionRunDetail) => {
    if (!detail.workspacePath || !detail.workflow) return;
    if (!await refresh(detail.workspacePath)) return;
    setFocusTemplateId(detail.workflow.name);
    setView("workflows");
  };
  const openEventDetails = (event: RuntimeEvent) => {
    setSelected(event);
    setInspectorCollapsed(false);
  };
  const updateAppearance = (patch: Partial<AppearancePreferences>) => {
    const next = { ...appearance, ...patch };
    setAppearance(next);
    void window.afkDesktop.saveAppearance(next).then(setAppearance).catch(() => undefined);
  };

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark">A</span><strong>AFK <b>/</b> CONTROL</strong><small>LOCAL OPERATIONS</small></div>
        <button type="button" className="workspace-switcher" aria-label="选择本地工作区" title={workspace || "选择本地工作区"} disabled={loading || switchingWorkspace || workflowLeave.current.saving} onClick={chooseWorkspace}><FolderOpen size={16} /><span>{workspace.split(/[\\/]/).filter(Boolean).at(-1) || "选择工作区"}</span></button>
        <nav className="primary-nav" aria-label="主导航">{navGroups.map((group) => <section className="nav-group" aria-label={group.label} key={group.label}><span className="nav-label">{group.title}</span><span className="nav-group-label">{group.label}</span>{group.items.map(([key, text, Icon]) => <button key={key} className={activeNav === key ? "nav-item active" : "nav-item"} aria-current={activeNav === key ? "page" : undefined} title={text} onClick={() => { if (key === "queue") setRunMode("queue"); activateView(key); }}><Icon size={16} aria-hidden="true" />{text}{key === "agents" && runtimes.length ? <em className="healthy-badge">{availableRuntimeCount}/{runtimeTotal}</em> : null}</button>)}</section>)}</nav>
        <div className="sidebar-bottom">
          <div className="sidebar-quick-find"><SelectMenu label="快速查找" value={activeNav} options={nav.map(([key, text]) => ({ value: key, label: text, description: navGroupTitles.get(key) }))} search={{ label: "搜索页面" }} onChange={activateView} /></div>
          <nav className="sidebar-global-nav" aria-label="全局入口">
            <button type="button" className={activeNav === "settings" ? "nav-item settings-entry active" : "nav-item settings-entry"} aria-current={activeNav === "settings" ? "page" : undefined} title="设置" onClick={() => activateView("settings")}><Settings2 size={16} aria-hidden="true" />设置</button>
          </nav>
        </div>
      </aside>

      <section className="content-shell">
        <header className="topbar">
          <div className="topbar-context"><div className="breadcrumb"><span>AFK</span><b>›</b><strong>{title}</strong></div>{subtitle ? <span className="topbar-subtitle">{subtitle}</span> : null}{view === "queue" || view === "board" ? <div className="run-view-switcher header-run-mode" aria-label="运行视图切换"><button className={runMode === "queue" ? "active" : ""} onClick={() => { setRunMode("queue"); setView("queue"); }}><LayoutList size={14} />队列</button><button className={runMode === "board" ? "active" : ""} onClick={() => { setRunMode("board"); setView("board"); }}><Workflow size={14} />看板</button></div> : null}{view === "agents" ? <AgentHeaderSummary available={availableRuntimeCount} total={runtimeTotal} unavailable={unavailableRuntimeCount} /> : null}</div>
          {view === "workflows" || view === "workflowInstances" ? <SegmentedControl label="工作流视图" value={view} options={[{ value: "workflows", label: "定义" }, { value: "workflowInstances", label: "运行实例" }]} onChange={value => setView(value as View)} /> : null}
        </header>
        {error ? <div className="error-banner"><X size={15} />{error}</div> : null}
        {auditError && (view === "queue" || view === "board" || view === "workflowInstances") ? <div className="error-banner"><X size={15} />运行审计查询失败：{auditError}</div> : null}
        <div className={view === "queue" || view === "board" ? "run-center-layout" : "view-layout"}>
        {/* Overlays portal here, beside .workspace rather than inside it — see src/overlay.tsx.
            display:contents keeps the host from generating a box. */}
        <div id="afk-overlay-root" style={{ display: "contents" }} />
        {pendingWorkflowLeave ? <SshConfirmDialog title="放弃未保存的更改？" description="离开后，此处的更改将丢失。" confirmLabel="放弃更改" confirmAriaLabel="放弃更改并离开" onCancel={() => setPendingWorkflowLeave(null)} onConfirm={() => {
          setPendingWorkflowLeave(null);
          pendingWorkflowLeave();
        }} /> : null}
        <div className="workspace" inert={switchingWorkspace}>
          {view === "queue" || view === "board" ? <div className="run-center-toolbar"><div className="stats"><div><b>{runStats.running}</b><span>运行中</span></div><div className="hot"><b>{runStats.waiting}</b><span>等待确认</span></div><div className="bad"><b>{runStats.failed}</b><span>失败</span></div><div className="ok"><b>{runStats.done}</b><span>今日完成</span></div></div><div className="resource-toolbar run-resource-toolbar"><SegmentedControl label="运行筛选" value={runFilter} options={[{ value: "all", label: "全部", count: events.length }, { value: "open", label: "进行中", count: runStats.running + runStats.waiting }, { value: "fail", label: "失败", count: runStats.failed }]} onChange={v => setRunFilter(v as typeof runFilter)} /><ResourceSearch label="搜索运行、工作项或事件" value={runQuery} onChange={setRunQuery} /></div></div> : null}
          {view === "queue" ? <Queue events={visibleRunEvents} selected={selected} freshIds={freshIds} onSelect={openEventDetails} /> : null}
          {view === "board" ? <Board groups={groups} selected={selected} freshIds={freshIds} onSelect={openEventDetails} /> : null}
          {view === "agents" ? <Agents snapshot={snapshot} loading={loading} lastCheckedAt={lastCheckedAt} onRefresh={() => void refresh()} /> : null}
          {view === "repositories" ? <Repositories /> : null}
          {view === "containers" ? <Environments snapshot={snapshot} selection={environmentSelection} onWorkflow={runId => void openEnvironmentWorkflow(runId).catch(cause => setError(String(cause)))} onTerminal={(name, targetWorkspace, runId, resourceId) => runId ? void openExecutionTerminal(runId, resourceId) : void openSession(name, targetWorkspace)} /> : null}
          {view === "ssh" ? <SshHostsPage onSession={openSshSession} /> : null}
          {view === "backlog" ? <WorkItemsPage workspace={workspace} focusWorkItemId={focusWorkItemId} agentRuntimes={snapshot?.agentRuntimes} defaultAgent={snapshot?.workflow.agentDefault} onAttach={(runId) => void openExecutionTerminal(runId)} onWorkflow={openWorkflowInstance} onCreate={() => setView("projectBacklog")} onReviewMerge={() => { setBacklogRefreshVersion(version => version + 1); setView("projectBacklog"); }} /> : null}
          {view === "projectBacklog" ? <BacklogPage workspace={workspace} refreshVersion={backlogRefreshVersion} defaultAgent={snapshot?.workflow.agentDefault ?? "claude-code"} defaultTemplate={snapshot?.workflow.templateName} templates={snapshot?.workflowTemplates ?? []} onOpenWorkItem={(workItemId) => { setFocusWorkItemId(workItemId); setView("backlog"); }} /> : null}
          {view === "workflows" ? <Workflows key={`${workspace}:${focusTemplateId ?? ""}`} snapshot={snapshot} focusTemplateId={focusTemplateId} leaveState={workflowLeave} onLeave={requestWorkflowLeave}
            onTemplateSaved={(root, template) => setSnapshot(current => current?.workspace.root === root ? { ...current, workflowTemplates: [...current.workflowTemplates.filter(item => item.id !== template.id), template].sort((a, b) => a.id.localeCompare(b.id)) } : current)}
            onSettingsSaved={(root, workflow) => setSnapshot(current => current?.workspace.root === root ? { ...current, workflow } : current)} /> : null}
          {view === "workflowInstances" ? <WorkflowInstancesPage executions={auditedExecutions} selection={workflowSelection} hasMore={!!executionCursor} onLoadMore={() => void loadMoreExecutions()} onSelect={selection => openWorkflowInstance(selection.runId, selection.workItemId)} onRun={selection => void openRun(selection).catch(cause => setError(String(cause)))} onWorkItem={workItemId => { setFocusWorkItemId(workItemId); setView("backlog"); }} onEnvironment={selection => { setEnvironmentSelection(selection); setView("containers"); }} onAttach={runId => void openExecutionTerminal(runId)} onDefinition={detail => void openDefinition(detail)} /> : null}
          {view === "events" ? <Replay events={events} selected={selected} freshIds={freshIds} activeRun={replayRun} onRunChange={setReplayRun} onSelect={openEventDetails} onClose={() => setSelected(null)} /> : null}
          {view === "settings" ? <Settings appearance={appearance} onChange={updateAppearance} updateStatus={updateStatus} onCheckUpdate={() => { void window.afkDesktop.update.check().then(setUpdateStatus).catch(error => setUpdateStatus({ state: "error", message: error instanceof Error ? error.message : String(error) })); }} onDownloadUpdate={() => { void window.afkDesktop.update.download().then(setUpdateStatus).catch(error => setUpdateStatus({ state: "error", message: error instanceof Error ? error.message : String(error) })); }} onInstallUpdate={() => { void window.afkDesktop.update.install(); }} /> : null}
        </div>
        {selected && (view === "queue" || view === "board") ? <Inspector event={events.find(event => event.id === selected.id) ?? selected} execution={auditedExecutions.find(run => run.runId === selected.id && run.workItemId === selected.source)} history={selectedHistory} fresh={freshIds.has(selected.id)} collapsed={inspectorCollapsed} onToggle={() => setInspectorCollapsed((current) => !current)} onSelect={openEventDetails} onTerminal={() => void openEventTerminal(selected)} onWorkflow={openWorkflowInstance} onWorkItem={(workItemId) => { setFocusWorkItemId(workItemId); setView("backlog"); }} /> : null}
        </div>
      </section>
      {terminal.open ? <TerminalSheet mode={terminal.mode} session={terminal.attachId ?? session} pane={terminal.pane} line={line} confirmed={confirmed} sshSession={terminal.sshSession} onClose={closeTerminal} onLine={setLine} onConfirmed={setConfirmed} onSend={() => void sendInput()} onAttachInput={(data) => terminal.attachId ? window.afkDesktop.workItems.attachInput(terminal.attachId, data) : undefined} onAttachResize={(cols, rows) => terminal.attachId ? window.afkDesktop.workItems.attachResize(terminal.attachId, cols, rows) : undefined} onSshInput={(data) => {
        const sshSession = terminal.sshSession;
        if (!sshSession || sshSession.state === "closed" || sshSession.state === "failed") return;
        return window.afkDesktop.ssh.input({ sessionId: sshSession.id, data });
      }} onSshResize={(cols, rows) => {
        const sshSession = terminal.sshSession;
        if (!sshSession || sshSession.state === "closed" || sshSession.state === "failed") return;
        return window.afkDesktop.ssh.resize({ sessionId: sshSession.id, cols, rows });
      }} /> : null}
    </main>
  );
}

function Queue({ events, selected, freshIds, onSelect }: { events: RuntimeEvent[]; selected: RuntimeEvent | null; freshIds: Set<string>; onSelect: (event: RuntimeEvent) => void }) {
  const phases: Phase[] = ["active", "ready", "verify", "attention"];
  const grouped = groupRuntimeEvents(events);
  const orderedGroups = phases.flatMap((phase) => grouped.filter((group) => phaseOf(group.events[0]) === phase));
  if (!events.length) return <Empty />;
  return <section className="queue" aria-label="运行队列"><div className="run-col-head" aria-hidden="true"><span></span><span>运行</span><span>更新</span></div><div className="queue-stream">{orderedGroups.map((group) => { const event = group.events[0]; return <EventRow key={group.source} event={event} historyCount={group.events.length} fresh={freshIds.has(event.id)} selected={selected?.id === event.id} onSelect={onSelect} />; })}</div></section>;
}

function EventRow({ event, historyCount, fresh, selected, onSelect }: { event: RuntimeEvent; historyCount: number; fresh: boolean; selected: boolean; onSelect: (event: RuntimeEvent) => void }) {
  const phase = phaseOf(event);
  const visualState = eventStatus(event) === "failed" ? "failed" : phase;
  const state = runtimeStateMeta(visualState);
  const detail = runtimeWorkspacePath(event.nextStep) || event.nextStep === event.result ? "" : event.nextStep;
  return <button className={`event-row ${selected ? "selected" : ""} ${visualState}${fresh ? " fresh" : ""}`} onClick={() => onSelect(event)} aria-label={`查看${state.ariaLabel}运行 ${event.source} 的详情`}><StateGlyph phase={visualState} /><div className="run-main"><span className="event-copy"><strong>{runtimeEventTitle(event)}</strong></span><div className="run-row-meta"><RuntimeSource source={event.source} /><small>{[recordStatusLabel[eventStatus(event)], historyCount > 1 ? `${historyCount} 次运行` : "", detail].filter(Boolean).join(" · ")}</small></div></div><time className="event-time" dateTime={event.timestamp} title={event.timestamp}>{displayTimestamp(event.timestamp)}</time></button>;
}

function Board({ groups, selected, freshIds, onSelect }: { groups: Record<Phase, RuntimeEvent[]>; selected: RuntimeEvent | null; freshIds: Set<string>; onSelect: (event: RuntimeEvent) => void }) {
  const columns: { state: RuntimeVisualState; events: RuntimeEvent[] }[] = [
    { state: "active", events: groups.active },
    { state: "verify", events: groups.verify },
    { state: "attention", events: [...groups.ready, ...groups.attention.filter((event) => eventStatus(event) !== "failed")] },
    { state: "failed", events: groups.attention.filter((event) => eventStatus(event) === "failed") },
  ];
  return <section className="board" aria-label="运行看板">{columns.map(({ state, events }) => <article className={`board-column ${state}${events.length ? "" : " is-empty"}`} key={state}><header aria-label={runtimeStateMeta(state).ariaLabel}><StateGlyph phase={state} size={14} muted={!events.length} /><em>{events.length}</em></header>{groupRuntimeEvents(events).map((group) => { const event = group.events[0]; const visualState = eventStatus(event) === "failed" ? "failed" : phaseOf(event); return <button className={`board-card ${visualState}${selected?.id === event.id ? " selected" : ""}${freshIds.has(event.id) ? " fresh" : ""}`} key={group.source} onClick={() => onSelect(event)} aria-label={`查看${runtimeStateMeta(visualState).ariaLabel}运行 ${event.source} 的详情`}><div><RuntimeSource source={event.source} /><small>{recordStatusLabel[eventStatus(event)]} · {group.events.length > 1 ? `${group.events.length} 次运行 · ` : ""}<time dateTime={event.timestamp} title={event.timestamp}>{displayTimestamp(event.timestamp)}</time></small></div><strong>{runtimeEventTitle(event)}</strong>{!runtimeWorkspacePath(event.nextStep) ? <p>{event.nextStep}</p> : null}<span className="board-detail-affordance"><ChevronRight size={13} /></span></button>; })}</article>)}</section>;
}

function RuntimeProductIcon({ id }: { id: AgentRuntime["id"] }) {
  const icons: Partial<Record<AgentRuntime["id"], string>> = { claude: claudeIcon, codex: codexIcon, opencode: openCodeIcon };
  const icon = icons[id];
  return <span className={`runtime-product-icon ${id}`} aria-hidden="true">{icon ? <img src={icon} alt="" /> : <Bot size={15} />}</span>;
}

function RuntimeStatusIcon({ status, label }: { status: AgentRuntime["status"]; label: string }) {
  const icons = { available: CircleCheck, missing: CircleDashed, error: TriangleAlert };
  const Icon = icons[status];
  return <span className={`runtime-status-icon ${status}`} title={label} aria-label={`状态：${label}`}><Icon size={13} strokeWidth={2} /></span>;
}

function AgentHeaderSummary({ available, total, unavailable }: { available: number; total: number; unavailable: number }) {
  return <div className="agent-header-summary" aria-label="Agent 工具检测摘要"><span className="agent-summary-available"><CircleCheck size={13} />{available}/{total} 可执行</span>{unavailable ? <span className="agent-summary-error"><TriangleAlert size={13} />{unavailable} 未通过</span> : null}</div>;
}

export function Agents({ snapshot, loading, onRefresh }: { snapshot: Snapshot | null; loading: boolean; lastCheckedAt: number | null; onRefresh: () => void }) {
  const [query, setQuery] = useState("");
  const [availability, setAvailability] = useState("all");
  const allRuntimes = snapshot?.agentRuntimes ?? [];
  const runtimes = allRuntimes.filter(runtime => (availability === "all" || (availability === "available" ? runtime.available : !runtime.available)) && `${runtime.label} ${runtime.command} ${runtime.executable}`.toLowerCase().includes(query.trim().toLowerCase()));
  const statusLabel: Record<AgentRuntime["status"], string> = { available: "可执行", missing: "未发现", error: "检测失败" };
  return <section className="table-panel agent-panel"><header><span>本机 Agent 工具</span><button className={`runtime-refresh${loading ? " checking" : ""}`} disabled={loading} onClick={onRefresh}><Settings2 size={15} className={loading ? "spin" : ""} />{loading ? "检查中…" : "重新检查"}</button></header><div className="resource-toolbar"><ResourceSearch label="搜索 Agent" value={query} onChange={setQuery} /><SegmentedControl label="Agent 可用状态" value={availability} options={[{ value: "all", label: "全部", count: allRuntimes.length }, { value: "available", label: "可执行", count: allRuntimes.filter(runtime => runtime.available).length }, { value: "unavailable", label: "未通过", count: allRuntimes.filter(runtime => !runtime.available).length }]} onChange={setAvailability} /></div><div className="agent-list">{runtimes.length ? runtimes.map((runtime) => <article className={`agent-runtime ${runtime.status}`} key={runtime.id}><RuntimeProductIcon id={runtime.id} /><RuntimeStatusIcon status={runtime.status} label={statusLabel[runtime.status]} /><div className="runtime-identity"><b>{runtime.label}</b><small title={runtime.executable || runtime.command}>{runtime.executable || runtime.command}</small></div><span className="runtime-summary" title={runtime.summary}>{runtime.summary}</span><strong title={`发现来源：${runtime.installation.source}`}>{statusLabel[runtime.status]}</strong></article>) : <p className="agent-empty"><b>{loading ? "正在检测本机工具…" : allRuntimes.length ? "没有匹配的 Agent" : "尚未检测 Agent 工具"}</b><br />检查 AFK provider：Claude Code、Codex、Cursor Agent、Pi、OpenCode 与 <ProviderIcon provider="github" size={12} /> Copilot。</p>}</div></section>;
}

export function Repositories() {
  const [query, setQuery] = useState("");
  const [platform, setPlatform] = useState("all");
  const [projects, setProjects] = useState<ProviderProjectRef[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = async (forceRefresh = false) => {
    setLoading(true);
    setError("");
    try {
      const inventory = await window.afkDesktop.workItems.list(undefined, forceRefresh);
      setProjects(inventory.projects);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const visibleProjects = projects.filter(project => (platform === "all" || project.platform === platform) && `${project.name} ${project.projectKey} ${project.defaultBranch ?? ""}`.toLowerCase().includes(query.trim().toLowerCase()));
  return <section className="control-page repository-page" aria-label="代码仓库">
    <header className="control-page-heading"><div><p>Resources</p><h1>代码仓库</h1><span>展示已授权 Provider 中可访问的仓库，作为工作项可关联的独立资源，不依赖当前选择目录。</span></div><button className="repository-refresh" type="button" aria-label="刷新代码仓库" title="刷新代码仓库" disabled={loading} onClick={() => void load(true)}><RefreshCw size={14} className={loading ? "spin" : ""} /></button></header>
    <div className="resource-toolbar"><SegmentedControl label="仓库来源" value={platform} options={[{ value: "all", label: "全部" }, { value: "github", label: "GitHub" }, { value: "gitlab", label: "GitLab" }]} onChange={setPlatform} /><ResourceSearch label="搜索代码仓库" value={query} onChange={setQuery} /></div>
    {error ? <div className="repository-error"><TriangleAlert size={15} />{error}</div> : null}
    <div className="repository-list">{visibleProjects.length ? visibleProjects.map((project) => <button className="row-item" type="button" key={`${project.platform}:${project.projectKey}`} disabled={!project.webUrl} title={project.webUrl ? "在浏览器中打开" : undefined} aria-label={project.webUrl ? `打开代码仓库 ${project.projectKey}` : project.projectKey} onClick={() => { if (project.webUrl) void window.afkDesktop.openExternal(project.webUrl); }}><span className="ico-box"><GitBranch size={14} aria-hidden="true" /></span><span className="txt"><b>{project.projectKey}</b><small>{project.platform}</small></span><span className="end"><span className="mono">{project.defaultBranch ?? project.name}</span>{project.webUrl ? <ChevronRight size={13} aria-hidden="true" /> : null}</span></button>) : <div className="repository-empty"><b>{loading ? "正在读取代码仓库…" : projects.length ? "没有匹配的代码仓库" : "没有可访问的代码仓库"}</b><span>{loading ? "正在从已授权 Provider 获取仓库列表。" : <>请检查 <ProviderIcon provider="github" size={12} /> / <ProviderIcon provider="gitlab" size={12} /> 鉴权配置。</>}</span></div>}</div>
  </section>;
}

export function Environments({ snapshot, selection, onWorkflow, onTerminal }: { snapshot: Snapshot | null; selection?: ExecutionSelection; onWorkflow?: (runId: string) => void; onTerminal: (name: string, workspace: string, runId?: string, resourceId?: string) => void }) {
  const [query, setQuery] = useState("");
  const normalizedQuery = query.trim().toLowerCase();
  const containers = selection ? [] : (snapshot?.containers ?? []).filter(item => `${item.name} ${item.engine} ${item.image} ${item.status}`.toLowerCase().includes(normalizedQuery));
  const sessions = (snapshot?.sessions ?? []).filter(item => (!selection || item.runId === selection.runId) && `${item.name} ${item.workspace} ${item.runId ?? ""}`.toLowerCase().includes(normalizedQuery));
  return <section className="control-page environment-page" aria-label="执行环境"><header className="control-page-heading"><div><p>资源</p><h1>执行环境</h1><span>只显示 AFK 已登记的容器与会话。</span></div></header><div className="resource-toolbar"><ResourceSearch label="搜索执行环境" value={query} onChange={setQuery} /></div>
    {selection ? <p>{selection.workItemId} · <code>{selection.runId}</code> <button type="button" onClick={() => onWorkflow?.(selection.runId)}>返回工作流实例</button></p> : null}
    <section className="environment-grid" aria-label="AFK 已登记执行环境">
    <article><header><Container size={18} /><b>AFK 容器</b><span>{containers.length}</span></header>{containers.length ? containers.map((item) => <div className="env-row" key={`${item.engine}-${item.name}`}><span>{item.engine}</span><b>{item.name}</b><small>{item.image}</small><em>{item.status}</em></div>) : <p>当前项目没有由 AFK 登记且仍在运行的容器。</p>}</article>
    <article><header><TerminalSquare size={18} /><b>AFK tmux 会话</b><span>{sessions.length}</span></header>{sessions.length ? sessions.map((item) => <div className="env-row" key={`${item.workspace}:${item.name}`}><span>{item.attached ? "attached" : "detached"}</span><b>{item.name}</b><small title={item.workspace}>{item.workspace} · {item.windows} 个窗口</small><span>{item.runId && onWorkflow ? <button type="button" aria-label={`查看运行 ${item.runId} 的工作流实例`} title="工作流实例" onClick={() => onWorkflow(item.runId!)}><Workflow size={14} /></button> : null}<button onClick={() => onTerminal(item.name, item.workspace, item.runId, item.resourceId)}>打开终端</button></span></div>) : <p>当前项目没有由 AFK 登记且仍可用的 tmux 会话。</p>}</article>
  </section></section>;
}

function durationLabel(milliseconds: number) {
  const minutes = Math.max(1, Math.round(milliseconds / 60_000));
  if (minutes >= 60) return `${Math.floor(minutes / 60)} 小时 ${minutes % 60 ? `${minutes % 60} 分` : ""}`.trim();
  return `${minutes} 分`;
}

export function workflowNodeDisplayLabel(template: CanvasTemplateNode["template"], label: string) {
  return template === "qa" && /^QA(?: \d+)?$/i.test(label) ? "审查 Agent" : label;
}

function ConfigItem({ label, value }: { label: string; value: string }) {
  return <div className="config-item"><small>{label}</small><b title={value}>{value}</b></div>;
}

function replayTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(date);
}

function displayTimestamp(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfEventDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const daysApart = Math.round((startOfToday - startOfEventDay) / 86_400_000);
  const day = daysApart === 0 ? "今天" : daysApart === 1 ? "昨天" : daysApart === -1 ? "明天" : `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  return `${day} ${replayTime(value)}`;
}

function replayChronology(events: RuntimeEvent[]) {
  return events.map((event, position) => ({ event, position })).sort((left, right) => {
    const leftTime = Date.parse(left.event.timestamp);
    const rightTime = Date.parse(right.event.timestamp);
    if (Number.isNaN(leftTime) || Number.isNaN(rightTime)) return left.position - right.position;
    return leftTime - rightTime;
  }).map(({ event }) => event);
}

type ReplayRun = { source: string; events: RuntimeEvent[]; latest: RuntimeEvent };

function replayRuns(events: RuntimeEvent[]): ReplayRun[] {
  const grouped = new Map<string, RuntimeEvent[]>();
  events.forEach((event) => grouped.set(event.source, [...(grouped.get(event.source) ?? []), event]));
  return [...grouped.entries()].map(([source, runEvents]) => {
    const chronologicalEvents = replayChronology(runEvents);
    return { source, events: chronologicalEvents, latest: chronologicalEvents.at(-1)! };
  }).sort((left, right) => Date.parse(right.latest.timestamp) - Date.parse(left.latest.timestamp));
}

function Replay({ events, selected, freshIds, activeRun, onRunChange, onSelect, onClose }: { events: RuntimeEvent[]; selected: RuntimeEvent | null; freshIds: Set<string>; activeRun: string; onRunChange: (source: string) => void; onSelect: (event: RuntimeEvent) => void; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const searchField = <div className="resource-toolbar"><ResourceSearch label="搜索活动记录" value={query} onChange={setQuery} /></div>;
  if (!events.length) return <Empty />;
  const runs = replayRuns(events).filter(run => `${run.source} ${run.events.map(event => `${runtimeEventTitle(event)} ${event.result} ${event.nextStep}`).join(" ")}`.toLowerCase().includes(query.trim().toLowerCase()));
  const currentRun = runs.find((run) => run.source === activeRun) ?? runs[0];
  if (!currentRun) return <section className="record-page" aria-label="运行记录">{searchField}<p role="status">没有匹配的活动记录</p></section>;
  const currentStatus = eventStatus(currentRun.latest);
  const detailEvent = selected && currentRun.events.some((event) => event.id === selected.id) ? selected : null;
  const chooseRun = (source: string) => {
    onRunChange(source);
    onClose();
  };

  return <section className="record-page" aria-label="运行记录">
    {searchField}
    <header className="record-page-header">
      {runs.length > 1 ? <SelectMenu label="选择运行" value={currentRun.source} search={{ label: "搜索运行" }} options={runs.map(run => ({ value: run.source, label: runtimeEventTitle(run.latest), description: `${recordStatusLabel[eventStatus(run.latest)]} · ${run.events.length} 条记录 · ${displayTimestamp(run.latest.timestamp)}` }))} onChange={chooseRun} /> : <div className="record-run-identity"><b>{runtimeEventTitle(currentRun.latest)}</b><small>{currentRun.source} · {displayTimestamp(currentRun.latest.timestamp)}</small></div>}
      {currentRun.events.length > 1 ? <RecordStatus status={currentStatus} /> : null}
    </header>
    {currentRun.events.length === 1 ? <RecordCard event={currentRun.latest} fresh={freshIds.has(currentRun.latest.id)} onDetails={() => onSelect(currentRun.latest)} /> : <RecordList events={currentRun.events} selected={detailEvent} freshIds={freshIds} onSelect={onSelect} />}
    {detailEvent ? <RecordDrawer event={detailEvent} onClose={onClose} /> : null}
  </section>;
}

function RecordStatus({ status }: { status: RecordStatus }) {
  return <span className={"record-status " + status}>{recordStatusLabel[status]}</span>;
}

function RecordCard({ event, fresh, onDetails }: { event: RuntimeEvent; fresh: boolean; onDetails: () => void }) {
  const status = eventStatus(event);
  return <article className={"record-card " + status + (fresh ? " fresh" : "")}><div className="record-card-main"><RecordStatus status={status} /><h1>{runtimeEventTitle(event)}</h1><p>{event.nextStep}</p></div><footer><time dateTime={event.timestamp} title={event.timestamp}>{displayTimestamp(event.timestamp)}</time><button onClick={onDetails}>查看详情 <ChevronRight size={15} /></button></footer></article>;
}

function RecordList({ events, selected, freshIds, onSelect }: { events: RuntimeEvent[]; selected: RuntimeEvent | null; freshIds: Set<string>; onSelect: (event: RuntimeEvent) => void }) {
  return <div className="record-list">{events.map((event) => {
    const status = eventStatus(event);
    return <button className={"record-list-item " + status + (selected?.id === event.id ? " selected" : "") + (freshIds.has(event.id) ? " fresh" : "")} key={event.id} onClick={() => onSelect(event)}><time dateTime={event.timestamp} title={event.timestamp}>{replayTime(event.timestamp)}</time><RecordStatus status={status} /><span><b>{runtimeEventTitle(event)}</b><small>{event.nextStep}</small></span><ChevronRight size={15} /></button>;
  })}</div>;
}

function RecordDrawer({ event, onClose }: { event: RuntimeEvent; onClose: () => void }) {
  const status = eventStatus(event);
  const drawerRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const dismiss = (pointerEvent: PointerEvent) => {
      if (pointerEvent.target instanceof Node && drawerRef.current && !drawerRef.current.contains(pointerEvent.target)) onClose();
    };
    const dismissOnEscape = (keyEvent: KeyboardEvent) => { if (keyEvent.key === "Escape") onClose(); };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismissOnEscape);
    return () => { document.removeEventListener("pointerdown", dismiss); document.removeEventListener("keydown", dismissOnEscape); };
  }, [onClose]);
  return <Overlay><aside className="record-drawer" ref={drawerRef} role="complementary" aria-label="记录详情"><header><span>记录详情</span><button className="icon-button" onClick={onClose} aria-label="关闭详情"><X size={16} /></button></header><div className="record-drawer-body"><RecordStatus status={status} /><h2>{runtimeEventTitle(event)}</h2><p className="record-drawer-next">{event.nextStep}</p><dl><div><dt>运行</dt><dd>{event.source}</dd></div><div><dt>时间</dt><dd><time dateTime={event.timestamp} title={event.timestamp}>{displayTimestamp(event.timestamp)}</time></dd></div></dl><details className="record-debug"><summary><Braces size={15} />调试信息</summary><pre>{event.raw}</pre></details></div></aside></Overlay>;
}

function Inspector({ event, execution, history, fresh, collapsed, onToggle, onSelect, onTerminal, onWorkItem, onWorkflow }: { event: RuntimeEvent; execution?: ExecutionSummary; history: RuntimeEvent[]; fresh: boolean; collapsed: boolean; onToggle: () => void; onSelect: (event: RuntimeEvent) => void; onTerminal: () => void; onWorkItem: (id: string) => void; onWorkflow: (runId: string, workItemId: string) => void }) {
  const phase = phaseOf(event);
  useEffect(() => {
    if (collapsed) return;
    const dismissOnEscape = (keyEvent: KeyboardEvent) => { if (keyEvent.key === "Escape") onToggle(); };
    document.addEventListener("keydown", dismissOnEscape);
    return () => document.removeEventListener("keydown", dismissOnEscape);
  }, [collapsed, onToggle]);
  const cornerIcon = <svg className="inspector-corner-mark" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M11.5 3.5H5.6A1.1 1.1 0 0 0 4.5 4.6v6.9" /></svg>;
  const visualState = eventStatus(event) === "failed" ? "failed" : phase;
  const state = runtimeStateMeta(visualState);
  const workspacePath = runtimeWorkspacePath(event.nextStep);
  return <>
    {!collapsed ? <aside className={`inspector${fresh ? " fresh" : ""}`} aria-label="运行详情">
      <header><button className="inspector-toggle" onClick={onToggle} aria-label="收起详情">{cornerIcon}<span className="inspector-tooltip" role="tooltip">收起详情</span></button><span><ClipboardList size={13} aria-hidden="true" />详情</span></header>
      <div className="inspector-surface"><div className="inspector-body">
        <div className="inspector-title"><small><time dateTime={event.timestamp} title={event.timestamp}>{displayTimestamp(event.timestamp)}</time> · <RuntimeSource source={event.source} /></small><h2>{runtimeEventTitle(event)}</h2></div>
        <div className={`inspector-flow ${visualState}`} aria-label="运行状态"><StateGlyph phase={visualState} size={13} /><span>{state.ariaLabel}</span><span className="inspector-flow-line" /><span>{phase === "active" ? "正在执行" : phase === "verify" ? "最近完成" : "需要处理"}</span></div>
        {execution ? <div className="inspector-actions"><button type="button" className="icon-button" aria-label={`打开工作项 ${execution.workItemId}`} title="打开工作项" onClick={() => onWorkItem(execution.workItemId)}><ClipboardList size={16} /></button><button type="button" className="icon-button" aria-label="查看本次工作流实例" title="工作流实例" onClick={() => onWorkflow(execution.runId, execution.workItemId)}><Workflow size={16} /></button></div> : null}
        {execution ? <RunTimelineSection key={execution.runId} runId={execution.runId} workItemId={execution.workItemId} running={execution.status === "running"} load={(id, itemId) => window.afkDesktop.workItems.executionRunDetail(id, itemId)} /> : null}
        <dl><div><dt>时间</dt><dd><time dateTime={event.timestamp} title={event.timestamp}>{displayTimestamp(event.timestamp)}</time></dd></div>{workspacePath ? <div className="inspector-workspace"><dt>任务空间</dt><dd title={workspacePath}>{workspacePath}</dd></div> : <div className="inspector-workspace"><dt>后续操作</dt><dd>{event.nextStep}</dd></div>}</dl>
        <dl aria-label="Agent token 用量">
          <div><dt>输入 Tokens</dt><dd>{event.usage?.inputTokens ?? "未采集"}</dd></div>
          <div><dt>输出 Tokens</dt><dd>{event.usage?.outputTokens ?? "未采集"}</dd></div>
          <div><dt>总 Tokens</dt><dd>{event.usage?.totalTokens ?? "未采集"}</dd></div>
        </dl>
        {history.length > 1 ? <details className="inspector-history"><summary><span className="history-summary-label">运行历史 <b>{history.length}</b></span></summary><div>{history.map((item) => <button type="button" className={item.id === event.id ? "selected" : ""} key={item.id} onClick={() => onSelect(item)}><StateGlyph phase={eventStatus(item) === "failed" ? "failed" : phaseOf(item)} size={13} /><span><b>{runtimeEventTitle(item)}</b><small><time dateTime={item.timestamp} title={item.timestamp}>{displayTimestamp(item.timestamp)}</time></small></span></button>)}</div></details> : null}
        <details className="inspector-debug"><summary>原始 JSON</summary><pre>{event.raw}</pre></details>
        <button className="takeover" onClick={onTerminal}><TerminalSquare size={15} />打开终端</button>
      </div></div>
    </aside> : null}
  </>;
}

if (typeof document !== "undefined") createRoot(document.getElementById("root")!).render(<App />);
