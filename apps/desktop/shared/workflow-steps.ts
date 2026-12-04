import type { Step } from "@afk/runtime/domain/templates/types";
import type { WorkflowTemplateStepSummary } from "./ipc-contract.js";

export type GraphDiagnostic = {
  code: "semantic/missing-dependency" | "semantic/cycle" | "semantic/duplicate-step";
  stepId: string;
  dependencyId?: string;
  message: string;
};

export type NormalizedWorkflow = {
  steps: WorkflowTemplateStepSummary[];
  order: string[];
  diagnostics: GraphDiagnostic[];
};

export function summarizeWorkflowStep(step: Step): WorkflowTemplateStepSummary {
  return { ...step, kind: step.kind ?? "agent", role: step.role ?? "system", dependsOn: step.dependsOn ?? [] };
}

export function workflowDependencies(step: WorkflowTemplateStepSummary): string[] {
  return [...new Set([...step.dependsOn, ...(step.when ? [step.when.step] : [])])];
}

export function normalizeWorkflowSteps(input: readonly WorkflowTemplateStepSummary[]): NormalizedWorkflow {
  const steps = input.map((step) => ({ ...step, dependsOn: [...step.dependsOn] }));
  const byId = new Map(steps.map((step) => [step.id, step]));
  const diagnostics: GraphDiagnostic[] = [];

  const seen = new Set<string>();
  for (const step of steps) {
    if (seen.has(step.id)) diagnostics.push({ code: "semantic/duplicate-step", stepId: step.id, message: `duplicate step id '${step.id}'` });
    seen.add(step.id);
    for (const dependencyId of workflowDependencies(step)) {
      if (!byId.has(dependencyId)) {
        diagnostics.push({
          code: "semantic/missing-dependency",
          stepId: step.id,
          dependencyId,
          message: `${step.id} depends on missing step ${dependencyId}`,
        });
      }
    }
  }

  const order: string[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  let hasCycle = false;
  const visit = (step: WorkflowTemplateStepSummary) => {
    if (visited.has(step.id)) return;
    if (visiting.has(step.id)) {
      hasCycle = true;
      return;
    }
    visiting.add(step.id);
    for (const dependencyId of workflowDependencies(step)) {
      const dependency = byId.get(dependencyId);
      if (dependency) visit(dependency);
    }
    visiting.delete(step.id);
    visited.add(step.id);
    order.push(step.id);
  };
  steps.forEach(visit);
  if (hasCycle) {
    diagnostics.push({ code: "semantic/cycle", stepId: "", message: "workflow template contains a dependency cycle" });
    return { steps, order: [], diagnostics };
  }
  return { steps, order, diagnostics };
}
