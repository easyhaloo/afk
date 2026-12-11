import { describe, expect, it } from "vitest";
import { inspectWorkflowDraft, normalizeWorkflowSteps, replaceStepReferences } from "../shared/workflow-steps.js";
import { workflowConditionLabel, workflowConditionLabelWidth, workflowStepLayout } from "../src/features/workflows/graph/normalize.js";
import type { WorkflowTemplateStepSummary } from "../shared/ipc-contract.js";

const step = (id: string, dependsOn: string[] = []): WorkflowTemplateStepSummary => ({
  id,
  role: "agent",
  kind: "agent",
  dependsOn,
});

const layoutSteps = (steps: WorkflowTemplateStepSummary[]) => workflowStepLayout(normalizeWorkflowSteps(steps)).positions;

describe("workflow graph normalization", () => {
  it("reports missing dependencies without emitting an undefined node", () => {
    const result = normalizeWorkflowSteps([step("review", ["implement"]) ]);

    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "semantic/missing-dependency", stepId: "review", dependencyId: "implement" }),
    ]);
    expect(result.steps.map((item) => item.id)).toEqual(["review"]);
  });

  it("diagnoses each edge in a cycle without flagging its downstream steps", () => {
    const result = normalizeWorkflowSteps([step("a", ["b"]), step("b", ["a"]), step("c", ["a"])]);

    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "semantic/cycle", stepId: "a", dependencyId: "b" }),
      expect.objectContaining({ code: "semantic/cycle", stepId: "b", dependencyId: "a" }),
    ]);
    expect(result.order).toEqual([]);
  });

  it("treats when references as dependencies and detects duplicate IDs", () => {
    const conditional = { ...step("review"), when: { step: "implement", notEquals: "failed" as const } };
    expect(normalizeWorkflowSteps([conditional, step("implement")]).order).toEqual(["implement", "review"]);
    expect(normalizeWorkflowSteps([conditional, step("implement", ["review"])]).diagnostics[0].code).toBe("semantic/cycle");
    expect(normalizeWorkflowSteps([step("review"), step("review")]).diagnostics[0].code).toBe("semantic/duplicate-step");
  });

  it("produces deterministic layered positions for valid steps", () => {
    const steps = [step("implement"), step("review", ["implement"]), step("publish", ["review"])];

    const first = layoutSteps(steps);
    const second = layoutSteps([...steps]);

    expect([...first.entries()]).toEqual([...second.entries()]);
    expect(first.get("implement")?.x).toBeLessThan(first.get("review")?.x ?? 0);
    expect(first.get("review")?.x).toBeLessThan(first.get("publish")?.x ?? 0);
  });

  it("keeps a sequential workflow on one row across agent and system steps", () => {
    const system: WorkflowTemplateStepSummary = { ...step("commit", ["implement"]), kind: "system" };
    const layout = layoutSteps([step("implement"), system]);

    const agent = layout.get("implement");
    const sys = layout.get("commit");
    expect(agent).toBeDefined();
    expect(sys).toBeDefined();
    expect(sys?.y).toBe(agent?.y);
  });

  it("stacks same-depth steps of one track without overlapping each other", () => {
    const layout = layoutSteps([step("implement"), step("review")]);

    const first = layout.get("implement");
    const second = layout.get("review");
    expect(first!.x).toBe(second!.x);
    expect(second!.y - first!.y).toBeGreaterThanOrEqual(94);
  });

  it("centers a fork and its join around parallel steps of different kinds", () => {
    const layout = layoutSteps([
      step("implement"),
      step("verify", ["implement"]),
      { ...step("review", ["implement"]), kind: "system" },
      { ...step("publish", ["verify", "review"]), kind: "system" },
    ]);
    expect(layout.get("verify")?.x).toBe(layout.get("review")?.x);
    expect(layout.get("review")!.y - layout.get("verify")!.y).toBeGreaterThanOrEqual(184);
    expect(layout.get("implement")?.y).toBe(layout.get("publish")?.y);
    expect(layout.get("publish")?.y).toBe((layout.get("verify")!.y + layout.get("review")!.y) / 2);
  });

  it("maps Runtime schema failures to the offending node", () => {
    const result = inspectWorkflowDraft({ name: "draft", version: 1, steps: [
      { ...step("prepare"), prompt: "Prepare" }, { ...step("review"), prompt: "" },
    ] });
    expect(result.diagnostics).not.toHaveLength(0);
    expect(result.diagnostics.every(issue => issue.code === "schema" && issue.stepId === "review")).toBe(true);
  });

  it("repoints or clears both kinds of references while retaining other step fields", () => {
    const steps = [{ ...step("prepare"), prompt: "Prepare" }, {
      ...step("review", ["prepare"]), prompt: { file: "review.md" },
      when: { step: "prepare", equals: "completed" as const, notEquals: "failed" as const }, timeoutMs: 2000,
    }];
    const renamed = replaceStepReferences(steps, "prepare", "plan");
    expect(renamed[1]).toMatchObject({ ...steps[1], dependsOn: ["plan"], when: { ...steps[1].when, step: "plan" } });
    expect(replaceStepReferences(renamed, "plan")).toEqual([{ ...steps[1], when: undefined, dependsOn: [] }]);
  });

  it("shows the equals comparison when Runtime ignores a simultaneous notEquals", () => {
    expect(workflowConditionLabel({ step: "review", equals: "completed", notEquals: "failed" })).toBe("review = completed");
  });

  it("reserves enough space for conditional edge labels between columns", () => {
    const when = { step: "acceptance-review", equals: "completed" as const };
    const layout = layoutSteps([step("acceptance-review"), { ...step("publish", ["acceptance-review"]), when }]);
    expect(workflowConditionLabelWidth(undefined)).toBe(0);
    expect(workflowConditionLabelWidth(when)).toBeGreaterThanOrEqual("acceptance-review = completed".length * 6);
    expect(layout.get("publish")!.x - layout.get("acceptance-review")!.x).toBeGreaterThanOrEqual(200 + workflowConditionLabelWidth(when) + 40);
  });
});
