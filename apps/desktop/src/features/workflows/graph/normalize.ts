import type { WorkflowTemplateStepSummary } from "../../../../shared/ipc-contract.js";
import { CANVAS_NODE_HEIGHT, CANVAS_NODE_WIDTH } from "./canvas-layout.js";

import { workflowDependencies, type NormalizedWorkflow } from "../../../../shared/workflow-steps.js";

export type WorkflowNodePosition = { x: number; y: number };

export type WorkflowCanvasTrack = "agent" | "system" | "conditional";

const LAYER_GAP = 244;
const ROW_GAP = 184;

export function workflowStepTrack(step?: WorkflowTemplateStepSummary): WorkflowCanvasTrack {
  return step?.when ? "conditional" : step?.kind === "system" ? "system" : "agent";
}

export function workflowConditionLabel(when: NonNullable<WorkflowTemplateStepSummary["when"]>): string {
  if (when.equals !== undefined) return `${when.step} = ${when.equals}`;
  return when.notEquals !== undefined ? `${when.step} ≠ ${when.notEquals}` : `${when.step}：条件未设置`;
}

export function workflowConditionLabelWidth(when: WorkflowTemplateStepSummary["when"]): number {
  return when ? Math.max(72, workflowConditionLabel(when).length * 7 + 14) : 0;
}

export function workflowStepLayout(graph: NormalizedWorkflow, executionGroups?: readonly { level: number; steps: readonly { id: string }[] }[]) {
  const depths = new Map(executionGroups?.flatMap(group => group.steps.map(step => [step.id, group.level] as const)));
  const byId = new Map(graph.steps.map(step => [step.id, step]));
  // A DAG can still be laid out while a prompt or condition is incomplete.
  if (!executionGroups) for (const id of graph.order) {
    const parents = workflowDependencies(byId.get(id)!);
    depths.set(id, Math.max(0, ...parents.map(parent => (depths.get(parent) ?? -1) + 1)));
  }
  const levels = new Map<number, WorkflowTemplateStepSummary[]>();
  graph.steps.forEach((step, index) => {
    // Keep a cyclic graph visible and give every node its own slot for repair.
    const level = depths.get(step.id) ?? index;
    const steps = levels.get(level) ?? [];
    steps.push(step);
    levels.set(level, steps);
  });
  const positions = new Map<string, WorkflowNodePosition>();
  const maxRows = Math.max(1, ...[...levels.values()].map(steps => steps.length));
  let columnX = 292 - LAYER_GAP;
  const lanes = [...levels.entries()].sort(([left], [right]) => left - right).map(([level, steps]) => {
    const labelWidth = Math.max(0, ...steps.map(step => workflowConditionLabelWidth(step.when)));
    columnX += Math.max(LAYER_GAP, CANVAS_NODE_WIDTH + labelWidth + 40);
    const top = 94 + (maxRows - steps.length) / 2 * ROW_GAP;
    steps.forEach((step, row) => positions.set(step.id, { x: columnX, y: top + row * ROW_GAP }));
    return { level, steps, x: columnX, top, height: (steps.length - 1) * ROW_GAP + CANVAS_NODE_HEIGHT };
  });
  return { positions, lanes };
}
