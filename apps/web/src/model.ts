import { googleAppByPlugin } from './builtinOAuthSpecs.js';

import type { ToolViewSchema } from './toolView.js';
export type { ToolViewSchema } from './toolView.js';
export type ConnectorKind = 'tracker' | 'mcp' | 'action';
export type ConnectorCategory = '代码托管' | '需求同步' | '连接器' | '执行环境' | '通知';
export type ConnectorCapability = 'sync' | 'tools' | 'resources' | 'notify' | 'exec';
export type ConnectorAccessLevel = 'readonly' | 'readwrite';
export type ConnectorAuthStatus = 'verified' | 'unverified' | 'failed';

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
  connectorKind?: ConnectorKind;
  category?: ConnectorCategory;
  displayName?: string;
  subtitle?: string;
  description?: string;
  label: string;
  namespace: string;
  host?: string;
  url?: string;
  transport?: 'http' | 'stdio';
  command?: string;
  args?: string[];
  headerNames?: string[];
  authMode?: 'sso' | 'env';
  credentialRef?: string;
  credentialConfigured?: boolean;
  accessLevel?: ConnectorAccessLevel;
  authStatus?: ConnectorAuthStatus;
  lastVerifiedAt?: string;
  enabled?: boolean;
  toolViews?: ToolViewSchema[];
  configurable?: boolean;
  capabilities?: ConnectorCapability[];
  toolCount?: number;
  status: 'ready' | 'partial' | 'disconnected' | 'error';
  lastSyncAt: string;
  projectCount: number;
  taskCount: number;
  sourceNamespaces?: string[];
  sources: ConnectorSource[];
}

export function connectorPluginId(connector: Pick<Connector, 'providerPluginId' | 'provider'>) {
  const id = connector.providerPluginId ?? connector.provider;
  return id === 'gmail' || id === 'notion' ? `connector.${id}` : id;
}

export function isAddedConnector(connector: Connector): boolean {
  const plugin = connectorPluginId(connector);
  if (googleAppByPlugin(plugin)) return connector.authStatus === 'verified';
  const builtin = plugin?.startsWith('connector.');
  if (!builtin && connector.connectorKind !== 'mcp' && connector.category !== '连接器' && !plugin?.startsWith('mcp.')) return false;
  return connector.authStatus === 'verified' || connector.credentialConfigured === true
    || (!builtin && Boolean(connector.url?.trim() || connector.command?.trim()));
}

export function isChatConnector(connector: Connector): boolean {
  return isAddedConnector(connector) && connector.enabled !== false && connector.authStatus !== 'failed';
}

export interface ConnectorWritePayload {
  id?: string;
  pluginId: string;
  name: string;
  description?: string;
  enabled?: boolean;
  toolViews?: ToolViewSchema[];
  host?: string;
  url?: string;
  transport?: 'http' | 'stdio';
  command?: string;
  args?: string[];
  headerNames?: string[];
  authMode?: 'sso' | 'env';
  credentialRef?: string;
  accessLevel?: ConnectorAccessLevel;
}
export type ProjectKind = 'repository' | 'space';
export interface Project {
  id: string;
  name: string;
  platform: string;
  kind?: ProjectKind;
  path?: string;
  namespace?: string;
  host?: string;
  webUrl?: string;
  defaultBranch?: string;
  description?: string;
  language?: string;
  visibility?: 'public' | 'private' | 'internal';
  license?: string;
  stars?: number;
  forks?: number;
  branchCount?: number;
  activeBranchCount?: number;
  issueCount?: number;
  pullCount?: number;
  updatedAt?: string;
  taskCount?: number;
  connectorId?: string;
  providerPluginId?: string;
  providerHost?: string;
  sourceIds?: string[];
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
export interface WorkspaceStep {
  id: string;
  label: string;
  phase?: string;
  kind?: 'agent' | 'system';
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
}
export interface WorkspaceArtifact {
  name: string;
  kind: 'log' | 'file';
  sizeBytes: number;
  updatedAt?: string;
  downloadable: boolean;
}
export interface WorkspaceOutputMeta {
  bytes: number;
  lines: number;
  truncated?: boolean;
  updatedAt?: string;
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
  outputMeta?: WorkspaceOutputMeta;
  steps?: WorkspaceStep[];
  artifacts?: WorkspaceArtifact[];
  eventCount?: number;
}
export interface RepoCommit {
  sha: string;
  message: string;
  author: string;
  date: string;
  url?: string;
}
export interface RepoTag {
  name: string;
  sha?: string;
  url?: string;
}
export interface RepoLanguage {
  name: string;
  percent: number;
  bytes?: number;
}
export interface RepoPull {
  number: number;
  title: string;
  state: 'open' | 'closed' | 'merged';
  author?: string;
  url?: string;
  updatedAt?: string;
}
export interface RepositoryDetails {
  id: string;
  source: 'local' | 'github' | 'gitlab' | 'hybrid' | 'unavailable';
  defaultBranch?: string;
  branchCount?: number;
  description?: string;
  visibility?: 'public' | 'private' | 'internal';
  license?: string;
  stars?: number;
  forks?: number;
  updatedAt?: string;
  latestCommit?: RepoCommit;
  latestTag?: RepoTag;
  languages?: RepoLanguage[];
  weeklyCommits?: number[];
  recentPulls?: RepoPull[];
  readme?: string;
}
export type ContentTab = 'logs' | 'diff' | 'review';
export interface RunContent {
  review?: { commit?: string; url?: string; qa: string; gate: string };
  lines: string[];
  cursor: number;
  more?: boolean;
  reason?: string;
  code?: string;
}
