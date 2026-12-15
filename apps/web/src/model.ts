export interface Project { id: string; name: string; platform: string }
export interface Task {
  id: string;
  title: string;
  projectId: string;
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
}
export interface Run {
  id: string;
  taskId: string;
  status: string;
  startedAt: string;
  completedAt?: string;
  branch?: string;
}
export interface Snapshot {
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
