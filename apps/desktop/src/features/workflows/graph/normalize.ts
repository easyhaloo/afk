import type { WorkflowTemplateStepSummary } from "../../../../shared/ipc-contract.js";
import { CANVAS_NODE_WIDTH } from "./canvas-layout.js";

import { normalizeWorkflowSteps, workflowDependencies } from "../../../../shared/workflow-steps.js";
export { normalizeWorkflowSteps } from "../../../../shared/workflow-steps.js";

export type WorkflowNodePosition = { x: number; y: number };

export type WorkflowCanvasTrack = "agent" | "system" | "conditional";

const LAYER_GAP = 244;
const ROW_GAP = 184;

export function workflowStepTrack(step?: WorkflowTemplateStepSummary): WorkflowCanvasTrack {
  return step?.when ? "conditional" : step?.kind === "system" ? "system" : "agent";
}

export function workflowConditionLabel(when: NonNullable<WorkflowTemplateStepSummary["when"]>): string {
  return when.equals !== undefined ? `${when.step} = ${when.equals}` : `${when.step} ≠ ${when.notEquals}`;
}

export function workflowConditionLabelWidth(when: WorkflowTemplateStepSummary["when"]): number {
  return when ? Math.max(72, workflowConditionLabel(when).length * 7 + 14) : 0;
}

export function workflowStepLayout(input: readonly WorkflowTemplateStepSummary[]): Map<string, WorkflowNodePosition> {
  const normalized = normalizeWorkflowSteps(input);
  if (normalized.diagnostics.some((diagnostic) => diagnostic.code !== "semantic/missing-dependency")) return new Map();
  const byId = new Map(normalized.steps.map((step) => [step.id, step]));
  const depth = new Map<string, number>();
  const depthOf = (step: WorkflowTemplateStepSummary): number => {
    const cached = depth.get(step.id);
    if (cached !== undefined) return cached;
    const parents = workflowDependencies(step).map((id) => byId.get(id)).filter((item): item is WorkflowTemplateStepSummary => Boolean(item));
    const value = parents.length ? Math.max(...parents.map(depthOf)) + 1 : 0;
    depth.set(step.id, value);
    return value;
  };
  const layers = new Map<number, WorkflowTemplateStepSummary[]>();
  normalized.steps.forEach((step) => {
    const layer = depthOf(step);
    layers.set(layer, [...(layers.get(layer) ?? []), step]);
  });
  const positions = new Map<string, WorkflowNodePosition>();
  const maxRows = Math.max(1, ...[...layers.values()].map((steps) => steps.length));
  let columnX = 292 - LAYER_GAP;
  [...layers.entries()].sort(([left], [right]) => left - right).forEach(([, steps]) => {
    const labelWidth = Math.max(0, ...steps.map(step => workflowConditionLabelWidth(step.when)));
    columnX += Math.max(LAYER_GAP, CANVAS_NODE_WIDTH + labelWidth + 40);
    const tracks: WorkflowCanvasTrack[] = ["agent", "system", "conditional"];
    steps.sort((left, right) => tracks.indexOf(workflowStepTrack(left)) - tracks.indexOf(workflowStepTrack(right)));
    steps.forEach((step, row) => {
      positions.set(step.id, { x: columnX, y: 94 + ((maxRows - steps.length) / 2 + row) * ROW_GAP });
    });
  });
  return positions;
}
