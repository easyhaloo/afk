import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Bot, Check, ChevronRight, CircleAlert, LoaderCircle, Send, Sparkles } from "lucide-react";
import type { BacklogCreateInput, BacklogItem } from "../../../shared/backlog-contract.js";
import "./task-conversation.css";

type TaskConversationPageProps = {
  workspace: string;
  defaultAgent?: string;
  onBack: () => void;
  onOpenWorkItem?: (workItemId: string) => void;
};

type TaskDraft = {
  title: string;
  description: string;
  dependsOn: string[];
};

type Message =
  | { id: string; role: "user" | "assistant"; text: string; draft?: TaskDraft }
  | { id: string; role: "status"; text: string };

type ConversationPhase = "idle" | "analyzing" | "confirming" | "creating";

const ANALYSIS_STEPS = ["理解任务目标", "整理前置依赖", "生成执行方案"];

function messageId() {
  return `task-message-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function deriveTaskDraft(input: string): TaskDraft {
  const normalized = input.trim().replace(/\s+/g, " ");
  const dependsOn = Array.from(normalized.matchAll(/(^|\s)#([A-Za-z0-9][\w./:-]*)/g), match => `#${match[2]}`);
  const withoutDependencies = normalized.replace(/(^|\s)#[A-Za-z0-9][\w./:-]*/g, " ").replace(/\s+/g, " ").trim();
  const title = withoutDependencies.split(/[。.!！？\n]/, 1)[0]?.trim() || "未命名任务";
  return {
    title: title.length > 80 ? `${title.slice(0, 77)}…` : title,
    description: normalized,
    dependsOn: [...new Set(dependsOn)],
  };
}

function analysisText(step: number) {
  return ANALYSIS_STEPS[Math.min(step, ANALYSIS_STEPS.length - 1)];
}

function PlanCard({ draft, agent, onConfirm, disabled }: { draft: TaskDraft; agent: string; onConfirm: () => void; disabled: boolean }) {
  return <section className="task-conversation-plan" aria-label="任务执行方案">
    <header><span className="task-conversation-card-icon"><Sparkles size={15} /></span><div><b>任务方案</b><small>已根据你的描述整理，可继续用自然语言调整</small></div></header>
    <div className="task-conversation-plan-body">
      <div className="task-conversation-plan-title"><span>任务</span><strong>{draft.title}</strong></div>
      <div className="task-conversation-plan-line"><span>执行 Agent</span><b>{agent || "默认 Agent"}</b></div>
      <div className="task-conversation-plan-line"><span>前置依赖</span><b>{draft.dependsOn.length ? draft.dependsOn.join("、") : "无"}</b></div>
      <ol>{["分析需求并拆分执行步骤", "按关联资源创建隔离工作区", "完成实现后交给验证流程"].map((step, index) => <li key={step}><span>{index + 1}</span>{step}</li>)}</ol>
    </div>
    <footer><span>确认后会创建工作项，仍停留在当前对话</span><button type="button" className="task-conversation-confirm" disabled={disabled} onClick={onConfirm}><Check size={14} />{disabled ? "创建中…" : "确认创建"}</button></footer>
  </section>;
}

function CreatedCard({ item, onOpen }: { item: BacklogItem; onOpen?: (workItemId: string) => void }) {
  return <section className="task-conversation-created" aria-label="任务已创建">
    <span className="task-conversation-created-icon"><Check size={16} /></span>
    <div><b>任务已创建</b><span>{item.title}</span><small>{item.id}</small></div>
    {onOpen ? <button type="button" onClick={() => onOpen(item.workItemId ?? item.id)}>查看任务<ChevronRight size={14} /></button> : null}
  </section>;
}

export function TaskConversationPage({ workspace, defaultAgent = "默认 Agent", onBack, onOpenWorkItem }: TaskConversationPageProps) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState<TaskDraft>();
  const [created, setCreated] = useState<BacklogItem>();
  const [phase, setPhase] = useState<ConversationPhase>("idle");
  const [analysisStep, setAnalysisStep] = useState(0);
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const streamTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    inputRef.current?.focus();
    return () => { if (streamTimer.current !== undefined) window.clearInterval(streamTimer.current); };
  }, []);

  const busy = phase === "analyzing" || phase === "creating";
  const canSend = input.trim().length > 0 && !busy;
  const workspaceName = useMemo(() => workspace.split(/[\\/]/).filter(Boolean).at(-1) || "未选择工作区", [workspace]);

  const analyze = (text: string) => {
    if (streamTimer.current !== undefined) window.clearInterval(streamTimer.current);
    const nextDraft = deriveTaskDraft(text);
    setDraft(nextDraft);
    setCreated(undefined);
    setError("");
    setPhase("analyzing");
    setAnalysisStep(0);
    let step = 0;
    streamTimer.current = window.setInterval(() => {
      step += 1;
      setAnalysisStep(step);
      if (step >= ANALYSIS_STEPS.length - 1) {
        if (streamTimer.current !== undefined) window.clearInterval(streamTimer.current);
        streamTimer.current = undefined;
        window.setTimeout(() => setPhase("confirming"), 180);
      }
    }, 220);
  };

  const send = () => {
    const text = input.trim();
    if (!text || busy) return;
    setMessages(current => [...current, { id: messageId(), role: "user", text }]);
    setInput("");
    analyze(text);
  };

  const createTask = async () => {
    if (!draft || phase === "creating") return;
    if (!workspace.trim()) {
      setError("请先在左侧选择工作区，再创建任务。");
      return;
    }
    setPhase("creating");
    setError("");
    const payload: BacklogCreateInput = {
      title: draft.title,
      description: draft.description,
      executionMode: "afk",
      ...(draft.dependsOn.length ? { dependsOn: draft.dependsOn } : {}),
    };
    try {
      const item = await window.afkDesktop.backlog.create(workspace, payload);
      setCreated(item);
      setMessages(current => [...current, { id: messageId(), role: "assistant", text: "任务已加入工作项列表。你可以继续在这里调整，或打开任务查看执行状态。" }]);
      setPhase("idle");
    } catch (cause) {
      setPhase("confirming");
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  return <section className="task-conversation-page" aria-label="新建任务对话">
    <header className="task-conversation-header">
      <button type="button" className="task-conversation-back" onClick={onBack}><ArrowLeft size={15} />工作项</button>
      <div><span>新建任务</span><small>{workspaceName}</small></div>
      <span className="task-conversation-agent"><Bot size={14} />{defaultAgent}</span>
    </header>
    <div className="task-conversation-stream" aria-live="polite">
      {!messages.length ? <div className="task-conversation-empty"><span className="task-conversation-empty-icon"><Sparkles size={19} /></span><h1>告诉我你想完成什么</h1><p>我会帮你整理任务目标、前置依赖和执行方案。确认后直接创建工作项。</p><div className="task-conversation-suggestions"><button type="button" onClick={() => { setInput("实现登录态切换，并依赖 #34 #42"); inputRef.current?.focus(); }}>实现登录态切换</button><button type="button" onClick={() => { setInput("修复 CI 失败并补充回归测试"); inputRef.current?.focus(); }}>修复 CI 失败</button></div></div> : null}
      {messages.map(message => <div className={`task-conversation-message ${message.role}`} key={message.id}>{message.role === "user" ? <div className="task-conversation-user-bubble">{message.text}</div> : <div className="task-conversation-assistant"><span className="task-conversation-avatar"><Bot size={14} /></span><div><p>{message.text}</p>{message.role === "assistant" && message.draft ? <PlanCard draft={message.draft} agent={defaultAgent} onConfirm={() => void createTask()} disabled={phase === "creating"} /> : null}</div></div>}</div>)}
      {phase === "analyzing" ? <div className="task-conversation-message assistant"><div className="task-conversation-assistant"><span className="task-conversation-avatar is-thinking"><LoaderCircle size={14} /></span><div className="task-conversation-streaming"><span>{analysisText(analysisStep)}</span><i /><i /><i /></div></div></div> : null}
      {draft && phase === "confirming" && !created && !messages.some(message => message.role === "assistant" && message.draft) ? <div className="task-conversation-message assistant"><div className="task-conversation-assistant"><span className="task-conversation-avatar"><Bot size={14} /></span><PlanCard draft={draft} agent={defaultAgent} onConfirm={() => void createTask()} disabled={false} /></div></div> : null}
      {created ? <CreatedCard item={created} onOpen={onOpenWorkItem} /> : null}
      {error ? <div className="task-conversation-error" role="alert"><CircleAlert size={15} />{error}</div> : null}
    </div>
    <form className="task-conversation-composer" onSubmit={event => { event.preventDefault(); send(); }}>
      <textarea ref={inputRef} value={input} rows={1} disabled={busy} placeholder="描述你要完成的任务…" aria-label="任务消息" onChange={event => setInput(event.target.value)} onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); send(); } }} />
      <div className="task-conversation-composer-footer"><span>Enter 发送 · Shift + Enter 换行</span><button type="submit" className="task-conversation-send" disabled={!canSend} aria-label={busy ? "正在分析" : "发送消息"}>{busy ? <LoaderCircle size={16} /> : <Send size={16} />}</button></div>
    </form>
  </section>;
}
