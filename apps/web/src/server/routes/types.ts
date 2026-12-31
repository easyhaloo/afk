import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ChatSessionRecord, ChatSessionSummary, Command, Conversation, StreamEvent } from '../../chatTypes.js';
import type { ContentTab, RepositoryDetails, RunContent, Snapshot, TaskDetails, Workspace } from '../../model.js';
import type { AfkStore } from '../afkStore.js';
import type { ConnectorGateway } from '../connectorGateway.js';
import type { createConnectorSso } from '../connectorSso.js';
import type { WorkflowPlugins } from '../workflows.js';

export type ConnectorSso = ReturnType<typeof createConnectorSso>;

export interface ConsoleQueries {
  workflowPlugins?: WorkflowPlugins;
  namespace?: string;
  gateway?: ConnectorGateway;
  conversation?: {
    current(): Conversation;
    change(command: Command, signal: AbortSignal, onEvent?: (event: StreamEvent) => void): Promise<Conversation>;
    listSessions?(options?: { taskId?: string; agentSessionId?: string; includeArchived?: boolean; q?: string }): ChatSessionSummary[];
    getSession?(id: string): ChatSessionRecord | undefined;
    activateSession?(id: string): Conversation;
    patchSession?(id: string, patch: { title?: string; archived?: boolean; linkedTaskIds?: string[] }): ChatSessionSummary | undefined;
    deleteSession?(id: string): boolean;
  };
  snapshot(): Promise<Snapshot>;
  taskDetails(task: string): Promise<TaskDetails | undefined>;
  repositoryDetails?(projectId: string): Promise<RepositoryDetails | undefined>;
  repositoryAsset?(projectId: string, path: string): Promise<{ contentType: string; content: Buffer } | undefined>;
  workspace(task: string, run: string): Promise<Workspace | undefined>;
  workspaceArtifact?(task: string, run: string, name: string): Promise<{ name: string; content: string; sizeBytes: number } | undefined>;
  content(task: string, run: string, tab: ContentTab, after: number): Promise<RunContent | undefined>;
  executeWorkItem?(input: { workItemId: string; executionId: string; template?: string }): Promise<unknown>;
}

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  origin: string;
  csrf: string;
  skipAuth: boolean;
  changes: boolean;
  queries: ConsoleQueries;
  store: AfkStore;
  storeNs: string;
  sso: ConnectorSso;
  reply: (status: number, data?: unknown) => void;
}
