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
export interface Conversation {
  revision: number;
  history: { role: 'user' | 'assistant'; text: string }[];
  items: PlanItem[];
  projects: string[];
  references: string[];
  agent: 'claude' | 'codex';
  connectorId?: string;
  receipt?: Receipt;
  digest?: string;
}
export type PlannerInput = Pick<Conversation, 'agent' | 'projects' | 'items' | 'history'> & {
  message: string;
  references: { id: string; title: string }[];
};
export interface PlanReply { text: string; items?: PlanItem[] }
export type Command = { revision: number } & (
  | { action: 'send'; agent: Conversation['agent']; message: string; projects: string[]; references: string[] }
  | { action: 'edit'; items: PlanItem[] }
  | { action: 'preview' | 'reset' }
  | { action: 'confirm'; digest: string }
);
