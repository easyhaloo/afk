import { TemplateLoader } from "@afk/runtime/domain/templates/loader";
import { workspaceStateDirectory } from "@afk/runtime/infrastructure/workspace";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { dump, load } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveProjectTemplate, saveWorkflowConfig, snapshot, updateTemplate } from "../../electron/services/desktop-service.js";

vi.mock("../../electron/adapters/process-executor.js", () => ({ executable: async () => undefined, firstLine: () => "" }));
vi.mock("../../electron/adapters/resource-adapter.js", () => ({ listAfkContainers: async () => [], listAfkTmux: async () => [] }));
const registered = vi.hoisted(() => ({ names: ["claude-code", "codex"] }));
vi.mock("../../electron/services/runtime-service.js", () => ({
  detectAgentRuntimes: async () => [], listRegisteredAgentProviders: async () => registered.names,
}));
vi.mock("../../electron/services/project-run-scope-service.js", () => ({ projectRunScopeService: { workspaces: async (root: string) => [root], runs: async () => [] } }));

let directory: string;
const node = { id: "implement", template: "agent" as const, label: "实现", description: "实现工作项", prompt: "Implement the work item.", provider: "codex", x: 220, y: 74 };

beforeEach(async () => {
  registered.names = ["claude-code", "codex"];
  directory = await mkdtemp(path.join(tmpdir(), "afk-workflow-config-"));
  vi.stubEnv("HOME", directory);
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function saveNode() {
  const current = await snapshot(directory);
  return saveWorkflowConfig(directory, { ...current.workflow, templateName: "afk-control-workflow", canvasNodes: [node] });
}

describe("workflow definition persistence", () => {
  it("saves and reopens same-name definitions and defaults independently in two projects", async () => {
    const first = path.join(directory, "first");
    const second = path.join(directory, "second");
    await Promise.all([mkdir(first), mkdir(second)]);
    for (const root of [first, second]) {
      const { workflow } = await snapshot(root);
      await saveWorkflowConfig(root, { ...workflow, templateName: "shared", canvasNodes: [{ ...node, prompt: path.basename(root) }] });
    }
    for (const root of [first, second]) {
      const reopened = await snapshot(root);
      expect(reopened.workflow).toMatchObject({ templateName: "shared", canvasNodes: [{ prompt: path.basename(root) }] });
      expect(reopened.workflowTemplates).toContainEqual(expect.objectContaining({ id: "shared", source: "project" }));
      await expect(new TemplateLoader({ projectRoot: root }).load("shared")).resolves.toMatchObject({ steps: [{ prompt: path.basename(root) }] });
    }
    const { workflow } = await snapshot(second);
    await saveWorkflowConfig(second, { ...workflow, templateName: "simple-loop", canvasNodes: [] });
    expect((await snapshot(first)).workflow.templateName).toBe("shared");
    expect((await snapshot(second)).workflow.templateName).toBe("simple-loop");
  });

  it("saves run settings without rewriting an active legacy managed template", async () => {
    const { canvasNodes, ...settings } = await saveNode();
    expect(canvasNodes).toHaveLength(1);
    const file = path.join(directory, ".afk/templates/afk-control-workflow.yml");
    const before = await readFile(file);
    await saveWorkflowConfig(directory, { ...settings, agentDefault: "claude-code", maxRetries: 8 });
    expect(await readFile(file)).toEqual(before);
    expect((await snapshot(directory)).workflow).toMatchObject({
      templateName: "afk-control-workflow", maxRetries: 8, canvasNodes,
    });
  });

  it("keeps full definitions out of the legacy canvas writer", async () => {
    const saved = await saveNode();
    const templateId = saved.templateName!;
    const templatePath = path.join(directory, ".afk", "templates", `${templateId}.yml`);
    const existing = await new TemplateLoader({ projectRoot: directory }).load(templateId);
    const definition = { ...existing, steps: existing.steps.map(step => ({ ...step, parallel: "checks", timeoutMs: 2000 })) };
    await updateTemplate({ workspace: directory, templateId, definition });
    const before = await readFile(templatePath);
    const reopened = await snapshot(directory);
    expect(reopened.workflow.canvasNodes).toEqual([]);
    await expect(saveWorkflowConfig(directory, saved)).rejects.toThrow(/模板编辑接口/);
    await saveWorkflowConfig(directory, { ...reopened.workflow, maxRetries: 5 });
    expect(await readFile(templatePath)).toEqual(before);
  });

  it.each([
    ["duplicate step IDs", [{ id: "one" }, { id: "one" }], /duplicate/i],
    ["cyclic dependencies", [{ id: "one", dependsOn: ["two"] }, { id: "two", dependsOn: ["one"] }], /cycle/i],
  ] as const)("rejects %s without replacing any bytes of the original YAML", async (_label, steps, error) => {
    const saved = await saveNode();
    const templatePath = path.join(directory, ".afk", "templates", "afk-control-workflow.yml");
    const before = await readFile(templatePath);
    await expect(saveProjectTemplate(directory, {
      name: saved.templateName, version: 1, steps: steps.map(step => ({ ...step, role: "implementer", prompt: "Invalid replacement" })),
    })).rejects.toThrow(error);
    expect(await readFile(templatePath)).toEqual(before);
  });

  it("inherits legacy user templates, then saves only a project copy and can clear the inherited default", async () => {
    const legacyDirectory = path.join(workspaceStateDirectory(), "workflows");
    await mkdir(legacyDirectory, { recursive: true });
    const legacyFile = path.join(legacyDirectory, "legacy.yml");
    const legacyYaml = "name: legacy\nversion: 1\nsteps: [{ id: implement, role: implementer, prompt: historical }]\n";
    await writeFile(legacyFile, legacyYaml);
    await writeFile(path.join(workspaceStateDirectory(), "config.yml"), "template: legacy\n");
    const first = path.join(directory, "first");
    const second = path.join(directory, "second");
    await Promise.all([mkdir(first), mkdir(second)]);
    const { workflow, workflowTemplates } = await snapshot(first);
    expect(workflow.templateName).toBe("legacy");
    expect(workflowTemplates).toContainEqual(expect.objectContaining({ id: "legacy", source: "user" }));
    await saveWorkflowConfig(first, { ...workflow, canvasNodes: [{ ...node, prompt: "for first only" }] });
    await expect(new TemplateLoader({ projectRoot: first }).load("legacy")).resolves.toMatchObject({ steps: [{ prompt: "for first only" }] });
    await expect(new TemplateLoader({ projectRoot: second }).load("legacy")).resolves.toMatchObject({ steps: [{ prompt: "historical" }] });
    expect(await readFile(legacyFile, "utf8")).toBe(legacyYaml);
    await saveWorkflowConfig(first, { ...workflow, templateName: undefined, canvasNodes: [] });
    expect((await snapshot(first)).workflow.templateName).toBeUndefined();
    expect((await snapshot(second)).workflow.templateName).toBe("legacy");
  });

  it("reads an old managed layout without hiding fields the legacy editor cannot preserve", async () => {
    const templateName = "afk-control-workflow";
    const legacyDirectory = path.join(workspaceStateDirectory(), "workflows");
    const file = path.join(legacyDirectory, `${templateName}.yml`);
    const definition = {
      name: templateName, version: 1, defaultProvider: node.provider,
      description: "AFK Control managed workflow template",
      steps: [{ id: node.id, kind: "agent", role: "implementer", prompt: node.prompt, provider: node.provider }],
    };
    await mkdir(legacyDirectory, { recursive: true });
    await writeFile(path.join(workspaceStateDirectory(), "config.yml"), dump({ template: templateName, desktop: { canvas: { nodes: [node] } } }));
    await writeFile(file, dump(definition));
    expect((await snapshot(directory)).workflow.canvasNodes).toEqual([node]);

    const rich = dump({ ...definition, steps: definition.steps.map(step => ({ ...step, timeoutMs: 2000 })) });
    await writeFile(file, rich);
    const reopened = await snapshot(directory);
    expect(reopened.workflow.canvasNodes).toEqual([]);
    await saveWorkflowConfig(directory, { ...reopened.workflow, maxRetries: 5 });
    expect(await readFile(file, "utf8")).toBe(rich);
    await expect(readFile(path.join(directory, ".afk", "templates", `${templateName}.yml`))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("discovers and persists a plugin agent in the default and per-step provider fields", async () => {
    registered.names.push("enterprise-agent");
    const current = await snapshot(directory);
    expect(current.registeredAgentProviders).toContain("enterprise-agent");
    expect(current.agentRuntimes).toEqual([]);
    const customNode = { ...node, provider: "enterprise-agent" };
    const saved = await saveWorkflowConfig(directory, { ...current.workflow, agentDefault: "enterprise-agent", templateName: "afk-control-workflow", canvasNodes: [customNode] });
    expect(saved).toMatchObject({ agentDefault: "enterprise-agent", canvasNodes: [customNode] });
    const reopened = await snapshot(directory);
    expect(reopened.workflowTemplates.find(template => template.id === "afk-control-workflow")).toMatchObject({
      canvasNodes: [customNode], steps: [{ provider: "enterprise-agent" }],
    });
    registered.names = ["claude-code", "codex"];
    await expect(saveWorkflowConfig(directory, saved)).rejects.toThrow("默认 Agent 未注册");
    expect((await snapshot(directory)).workflow.canvasNodes).toEqual([customNode]);
  });

  it.each(["unknown-agent", "", "   ", "codex\ninvalid"])("rejects an invalid default provider %j before writes", async provider => {
    const saved = await saveNode();
    const before = await readFile(saved.configPath, "utf8");
    await expect(saveWorkflowConfig(directory, { ...saved, agentDefault: provider })).rejects.toThrow();
    expect(await readFile(saved.configPath, "utf8")).toBe(before);
  });

  it.each(["unknown-agent", "", "   ", "codex\ninvalid"])("rejects an invalid node provider %j before writes", async provider => {
    const saved = await saveNode();
    const templatePath = path.join(directory, ".afk", "templates", "afk-control-workflow.yml");
    const before = await readFile(templatePath, "utf8");
    await expect(saveWorkflowConfig(directory, { ...saved, canvasNodes: [{ ...node, provider }] })).rejects.toThrow();
    expect(await readFile(templatePath, "utf8")).toBe(before);
  });

  it("retains provider inheritance when the node has no explicit provider", async () => {
    const current = await snapshot(directory);
    const saved = await saveWorkflowConfig(directory, { ...current.workflow, templateName: "afk-control-workflow", canvasNodes: [{ ...node, provider: undefined }] });
    expect(saved.canvasNodes[0].provider).toBeUndefined();
    expect(load(await readFile(path.join(directory, ".afk", "templates", "afk-control-workflow.yml"), "utf8"))).toMatchObject({ steps: [{ provider: current.workflow.agentDefault }] });
  });

  it("rejects clearing the final managed node and keeps the saved definition intact", async () => {
    const saved = await saveNode();
    const templatePath = path.join(directory, ".afk", "templates", "afk-control-workflow.yml");
    const configBefore = await readFile(saved.configPath, "utf8");
    const templateBefore = await readFile(templatePath, "utf8");

    await expect(saveWorkflowConfig(directory, { ...saved, canvasNodes: [] })).rejects.toThrow("自定义工作流至少需要一个步骤");

    expect(await readFile(saved.configPath, "utf8")).toBe(configBefore);
    expect(await readFile(templatePath, "utf8")).toBe(templateBefore);
    const reopened = await snapshot(directory);
    expect(reopened.workflow.canvasNodes).toEqual([node]);
    expect(reopened.workflowTemplates.find(template => template.id === saved.templateName)?.steps.map(step => step.id)).toEqual([node.id]);
  });

  it("rejects a new empty managed workflow before writing any files", async () => {
    const current = await snapshot(directory);
    await expect(saveWorkflowConfig(directory, { ...current.workflow, templateName: "afk-control-workflow", canvasNodes: [] })).rejects.toThrow("自定义工作流至少需要一个步骤");
    await expect(readFile(path.join(workspaceStateDirectory(), "config.yml"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(path.join(directory, ".afk", "templates", "afk-control-workflow.yml"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rediscovers the saved step order, roles, providers and dependencies after replacing nodes", async () => {
    const saved = await saveNode();
    const nodes = [
      { ...node, id: "review", template: "qa" as const, label: "审查", prompt: "Review the change.", provider: "claude-code" },
      { ...node, id: "fix", label: "修复", prompt: "Fix the reported issues." },
    ];
    await saveWorkflowConfig(directory, { ...saved, canvasNodes: nodes });
    const reopened = await snapshot(directory);
    expect(reopened.workflow.canvasNodes).toEqual(nodes);
    expect(reopened.workflowTemplates.find(template => template.id === saved.templateName)?.steps).toMatchObject([
      { id: "review", role: "reviewer", provider: "claude-code", dependsOn: [] },
      { id: "fix", role: "implementer", provider: "codex", dependsOn: ["review"] },
    ]);
    expect(load(await readFile(path.join(directory, ".afk", "templates", "afk-control-workflow.yml"), "utf8"))).toMatchObject({
      steps: [{ id: "review", prompt: nodes[0].prompt }, { id: "fix", prompt: nodes[1].prompt }],
    });
  });

  it("allows selecting a built-in template without custom nodes and preserves existing custom definitions", async () => {
    const saved = await saveNode();
    const templatePath = path.join(directory, ".afk", "templates", "afk-control-workflow.yml");
    const templateBefore = await readFile(templatePath, "utf8");
    await saveWorkflowConfig(directory, { ...saved, templateName: "issue-implementation", canvasNodes: [] });
    const reopened = await snapshot(directory);
    expect(reopened.workflow).toMatchObject({ templateName: "issue-implementation", canvasNodes: [] });
    expect(reopened.workflowTemplates.find(template => template.id === "issue-implementation")).toMatchObject({
      steps: [{ id: "implement" }, { id: "verify-ac" }], definition: { delivery: { mode: "qa_pr" } },
    });
    expect(reopened.workflowTemplates.find(template => template.id === "afk-control-workflow")).toMatchObject({ canvasNodes: [node] });
    expect(await readFile(templatePath, "utf8")).toBe(templateBefore);
  });

  it("preserves unrelated project configuration when saving a definition", async () => {
    await mkdir(workspaceStateDirectory(), { recursive: true });
    await writeFile(path.join(workspaceStateDirectory(), "config.yml"), "tracker:\n  platform: github\n  projectKey: acme/api\n");
    const saved = await saveNode();
    expect(load(await readFile(saved.configPath, "utf8"))).toMatchObject({ tracker: { platform: "github", projectKey: "acme/api" } });
  });
});
