import type { ContentTab, Run, Task } from '../model.js';
import { RunContentPanel } from './RunContentPanel.js';
import { WorkspacePanel } from './WorkspacePanel.js';

export { formatBytes, formatStepDuration } from './runFormat.js';
export {
  clearWorkspaceConsent,
  grantWorkspaceConsent,
  hasWorkspaceConsent,
  WORKSPACE_CONSENT_KEY,
} from './workspaceConsent.js';
export {
  resolveReplayState,
  workspaceCopy,
  type ReplayState,
  type WorkspaceCopy,
} from './WorkspacePanel.js';

type Props = {
  task: Task;
  run: Run;
  runNumber?: number;
  initialTab: ContentTab | 'workspace';
  docked?: boolean;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onClose?: () => void;
};

// The parent keys this panel by task, attempt and tab. Never carry a cursor to a different run;
// read-only workspace viewing consent is remembered once per browser session until explicitly disconnected.
export function RunPanel({
  task,
  run,
  runNumber,
  initialTab: tab,
  docked = false,
  fullscreen = false,
  onToggleFullscreen,
  onClose,
}: Props) {
  if (tab === 'workspace') {
    return (
      <WorkspacePanel
        task={task}
        run={run}
        runNumber={runNumber}
        docked={docked}
        fullscreen={fullscreen}
        onToggleFullscreen={onToggleFullscreen}
        onClose={onClose}
      />
    );
  }
  return <RunContentPanel task={task} run={run} tab={tab} />;
}
