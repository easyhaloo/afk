import { resolveTemplateProjectRoot } from "@afk/runtime/execution";
import { compileTemplate } from "@afk/runtime/domain/templates/compiler";
import { projectTemplateDirectory, projectWorkflowSettingsPath, readProjectWorkflowSettings, selectWorkflowTemplate, TemplateLoader } from "@afk/runtime/domain/templates/loader";
import { WorkflowTemplateSchema } from "@afk/runtime/domain/templates/types";
import { writeJsonFileAtomic, writeYamlFileAtomic } from "../lib/secure-store.js";
import { DEFAULT_MAX_HANDOFFS } from "@afk/runtime/infrastructure/config/manager";
import { workspaceDataDirectory, workspaceStateDirectory } from "@afk/runtime/infrastructure/workspace";
/** AFK Control security: only the main process runs a fixed, non-user-configurable diagnostics whitelist. */
import { existsSync, promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { load as loadYaml } from "js-yaml";
import { exec, executable, firstLine } from "../adapters/process-executor.js";
import { listAfkContainers, listAfkTmux } from "../adapters/resource-adapter.js";
import { configNumber, configString, parseConfig, type ConfigObject } from "../workflow/config-parser.js";
import { detectAgentRuntimes, listRegisteredAgentProviders } from "./runtime-service.js";
import { projectRunScopeService } from "./project-run-scope-service.js";
import { readEvents, resolveWorkspace } from "./workspace-service.js";
import { selectLoopStatusCandidate, type LoopStatusCandidate } from "./loop-status-selection.js";

type CliCapability = {
  id: string;
  label: string;
  command: string;
  description: string;
  available: boolean;
};

type CanvasTemplateNode = { id: string; template: "agent" | "qa"; label: string; description: string; prompt: string; provider?: string; x: number; y: number };

type WorkflowTemplateStepSummary = { id: string; role: string; kind: "agent" | "system"; provider?: string; action?: string; when?: { step: string; equals: string }; dependsOn: string[] };
type WorkflowTemplateSummary = { id: string; name: string; description: string; source: "builtin" | "user" | "project" | "managed"; steps: WorkflowTemplateStepSummary[]; canvasNodes?: CanvasTemplateNode[] };

type WorkflowConfigSummary = {
  configPath: string;
  source: "project" | "cli-defaults";
  agentDefault: string;
  tmuxSession: string;
  targetBranch: string;
  baseBranch: string;
  maxRetries: number;
  hardTimeoutMs: number;
  completionTimeoutMs: number;
  contextThreshold: number;
  maxHandoffs: number;
  codex: { transport: string; auth: string; provider: string; profile?: string; endpoint?: string; authTokenEnv?: string; startupTimeoutMs: number };
  canvasNodes: CanvasTemplateNode[];
  templateName?: string;
};

type WorkflowRunSummary = {
  id: string;
  status: "running" | "completed" | "blocked" | "failed" | "aborted" | "timed_out" | "context_high";
  startedAt: string;
  goal: string;
  provider: string;
  transport?: string;
  auth?: string;
  modelProvider?: string;
  worktreePath: string;
  sessionId?: string;
  branch?: string;
  error?: string;
};

type LoopStatus = {
  state: "running" | "stopped";
  pid?: number;
  execution: { active: number; ids: string[] };
  totals: { completed: number; failed: number };
  startedAt?: number;
  lastUpdateAt?: number;
  lastError: Record<string, string>;
};

const AFK_CAPABILITY_DEFINITIONS: Omit<CliCapability, "available">[] = [
  { id: "run", label: "单次工作流", command: "afk run", description: "领取并执行一个 backlog 项目" },
  { id: "loop", label: "持续循环", command: "afk loop", description: "轮询并执行 manifest 绑定工作项的守护工作流" },
  { id: "qa", label: "质量验证", command: "afk qa", description: "运行 AFK 质量检查与验证流程" },
  { id: "isolate", label: "隔离环境", command: "afk isolate", description: "管理 worktree 的 Compose 隔离服务" },
  { id: "tmux", label: "终端会话", command: "afk tmux", description: "管理 AFK 工作流的 tmux 会话" },
  { id: "debug", label: "调试循环", command: "afk debug", description: "复现、诊断、修复与验证问题" },
  { id: "signal", label: "完成信号", command: "afk signal", description: "写入与读取工作流完成信号" },
];


function validSession(value: string) {
  return /^[A-Za-z0-9_.:-]{1,100}$/.test(value);
}



async function readWorkflowConfig(root: string): Promise<WorkflowConfigSummary> {
  const configPath = path.join(workspaceStateDirectory(), "config.yml");
  const raw = await fs.readFile(configPath, "utf8").catch(() => "");
  const values = parseConfig(raw);
  const settings = await readProjectWorkflowSettings(root);
  const templateName = selectWorkflowTemplate(undefined, settings.template, configString(values, "template", "") || undefined);
  return {
    configPath,
    source: raw ? "project" : "cli-defaults",
    agentDefault: configString(values, "agentDefault", process.env.AFK_AGENT_DEFAULT || "claude-code"),
    tmuxSession: configString(values, "tmuxSession", process.env.AFK_TMUX_SESSION || "afk"),
    targetBranch: configString(values, "targetBranch", process.env.AFK_TARGET_BRANCH || "main"),
    baseBranch: configString(values, "trackerTargetBranch", process.env.AFK_TRACKER_TARGET_BRANCH || process.env.AFK_TARGET_BRANCH || "main"),
    maxRetries: configNumber(values, "maxRetries", Number(process.env.AFK_MAX_RETRIES) || 2),
    hardTimeoutMs: configNumber(values, "workflowHardTimeout", Number(process.env.AFK_WORKFLOW_HARD_TIMEOUT) || 14_400_000),
    completionTimeoutMs: configNumber(values, "completionTimeout", Number(process.env.AFK_COMPLETION_TIMEOUT) || 7_200_000),
    contextThreshold: configNumber(values, "contextThreshold", Number(process.env.AFK_CONTEXT_THRESHOLD) || 100_000),
    maxHandoffs: configNumber(values, "maxHandoffs", Number(process.env.AFK_MAX_HANDOFFS?.trim() || DEFAULT_MAX_HANDOFFS)),
    codex: {
      transport: configString(values, "agents.codex.transport", process.env.AFK_CODEX_TRANSPORT || "auto"),
      auth: configString(values, "agents.codex.auth", process.env.AFK_CODEX_AUTH || "auto"),
      provider: configString(values, "agents.codex.provider", process.env.AFK_CODEX_PROVIDER || "auto"),
      profile: configString(values, "agents.codex.profile", process.env.AFK_CODEX_PROFILE || "" ) || undefined,
      endpoint: configString(values, "agents.codex.appServer.endpoint", process.env.AFK_CODEX_APP_SERVER || "") || undefined,
      authTokenEnv: configString(values, "agents.codex.appServer.authTokenEnv", process.env.AFK_CODEX_APP_SERVER_AUTH_ENV || "") || undefined,
      startupTimeoutMs: configNumber(values, "agents.codex.appServer.startupTimeoutMs", Number(process.env.AFK_CODEX_APP_SERVER_STARTUP_TIMEOUT) || 30_000),
    },
    templateName,
    canvasNodes: templateName ? await readCanvasNodes(new TemplateLoader({ projectRoot: root }), raw, settings.canvasTemplate === templateName ? settings.canvasNodes : undefined, templateName) : [],
  };
}



const BUILTIN_WORKFLOW_TEMPLATES: WorkflowTemplateSummary[] = [
  { id: "issue-implementation", name: "Issue 实现", description: "实现需求、验证 AC、发布变更并进入 QA。", source: "builtin", steps: [{ id: "implement", role: "implementer", kind: "agent", dependsOn: [] }, { id: "verify-ac", role: "verifier", kind: "agent", dependsOn: ["implement"] }, { id: "publish", role: "system", kind: "system", action: "publish-change", dependsOn: ["verify-ac"] }, { id: "queue-qa", role: "system", kind: "system", action: "queue-qa", dependsOn: ["publish"] }] },
  { id: "pre-merge-qa-verification", name: "合并前 QA", description: "在 QA 工作树中验证验收条件与集成测试。", source: "builtin", steps: [{ id: "verify-ac", role: "verifier", kind: "agent", dependsOn: [] }] },
  { id: "simple-loop", name: "简单循环", description: "单一 Agent 持续执行，直到任务完成。", source: "builtin", steps: [{ id: "run", role: "agent", kind: "agent", dependsOn: [] }] },
  { id: "sequential-review", name: "顺序审查", description: "实现、审查，并在失败时修复。", source: "builtin", steps: [{ id: "implement", role: "implementer", kind: "agent", dependsOn: [] }, { id: "review", role: "reviewer", kind: "agent", dependsOn: ["implement"] }, { id: "fix", role: "implementer", kind: "agent", when: { step: "review", equals: "failed" }, dependsOn: ["review"] }] },
  { id: "parallel-planner", name: "并行规划", description: "多个规划 Agent 并行分析同一事项。", source: "builtin", steps: [{ id: "plan-frontend", role: "planner", kind: "agent", dependsOn: [] }, { id: "plan-backend", role: "planner", kind: "agent", dependsOn: [] }, { id: "plan-infra", role: "planner", kind: "agent", dependsOn: [] }] },
  { id: "planner-with-review", name: "规划与审查", description: "并行规划后汇总审查，失败时安排修复。", source: "builtin", steps: [{ id: "plan-frontend", role: "planner", kind: "agent", dependsOn: [] }, { id: "plan-backend", role: "planner", kind: "agent", dependsOn: [] }, { id: "review", role: "reviewer", kind: "agent", dependsOn: ["plan-frontend", "plan-backend"] }, { id: "fix", role: "implementer", kind: "agent", dependsOn: ["review"] }] },
];

function templateStepSummary(value: unknown): WorkflowTemplateStepSummary | null {
  const step = asConfigObject(value);
  const id = typeof step.id === "string" ? step.id : "";
  if (!id) return null;
  const when = asConfigObject(step.when);
  return { id, role: typeof step.role === "string" ? step.role : "system", kind: step.kind === "system" ? "system" : "agent", provider: typeof step.provider === "string" ? step.provider : undefined, action: typeof step.action === "string" ? step.action : undefined, when: typeof when.step === "string" && typeof when.equals === "string" ? { step: when.step, equals: when.equals } : undefined, dependsOn: Array.isArray(step.dependsOn) ? step.dependsOn.filter((item): item is string => typeof item === "string") : [] };
}

async function readWorkflowTemplates(root: string): Promise<WorkflowTemplateSummary[]> {
  const loader = new TemplateLoader({ projectRoot: root });
  const merged = new Map(BUILTIN_WORKFLOW_TEMPLATES.map(item => [item.id, item]));
  for (const id of await loader.listFileTemplateNames()) {
    try {
      const { template, source } = await loader.loadWithSource(id);
      if (source !== "project" && source !== "user") continue;
      const managed = id === "afk-control-workflow";
      const steps = template.steps.map(templateStepSummary).filter((step): step is WorkflowTemplateStepSummary => step !== null);
      const summary: WorkflowTemplateSummary = {
        id, name: managed ? "自定义工作流" : id, description: template.description ?? "AFK 工作流模板",
        source: managed && source === "project" ? "managed" : source, steps,
      };
      if (managed) {
        const settings = await readProjectWorkflowSettings(root);
        const legacy = await fs.readFile(path.join(workspaceStateDirectory(), "config.yml"), "utf8").catch(() => "");
        summary.canvasNodes = await readCanvasNodes(loader, legacy, settings.canvasTemplate === id ? settings.canvasNodes : undefined, id);
      }
      merged.set(id, summary);
    } catch {
      // A broken override is not runnable. Do not advertise a shadowed builtin.
      merged.delete(id);
    }
  }
  return [...merged.values()];
}


type WorkflowConfigPatch = {
  agentDefault: string;
  tmuxSession: string;
  targetBranch: string;
  baseBranch: string;
  maxRetries: number;
  hardTimeoutMs: number;
  completionTimeoutMs: number;
  contextThreshold: number;
  maxHandoffs: number;
  codex: { transport: string; auth: string; provider: string; profile?: string; endpoint?: string; authTokenEnv?: string; startupTimeoutMs: number };
  canvasNodes: CanvasTemplateNode[];
  templateName?: string;
};

const EDITABLE_CODEX_TRANSPORTS = new Set(["auto", "exec", "app-server"]);
const EDITABLE_CODEX_AUTHS = new Set(["auto", "chatgpt", "api"]);

function asConfigObject(value: unknown): ConfigObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ConfigObject : {};
}

function textField(value: unknown, field: string, maxLength = 160): string {
  if (typeof value !== "string") throw new Error(field + " 必须是文本");
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength || /[\u0000-\u001f]/.test(normalized)) throw new Error(field + " 格式无效");
  return normalized;
}

function optionalTextField(value: unknown, field: string, maxLength = 320): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return textField(value, field, maxLength);
}

function positiveInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new Error(field + " 必须在 " + min + " 到 " + max + " 之间");
  return value;
}

function branchField(value: unknown, field: string): string {
  const branch = textField(value, field, 160);
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) || branch.includes("..") || branch.endsWith("/")) throw new Error(field + " 不是有效 Git 分支名");
  return branch;
}

function endpointField(value: unknown): string | undefined {
  const endpoint = optionalTextField(value, "Codex App Server 地址", 320);
  if (!endpoint) return undefined;
  if (endpoint === "stdio://") return endpoint;
  try {
    const parsed = new URL(endpoint);
    if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) throw new Error("unsupported protocol");
    return endpoint;
  } catch { throw new Error("Codex App Server 地址必须是 http(s)、ws(s) 或 stdio:// 地址"); }
}

function cleanWorkflowPatch(value: unknown, agentProviders: ReadonlySet<string>): WorkflowConfigPatch {
  const patch = asConfigObject(value);
  const codex = asConfigObject(patch.codex);
  const agentDefault = textField(patch.agentDefault, "默认 Agent", 40);
  if (!agentProviders.has(agentDefault)) throw new Error("默认 Agent 未注册到当前 AFK");
  const tmuxSession = textField(patch.tmuxSession, "tmux 会话", 100);
  if (!validSession(tmuxSession)) throw new Error("tmux 会话只能包含字母、数字、点、下划线、连字符或冒号");
  const transport = textField(codex.transport, "Codex 传输", 24);
  if (!EDITABLE_CODEX_TRANSPORTS.has(transport)) throw new Error("Codex 传输值无效");
  const auth = textField(codex.auth, "Codex 鉴权", 24);
  if (!EDITABLE_CODEX_AUTHS.has(auth)) throw new Error("Codex 鉴权值无效");
  const authTokenEnv = optionalTextField(codex.authTokenEnv, "Token 环境变量", 100);
  if (authTokenEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(authTokenEnv)) throw new Error("Token 环境变量名称无效");
  return {
    agentDefault,
    tmuxSession,
    targetBranch: branchField(patch.targetBranch, "目标分支"),
    baseBranch: branchField(patch.baseBranch, "基准分支"),
    maxRetries: positiveInteger(patch.maxRetries, "最大重试", 0, 20),
    hardTimeoutMs: positiveInteger(patch.hardTimeoutMs, "工作流超时", 1_000, 86_400_000),
    completionTimeoutMs: positiveInteger(patch.completionTimeoutMs, "完成等待", 1_000, 86_400_000),
    contextThreshold: positiveInteger(patch.contextThreshold, "单次执行 Token 阈值", 1_000, 10_000_000),
    maxHandoffs: positiveInteger(patch.maxHandoffs, "最大交接次数", 0, Number.MAX_SAFE_INTEGER),
    codex: {
      transport,
      auth,
      provider: textField(codex.provider, "Codex 模型提供方", 120),
      profile: optionalTextField(codex.profile, "Codex Profile", 120),
      endpoint: endpointField(codex.endpoint),
      authTokenEnv,
      startupTimeoutMs: positiveInteger(codex.startupTimeoutMs, "Codex 启动超时", 1_000, 300_000),
    },
    canvasNodes: cleanCanvasNodes(patch.canvasNodes, agentProviders),
    templateName: templateNameField(patch.templateName),
  };
}

function cleanCanvasNodes(value: unknown, agentProviders?: ReadonlySet<string>): CanvasTemplateNode[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 12) throw new Error("画布节点必须是最多 12 个模板节点的列表");
  const ids = new Set<string>();
  return value.map((item, index) => {
    const node = asConfigObject(item);
    const id = textField(node.id, "画布节点 ID", 80);
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(id) || ids.has(id)) throw new Error("画布节点 ID 无效或重复");
    ids.add(id);
    const template = textField(node.template, "画布节点类型", 20);
    if (template !== "agent" && template !== "qa") throw new Error("画布节点类型仅支持 agent 或 qa");
    const description = optionalTextField(node.description, "画布节点说明", 180) || (template === "qa" ? "验证验收条件与集成质量" : "实现当前工作项并提交执行摘要");
    const prompt = optionalTextField(node.prompt, "画布节点执行指令", 1_600) || (template === "qa" ? "Verify the implemented backlog change against its acceptance criteria. Report concise PASS or FAIL evidence before completion." : "Implement the assigned backlog item in the current AFK worktree. Follow the repository conventions, run relevant checks, and leave a concise completion summary.");
    const provider = node.provider === undefined ? undefined : textField(node.provider, "节点 Agent", 40);
    if (provider && agentProviders && !agentProviders.has(provider)) throw new Error("节点 Agent 未注册到当前 AFK");
    return { id, template, label: textField(node.label, "画布节点名称", 80), description, prompt, provider, x: positiveInteger(node.x, "画布节点横向位置", 0, 1400), y: positiveInteger(node.y, "画布节点纵向位置", 0, 440) } as CanvasTemplateNode;
  });
}

function templateNameField(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const name = textField(value, "工作流模板名称", 80);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error("工作流模板名称只能使用小写字母、数字和连字符");
  return name;
}

function canvasLayoutNodes(raw: string): CanvasTemplateNode[] {
  try {
    const document = asConfigObject(loadYaml(raw));
    const desktop = asConfigObject(document.desktop);
    const canvas = asConfigObject(desktop.canvas);
    return cleanCanvasNodes(canvas.nodes);
  } catch { return []; }
}

async function readCanvasNodes(loader: TemplateLoader, legacy: string, nodes: unknown, templateName: string): Promise<CanvasTemplateNode[]> {
  try {
    const { template, source } = await loader.loadWithSource(templateName);
    if (source !== "project" && source !== "user") return [];
    const layout = nodes === undefined && source === "user" ? canvasLayoutNodes(legacy) : cleanCanvasNodes(nodes);
    const actual = new Map(template.steps.map(step => [step.id, step]));
    return layout.flatMap(node => {
      const step = actual.get(node.id);
      if (!step || step.kind === "system" || (node.template === "qa") !== (step.role === "reviewer")) return [];
      return [{ ...node, prompt: typeof step.prompt === "string" ? step.prompt : node.prompt }];
    });
  } catch { return []; }
}

function managedTemplateDocument(templateName: string, nodes: CanvasTemplateNode[], provider: string): ConfigObject {
  const steps = nodes.map((node, index) => {
    const step: ConfigObject = {
      id: node.id,
      kind: "agent",
      role: node.template === "qa" ? "reviewer" : "implementer",
      prompt: node.prompt,
      provider: node.provider || provider,
    };
    if (index > 0) step.dependsOn = [nodes[index - 1].id];
    return step;
  });
  return { name: templateName, version: 1, description: "AFK Control managed workflow template", defaultProvider: provider, steps };
}

export async function saveProjectTemplate(projectRoot: string, definition: unknown): Promise<void> {
  const template = WorkflowTemplateSchema.parse(definition);
  compileTemplate(template);
  const root = await fs.realpath(projectRoot);
  const directory = projectTemplateDirectory(root);
  for (const folder of [path.dirname(directory), directory]) {
    await fs.mkdir(folder, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    if (!(await fs.lstat(folder)).isDirectory()) throw new Error(`模板目录必须是项目内的实际目录：${folder}`);
  }
  const yml = path.join(directory, `${template.name}.yml`);
  const yaml = path.join(directory, `${template.name}.yaml`);
  const templatePath = existsSync(yml) || !existsSync(yaml) ? yml : yaml;
  await writeYamlFileAtomic(templatePath, template);
}

function assignOptional(target: ConfigObject, key: string, value: string | undefined) {
  if (value === undefined) delete target[key];
  else target[key] = value;
}

export async function saveWorkflowConfig(workspace: string, value: unknown): Promise<WorkflowConfigSummary> {
  const workspaceRoot = resolveWorkspace(workspace);
  const root = await resolveTemplateProjectRoot(workspaceRoot);
  const patch = cleanWorkflowPatch(value, new Set(await listRegisteredAgentProviders(workspaceRoot)));
  if (patch.templateName === "afk-control-workflow" && !patch.canvasNodes.length) throw new Error("自定义工作流至少需要一个步骤");
  const configPath = path.join(workspaceStateDirectory(), "config.yml");
  const existingRaw = await fs.readFile(configPath, "utf8").catch(() => "");
  let existing: ConfigObject = {};
  if (existingRaw) {
    try { existing = asConfigObject(loadYaml(existingRaw)); }
    catch { throw new Error("现有 .afk/config.yml 无法解析，未写入任何更改"); }
  }
  const next: ConfigObject = { ...existing };
  next.agentDefault = patch.agentDefault;
  next.tmuxSession = patch.tmuxSession;
  next.targetBranch = patch.targetBranch;
  next.trackerTargetBranch = patch.baseBranch;
  next.maxRetries = patch.maxRetries;
  next.workflowHardTimeout = patch.hardTimeoutMs;
  next.completionTimeout = patch.completionTimeoutMs;
  next.contextThreshold = patch.contextThreshold;
  next.maxHandoffs = patch.maxHandoffs;
  delete next.goalBudget;
  const agents = { ...asConfigObject(next.agents) };
  const codex = { ...asConfigObject(agents.codex) };
  const appServer = { ...asConfigObject(codex.appServer) };
  codex.transport = patch.codex.transport;
  codex.auth = patch.codex.auth;
  codex.provider = patch.codex.provider;
  assignOptional(codex, "profile", patch.codex.profile);
  assignOptional(appServer, "endpoint", patch.codex.endpoint);
  assignOptional(appServer, "authTokenEnv", patch.codex.authTokenEnv);
  appServer.startupTimeoutMs = patch.codex.startupTimeoutMs;
  codex.appServer = appServer;
  agents.codex = codex;
  next.agents = agents;
  const settings = await readProjectWorkflowSettings(root);
  const templateName = patch.templateName ?? (patch.canvasNodes.length ? "afk-control-workflow" : null);
  if (templateName && patch.canvasNodes.length) {
    await saveProjectTemplate(root, managedTemplateDocument(templateName, patch.canvasNodes, patch.agentDefault));
  }
  await writeYamlFileAtomic(configPath, next);
  await writeJsonFileAtomic(projectWorkflowSettingsPath(root), {
    template: templateName,
    canvasTemplate: patch.canvasNodes.length ? templateName : settings.canvasTemplate,
    canvasNodes: patch.canvasNodes.length ? patch.canvasNodes : settings.canvasNodes,
  });
  return readWorkflowConfig(root);
}

function jsonRecord(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

function textValue(record: Record<string, unknown>, key: string) {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

async function readWorkflowRuns(root: string): Promise<WorkflowRunSummary[]> {
  const runRoot = path.join(workspaceDataDirectory(root), "runs");
  const directories = await fs.readdir(runRoot, { withFileTypes: true }).catch(() => [] as import("node:fs").Dirent[]);
  const runs: WorkflowRunSummary[] = [];
  for (const entry of directories.filter(item => item.isDirectory()).sort((left, right) => right.name.localeCompare(left.name)).slice(0, 40)) {
    const dir = path.join(runRoot, entry.name);
    const request = jsonRecord(await fs.readFile(path.join(dir, "request.json"), "utf8").catch(() => ""));
    const result = jsonRecord(await fs.readFile(path.join(dir, "result.json"), "utf8").catch(() => ""));
    if (!Object.keys(request).length && !Object.keys(result).length) continue;
    const rawStatus = textValue(result, "status");
    const status = rawStatus === "completed" || rawStatus === "blocked" || rawStatus === "failed" || rawStatus === "aborted" || rawStatus === "timed_out" || rawStatus === "context_high" ? rawStatus : "running";
    const error = result.error;
    runs.push({
      id: textValue(request, "runId") || textValue(result, "runId") || entry.name,
      status,
      startedAt: textValue(request, "startedAt") || "",
      goal: textValue(request, "goalText") || "AFK 工作流",
      provider: textValue(request, "provider") || textValue(result, "provider") || "—",
      transport: textValue(request, "agentTransport"),
      auth: textValue(request, "agentAuth"),
      modelProvider: textValue(request, "agentModelProvider"),
      worktreePath: textValue(request, "worktreePath") || root,
      sessionId: textValue(result, "sessionId"),
      branch: textValue(result, "branch"),
      error: error && typeof error === "object" ? textValue(error as Record<string, unknown>, "message") : undefined,
    });
  }
  return runs.sort((left, right) => Date.parse(right.startedAt || "0") - Date.parse(left.startedAt || "0"));
}

function processAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function parseLoopLastError(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

/**
 * The most relevant loop status snapshot.
 *
 * A machine may run one loop per work item, each filed under its own tag. The
 * card answers for the loop an operator would look at first: a live loop (the
 * default run when it is one of them), then any run, then the previous
 * single-loop layout. A snapshot is judged by its own `pid`, because a run
 * never deletes its status file on exit — picking by file presence alone
 * would show a stopped run while another loop is working.
 *
 * The CLI can relocate this directory for tests (`AFK_LOOP_RUNS_DIR`); the
 * card deliberately follows the shipped layout.
 */
async function readLoopStatusSnapshot(): Promise<string> {
  const runs = path.join(homedir(), ".afk", "loop-runs");
  const entries = await fs.readdir(runs, { withFileTypes: true }).catch(() => []);
  const tags = ["default", ...entries.filter(entry => entry.isDirectory() && entry.name !== "default").map(entry => entry.name).sort()];
  const candidates = [
    ...tags.map(tag => ({ tag, file: path.join(runs, tag, "status.json") })),
    { tag: "legacy", file: path.join(homedir(), ".afk", "loop-status.json") },
  ];
  const snapshots = (await Promise.all(candidates.map(async candidate => {
    const [raw, stat] = await Promise.all([fs.readFile(candidate.file, "utf8").catch(() => ""), fs.stat(candidate.file).catch(() => undefined)]);
    return raw ? { tag: candidate.tag, raw, modifiedAt: stat?.mtimeMs ?? 0 } : undefined;
  }))).filter((snapshot): snapshot is LoopStatusCandidate => snapshot !== undefined);
  return selectLoopStatusCandidate(snapshots, processAlive)?.raw ?? "";
}

async function readLoopStatus(): Promise<LoopStatus> {
  const raw = await readLoopStatusSnapshot();
  const record = jsonRecord(raw);
  const pid = typeof record.pid === "number" ? record.pid : undefined;
  const execution = record.execution && typeof record.execution === "object" ? record.execution as Record<string, unknown> : {};
  const totals = record.totals && typeof record.totals === "object" ? record.totals as Record<string, unknown> : {};
  return {
    state: pid && processAlive(pid) ? "running" : "stopped",
    pid,
    execution: { active: typeof execution.active === "number" ? execution.active : 0, ids: Array.isArray(execution.ids) ? execution.ids.map(String) : [] },
    totals: { completed: typeof totals.completed === "number" ? totals.completed : 0, failed: typeof totals.failed === "number" ? totals.failed : 0 },
    startedAt: typeof record.startedAt === "number" ? record.startedAt : undefined,
    lastUpdateAt: typeof record.lastUpdateAt === "number" ? record.lastUpdateAt : undefined,
    lastError: parseLoopLastError(record.lastError),
  };
}

export async function snapshot(workspace?: string) {
  const root = resolveWorkspace(workspace);
  const templateRoot = await resolveTemplateProjectRoot(root);
  const resourceWorkspaces = await projectRunScopeService.workspaces(root);
  const [events, workItemRuns, containers, sessions, agentRuntimes, workflow, workflowRuns, loop, workflowTemplates, registeredAgentProviders] = await Promise.all([
    readEvents(root),
    projectRunScopeService.runs(root, resourceWorkspaces),
    listAfkContainers(resourceWorkspaces),
    listAfkTmux(resourceWorkspaces),
    detectAgentRuntimes(),
    readWorkflowConfig(templateRoot),
    readWorkflowRuns(root),
    readLoopStatus(),
    readWorkflowTemplates(templateRoot),
    listRegisteredAgentProviders(root),
  ]);
  const afkAvailable = true;
  return {
    workspace: { root, afkDirectoryPresent: existsSync(workspaceStateDirectory()), eventCount: events.length + workItemRuns.length },
    afk: { available: afkAvailable, executable: "@afk/runtime", summary: "AFK Runtime 0.1.0" },
    capabilities: AFK_CAPABILITY_DEFINITIONS.map(item => ({ ...item, available: afkAvailable })),
    workflow,
    workflowTemplates,
    workflowRuns,
    loop,
    agentRuntimes,
    registeredAgentProviders,
    events,
    workItemRuns,
    containers,
    sessions,
  };
}
