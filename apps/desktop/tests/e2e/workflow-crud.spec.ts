import { test, expect, E2E_HOME_PATH } from "./_helpers/launch.js";
import { navButton } from "./_helpers/nav.js";
import type { Page, TestInfo } from "@playwright/test";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { dump, load } from "js-yaml";
import type { WorkflowTemplateStepSummary } from "../../shared/ipc-contract.js";

const scenarios: Array<{ name: string; extension: string; steps: WorkflowTemplateStepSummary[] }> = [
  { name: "single", extension: "yml", steps: [
    { id: "implement", kind: "agent", role: "implementer", dependsOn: [] },
  ] },
  { name: "linear", extension: "yaml", steps: [
    { id: "implement", kind: "agent", role: "implementer", dependsOn: [] },
    { id: "review", kind: "agent", role: "reviewer", dependsOn: ["implement"] },
    { id: "publish", kind: "system", role: "system", action: "publish-change", dependsOn: ["review"] },
  ] },
  { name: "diamond", extension: "yml", steps: [
    { id: "implement", kind: "agent", role: "implementer", dependsOn: [] },
    { id: "verify", kind: "agent", role: "verifier", dependsOn: ["implement"] },
    { id: "review", kind: "agent", role: "reviewer", dependsOn: ["implement"] },
    { id: "publish", kind: "system", role: "system", action: "publish-change", dependsOn: ["verify", "review"] },
  ] },
  { name: "multiple-roots", extension: "yaml", steps: [
    { id: "frontend", kind: "agent", role: "implementer", dependsOn: [] },
    { id: "backend", kind: "agent", role: "implementer", dependsOn: [] },
    { id: "integrate", kind: "agent", role: "verifier", dependsOn: ["frontend", "backend"] },
  ] },
  { name: "conditional", extension: "yml", steps: [
    { id: "review", kind: "agent", role: "reviewer", dependsOn: [] },
    { id: "publish", kind: "system", role: "system", action: "publish-change", dependsOn: ["review"], when: { step: "review", equals: "completed" } },
    { id: "repair", kind: "agent", role: "implementer", dependsOn: ["review"], when: { step: "review", equals: "failed" } },
  ] },
  { name: "long-chain", extension: "yaml", steps: Array.from({ length: 12 }, (_, index) => ({
    id: `step-${index + 1}`, kind: "agent", role: "implementer", dependsOn: index ? [`step-${index}`] : [],
  })) },
  { name: "wide-fan-in", extension: "yml", steps: [
    { id: "prepare", kind: "agent", role: "implementer", dependsOn: [] },
    ...Array.from({ length: 5 }, (_, index): WorkflowTemplateStepSummary => ({
      id: `review-${index + 1}`, kind: "agent", role: "reviewer", dependsOn: ["prepare"],
    })),
    { id: "publish", kind: "system", role: "system", action: "publish-change", dependsOn: Array.from({ length: 5 }, (_, index) => `review-${index + 1}`) },
  ] },
];

function executableSteps(steps: WorkflowTemplateStepSummary[]) {
  return steps.map(step => step.kind === "agent" ? { ...step, prompt: `Run ${step.id}.` } : step);
}

async function openLibrary(page: Page) {
  await navButton(page, "设置").click();
  await page.getByRole("radiogroup", { name: "界面主题" }).getByRole("radio", { name: "浅色" }).click();
  await page.locator(".primary-nav").getByRole("button", { name: "工作流", exact: true }).click();
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
  const filename = `${name}.png`;
  const screenshotPath = process.env.AFK_UI_EVIDENCE_DIR
    ? path.join(process.env.AFK_UI_EVIDENCE_DIR, filename) : testInfo.outputPath(filename);
  await mkdir(path.dirname(screenshotPath), { recursive: true });
  await page.screenshot({ path: screenshotPath, fullPage: true });
  await testInfo.attach(name, { path: screenshotPath, contentType: "image/png" });
}

async function expectGraphFits(page: Page) {
  await expect.poll(() => page.locator(".workflow-editor-stage").evaluate(stage => {
    const bounds = stage.getBoundingClientRect();
    const boxes = [...stage.querySelectorAll(".workflow-editor-node")].map(node => ({ label: node.querySelector("b")?.textContent, box: node.getBoundingClientRect() }));
    const problems = bounds.height > 200 ? [] : ["stage collapsed"];
    if (stage.scrollLeft || stage.scrollTop) problems.push(`unexpected stage scroll ${stage.scrollLeft},${stage.scrollTop}`);
    boxes.forEach(({ label, box }, index) => {
      if (box.width <= 0 || box.height <= 0 || box.left < bounds.left - 1 || box.right > bounds.right + 1 || box.top < bounds.top - 1 || box.bottom > bounds.bottom + 1) problems.push(`${label} clipped`);
      boxes.slice(index + 1).forEach(other => {
        if (box.right > other.box.left && other.box.right > box.left && box.bottom > other.box.top && other.box.bottom > box.top) problems.push(`${label} overlaps ${other.label}`);
      });
    });
    stage.querySelectorAll(".workflow-edge-label").forEach(label => {
      const box = label.getBoundingClientRect();
      if (boxes.some(node => box.right > node.box.left && node.box.right > box.left && box.bottom > node.box.top && node.box.bottom > box.top)) problems.push(`${label.textContent} obscured by a node`);
    });
    return problems;
  })).toEqual([]);
  const canvas = await page.locator(".workflow-studio-canvas").boundingBox();
  const inspector = await page.locator(".workflow-studio-inspector").boundingBox();
  expect(canvas!.x + canvas!.width).toBeLessThanOrEqual(inspector!.x + 1);
}

async function openProjectGraph(page: Page, name: string, steps: WorkflowTemplateStepSummary[]) {
  const definition = { name, version: 1 as const, steps: executableSteps(steps) };
  const file = await page.evaluate(async definition => {
    const workspace = (await window.afkDesktop.snapshot("")).workspace.root;
    await window.afkDesktop.createTemplate({ workspace, definition });
    return `${workspace}/.afk/templates/${definition.name}.yml`;
  }, definition);
  await page.reload();
  await openLibrary(page);
  await page.getByRole("article", { name }).getByRole("button", { name: "编辑" }).click();
  await page.getByRole("button", { name: "查看依赖图" }).click();
  await expectGraphFits(page);
  return file;
}

function graphNode(page: Page, id: string) { return page.locator(`[data-workflow-step="${id}"]`); }
function graphEdge(page: Page, from: string, to: string, kind = "dependency") {
  return page.locator(`.workflow-edge[data-from="${from}"][data-to="${to}"][data-kind="${kind}"]`);
}

async function dragDependency(page: Page, from: string, to: string) {
  const handle = page.getByRole("button", { name: `从 ${from} 建立依赖` });
  await handle.hover();
  const [source, target] = await Promise.all([handle.boundingBox(), graphNode(page, to).boundingBox()]);
  if (!source || !target) throw new Error("Cannot measure connection endpoints");
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 });
  await page.mouse.up();
}

test.describe("Workflow CRUD and graph evidence", () => {
  test("runs project template CRUD through the Electron preload", async ({ page }) => {
    const result = await page.evaluate(async () => {
      const api = window.afkDesktop;
      const snapshot = await api.snapshot("");
      const workspace = snapshot.workspace.root;
      const duplicate = await api.duplicateTemplate({ workspace, templateId: "sequential-review", newTemplateId: "review-copy" });
      const created = await api.createTemplate({ workspace, definition: { ...duplicate.definition, name: "review-custom" } });
      const templateId = created.id;
      const definition = { ...created.definition, steps: created.definition.steps.map((step, index) => index === 0 ? { ...step, prompt: "Project-only prompt" } : step) };
      await api.updateTemplate({ workspace, templateId, definition });
      let updateError = "";
      const invalid = { ...definition, steps: definition.steps.map((step, index) => index === 0 ? { ...step, dependsOn: [step.id] } : step) };
      try { await api.updateTemplate({ workspace, templateId, definition: invalid }); }
      catch (error) { updateError = (error as Error).message; }
      const reloaded = await api.snapshot(workspace);
      await api.saveWorkflow(workspace, { ...reloaded.workflow, templateName: templateId });
      let deletionError = "";
      try { await api.deleteTemplate({ workspace, templateId }); }
      catch (error) { deletionError = (error as Error).message; }
      await api.saveWorkflow(workspace, { ...reloaded.workflow, templateName: "simple-loop" });
      await api.deleteTemplate({ workspace, templateId });
      return {
        definition: reloaded.workflowTemplates.find(template => template.id === templateId)?.definition,
        deletionError,
        updateError,
        remaining: (await api.snapshot(workspace)).workflowTemplates.map(template => template.id),
      };
    });
    expect(result.definition?.steps[0].prompt).toBe("Project-only prompt");
    expect(result.deletionError).toContain("运行设置仍在使用");
    expect(result.updateError).toContain("dependency cycle");
    expect(result.remaining).toContain("review-copy");
    expect(result.remaining).not.toContain("review-custom");
  });

  test("creates a project template, refreshes the library, and reopens the saved definition", async ({ page }) => {
    await openLibrary(page);
    await page.getByRole("button", { name: "新建模板" }).click();
    const designer = page.getByRole("region", { name: "模板设计器" });
    const recommendedRole = designer.getByRole("combobox", { name: "推荐角色", exact: true });
    await expect(recommendedRole.locator("option:enabled")).toHaveText(["agent", "implementer", "verifier", "reviewer", "planner"]);
    await recommendedRole.selectOption("planner");
    await expect(designer.getByLabel("角色", { exact: true })).toHaveValue("planner");
    await designer.getByLabel("角色", { exact: true }).fill("security-auditor");
    await designer.getByLabel("模板 ID").fill("sequential-review");
    await designer.getByRole("textbox", { name: "Prompt", exact: true }).fill("Implement the next work item.");
    await designer.getByRole("button", { name: "保存模板" }).click();
    await expect(designer.getByRole("alert")).toContainText("内置保留名称");
    await designer.getByLabel("模板 ID").fill("created-in-designer");
    await designer.getByRole("button", { name: "保存模板" }).click();
    await expect(designer.getByRole("heading", { name: "created-in-designer" })).toBeVisible();
    await page.getByRole("radio", { name: "模板库", exact: true }).click();
    await expect(page.getByRole("article", { name: "created-in-designer" })).toBeVisible();
    await page.reload();
    await openLibrary(page);
    await page.getByRole("article", { name: "created-in-designer" }).getByRole("button", { name: "编辑" }).click();
    await expect(designer.getByRole("textbox", { name: "Prompt", exact: true })).toHaveValue("Implement the next work item.");
    await expect(designer.getByLabel("角色", { exact: true })).toHaveValue("security-auditor");
  });

  test("filters copied templates by category and persists variables inserted at the Prompt selection", async ({ page }) => {
    await openLibrary(page);
    await page.getByRole("radio", { name: "实现", exact: true }).click();
    const builtin = page.getByRole("article", { name: "Issue 实现", exact: true });
    await builtin.getByRole("button", { name: "预览" }).click();
    const designer = page.getByRole("region", { name: "模板设计器" });
    const variable = designer.getByRole("button", { name: "{iid}", exact: true });
    await expect(variable).toBeDisabled();
    const metadata = designer.getByRole("group", { name: "模板元数据" });
    await expect(metadata.getByLabel("分类")).toBeDisabled();
    await expect(metadata.getByLabel("适用场景")).toBeDisabled();
    await expect(metadata.getByLabel("新变量名")).toHaveCount(0);
    await expect(metadata.getByRole("button", { name: "移除变量 iid" })).toHaveCount(0);
    await designer.getByRole("button", { name: "复制为项目模板" }).click();
    await expect(designer.getByRole("heading", { name: "issue-implementation-copy" })).toBeVisible();
    const prompt = designer.getByRole("textbox", { name: "Prompt", exact: true });
    await prompt.fill("Issue TARGET is ready");
    await prompt.evaluate((textarea: HTMLTextAreaElement) => textarea.setSelectionRange(6, 12));
    await variable.click();
    await expect(prompt).toHaveValue("Issue {iid} is ready");
    await expect(prompt).toBeFocused();
    await prompt.press("!");
    await expect(prompt).toHaveValue("Issue {iid}! is ready");
    await designer.getByLabel("并行分组标签").fill("implementation-lane");
    const save = designer.getByRole("button", { name: "保存模板" });
    await save.click();
    await expect(save).toBeDisabled();
    const definition = await page.evaluate(async () => {
      const snapshot = await window.afkDesktop.snapshot("");
      return snapshot.workflowTemplates.find(template => template.id === "issue-implementation-copy")?.definition;
    });
    expect(definition).toMatchObject({ category: "implementation", useCase: expect.any(String), variables: ["iid"] });
    expect(definition?.steps[0]).toMatchObject({ prompt: "Issue {iid}! is ready", parallel: "implementation-lane" });

    await page.getByRole("radio", { name: "模板库", exact: true }).click();
    const copy = page.getByRole("article", { name: "issue-implementation-copy" });
    await page.getByRole("radio", { name: "实现", exact: true }).click();
    await expect(copy).toBeVisible();
    await page.getByRole("radio", { name: "自定义", exact: true }).click();
    await expect(copy).toHaveCount(0);
  });

  test("edits project metadata, rejects invalid values and reloads persisted metadata", async ({ page }) => {
    const id = "metadata-editor";
    const file = await openProjectGraph(page, id, [
      { id: "prepare", kind: "agent", role: "planner", dependsOn: [] },
      { id: "review", kind: "agent", role: "reviewer", dependsOn: ["prepare"] },
    ]);
    await graphNode(page, "review").click();
    const inspector = page.locator(".workflow-studio-inspector");
    await inspector.getByRole("button", { name: "编辑步骤表单" }).click();
    const designer = page.getByRole("region", { name: "模板设计器" });
    await expect(designer.getByRole("group", { name: "步骤 review" })).toBeVisible();

    const metadata = designer.getByRole("group", { name: "模板元数据" });
    const input = metadata.getByLabel("新变量名");
    const add = metadata.getByRole("button", { name: "添加变量" });
    const save = designer.getByRole("button", { name: "保存模板" });
    const original = await readFile(file);
    await metadata.getByLabel("分类").selectOption("review");
    await metadata.getByLabel("适用场景").fill("审查发布候选版本");
    await input.fill("{release}");
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(add).toBeDisabled();
    await expect(save).toBeDisabled();
    expect(await readFile(file)).toEqual(original);

    await input.fill("release");
    await expect(save).toBeDisabled();
    await input.press("Enter");
    await input.fill("release");
    await expect(metadata.getByText("该变量已声明。")).toBeVisible();
    await expect(save).toBeDisabled();
    await input.fill("temporary");
    await add.click();
    await metadata.getByRole("button", { name: "移除变量 temporary" }).click();
    await expect(designer.getByRole("button", { name: "{release}", exact: true })).toBeEnabled();
    await save.click();
    await expect(save).toBeDisabled();
    const saved = await readFile(file);
    expect(load(saved.toString())).toMatchObject({ category: "review", useCase: "审查发布候选版本", variables: ["release"] });

    const schemaError = await page.evaluate(async templateId => {
      const api = window.afkDesktop;
      const snapshot = await api.snapshot("");
      const definition = snapshot.workflowTemplates.find(template => template.id === templateId)!.definition;
      try {
        await api.updateTemplate({ workspace: snapshot.workspace.root, templateId, definition: { ...definition, category: "unsupported" as never } });
      } catch (error) { return (error as Error).message; }
    }, id);
    expect(schemaError).toContain("category");
    expect(await readFile(file)).toEqual(saved);

    await page.reload();
    await openLibrary(page);
    await page.getByRole("radio", { name: "审查", exact: true }).click();
    await page.getByRole("article", { name: id }).getByRole("button", { name: "编辑" }).click();
    await expect(metadata.getByLabel("分类")).toHaveValue("review");
    await expect(metadata.getByLabel("适用场景")).toHaveValue("审查发布候选版本");
    await expect(metadata.getByRole("button", { name: "移除变量 release" })).toBeVisible();
  });

  test("adds Agent, system action and conditional steps through the form", async ({ page }) => {
    await openLibrary(page);
    await page.getByRole("button", { name: "新建模板" }).click();
    const designer = page.getByRole("region", { name: "模板设计器" });
    await designer.getByLabel("模板 ID").fill("typed-steps");
    const prompt = designer.getByRole("textbox", { name: "Prompt", exact: true });
    await prompt.fill("Prepare the change.");
    const add = designer.getByRole("combobox", { name: "添加步骤", exact: true });
    await add.selectOption("agent");
    await prompt.fill("Check the work.");
    await add.selectOption("conditional");
    await expect(designer.getByRole("combobox", { name: "条件来源步骤", exact: true })).toHaveValue("step-2");
    await prompt.fill("Continue after the check.");
    await add.selectOption("queue-qa");
    await expect(designer.getByLabel("系统动作")).toHaveValue("queue-qa");
    await designer.getByLabel("添加依赖").selectOption("step-3");
    await designer.getByRole("button", { name: "保存模板" }).click();
    await expect(designer.getByRole("heading", { name: "typed-steps" })).toBeVisible();
    const steps = await page.evaluate(async () => (await window.afkDesktop.snapshot("")).workflowTemplates
      .find(template => template.id === "typed-steps")?.definition.steps);
    expect(steps?.slice(1)).toMatchObject([
      { id: "step-2", role: "agent", prompt: "Check the work." },
      { id: "step-3", when: { step: "step-2", equals: "completed" } },
      { id: "step-4", kind: "system", action: "queue-qa", dependsOn: ["step-3"] },
    ]);
  });

  test("copies a built-in, edits real steps, and saves run settings without rewriting its YAML", async ({ page }) => {
    await openLibrary(page);
    await page.getByRole("radio", { name: "审查", exact: true }).click();
    await page.getByRole("searchbox", { name: "搜索模板" }).fill("sequential-review");
    const card = page.locator(".workflow-library-card");
    await expect(card).toHaveCount(1);
    await card.getByRole("button", { name: "预览" }).click();
    const designer = page.getByRole("region", { name: "模板设计器" });
    await expect(designer.getByRole("textbox", { name: "Prompt", exact: true })).toBeDisabled();
    await designer.getByRole("button", { name: "复制为项目模板" }).click();
    await expect(designer.getByRole("heading", { name: "sequential-review-copy" })).toBeVisible();
    await expect(designer.getByRole("textbox", { name: "Prompt", exact: true })).toBeEnabled();
    await expect(designer.getByLabel("添加依赖")).toBeDisabled();
    await expect(designer.getByLabel("添加依赖").locator("option")).toHaveText(["选择前置步骤"]);
    await designer.getByRole("button", { name: "fix", exact: true }).click();
    await designer.getByRole("textbox", { name: "Prompt", exact: true }).fill("Repair the implementation with a regression test.");
    await designer.getByRole("combobox", { name: "推荐角色", exact: true }).selectOption("verifier");
    await designer.getByLabel("添加依赖").selectOption("implement");
    await designer.getByRole("combobox", { name: "条件来源步骤", exact: true }).selectOption("implement");
    await designer.getByRole("combobox", { name: "状态等于", exact: true }).selectOption("completed");
    await designer.getByRole("combobox", { name: "状态不等于", exact: true }).selectOption("failed");
    const saveTemplate = designer.getByRole("button", { name: "保存模板" });
    await saveTemplate.click();
    await expect(saveTemplate).toHaveText("保存模板");
    await expect(saveTemplate).toBeDisabled();
    const root = await page.evaluate(async () => (await window.afkDesktop.snapshot("")).workspace.root);
    const file = path.join(root, ".afk", "templates", "sequential-review-copy.yml");
    const before = await readFile(file);
    const definition = load(before.toString()) as { steps: unknown[] };
    expect(definition.steps).toContainEqual(expect.objectContaining({
      id: "fix", role: "verifier", prompt: "Repair the implementation with a regression test.",
      dependsOn: ["review", "implement"], when: { step: "implement", equals: "completed", notEquals: "failed" },
    }));
    await page.getByRole("radio", { name: "运行设置" }).click();
    await page.getByRole("button", { name: "默认模板" }).click();
    await page.getByRole("option", { name: "sequential-review-copy", exact: true }).click();
    await page.getByLabel("最大重试", { exact: true }).fill("5");
    const saveSettings = page.getByRole("button", { name: "保存运行设置" });
    await saveSettings.click();
    await expect(saveSettings).toHaveText("保存运行设置");
    await expect(saveSettings).toBeDisabled();
    expect(await readFile(file)).toEqual(before);
    const saved = await page.evaluate(async (workspace) => (await window.afkDesktop.snapshot(workspace)).workflow, root);
    expect(saved).toMatchObject({ templateName: "sequential-review-copy", maxRetries: 5 });
  });

  test("guards unsaved changes and resets the designer when switching projects", async ({ page, electronApp }) => {
    await openLibrary(page);
    await page.getByRole("button", { name: "新建模板" }).click();
    await page.getByLabel("模板 ID").fill("unsaved-in-first-project");
    await page.getByRole("radio", { name: "运行设置" }).click();
    const dialog = page.getByRole("dialog", { name: "放弃未保存的更改？" });
    await dialog.getByRole("button", { name: "取消" }).click();
    await expect(page.getByLabel("模板 ID")).toHaveValue("unsaved-in-first-project");
    const target = await mkdtemp(path.join(E2E_HOME_PATH, "second-project-"));
    try {
      await mkdir(path.join(target, ".afk"));
      await electronApp.evaluate(({ dialog }, directory) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
      }, target);
      const switcher = page.getByRole("button", { name: "选择本地工作区" });
      await switcher.click();
      await dialog.getByRole("button", { name: "放弃更改并离开" }).click();
      await expect(switcher).toHaveAttribute("title", target);
      await expect(page.getByRole("region", { name: "模板库" })).toBeVisible();
      await page.getByRole("button", { name: "新建模板" }).click();
      await expect(page.getByLabel("模板 ID")).toHaveValue("");
      await page.getByRole("radio", { name: "模板库", exact: true }).click();
      await dialog.getByRole("button", { name: "放弃更改并离开" }).click();
    } finally {
      await rm(target, { recursive: true, force: true });
    }
  });

  test("discovers, refreshes and removes AFK home YAML definitions without changing built-in templates", async ({ page }, testInfo) => {
    const directory = path.join(E2E_HOME_PATH, ".afk/workflows");
    await mkdir(directory, { recursive: true });
    const filename = path.join(directory, "project-crud.yaml");
    await writeFile(filename, dump({ name: "project-crud", version: 1, steps: executableSteps(scenarios[0].steps) }));
    await page.reload();
    await openLibrary(page);
    const cards = page.locator(".workflow-library-card");
    await expect(cards.filter({ hasText: "project-crud" })).toBeVisible();
    const initialCount = await cards.count();
    await cards.filter({ hasText: "project-crud" }).getByRole("button", { name: "预览" }).click();
    await page.getByRole("button", { name: "查看依赖图" }).click();
    await expect(page.locator(".workflow-editor-node")).toHaveCount(2);
    await capture(page, testInfo, "project-crud-01-created");
    await writeFile(filename, dump({ name: "project-crud", version: 1, steps: executableSteps(scenarios[2].steps) }));
    await page.reload();
    await openLibrary(page);
    await cards.filter({ hasText: "project-crud" }).getByRole("button", { name: "预览" }).click();
    await page.getByRole("button", { name: "查看依赖图" }).click();
    await expect(page.locator(".workflow-editor-node")).toHaveCount(5);
    await expect(page.locator(".workflow-edge")).toHaveCount(5);
    await capture(page, testInfo, "project-crud-02-updated");
    await unlink(filename);
    await page.reload();
    await openLibrary(page);
    await expect(cards.filter({ hasText: "project-crud" })).toHaveCount(0);
    await expect(cards).toHaveCount(initialCount - 1);
    await expect(cards.filter({ hasText: "Issue 实现" })).toBeVisible();
    await capture(page, testInfo, "project-crud-03-deleted");
  });

  test("validates, saves and restores workflow configuration while preserving unrelated YAML", async ({ page }, testInfo) => {
    const configPath = path.join(E2E_HOME_PATH, ".afk/config.yml");
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, dump({ customIntegration: { enabled: true, label: "preserve-me" } }));
    await page.reload();
    await openLibrary(page);
    await page.getByRole("radio", { name: "运行设置" }).click();
    const save = page.getByRole("button", { name: "保存运行设置", exact: true });
    const originalConfig = await readFile(configPath, "utf8");
    await page.getByLabel("目标分支", { exact: true }).fill("invalid..branch");
    await save.click();
    await expect(page.getByRole("alert")).toContainText(/目标分支\s*不是有效 Git 分支名/);
    expect(await readFile(configPath, "utf8")).toBe(originalConfig);
    await capture(page, testInfo, "config-01-validation");
    await page.getByLabel("目标分支", { exact: true }).fill("feature/workflow-e2e");
    await page.getByLabel("基准分支", { exact: true }).fill("develop");
    await page.getByLabel("tmux 会话", { exact: true }).fill("afk-workflow-e2e");
    await page.getByLabel("最大重试", { exact: true }).fill("4");
    await page.getByLabel("工作流超时（分钟）", { exact: true }).fill("12.5");
    await save.click();
    await expect(save).toBeDisabled();
    expect(load(await readFile(configPath, "utf8"))).toMatchObject({ customIntegration: { enabled: true, label: "preserve-me" }, workflowHardTimeout: 750000, maxRetries: 4 });
    await page.reload();
    await openLibrary(page);
    await page.getByRole("radio", { name: "运行设置" }).click();
    for (const [label, value] of [["目标分支", "feature/workflow-e2e"], ["基准分支", "develop"], ["tmux 会话", "afk-workflow-e2e"], ["最大重试", "4"], ["工作流超时（分钟）", "12.5"]]) {
      await expect(page.getByLabel(label, { exact: true })).toHaveValue(value);
    }
    await capture(page, testInfo, "config-02-persisted");
    await page.getByLabel("最大重试", { exact: true }).fill("8");
    await page.getByRole("button", { name: "还原", exact: true }).click();
    await expect(page.getByLabel("最大重试", { exact: true })).toHaveValue("4");
    await expect(save).toBeDisabled();
  });

  test("drags a dependency into the project YAML and removes it through the edge inspector", async ({ page }) => {
    const filename = await openProjectGraph(page, "canvas-edits", scenarios[2].steps.slice(0, 3));
    const save = page.getByRole("button", { name: "保存模板" });
    await dragDependency(page, "verify", "review");
    const edge = graphEdge(page, "verify", "review");
    await expect(edge).toHaveCount(1);
    await page.getByRole("button", { name: "返回步骤表单" }).click();
    await expect(page.getByRole("button", { name: "移除依赖 verify" })).toBeVisible();
    await save.click();
    await expect(save).toHaveText("保存模板");
    await expect(save).toBeDisabled();
    expect(load(await readFile(filename, "utf8"))).toMatchObject({ steps: [{}, {}, { dependsOn: ["implement", "verify"] }] });
    await page.reload();
    await openLibrary(page);
    await page.getByRole("article", { name: "canvas-edits" }).getByRole("button", { name: "编辑" }).click();
    await page.getByRole("button", { name: "查看依赖图" }).click();
    await expect(edge).toHaveCount(1);
    await edge.locator(".workflow-edge-hit").evaluate(element => {
      const path = element as SVGPathElement;
      const point = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM()!);
      return { x: point.x, y: point.y };
    }).then(point => page.mouse.click(point.x, point.y));
    await expect(edge).toHaveClass(/selected-edge/);
    await page.getByRole("button", { name: "移除依赖连线 verify → review" }).click();
    await expect(edge).toHaveCount(0);
    await save.click();
    await expect(save).toHaveText("保存模板");
    await expect(save).toBeDisabled();
    expect(load(await readFile(filename, "utf8"))).toMatchObject({ steps: [{}, {}, { dependsOn: ["implement"] }] });
  });

  test("keeps a cyclic draft visible, marks only cycle members, and allows repair", async ({ page }) => {
    const steps = [
      { ...scenarios[4].steps[0], id: "review" },
      { ...scenarios[4].steps[2], when: { step: "review", notEquals: "completed" as const }, dependsOn: [] },
      { ...scenarios[0].steps[0], id: "downstream", dependsOn: ["repair"] },
    ];
    const filename = await openProjectGraph(page, "canvas-cycle", steps);
    const original = await readFile(filename);
    await dragDependency(page, "repair", "review");
    await expect(graphNode(page, "review")).toHaveClass(/invalid/);
    await expect(graphNode(page, "repair")).toHaveClass(/invalid/);
    await expect(graphNode(page, "downstream")).not.toHaveClass(/invalid/);
    await expect(graphEdge(page, "repair", "review")).toHaveClass(/cyclic/);
    await expect(graphEdge(page, "review", "repair", "condition")).toHaveClass(/cyclic/);
    await expect(graphEdge(page, "repair", "downstream")).not.toHaveClass(/cyclic/);
    await expect(page.getByRole("list", { name: "步骤校验问题" })).toContainText("repair → review");
    const save = page.getByRole("button", { name: "保存模板" });
    await expect(save).toBeDisabled();
    expect(await readFile(filename)).toEqual(original);
    await graphNode(page, "repair").click();
    await page.getByRole("button", { name: "移除条件连线 review → repair" }).click();
    await expect(page.locator(".workflow-edge.cyclic, .workflow-editor-node.invalid")).toHaveCount(0);
    await expect(save).toBeEnabled();
    await save.click();
    await expect(save).toHaveText("保存模板");
    await expect(save).toBeDisabled();
    const saved = load(await readFile(filename, "utf8"));
    expect(saved).toMatchObject({ steps: [{ dependsOn: ["repair"] }, { dependsOn: [] }, {}] });
    expect(saved).not.toHaveProperty("steps.1.when");
  });

  test("shows actual execution lanes and updates both reference kinds during rename and deletion", async ({ page }) => {
    const steps = scenarios[2].steps.map((step, index) => ({
      ...step, parallel: index < 2 ? "same-label" : undefined,
      ...(index === 2 ? { dependsOn: [], when: { step: "implement", notEquals: "failed" as const } } : {}),
    }));
    const filename = await openProjectGraph(page, "canvas-cascade", steps);
    const condition = graphEdge(page, "implement", "review", "condition");
    await expect(condition.locator("text")).toHaveText("implement ≠ failed");
    await expect(condition.locator(".workflow-edge-base")).toHaveCSS("stroke-dasharray", "6px, 3px");
    await expect(page.locator(".workflow-canvas-track[data-execution-layer='2']")).toContainText("2 个并发候选");
    await expect(graphNode(page, "implement")).toHaveAttribute("data-execution-layer", "1");
    await expect(graphNode(page, "verify")).toHaveAttribute("data-execution-layer", "2");
    await expect(graphNode(page, "review")).toHaveAttribute("data-execution-layer", "2");
    await expect(graphNode(page, "verify").locator(".workflow-parallel-label")).toHaveText("same-label");
    await expect(graphNode(page, "implement").locator(".workflow-parallel-label")).toHaveText("same-label");
    await graphNode(page, "implement").click();
    await page.getByRole("textbox", { name: "步骤 ID" }).fill("prepare");
    await page.getByRole("button", { name: "重命名步骤" }).click();
    const rename = page.getByRole("dialog", { name: "重命名步骤 implement？" });
    await expect(rename).toContainText("更新 1 处依赖引用和 1 处条件引用");
    await rename.getByRole("button", { name: "确认重命名步骤 implement" }).click();
    await expect(graphEdge(page, "prepare", "verify")).toHaveCount(1);
    await expect(graphEdge(page, "prepare", "review", "condition").locator("text")).toHaveText("prepare ≠ failed");
    const save = page.getByRole("button", { name: "保存模板" });
    await save.click();
    await expect(save).toHaveText("保存模板");
    await expect(save).toBeDisabled();
    expect(load(await readFile(filename, "utf8"))).toMatchObject({ steps: [{ id: "prepare" }, { dependsOn: ["prepare"] }, { when: { step: "prepare" } }, {}] });
    await graphNode(page, "prepare").click();
    await page.getByRole("button", { name: "移除步骤", exact: true }).click();
    const removal = page.getByRole("dialog", { name: "移除步骤 prepare？" });
    await expect(removal).toContainText("移除 1 处依赖引用和 1 处条件引用");
    await removal.getByRole("button", { name: "取消" }).click();
    await expect(graphNode(page, "prepare")).toBeVisible();
    await page.getByRole("button", { name: "移除步骤", exact: true }).click();
    await removal.getByRole("button", { name: "确认移除步骤 prepare" }).click();
    await expect(graphNode(page, "prepare")).toHaveCount(0);
    await expect(page.locator(".workflow-edge.conditional")).toHaveCount(0);
    await save.click();
    await expect(save).toHaveText("保存模板");
    await expect(save).toBeDisabled();
    const saved = load(await readFile(filename, "utf8"));
    expect(saved).toMatchObject({ steps: [{ id: "verify", dependsOn: [] }, { id: "review", dependsOn: [] }, { id: "publish" }] });
    expect(saved).not.toHaveProperty("steps.1.when");
  });

  for (const scenario of scenarios) {
    test(`renders ${scenario.name} from .${scenario.extension} with correct dependencies and responsive geometry`, async ({ page }, testInfo) => {
      const directory = path.join(E2E_HOME_PATH, ".afk/workflows");
      await mkdir(directory, { recursive: true });
      const document = dump({ name: `e2e-${scenario.name}`, version: 1, steps: executableSteps(scenario.steps) });
      await writeFile(path.join(directory, `e2e-${scenario.name}.${scenario.extension}`), document);
      await testInfo.attach(`${scenario.name}.${scenario.extension}`, { body: document, contentType: "application/yaml" });
      if (process.env.AFK_UI_EVIDENCE_DIR) {
        await mkdir(process.env.AFK_UI_EVIDENCE_DIR, { recursive: true });
        await writeFile(path.join(process.env.AFK_UI_EVIDENCE_DIR, `${scenario.name}.${scenario.extension}`), document);
      }
      await page.reload();
      await openLibrary(page);
      await page.locator(".workflow-library-card").filter({ hasText: `e2e-${scenario.name}` }).getByRole("button", { name: "预览" }).click();
      await page.getByRole("button", { name: "查看依赖图" }).click();
      await expect(page.locator(".workflow-editor-node")).toHaveCount(scenario.steps.length + 1);
      await expect(page.locator(".workflow-edge")).toHaveCount(scenario.steps.reduce((count, step) => count + Math.max(1, step.dependsOn.length + Number(Boolean(step.when))), 0));
      await expect(page.locator(".workflow-graph-warning")).toHaveCount(0);
      for (const step of scenario.steps) {
        await page.locator(".workflow-editor-node").filter({ has: page.getByText(step.id, { exact: true }) }).click();
        const dependencies = page.getByRole("region", { name: "前置依赖", exact: true });
        await expect(dependencies.locator(".workflow-dependency-chip")).toHaveText(step.dependsOn);
        if (!step.dependsOn.length) await expect(dependencies).toContainText("无前置依赖。");
        if (step.when) await expect(page.locator(".workflow-studio-inspector")).toContainText(`${step.when.step} = ${step.when.equals}`);
        await expect(page.getByRole("button", { name: "移除节点", exact: true })).toHaveCount(0);
      }
      const conditions = scenario.steps.flatMap(step => step.when ? [`${step.when.step} = ${step.when.equals}`] : []);
      await expect(page.locator(".workflow-edge.conditional text")).toHaveText(conditions);
      for (const width of [1680, 1024]) {
        await page.setViewportSize({ width, height: 1000 });
        await expectGraphFits(page);
        await expect.poll(() => page.getByRole("region", { name: "前置依赖", exact: true }).evaluate(section => {
          const bounds = section.getBoundingClientRect();
          const rule = section.querySelector("p")!.getBoundingClientRect();
          return [...section.querySelectorAll(".workflow-dependency-chip")].every(chip => {
            const box = chip.getBoundingClientRect();
            return box.left >= bounds.left && box.right <= bounds.right && box.bottom <= rule.top;
          });
        })).toBe(true);
        await capture(page, testInfo, `graph-${scenario.name}-${width}`);
      }
      if (scenario.name === "conditional") {
        await navButton(page, "设置").click();
        await page.getByRole("radiogroup", { name: "界面主题" }).getByRole("radio", { name: "深色" }).click();
        await page.locator(".primary-nav").getByRole("button", { name: "工作流", exact: true }).click();
        await page.getByRole("article", { name: "e2e-conditional" }).getByRole("button", { name: "预览" }).click();
        await page.getByRole("button", { name: "查看依赖图" }).click();
        await expectGraphFits(page);
        await capture(page, testInfo, "graph-conditional-dark-1024");
      }
    });
  }
});
