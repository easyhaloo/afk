export interface ConnectorSource {
  provider: string;
  providerPluginId?: string;
  host?: string;
  projectCount: number;
  taskCount: number;
}
export interface Connector {
  id: string;
  provider: string;
  providerPluginId?: string;
  providerHost?: string;
  providerRef?: string;
  label: string;
  namespace: string;
  host?: string;
  status: 'ready' | 'partial' | 'error';
  lastSyncAt: string;
  projectCount: number;
  taskCount: number;
  sources: ConnectorSource[];
}
export interface Project {
  id: string;
  name: string;
  platform: string;
  connectorId?: string;
  providerPluginId?: string;
  providerHost?: string;
}
export interface Task {
  id: string;
  title: string;
  projectId: string;
  connectorId?: string;
  providerPluginId?: string;
  providerRef?: string;
  webUrl?: string;
  issueNumber: number;
  state: string;
  parentId?: string;
  dependsOn: string[];
  kind?: 'prd';
}
export interface TaskDetails {
  description: string;
  executionMode: 'afk' | 'hitl';
  eligible: boolean;
  connectorId?: string;
  providerPluginId?: string;
  provider?: string;
  providerRef?: string;
}
export interface Run {
  id: string;
  taskId: string;
  agent?: string;
  status: string;
  startedAt: string;
  completedAt?: string;
  branch?: string;
}
export interface ProviderPlugin {
  id: string;
  connectorId?: string;
  providerPluginId?: string;
  providerHost?: string;
  providerRef?: string;
  label: string;
  capabilities: string[];
  configured: boolean;
}
export interface Snapshot {
  connectors?: Connector[];
  providers?: ProviderPlugin[];
  projects: Project[];
  tasks: Task[];
  runs: Run[];
  updatedAt: string;
  warning?: string;
}
export interface Workspace {
  available: boolean;
  reason?: string;
  agent?: string;
  environment?: string;
  target?: string;
  branch?: string;
  directory?: string;
  lastActivity?: string;
  output?: string;
}
export type ContentTab = 'logs' | 'diff' | 'review';
export interface RunContent {
  review?: { commit?: string; url?: string; qa: string; gate: string };
  lines: string[];
  cursor: number;
  more?: boolean;
  reason?: string;
}
