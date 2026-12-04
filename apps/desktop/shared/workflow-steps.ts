import { compileTemplate } from "@afk/runtime/domain/templates/compiler";
import { WorkflowTemplateSchema, type Step, type WorkflowTemplate } from "@afk/runtime/domain/templates/types";
import type { WorkflowTemplateStepSummary } from "./ipc-contract.js";

export type GraphDiagnostic = {
  code: "semantic/missing-dependency" | "semantic/cycle" | "semantic/duplicate-step" | "schema" | "compile";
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
    // An edge is in a cycle iff its prerequisite can reach the dependent
    // through prerequisites. This excludes nodes that only depend on a cycle.
    // ponytail: scan each edge on invalid drafts; use SCCs if large graphs need it.
    for (const step of steps) {
      for (const dependencyId of workflowDependencies(step)) {
        const checked = new Set<string>();
        const reachesStep = (id: string): boolean => {
          if (id === step.id) return true;
          const parent = byId.get(id);
          if (!parent || checked.has(id)) return false;
          checked.add(id);
          return workflowDependencies(parent).some(reachesStep);
        };
        if (reachesStep(dependencyId)) diagnostics.push({
          code: "semantic/cycle", stepId: step.id, dependencyId,
          message: `依赖成环（dependency cycle）：${dependencyId} → ${step.id}`,
        });
      }
    }
    return { steps, order: [], diagnostics };
  }
  return { steps, order, diagnostics };
}

export function inspectWorkflowDraft(draft: WorkflowTemplate) {
  const graph = normalizeWorkflowSteps(draft.steps.map(summarizeWorkflowStep));
  const parsed = WorkflowTemplateSchema.safeParse(draft);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const index = issue.path[0] === "steps" ? issue.path[1] : undefined;
      graph.diagnostics.push({
        code: "schema", stepId: typeof index === "number" ? draft.steps[index].id : "",
        message: `${issue.path.join(".")}: ${issue.message}`,
      });
    }
  }
  if (!parsed.success || graph.diagnostics.length) return { ...graph, groups: undefined };
  try {
    // Only main has the installed action registry. The write path compiles
    // again against that registry; preview can still derive the real topology.
    const declaredActions = parsed.data.steps.flatMap(step => step.kind === "system" && step.action ? [step.action] : []);
    const { groups } = compileTemplate(parsed.data, { systemActions: declaredActions });
    return { ...graph, groups };
  } catch (error) {
    graph.diagnostics.push({ code: "compile", stepId: "", message: error instanceof Error ? error.message : String(error) });
    return { ...graph, groups: undefined };
  }
}

export function replaceStepReferences(steps: Step[], id: string, replacement?: string): Step[] {
  return steps.flatMap(step => {
    if (step.id === id && replacement === undefined) return [];
    return [{
      ...step,
      id: step.id === id && replacement !== undefined ? replacement : step.id,
      dependsOn: step.dependsOn?.flatMap(dependency => dependency !== id ? [dependency] : replacement === undefined ? [] : [replacement]),
      when: step.when?.step === id ? replacement === undefined ? undefined : { ...step.when, step: replacement } : step.when,
    }];
  });
}
