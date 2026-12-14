export type WorkState =
  | 'ready'
  | 'claimed'
  | 'implementing'
  | 'rework'
  | 'verifying'
  | 'merge_ready'
  | 'done'
  | 'blocked'
  | 'cancelled';

export type RunStatus =
  | 'pending'
  | 'running'
  | 'awaiting_human'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export type RunPhase = 'implementation' | 'verification' | 'release';

export interface WorkLineage {
  /** Organizational grouping only; it never chooses a Git execution baseline. */
  parentId?: string;
  /** All work items that must reach done before this item becomes runnable. */
  dependsOn: readonly string[];
  /** Explicit unmerged execution baseline for stacked work, when required. */
  baseWorkItemId?: string;
}

export interface WorkItem {
  id: string;
  title: string;
  /**
   * The lifecycle state of the work item.
   *
   * An executable work item always has one. An organizational parent has
   * none: it is a container, and "waiting for its children to be
   * implemented" is not a position in the lifecycle.
   */
  state?: WorkState;
  /**
   * The role of the work item.
   *
   * `prd` marks an organizational parent: it groups children and is never
   * executable. It is a role, not a stage — the two are independent
   * dimensions, and only the role decides that an item is not executable.
   */
  kind?: 'prd';
  mode: 'autonomous' | 'human';
  lineage: WorkLineage;
  revision: number;
}

export interface Run {
  id: string;
  workItemId: string;
  profileId: string;
  attempt: number;
  status: RunStatus;
  phase?: RunPhase;
}

export interface RunAggregate {
  run?: Run;
  sequence: number;
  terminal: boolean;
  activeStep?: string;
  activeSystemSteps?: readonly string[];
  humanGateId?: string;
}

export const initialRunAggregate = (): RunAggregate => ({
  sequence: 0,
  terminal: false,
});

export type Effect =
  | { kind: 'start_run'; runId: string }
  | { kind: 'start_step'; runId: string; stepId: string; phase: RunPhase }
  | { kind: 'open_human_gate'; runId: string; gateId: string; reason: string }
  | { kind: 'finish_run'; runId: string; outcome: Extract<RunStatus, 'succeeded' | 'failed' | 'cancelled'> };

export type RunCommand =
  | { type: 'start'; runId: string }
  | { type: 'start_step'; runId: string; stepId: string; phase: RunPhase }
  | { type: 'request_human_gate'; runId: string; gateId: string; reason: string }
  | { type: 'finish'; runId: string; outcome: Extract<RunStatus, 'succeeded' | 'failed' | 'cancelled'> };

export type RunnerEffectName =
  | `qa.${'acquire' | 'workspace' | 'heartbeat' | 'lifecycle' | 'merge' | 'preflight' | 'sandbox' | 'probe_runtime' | 'context' | 'start_agent' | 'wait_agent' | 'budget' | 'handoff' | 'commit' | 'publish_branch' | 'publish_change' | 'provider_state' | 'rework' | 'runtime' | 'cleanup'}`
  | `loop.${'execute' | 'reconcile' | 'recover_claim' | 'pid' | 'status'}`;

/** A runner has resolved the domain preconditions and requests one effect in its run scope. */
export interface RunnerEffectCommand {
  type: RunnerEffectName;
  runId: string;
}

export function decideRunnerEffect(runId: string, command: RunnerEffectCommand) {
  return command.runId === runId
    ? { accepted: true as const, effect: command }
    : { accepted: false as const, reason: 'run_not_found' };
}

export interface Decision {
  accepted: boolean;
  reason?: string;
  effects: readonly Effect[];
}

export function decide(state: RunAggregate, command: RunCommand): Decision {
  if (!state.run || state.run.id !== command.runId) {
    return { accepted: false, reason: 'run_not_found', effects: [] };
  }
  if (state.terminal) {
    return { accepted: false, reason: 'run_terminal', effects: [] };
  }

  switch (command.type) {
    case 'start':
      return state.run.status === 'pending'
        ? { accepted: true, effects: [{ kind: 'start_run', runId: command.runId }] }
        : { accepted: false, reason: 'run_not_pending', effects: [] };
    case 'start_step':
      return state.run.status === 'running' && !state.activeStep && !state.activeSystemSteps?.includes(command.stepId)
        ? { accepted: true, effects: [{ kind: 'start_step', runId: command.runId, stepId: command.stepId, phase: command.phase }] }
        : { accepted: false, reason: 'step_not_runnable', effects: [] };
    case 'request_human_gate':
      return state.run.status === 'running' && !state.activeStep && !state.activeSystemSteps?.length
        ? { accepted: true, effects: [{ kind: 'open_human_gate', runId: command.runId, gateId: command.gateId, reason: command.reason }] }
        : { accepted: false, reason: 'human_gate_not_runnable', effects: [] };
    case 'finish':
      return state.run.status === 'running' && !state.activeStep && !state.activeSystemSteps?.length
        ? { accepted: true, effects: [{ kind: 'finish_run', runId: command.runId, outcome: command.outcome }] }
        : { accepted: false, reason: 'run_not_finishable', effects: [] };
  }
}
