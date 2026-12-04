import { act, create } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { WorkflowStudio } from "../src/features/workflows/WorkflowStudio.js";
import { DEMO_SNAPSHOT } from "../src/mock-data.js";
import { SelectMenu } from "../src/components/SelectMenu.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.unstubAllGlobals());

it("saves the selected registered Agent and converted timeout without sending legacy canvas nodes", async () => {
  const settings = {
    ...DEMO_SNAPSHOT.workflow,
    canvasNodes: [{ id: "implement", template: "agent" as const, label: "实现", description: "实现", prompt: "Implement", x: 0, y: 0 }],
  };
  const saveWorkflow = vi.fn(async (_workspace: string, _patch: unknown) => settings);
  vi.stubGlobal("window", { afkDesktop: { saveWorkflow } });
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(<WorkflowStudio workspace="/project" settings={settings} templates={[]} agentProviders={["claude-code", "enterprise-agent"]}
      saving={false} onDirty={vi.fn()} onSaving={vi.fn()} onSaved={vi.fn()} />);
  });
  const selector = renderer.root.findAllByType(SelectMenu).find(candidate => candidate.props.label === "默认 Agent")!;
  expect(selector.props.options.map((option: { value: string }) => option.value)).toContain("enterprise-agent");
  act(() => selector.props.onChange("enterprise-agent"));
  const timeout = renderer.root.findAllByType("label").find(label => label.findAllByType("span").some(span => span.children.includes("工作流超时（分钟）")))!;
  act(() => timeout.findByType("input").props.onChange({ target: { value: "2.5" } }));
  const save = renderer.root.findAllByType("button").find(button => button.children.includes("保存运行设置"))!;
  await act(async () => save.props.onClick());
  expect(saveWorkflow).toHaveBeenCalledWith("/project", expect.objectContaining({ agentDefault: "enterprise-agent", hardTimeoutMs: 150000 }));
  expect(saveWorkflow.mock.calls[0]?.[1]).not.toHaveProperty("canvasNodes");
  act(() => renderer.unmount());
});
