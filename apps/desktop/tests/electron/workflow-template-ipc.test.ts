import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { builtinTemplates } from "@afk/runtime/domain/templates/builtin";
import { TemplateLoader } from "@afk/runtime/domain/templates/loader";
import { IPC_CHANNELS, type DesktopApi } from "../../shared/ipc-contract.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  api: undefined as unknown,
}));
const sender = { senderFrame: { url: "http://localhost:5174" } };

vi.mock("electron", () => ({
  app: { getPath: () => "/tmp/afk-user-data" },
  BrowserWindow: { getAllWindows: () => [] },
  clipboard: {}, dialog: {}, safeStorage: {},
  ipcMain: { handle: (channel: string, handler: never) => mocks.handlers.set(channel, handler) },
  ipcRenderer: { invoke: (channel: string, ...args: unknown[]) => mocks.handlers.get(channel)!(sender, ...args) },
  contextBridge: { exposeInMainWorld: (_name: string, api: unknown) => { mocks.api = api; } },
}));

const definition = {
  name: "project-flow", version: 1, delivery: { mode: "none" }, purpose: "execution", defaultProvider: "codex",
  steps: [
    { id: "review", role: "reviewer", prompt: "Review", parallel: "checks", branch: { type: "named", branch: "review" }, executionMode: "batch", timeoutMs: 3000 },
    { id: "publish", kind: "system", action: "publish-change", when: { step: "review", notEquals: "failed" }, input: { note: "reviewed", nested: [true, 1] } },
  ] as const,
} as const;

let directory: string;
let workspace: string;
let api: DesktopApi;
const userTemplates = () => path.join(directory, ".afk", "workflows");
const projectFile = (id: string, extension = "yml") => path.join(workspace, ".afk", "templates", `${id}.${extension}`);
const draft = () => ({ ...definition, steps: [...definition.steps] });

beforeAll(async () => {
  const { registerIpcHandlers } = await import("../../electron/ipc/register-handlers.js");
  registerIpcHandlers();
  await import("../../electron/preload.cts");
  api = mocks.api as DesktopApi;
});

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "afk-template-ipc-"));
  workspace = path.join(directory, "project");
  await mkdir(workspace);
  vi.stubEnv("HOME", directory);
  vi.stubEnv("ELECTRON_RENDERER_URL", sender.senderFrame.url);
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("project workflow template IPC", () => {
  it("creates, reads, updates, duplicates and deletes full definitions", async () => {
    const created = await api.createTemplate({ workspace, definition: draft() });
    expect(created.definition).toEqual(definition);
    expect(created.steps).toMatchObject(definition.steps);
    const replacement = { ...draft(), steps: [{ ...definition.steps[0], prompt: "Revised" }, definition.steps[1]] };
    const updated = await api.updateTemplate({ workspace, templateId: definition.name, definition: replacement });
    expect(updated.definition).toEqual(replacement);
    const loader = new TemplateLoader({ projectRoot: workspace, homeDir: directory });
    await expect(loader.load(definition.name)).resolves.toEqual(replacement);
    const duplicate = await api.duplicateTemplate({ workspace, templateId: definition.name, newTemplateId: "copy" });
    expect(duplicate.definition).toEqual({ ...replacement, name: "copy" });
    await api.deleteTemplate({ workspace, templateId: definition.name });
    await expect(loader.load(definition.name, { bypassCache: true })).rejects.toThrow(/not found/);
    await expect(loader.load("copy")).resolves.toEqual(duplicate.definition);
  });

  it("edits a legacy project template by its file alias without renaming the definition", async () => {
    const templateId = "legacy-alias";
    const target = projectFile(templateId, "yaml");
    const original = await api.createTemplate({ workspace, definition: draft() });
    await rename(projectFile(original.id), target);
    const replacement = { ...original.definition, description: "Edited in the project" };
    const updated = await api.updateTemplate({ workspace, templateId, definition: replacement });
    expect(updated).toMatchObject({ id: templateId, definition: replacement });
    await expect(new TemplateLoader({ projectRoot: workspace }).load(templateId)).resolves.toEqual(replacement);
    await expect(readFile(projectFile(original.id))).rejects.toMatchObject({ code: "ENOENT" });
    const before = await readFile(target);
    await expect(api.updateTemplate({ workspace, templateId, definition: { ...replacement, name: templateId } })).rejects.toThrow(/不能更改模板 ID/);
    expect(await readFile(target)).toEqual(before);
  });

  it("isolates same-name IPC mutations by project root", async () => {
    const other = path.join(directory, "other-project");
    await mkdir(other);
    const templateId = definition.name;
    const first = draft();
    const second = { ...draft(), description: "Second project only" };
    await api.createTemplate({ workspace, definition: first });
    await api.createTemplate({ workspace: other, definition: second });
    await api.updateTemplate({ workspace, templateId, definition: { ...first, description: "First project only" } });
    await expect(new TemplateLoader({ projectRoot: workspace }).load(templateId)).resolves.toMatchObject({ description: "First project only" });
    await api.deleteTemplate({ workspace, templateId });
    await expect(new TemplateLoader({ projectRoot: other }).load(templateId)).resolves.toEqual(second);
  });

  it("copies the authoritative builtin even if a legacy user file shadows the name", async () => {
    await mkdir(userTemplates(), { recursive: true });
    await writeFile(path.join(userTemplates(), "sequential-review.yml"), "name: sequential-review\nversion: 1\nsteps: [{ id: user, role: reviewer, prompt: user }]\n");
    const copy = await api.duplicateTemplate({ workspace, templateId: "sequential-review", newTemplateId: "review-copy" });
    const builtin = await new TemplateLoader({ homeDir: workspace }).load("sequential-review");
    expect(copy.definition).toEqual({ ...builtin, name: "review-copy" });
  });

  it.each(builtinTemplates().map(template => template.name))("blocks the reserved template ID %s", async (id) => {
    await expect(api.createTemplate({ workspace, definition: { ...draft(), name: id } })).rejects.toThrow(/保留名称/);
    await expect(api.duplicateTemplate({ workspace, templateId: "sequential-review", newTemplateId: id })).rejects.toThrow(/保留名称/);
    await expect(readFile(projectFile(id))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects duplicate creates, renames, and missing project targets", async () => {
    const request = { workspace, definition: draft() };
    const results = await Promise.allSettled([api.createTemplate(request), api.createTemplate(request)]);
    expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    await expect(api.updateTemplate({ ...request, templateId: "other" })).rejects.toThrow(/不能更改模板 ID/);
    await expect(api.updateTemplate({ workspace, templateId: "missing", definition: { ...draft(), name: "missing" } })).rejects.toThrow(/不存在/);
    await expect(api.deleteTemplate({ workspace, templateId: "missing" })).rejects.toThrow(/不存在/);
    await expect(api.duplicateTemplate({ workspace, templateId: "missing", newTemplateId: "copy" })).rejects.toThrow(/not found/);
  });

  it("keeps the file intact on invalid updates and blocks mutation through symbolic links", async () => {
    await api.createTemplate({ workspace, definition: draft() });
    const file = projectFile(definition.name);
    const original = await readFile(file);
    const step = definition.steps[0];
    for (const steps of [
      [step, step],
      [{ ...step, dependsOn: ["publish"] }, definition.steps[1]],
    ]) {
      await expect(api.updateTemplate({ workspace, templateId: definition.name, definition: { ...draft(), steps } })).rejects.toThrow(/duplicate|cycle/i);
      expect(await readFile(file)).toEqual(original);
    }
    await symlink(file, projectFile("linked"));
    await expect(api.deleteTemplate({ workspace, templateId: "linked" })).rejects.toThrow(/普通文件/);
    await expect(readFile(file)).resolves.toEqual(original);
  });

  it("rejects inherited default deletion and preserves .yaml filenames on update", async () => {
    await api.createTemplate({ workspace, definition: draft() });
    const file = projectFile(definition.name);
    const yaml = projectFile(definition.name, "yaml");
    await writeFile(yaml, await readFile(file));
    await rm(file);
    await mkdir(userTemplates(), { recursive: true });
    await writeFile(path.join(directory, ".afk", "config.yml"), `template: ${definition.name}\n`);
    await expect(api.deleteTemplate({ workspace, templateId: definition.name })).rejects.toThrow(/运行设置仍在使用/);
    await api.updateTemplate({ workspace, templateId: definition.name, definition: { ...draft(), description: "updated" } });
    expect(await readFile(yaml, "utf8")).toContain("description: updated");
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects cross-directory file references and preserves same-directory references", async () => {
    await mkdir(userTemplates(), { recursive: true });
    await writeFile(path.join(userTemplates(), "file-backed.yml"), "name: file-backed\nversion: 1\nsteps: [{ id: review, role: reviewer, prompt: { file: prompt.md } }]\n");
    await writeFile(path.join(userTemplates(), "prompt.md"), "User prompt");
    await expect(api.duplicateTemplate({ workspace, templateId: "file-backed", newTemplateId: "copy" })).rejects.toThrow(/跨目录/);
    await expect(readFile(projectFile("copy"))).rejects.toMatchObject({ code: "ENOENT" });
    await api.createTemplate({ workspace, definition: { name: "file-backed", version: 1, steps: [{ id: "review", role: "reviewer", prompt: { file: "prompt.md" } }] } });
    await writeFile(path.join(path.dirname(projectFile("copy")), "prompt.md"), "Project prompt");
    const copy = await api.duplicateTemplate({ workspace, templateId: "file-backed", newTemplateId: "copy" });
    expect(copy.definition.steps[0].prompt).toEqual({ file: "prompt.md" });
    const loaded = await new TemplateLoader({ projectRoot: workspace }).load("copy");
    const prompt = loaded.steps[0].prompt;
    if (typeof prompt !== "object") throw new Error("expected a file prompt");
    expect(await realpath(prompt.file)).toBe(await realpath(path.join(path.dirname(projectFile("copy")), "prompt.md")));
    expect(await readFile(prompt.file, "utf8")).toBe("Project prompt");
  });

  it.each(["createTemplate", "updateTemplate", "deleteTemplate", "duplicateTemplate"] as const)("rejects unauthorized senders and malformed %s requests", async (method) => {
    const handler = mocks.handlers.get(IPC_CHANNELS[method])!;
    const request = {
      createTemplate: { workspace, definition: draft() },
      updateTemplate: { workspace, templateId: definition.name, definition: draft() },
      deleteTemplate: { workspace, templateId: definition.name },
      duplicateTemplate: { workspace, templateId: "simple-loop", newTemplateId: definition.name },
    }[method];
    await expect(handler({ senderFrame: { url: "https://example.com" } }, request)).rejects.toThrow(/非 AFK Control renderer/);
    await expect(handler(sender)).rejects.toThrow(/无效的模板请求/);
    await expect(handler(sender, { ...request, workspace: "relative" })).rejects.toThrow(/绝对路径/);
    const invalid = "definition" in request ? { ...request, definition: { ...draft(), version: 2 } } : { ...request, templateId: "../escape" };
    await expect(handler(sender, invalid)).rejects.toThrow();
  });
});
