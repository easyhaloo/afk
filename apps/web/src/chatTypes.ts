export interface PlanItem {
  ref: string;
  project: string;
  title: string;
  description: string;
  dependsOn: string[];
  parentId?: string;
}
export interface Receipt {
  status: 'preview' | 'created' | 'uncertain' | 'failed';
  text: string;
  entries: { ref: string; id?: string; status: string }[];
}
export interface ClarifyOption {
  id: string;
  label: string;
  description?: string;
}
export interface ClarifyQuestion {
  id: string;
  prompt: string;
  mode: 'single' | 'multiple';
  options: ClarifyOption[];
  allowOther?: boolean;
}
export type CardState = 'interactive' | 'submitted' | 'readonly' | 'expired';
export interface UiCardBase<TType extends string, TPayload> {
  id: string;
  type: TType;
  version: 1;
  state: CardState;
  title?: string;
  payload: TPayload;
}
export type ClarifyCardData = UiCardBase<'clarify', {
  questions: ClarifyQuestion[];
  submitLabel?: string;
}>;
export type PlanCardData = UiCardBase<'plan', {
  revision: number;
  items: PlanItem[];
  editable: boolean;
}>;
export type ConfirmCardData = UiCardBase<'confirm', {
  revision: number;
  digest: string;
  items: PlanItem[];
  projects: string[];
  receipt?: Receipt;
}>;
export type ReceiptCardData = UiCardBase<'receipt', {
  receipt: Receipt;
  digest?: string;
}>;
export type UiCard = ClarifyCardData | PlanCardData | ConfirmCardData | ReceiptCardData;
export interface ToolCallTrace {
  callId?: string;
  connectorId: string;
  displayName: string;
  action: string;
  status: 'running' | 'done' | 'error';
  durationMs?: number;
  message?: string;
  summary?: string;
  input?: string;
  output?: string;
}
export type MessageSegment =
  | { type: 'thinking'; text: string }
  | { type: 'text'; text: string }
  | { type: 'tool'; call: ToolCallTrace };
export interface HistoryEntry {
  role: 'user' | 'assistant';
  text: string;
  agent?: 'claude' | 'codex';
  cards?: UiCard[];
  toolCalls?: ToolCallTrace[];
  segments?: MessageSegment[];
  thinking?: string;
  createdAt?: string;
  durationMs?: number;
  agentSessionId?: string;
}
export type AgentToolMode = 'safe' | 'full';
export interface Conversation {
  revision: number;
  sessionId?: string;
  history: HistoryEntry[];
  items: PlanItem[];
  projects: string[];
  references: string[];
  agent: 'claude' | 'codex';
  toolMode?: AgentToolMode;
  connectorId?: string;
  connectorIds?: string[];
  linkedTaskIds?: string[];
  receipt?: Receipt;
  digest?: string;
}
export interface ChatSessionSummary {
  id: string;
  title: string;
  agent: 'claude' | 'codex';
  agentSessionId?: string;
  archived: boolean;
  linkedTaskIds: string[];
  messageCount: number;
  createdAt: number;
  updatedAt: number;
}
export interface ChatSessionRecord extends ChatSessionSummary {
  conversation: Conversation;
}
export interface AgentRuntimeConfig {
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  command?: string;
  args?: string;
}
export interface PlannerConnectorContext {
  id: string;
  displayName: string;
  kind: 'tracker' | 'mcp' | 'action';
  subtitle?: string;
  toolCount?: number;
  summary?: string;
  accessLevel?: 'readonly' | 'readwrite';
  authStatus?: 'verified' | 'unverified' | 'failed';
}
export interface AgentSessionOptions {
  mode: 'new' | 'resume' | 'fork';
  id?: string;
}
export type PlannerInput = Pick<Conversation, 'agent' | 'projects' | 'items' | 'history'> & {
  message: string;
  references: { id: string; title: string }[];
  connectors?: PlannerConnectorContext[];
  agentConfig?: AgentRuntimeConfig;
  toolMode?: AgentToolMode;
  session?: AgentSessionOptions;
};
export interface PlanReply {
  text: string;
  items?: PlanItem[];
  clarify?: ClarifyQuestion[];
  thinking?: string;
  sessionId?: string;
}
export type StreamStage = 'context' | 'thinking' | 'planning' | 'validating' | 'connector';
export type StreamEvent =
  | { type: 'stage'; stage: StreamStage; message: string }
  | { type: 'thinking'; text: string }
  | { type: 'connector'; callId?: string; connectorId: string; displayName: string; action: string; status: 'running' | 'done' | 'error'; durationMs?: number; message?: string; summary?: string; input?: string; output?: string }
  | { type: 'delta'; text: string }
  | { type: 'done'; conversation: Conversation }
  | { type: 'error'; message: string; retryable?: boolean };
export type Command = { revision: number } & (
  | { action: 'send'; agent: Conversation['agent']; message: string; projects: string[]; references: string[]; connectorIds?: string[]; agentConfig?: AgentRuntimeConfig; toolMode?: AgentToolMode; regenerate?: boolean }
  | { action: 'edit'; items: PlanItem[] }
  | { action: 'preview' | 'reset' }
  | { action: 'confirm'; digest: string }
);
