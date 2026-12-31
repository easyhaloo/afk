import { app, BrowserWindow, clipboard, dialog, ipcMain, safeStorage, shell } from "electron";
import { IPC_CHANNELS, type SshCredentialSetInput, type SshListOptions } from "../../shared/ipc-contract.js";
import type { SshFingerprint } from "../../shared/ssh-contract.js";
import { parseBacklogCreateInput, parseBacklogId, parseBacklogListOptions, parseWorkItemInventoryOptions, parseWorkItemRunStartInput, type BacklogPlatform } from "../../shared/backlog-contract.js";
import { parseExecutionQueryOptions, type ExecutionRunDetail } from "../../shared/execution-contract.js";
import { exec } from "../adapters/process-executor.js";
import { createKnownHostsAdapter } from "../adapters/known-hosts-adapter.js";
import { createSshCommandAdapter } from "../adapters/ssh-command-adapter.js";
import { createSshConfigAdapter } from "../adapters/ssh-config-adapter.js";
import { createLegacyLocalConfigReady, createSqliteJumpserverStore, createSqliteSshManagedHostStore } from "../adapters/sqlite-local-config.js";
import { createSshPtyAdapter } from "../adapters/ssh-pty-adapter.js";
import { createExternalTerminalAdapter } from "../adapters/external-terminal-adapter.js";
import { isAfkTmuxSession, listAfkTmux, listRunResources } from "../adapters/resource-adapter.js";
import { createTmuxAttachPtyAdapter } from "../adapters/tmux-pty-adapter.js";
import { createExecutionAttachService } from "../services/execution-attach-service.js";
import { createExecutionRuntimeAdapter } from "../adapters/execution-runtime-adapter.js";
import { normalizeTmuxSessionName } from "../../shared/tmux-session.js";
import { assertTrustedSender } from "../security/sender-guard.js";
import { validateJumpserverBastionId, validateJumpserverBastionInput, validateJumpserverSyncOptions, validateSshExternalTerminalId, validateSshHostId, validateSshHostInput, validateSshResize, validateSshSessionId } from "../security/ssh-validation.js";
import { readAppearance, saveAppearance } from "../services/appearance-service.js";
import { createRuntimeBacklogService } from '../services/runtime-backlog-service.js';
import { createExecutionWorker } from '../adapters/execution-worker-adapter.js';
import { createLearningWorker } from "../adapters/learning-worker-adapter.js";
import { createBacklogControlService } from "../services/backlog-control-service.js";
import { createBacklogRuntimeService } from "../services/backlog-runtime-service.js";
import { createClipboardService } from "../services/clipboard-service.js";
import { createSshCredentialService } from "../services/ssh-credential-service.js";
import { createJumpserverService } from "../services/jumpserver-service.js";
import { createJumpserverCli } from "../adapters/jumpserver-cli.js";
import { createJmsConnectionService } from "../services/jms-connection-service.js";
import { createJumpserverCredentialService } from "../services/jumpserver-credential-service.js";
import { WorkflowTemplateSchema } from "@afk/runtime/domain/templates/types";
import { resolveTemplateProjectRoot } from "@afk/runtime/execution";
import { createTemplate, deleteTemplate, duplicateTemplate, saveWorkflowConfig, snapshot, updateTemplate } from "../services/desktop-service.js";
import { createSshService } from "../services/ssh-service.js";
import { createExternalUrlService } from "../services/external-url-service.js";
import { createProviderWorkItemApplicationFacade, createWorkItemApplicationAdapter } from "../work-items/application-adapter.js";
import { createWorkItemInventoryService } from "../work-items/inventory-service.js";
import { createSqliteWorkItemInventoryStore } from "../work-items/sqlite-inventory-store.js";
import { createWorkItemInventorySyncService } from "../work-items/inventory-sync-service.js";
import { createWorkItemExecutionService } from "../work-items/execution-service.js";
import { createWorkItemExecutionQueryService } from "../work-items/execution-query-service.js";
import { createRunEventQueryAdapter } from "../adapters/run-event-query-adapter.js";
import { createWorkItemExecutionManifestStore } from "../work-items/execution-manifest-store.js";
import { createWorkItemRunStore } from "../work-items/run-store.js";
import { createWorkItemRunHistoryService } from "../work-items/run-history-service.js";
import { createExecutionWorkspaceService } from "../services/execution-workspace-service.js";
import { WorkflowGraphService } from "../services/graph-service.js";
import { saveWorkspacePreference } from "../services/workspace-preference-service.js";
import { resolveWorkspace } from "../services/workspace-service.js";
import { detectAgentRuntimes } from "../services/runtime-service.js";
import { projectRunScopeService } from "../services/project-run-scope-service.js";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWorkflowGraphGenerateRequest, validateWorkflowGraphTemplateId, validateWorkflowGraphWorkspace } from "../security/graph-validation.js";
import { SqliteLocalConfigStore } from "@afk/runtime/storage";
import { createPluginService } from "../services/plugin-service.js";
import { createGoogleAuthService } from "../services/google-auth-service.js";
import { createExperienceService } from "../services/experience-service.js";
import { createLearningService } from "../services/learning-service.js";
import { parseLearningQuery, parseLearningValidate, parseLearningCorrectionInput, parseKnowledgePrepare, parseKnowledgePublish, parseLearningWorkerTarget } from "../../shared/learning-contract.js";
import { parseExperienceOutcomeQuery, parseExperienceQuery, parseExperienceSelection, parseExperienceVerify, parseNoInput } from "../../shared/experience-contract.js";
import { parsePluginEnabled, parsePluginId, parsePluginInstall } from "../../shared/plugin-contract.js";

type HandlerSchema = (value: unknown) => unknown;

type HandlerArgs<Schemas extends readonly HandlerSchema[]> = {
  [K in keyof Schemas]: Schemas[K] extends (value: unknown) => infer Result ? Result : never;
};

function registerHandler<Schema extends (value: unknown) => unknown>(
  channel: string,
  schema: Schema,
  fn: (input: ReturnType<Schema>) => unknown,
) {
  ipcMain.handle(channel, async (event, input: unknown) => {
    assertTrustedSender(event);
    try {
      return await fn(schema(input) as ReturnType<Schema>);
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
  });
}

function registerHandlerMulti<Schemas extends [HandlerSchema, ...HandlerSchema[]]>(
  channel: string,
  argSchemas: readonly [...Schemas],
  fn: (args: HandlerArgs<Schemas>) => unknown,
) {
  ipcMain.handle(channel, async (event, ...args: unknown[]) => {
    assertTrustedSender(event);
    try {
      const validated = args.map((arg, i) => argSchemas[i](arg) as unknown) as HandlerArgs<Schemas>;
      return await fn(validated);
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
  });
}

function templateRequest<Key extends string>(value: unknown, ...keys: Key[]) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("无效的模板请求");
  const input = value as Record<Key | "workspace", unknown>;
  const expected = ["workspace", ...keys];
  if (Object.keys(input).length !== expected.length || expected.some(key => !Object.hasOwn(input, key))) {
    throw new Error("无效的模板请求参数");
  }
  if (typeof input.workspace !== "string" || input.workspace.includes("\0") || !path.isAbsolute(input.workspace)) {
    throw new Error("模板请求必须指定项目工作区的绝对路径");
  }
  return { input, workspace: input.workspace };
}

function templateId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9-]+$/.test(value)) throw new Error("无效的模板 ID");
  return value;
}

function validSession(value: string) {
  return /^[A-Za-z0-9_.:#/-]{1,100}$/.test(value);
}

function backlogWorkspace(value: unknown, operation: string): string {
  if (typeof value !== "string" || value.includes("\0")) throw new Error(`${operation}: workspace 必须是字符串`);
  const trimmed = value.trim();
  if (trimmed && !path.isAbsolute(trimmed)) throw new Error(`${operation}: workspace 必须是绝对路径`);
  return resolveWorkspace(trimmed);
}

function broadcast(channel: string, ...args: unknown[]) {
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send(channel, ...args);
}

export function createMainContainer() {
  const home = homedir();
  const localConfigStore = new SqliteLocalConfigStore();
  const localConfigReady = createLegacyLocalConfigReady(localConfigStore, {
    hostFile: path.join(app.getPath("userData"), "ssh-hosts.yml"),
    bastionFile: path.join(home, ".config", "afk", "jumpserver-bastions.yml"),
  });
  const sshManagedHostStore = createSqliteSshManagedHostStore(localConfigStore, localConfigReady);
  const clipboardService = createClipboardService({ writeText: (text) => clipboard.writeText(text) });
  const externalUrlService = createExternalUrlService({ openExternal: (url) => shell.openExternal(url) });
  const sshCredentialService = createSshCredentialService({ home, safeStorage });
  const jumpserverCli = createJumpserverCli();
  const defaultJumpserverService = createJumpserverService({
    home,
    bastionStore: createSqliteJumpserverStore(localConfigStore, localConfigReady),
    credentialService: createJumpserverCredentialService({ home, safeStorage }),
    cli: jumpserverCli,
    managedHostStore: sshManagedHostStore,
    listManagedHosts: async () => ({ hosts: await sshManagedHostStore.list() }),
  });
  const sshConfigAdapter = createSshConfigAdapter({ home, exec, managedStore: sshManagedHostStore });
  const jmsConnectionService = createJmsConnectionService({
    cli: jumpserverCli,
    listBastions: () => defaultJumpserverService.listBastions(),
    listHosts: () => sshConfigAdapter.listHosts(),
  });
  const externalTerminal = createExternalTerminalAdapter();
  const commands = createSshCommandAdapter({ exec });
  const knownHosts = createKnownHostsAdapter({
    home,
    scan: async (target) => {
      const result = await exec("ssh-keyscan", ["-T", "8", "-p", String(target.port), target.hostname]);
      if (!result.ok) throw new Error("SSH 主机指纹扫描失败");
      return result.stdout;
    },
    fingerprint: commands.scanFingerprint,
  });
  const sshService = createSshService({
    home,
    config: sshConfigAdapter,
    commands,
    knownHosts,
    credentialService: sshCredentialService,
    externalTerminal,
    jms: jmsConnectionService,
    pty: createSshPtyAdapter({ onData: (sessionId, data) => broadcast(IPC_CHANNELS.sshData, sessionId, data), onExit: (sessionId, code) => broadcast(IPC_CHANNELS.sshExit, sessionId, code) }),
  });
  const backlogService = createRuntimeBacklogService(resolveWorkspace);
  const workItemApplication = createWorkItemApplicationAdapter(createProviderWorkItemApplicationFacade());
  const workItemInventoryStore = createSqliteWorkItemInventoryStore({
    getAccountIdentities: workItemApplication.getAccountIdentities,
    legacyFile: path.join(app.getPath("userData"), "work-item-inventory.json"),
  });
  const workItemInventoryService = createWorkItemInventoryService({
    application: workItemApplication,
    store: workItemInventoryStore,
  });
  const tmuxAttachPty = createTmuxAttachPtyAdapter({
    onData: (attachId, data) => broadcast(IPC_CHANNELS.workItemsAttachData, attachId, data),
    onExit: (attachId, code) => broadcast(IPC_CHANNELS.workItemsAttachExit, attachId, code),
  });
  const executionAttachService = createExecutionAttachService({
    readRunResources: listRunResources,
    verifyTargetExists: async (target) => (await exec("tmux", ["has-session", "-t", target])).ok,
  });
  const workItemInventorySyncService = createWorkItemInventorySyncService({
    sync: () => workItemInventoryService.sync(),
  });
  const executionWorkspaceService = createExecutionWorkspaceService();
  const workItemRunStore = createWorkItemRunStore({ resolveWorkspace });
  const workItemExecutionQueryService = createWorkItemExecutionQueryService(createRunEventQueryAdapter(), createExecutionRuntimeAdapter({
    readReceipt: async (runId, workItemId) => {
      const metadata = await executionWorkspaceService.read(workItemId);
      if (!metadata || metadata.taskId !== workItemId) return undefined;
      return (await workItemRunStore.load(metadata.root)).find(run => run.id === runId && run.workspacePath === metadata.root);
    },
  }));
  const workItemRunHistoryService = createWorkItemRunHistoryService({ workspace: executionWorkspaceService, runStore: workItemRunStore });
  const pluginService = createPluginService({
    chooseDirectory: async () => {
      const selected = await dialog.showOpenDialog({ title: "选择可信本地插件目录", properties: ["openDirectory"] });
      return selected.canceled ? undefined : selected.filePaths[0];
    },
    chooseJsonFile: async () => {
      const selected = await dialog.showOpenDialog({ title: "选择插件配置 JSON", properties: ["openFile"], filters: [{ name: "JSON", extensions: ["json"] }] });
      return selected.canceled ? undefined : selected.filePaths[0];
    },
    confirm: async (operation, label) => {
      const messages = {
        install: "插件是受信任的本地代码，安装后将启用，并可在后续运行中执行。仅安装可信来源。",
        configure: "将使用所选 JSON 替换该插件的配置。配置值仅在主进程处理。",
      };
      const result = await dialog.showMessageBox({ type: "warning", message: `${({ install: "安装插件", configure: "导入插件配置" })[operation]}：${label}`, detail: `${messages[operation]}\n变更仅对后续运行生效，不热更新正在运行的 Worker。`, buttons: ["取消", "确认"], defaultId: 0, cancelId: 0, noLink: true });
      return result.response === 1;
    },
  });
  const googleAuthService = createGoogleAuthService({
    chooseClientFile: async () => {
      const selected = await dialog.showOpenDialog({ title: "选择 Google Desktop OAuth 客户端 JSON", properties: ["openFile"], filters: [{ name: "JSON", extensions: ["json"] }] });
      return selected.canceled ? undefined : selected.filePaths[0];
    },
    openExternal: url => shell.openExternal(url),
  });
  const experienceService = createExperienceService({ projects: async () => (await workItemInventoryService.list()).projects.map(project => `${project.platform}:${project.projectKey}`) });
  const learningService = createLearningService({
    projects: async () => (await workItemInventoryService.list()).projects.map(project => `${project.platform}:${project.projectKey}`),
    withRuntime: operation => pluginService.withRuntime(operation),
    launchWorker: createLearningWorker(fileURLToPath(new URL('../learning-worker.js', import.meta.url)), launch => pluginService.launchWorker(launch)),
  });
  const workItemExecutionService = createWorkItemExecutionService({
    launchExecution: (input, workspace) => pluginService.launchWorker(() => createExecutionWorker(fileURLToPath(new URL('../execution-worker.js', import.meta.url)))(input, workspace)),
    getWorkItem: async (workItemId) => {
      const item = (await workItemInventoryService.list()).items.find(candidate => candidate.id === workItemId);
      if (!item) throw new Error(`工作项 ${workItemId} 不存在或当前账号无权访问`);
      return item;
    },
    resolveAgent: async (id) => {
      const runtime = (await detectAgentRuntimes()).find(candidate => candidate.id === id && candidate.available);
      return runtime ? { id: runtime.id, label: runtime.label, command: runtime.command, executable: runtime.executable } : undefined;
    },
    openTerminalCommand: (command, terminal) => externalTerminal.openCommand(command, terminal),
    workspace: executionWorkspaceService,
    manifestStore: createWorkItemExecutionManifestStore(),
    runStore: workItemRunStore,
  });
  const backlogRuntimeService = createBacklogRuntimeService({
    resolveWorkspace,
    getBacklog: (workspace, id) => backlogService.show(workspace, id),
    latestRun: async workItemId => {
      const metadata = await executionWorkspaceService.read(workItemId);
      if (!metadata || metadata.taskId !== workItemId) return undefined;
      return (await workItemRunStore.load(metadata.root)).filter(run => run.workspacePath === metadata.root)
        .sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0];
    },
  });
  const workflowGraphService = new WorkflowGraphService();
  const backlogControlService = createBacklogControlService({
    summary: backlogRuntimeService.summary,
    interrupt: backlogService.interrupt,
    confirmMerge: backlogService.confirmMerge,
    recordStopped: async (workspace, id, runId) => {
      const backlog = await backlogService.show(workspace, id);
      if (!backlog.workItemId) throw new Error('工作项缺少规范化 workItemId');
      const metadata = await executionWorkspaceService.read(backlog.workItemId);
      if (!metadata) return;
      await workItemRunStore.update(metadata.root, runs => runs.map(run => run.id === runId && run.workspacePath === metadata.root
        && (run.status === 'running' || run.status === 'starting')
        ? { ...run, status: 'failed', completedAt: new Date().toISOString(), error: '用户从桌面停止执行' } : run));
      await executionWorkspaceService.updateRun(backlog.workItemId, undefined, runId);
    },
  });

  return {
    localConfigStore,
    clipboardService,
    externalUrlService,
    defaultJumpserverService,
    sshService,
    backlogService,
    workItemInventoryStore,
    workItemInventoryService,
    tmuxAttachPty,
    executionAttachService,
    workItemInventorySyncService,
    executionWorkspaceService,
    workItemRunStore,
    workItemExecutionQueryService,
    workItemRunHistoryService,
    pluginService,
    googleAuthService,
    experienceService,
    learningService,
    workItemExecutionService,
    backlogRuntimeService,
    workflowGraphService,
    backlogControlService,
  };
}

export type MainContainer = ReturnType<typeof createMainContainer>;

function fingerprintInput(value: unknown): SshFingerprint {
  if (!value || typeof value !== "object") throw new Error("SSH 指纹参数无效");
  const input = value as Record<string, unknown>;
  if (typeof input.algorithm !== "string" || typeof input.value !== "string" || typeof input.hostname !== "string" || typeof input.port !== "number") throw new Error("SSH 指纹参数无效");
  return { algorithm: input.algorithm, value: input.value, hostname: input.hostname, port: input.port, bits: typeof input.bits === "number" ? input.bits : undefined };
}

function sshListOptions(value: unknown): SshListOptions | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("SSH 列表参数无效");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== "forceRefresh") || ("forceRefresh" in input && typeof input.forceRefresh !== "boolean")) throw new Error("SSH 列表参数无效");
  return "forceRefresh" in input ? { forceRefresh: input.forceRefresh as boolean } : {};
}

function sshCredentialSetInput(value: unknown): SshCredentialSetInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("SSH 凭据参数无效");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== "hostId" && key !== "password") || !Object.prototype.hasOwnProperty.call(input, "hostId") || !Object.prototype.hasOwnProperty.call(input, "password")) throw new Error("SSH 凭据参数无效");
  const hostId = validateSshHostId(input.hostId);
  if (typeof input.password !== "string" || !input.password || input.password.includes("\0") || input.password.includes("\r") || input.password.includes("\n") || Buffer.byteLength(input.password, "utf8") > 4096) throw new Error("SSH 部署密码无效");
  return { hostId, password: input.password };
}

export function registerIpcHandlers(
  deps: { jumpserverService?: unknown; container?: MainContainer } = {},
) {
  const {
    localConfigStore,
    clipboardService,
    externalUrlService,
    defaultJumpserverService,
    sshService,
    backlogService,
    workItemInventoryStore,
    workItemInventoryService,
    tmuxAttachPty,
    executionAttachService,
    workItemInventorySyncService,
    executionWorkspaceService,
    workItemRunStore,
    workItemExecutionQueryService,
    workItemRunHistoryService,
    pluginService,
    googleAuthService,
    experienceService,
    learningService,
    workItemExecutionService,
    backlogRuntimeService,
    workflowGraphService,
    backlogControlService,
  } = deps.container ?? createMainContainer();
  const jumpserverService = deps.jumpserverService ?? defaultJumpserverService;
  workItemInventorySyncService.start();
  let quitPending = false;
  if (typeof app.on === "function") app.on("before-quit", event => {
    const stopping = learningService.stopWorker();
    if (stopping) {
      event.preventDefault();
      if (!quitPending) {
        quitPending = true;
        void stopping.then(() => app.quit());
      }
      return;
    }
    void googleAuthService.cancel();
    workItemInventorySyncService.stop();
    workItemInventoryStore.close();
    localConfigStore.close();
  });
  registerHandler(IPC_CHANNELS.copyText, (v: unknown) => v, (text) => clipboardService.copyText(text as string));
  registerHandler(IPC_CHANNELS.openExternal, (url: unknown) => {
    if (typeof url !== "string" || !url.trim()) throw new Error("外部地址无效");
    return url;
  }, (url) => externalUrlService.open(url));
  registerHandlerMulti(IPC_CHANNELS.workItemsList, [
    (v) => parseWorkItemInventoryOptions(v),
    (v) => { if (v !== undefined && typeof v !== "boolean") throw new Error("刷新参数无效"); return v as boolean | undefined; },
  ], ([options, forceRefresh]) => workItemInventoryService.list(options, forceRefresh === true).then(inventory => workItemRunHistoryService.merge(inventory)));
  registerHandler(IPC_CHANNELS.workItemsChildren, (value: unknown) => {
    if (typeof value !== "string" || !value.trim()) throw new Error("工作项 ID 无效");
    return value;
  }, (workItemId) => workItemInventoryService.children(workItemId));
  registerHandlerMulti(IPC_CHANNELS.workItemsStart, [
    parseWorkItemRunStartInput,
    value => value === undefined ? undefined : backlogWorkspace(value, "workItems.start"),
  ], async ([input, workspace]) => {
    const projectRoot = await resolveTemplateProjectRoot(workspace ?? resolveWorkspace());
    const result = await workItemExecutionService.start(input, projectRoot);
    backlogService.invalidateListCache();
    return result;
  });
  registerHandler(IPC_CHANNELS.workItemsExecutions, parseExecutionQueryOptions, async (options) => {
    const page = await workItemExecutionQueryService.list(options);
    return { executions: page.executions, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
  });
  registerHandlerMulti(IPC_CHANNELS.workItemsExecutionRunDetail, [
    (value) => { if (typeof value !== "string" || !value.trim()) throw new Error("运行 ID 无效"); return value; },
    (value) => { if (typeof value !== "string" || !value.trim()) throw new Error("工作项 ID 无效"); return value; },
  ], async ([runId, workItemId]) => {
    const detail: ExecutionRunDetail = await workItemExecutionQueryService.detail(runId, workItemId);
    return detail;
  });
  registerHandler(IPC_CHANNELS.workItemsResolveAttachTarget, (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("接管参数无效");
    const input = value as Record<string, unknown>;
    if (typeof input.runId !== "string" || !input.runId.trim()) throw new Error("运行 ID 无效");
    if (input.workItemId !== undefined && typeof input.workItemId !== "string") throw new Error("工作项 ID 无效");
    if (input.resourceId !== undefined && (typeof input.resourceId !== "string" || !input.resourceId.trim())) throw new Error("执行环境 ID 无效");
    return { runId: input.runId, resourceId: input.resourceId as string | undefined };
  }, (request) => executionAttachService.resolve(request.runId, request.resourceId));
  registerHandler(IPC_CHANNELS.workItemsAttach, (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("接管参数无效");
    const input = value as Record<string, unknown>;
    if (typeof input.runId !== "string" || !input.runId.trim()) throw new Error("运行 ID 无效");
    if (input.resourceId !== undefined && (typeof input.resourceId !== "string" || !input.resourceId.trim())) throw new Error("执行环境 ID 无效");
    const cols = input.cols === undefined ? 120 : input.cols;
    const rows = input.rows === undefined ? 32 : input.rows;
    if (typeof cols !== "number" || typeof rows !== "number" || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols > 500 || rows > 200) throw new Error("终端尺寸无效");
    return { runId: input.runId, resourceId: input.resourceId as string | undefined, cols, rows };
  }, async (input) => {
    const resolved = await executionAttachService.resolve(input.runId, input.resourceId);
    if (!resolved.available || !resolved.attachTarget) throw new Error("unavailable" in resolved ? resolved.unavailable.reason : "执行环境不可接管");
    const attachId = tmuxAttachPty.attach(resolved.attachTarget, input.cols, input.rows);
    return { attachId, attachTarget: resolved.attachTarget, resourceId: resolved.environment.resourceId };
  });
  registerHandlerMulti(IPC_CHANNELS.workItemsAttachInput, [
    (value) => { if (typeof value !== "string" || !value.trim()) throw new Error("接管会话 ID 无效"); return value; },
    (value) => { if (typeof value !== "string" || value.includes("\0") || value.length > 8_000) throw new Error("终端输入无效"); return value; },
  ], ([attachId, data]) => tmuxAttachPty.input(attachId, data));
  registerHandlerMulti(IPC_CHANNELS.workItemsAttachResize, [
    (value) => { if (typeof value !== "string" || !value.trim()) throw new Error("接管会话 ID 无效"); return value; },
    (value) => { if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 500) throw new Error("终端列数无效"); return value; },
    (value) => { if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 200) throw new Error("终端行数无效"); return value; },
  ], ([attachId, cols, rows]) => tmuxAttachPty.resize(attachId, cols, rows));
  registerHandler(IPC_CHANNELS.workItemsDetach, (value) => {
    if (typeof value !== "string" || !value.trim()) throw new Error("接管会话 ID 无效");
    return value;
  }, (attachId) => tmuxAttachPty.detach(attachId));
  ipcMain.handle(IPC_CHANNELS.chooseWorkspace, async (event) => {
    assertTrustedSender(event);
    const selected = await dialog.showOpenDialog({ title: "选择 AFK 工作区", properties: ["openDirectory"] });
    if (selected.canceled || !selected.filePaths[0]) return null;
    const workspace = await saveWorkspacePreference(app.getPath("userData"), selected.filePaths[0]);
    process.env.AFK_WORKSPACE = workspace;
    return workspace;
  });
  registerHandler(IPC_CHANNELS.snapshot, (v: unknown) => backlogWorkspace(v, "snapshot"), (workspace) => snapshot(workspace));
  registerHandler(IPC_CHANNELS.appearance, (v: unknown) => v, () => readAppearance());
  registerHandler(IPC_CHANNELS.pluginsList, (value: unknown) => value, () => pluginService.list());
  registerHandler(IPC_CHANNELS.pluginsInstall, parsePluginInstall, input => pluginService.install(input));
  registerHandlerMulti(IPC_CHANNELS.pluginsSetEnabled, [parsePluginId, parsePluginEnabled], ([id, enabled]) => pluginService.setEnabled(parsePluginId(id), parsePluginEnabled(enabled)));
  registerHandler(IPC_CHANNELS.pluginsRemove, parsePluginId, id => pluginService.remove(id));
  registerHandler(IPC_CHANNELS.pluginsConfigure, parsePluginId, id => pluginService.configure(id));
  registerHandler(IPC_CHANNELS.googleStatus, parseNoInput, () => googleAuthService.status());
  registerHandler(IPC_CHANNELS.googleCancel, parseNoInput, () => googleAuthService.cancel());
  registerHandler(IPC_CHANNELS.googleLogout, parseNoInput, () => googleAuthService.logout());
  ipcMain.handle(IPC_CHANNELS.googleLogin, async (event, input: unknown) => {
    assertTrustedSender(event);
    parseNoInput(input);
    const cancel = () => { void googleAuthService.cancel(); };
    event.sender?.once("destroyed", cancel);
    event.sender?.once("render-process-gone", cancel);
    event.sender?.once("did-start-navigation", cancel);
    try { return await googleAuthService.login(); }
    finally {
      event.sender?.removeListener("destroyed", cancel);
      event.sender?.removeListener("render-process-gone", cancel);
      event.sender?.removeListener("did-start-navigation", cancel);
    }
  });
  registerHandler(IPC_CHANNELS.experiencesProjects, parseNoInput, () => experienceService.projects());
  registerHandler(IPC_CHANNELS.experiencesList, parseExperienceQuery, input => experienceService.list(input));
  registerHandler(IPC_CHANNELS.experiencesOutcomes, parseExperienceOutcomeQuery, input => experienceService.outcomes(input));
  registerHandler(IPC_CHANNELS.experiencesVerify, parseExperienceVerify, input => experienceService.verify(input));
  registerHandler(IPC_CHANNELS.experiencesRevoke, parseExperienceSelection, input => experienceService.revoke(input));
  registerHandler(IPC_CHANNELS.learningProjects, parseNoInput, () => learningService.projects());
  registerHandler(IPC_CHANNELS.learningJobs, parseLearningQuery, input => learningService.jobs(input));
  registerHandler(IPC_CHANNELS.learningWorkerOnce, parseLearningWorkerTarget, input => learningService.worker.once(input));
  registerHandler(IPC_CHANNELS.learningWorkerCancel, parseLearningWorkerTarget, input => learningService.worker.cancel(input));
  registerHandler(IPC_CHANNELS.learningCandidates, parseLearningQuery, input => learningService.candidates(input));
  registerHandler(IPC_CHANNELS.learningCorrect, parseLearningCorrectionInput, input => learningService.correct(input));
  registerHandler(IPC_CHANNELS.learningValidate, parseLearningValidate, input => learningService.validate(input));
  registerHandler(IPC_CHANNELS.learningKnowledgePrepare, parseKnowledgePrepare, input => learningService.knowledge.prepare(input));
  registerHandler(IPC_CHANNELS.learningKnowledgePublish, parseKnowledgePublish, input => learningService.knowledge.publish(input));
  registerHandler(IPC_CHANNELS.learningKnowledgeReconcile, parseLearningQuery, input => learningService.knowledge.reconcile(input));
  registerHandler(IPC_CHANNELS.appearanceSave, (v: unknown) => v, (appearance) => saveAppearance(appearance));
  const listTemplateSystemActions = () => pluginService.withRuntime(async runtime => runtime.listSystemActions());
  registerHandler(IPC_CHANNELS.createTemplate, value => {
    const { workspace, input } = templateRequest(value, "definition");
    return { workspace, definition: WorkflowTemplateSchema.parse(input.definition) };
  }, request => createTemplate(request, listTemplateSystemActions));
  registerHandler(IPC_CHANNELS.updateTemplate, value => {
    const { workspace, input } = templateRequest(value, "templateId", "definition");
    return { workspace, templateId: templateId(input.templateId), definition: WorkflowTemplateSchema.parse(input.definition) };
  }, request => updateTemplate(request, listTemplateSystemActions));
  registerHandler(IPC_CHANNELS.deleteTemplate, value => {
    const { workspace, input } = templateRequest(value, "templateId");
    return { workspace, templateId: templateId(input.templateId) };
  }, request => deleteTemplate(request));
  registerHandler(IPC_CHANNELS.duplicateTemplate, value => {
    const { workspace, input } = templateRequest(value, "templateId", "newTemplateId");
    return { workspace, templateId: templateId(input.templateId), newTemplateId: templateId(input.newTemplateId) };
  }, request => duplicateTemplate(request, listTemplateSystemActions));
  registerHandlerMulti(IPC_CHANNELS.workflowSave, [
    (v) => backlogWorkspace(v, "workflowSave"),
    (v) => v,
  ], ([workspace, workflow]) => saveWorkflowConfig(workspace, workflow));
  registerHandlerMulti(IPC_CHANNELS.tmuxPane, [
    (v) => backlogWorkspace(v, "tmuxPane"),
    (v) => { if (typeof v !== "string" || !validSession(v)) throw new Error("tmux 会话名称无效"); return v; },
  ], async ([workspace, name]) => {
    const root = resolveWorkspace(workspace);
    const resourceWorkspaces = await projectRunScopeService.workspaces(root);
    if (!isAfkTmuxSession(resourceWorkspaces, name, root) || !(await listAfkTmux(resourceWorkspaces)).some((item) => item.name === name && item.workspace === root)) throw new Error("tmux 会话不是当前 AFK 工作区登记的资源，或已不存在");
    const result = await exec("tmux", ["capture-pane", "-p", "-t", normalizeTmuxSessionName(name), "-S", "-160"]);
    if (!result.ok) throw new Error(result.stderr);
    return result.stdout;
  });
  registerHandlerMulti(IPC_CHANNELS.tmuxSend, [
    (v) => backlogWorkspace(v, "tmuxSend"),
    (v) => { if (typeof v !== "string" || !validSession(v)) throw new Error("tmux 会话名称无效"); return v; },
    (v) => { if (typeof v !== "string" || !v.trim() || v.length > 4_000 || v.includes("\0")) throw new Error("接管输入为空或超过安全长度"); return v; },
  ], async ([workspace, name, line]) => {
    const root = resolveWorkspace(workspace);
    const resourceWorkspaces = await projectRunScopeService.workspaces(root);
    if (!isAfkTmuxSession(resourceWorkspaces, name, root) || !(await listAfkTmux(resourceWorkspaces)).some((item) => item.name === name && item.workspace === root)) throw new Error("tmux 会话不是当前 AFK 工作区登记的资源，或已不存在");
    const result = await exec("tmux", ["send-keys", "-t", normalizeTmuxSessionName(name), line, "Enter"]);
    if (!result.ok) throw new Error(result.stderr);
    return true;
  });
  registerHandler(IPC_CHANNELS.sshList, sshListOptions, (opts) => opts === undefined ? sshService.listHosts() : sshService.listHosts(opts));
  registerHandler(IPC_CHANNELS.sshAdd, validateSshHostInput, (input) => sshService.addHost(input));
  registerHandlerMulti(IPC_CHANNELS.sshUpdate, [validateSshHostId, validateSshHostInput], ([hostId, input]) => sshService.updateHost(hostId, input));
  registerHandler(IPC_CHANNELS.sshRemove, validateSshHostId, (id) => sshService.removeHost(id));
  registerHandler(IPC_CHANNELS.sshTrust, (v: unknown) => {
    if (!v || typeof v !== "object") throw new Error("SSH 信任参数无效");
    const input = v as Record<string, unknown>;
    return { hostId: validateSshHostId(input.hostId), fingerprint: fingerprintInput(input.fingerprint) };
  }, (validated) => sshService.trustFingerprint(validated));
  registerHandler(IPC_CHANNELS.sshGenerateKey, (v: unknown) => v, () => sshService.generateKey());
  registerHandler(IPC_CHANNELS.sshDeployKey, validateSshHostId, (id) => sshService.deployKey(id));
  registerHandler(IPC_CHANNELS.sshTest, validateSshHostId, (id) => sshService.testHost(id));
  registerHandler(IPC_CHANNELS.sshUpload, validateSshHostId, async (id) => {
    const selection = await dialog.showOpenDialog({ title: "选择要上传的文件", properties: ["openFile"] });
    if (selection.canceled || !selection.filePaths[0]) return null;
    return sshService.uploadFile(id, selection.filePaths[0]);
  });
  registerHandler(IPC_CHANNELS.sshConnect, validateSshHostId, (id) => sshService.connect(id));
  registerHandlerMulti(IPC_CHANNELS.sshOpenExternal, [validateSshHostId, (v) => v === undefined ? "iterm2" : validateSshExternalTerminalId(v)], ([hostId, terminal]) => sshService.openExternal(hostId, terminal));
  registerHandler(IPC_CHANNELS.sshCredentialHas, validateSshHostId, (id) => sshService.hasCredential(id));
  registerHandler(IPC_CHANNELS.sshCredentialSet, sshCredentialSetInput, (validated) => sshService.setCredential(validated.hostId, validated.password));
  registerHandler(IPC_CHANNELS.sshCredentialRemove, validateSshHostId, (id) => sshService.removeCredential(id));
  registerHandler(IPC_CHANNELS.sshInput, (v: unknown) => {
    if (!v || typeof v !== "object") throw new Error("SSH 输入参数无效");
    const input = v as Record<string, unknown>;
    if (typeof input.data !== "string") throw new Error("SSH 输入参数无效");
    return { sessionId: validateSshSessionId(input.sessionId), data: input.data };
  }, (validated) => sshService.input(validated.sessionId, validated.data));
  registerHandler(IPC_CHANNELS.sshResize, (v: unknown) => {
    if (!v || typeof v !== "object") throw new Error("SSH 尺寸参数无效");
    const input = v as Record<string, unknown>;
    const size = validateSshResize(input.cols, input.rows);
    return { sessionId: validateSshSessionId(input.sessionId), size };
  }, (validated) => sshService.resize(validated.sessionId, validated.size.cols, validated.size.rows));
  registerHandler(IPC_CHANNELS.sshClose, validateSshSessionId, (sessionId) => sshService.close(sessionId));

  registerHandler(IPC_CHANNELS.jumpserverTestConnection, (v: unknown) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("JumpServer 测试连接参数无效");
    const obj = v as Record<string, unknown>;
    if (typeof obj.hostname !== "string" || !obj.hostname) throw new Error("堡垒机地址无效");
    if (typeof obj.port !== "number" || obj.port < 1 || obj.port > 65535) throw new Error("堡垒机端口无效");
    if (typeof obj.user !== "string" || !obj.user) throw new Error("堡垒机用户无效");
    if (typeof obj.password !== "string" || !obj.password) throw new Error("堡垒机密码无效");
    return { hostname: obj.hostname, port: obj.port, user: obj.user, password: obj.password, otpSecret: typeof obj.otpSecret === "string" ? obj.otpSecret : undefined };
  }, (input) => (jumpserverService as { testConnection: (input: unknown) => unknown }).testConnection(input));
  registerHandler(IPC_CHANNELS.jumpserverAddBastion, validateJumpserverBastionInput, (input) => (jumpserverService as { addBastion: (input: unknown) => unknown }).addBastion(input));
  registerHandler(IPC_CHANNELS.jumpserverListAssets, (v: unknown) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("JumpServer 资产列表参数无效");
    const obj = v as Record<string, unknown>;
    return validateJumpserverBastionId(obj.bastionId);
  }, (bastionId) => (jumpserverService as { listAssets: (bastionId: string) => unknown }).listAssets(bastionId));
  registerHandler(IPC_CHANNELS.jumpserverPreviewAssets, (v: unknown) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("JumpServer 资产预览参数无效");
    const obj = v as Record<string, unknown>;
    if (typeof obj.hostname !== "string" || !obj.hostname) throw new Error("堡垒机地址无效");
    if (typeof obj.port !== "number" || obj.port < 1 || obj.port > 65535) throw new Error("堡垒机端口无效");
    if (typeof obj.user !== "string" || !obj.user) throw new Error("堡垒机用户无效");
    if (typeof obj.password !== "string" || !obj.password) throw new Error("堡垒机密码无效");
    return { hostname: obj.hostname, port: obj.port, user: obj.user, password: obj.password, otpSecret: typeof obj.otpSecret === "string" ? obj.otpSecret : undefined };
  }, (input) => (jumpserverService as { previewAssets: (input: unknown) => unknown }).previewAssets(input));
  registerHandler(IPC_CHANNELS.jumpserverSyncAssets, (v: unknown) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("JumpServer 资产同步参数无效");
    const obj = v as Record<string, unknown>;
    return { bastionId: validateJumpserverBastionId(obj.bastionId), opts: validateJumpserverSyncOptions(obj) };
  }, (validated) => (jumpserverService as { syncAssets: (bastionId: string, opts: unknown) => unknown }).syncAssets(validated.bastionId, validated.opts));
  registerHandler(IPC_CHANNELS.jumpserverRemoveBastion, (v: unknown) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("JumpServer 移除堡垒机参数无效");
    const obj = v as Record<string, unknown>;
    return validateJumpserverBastionId(obj.bastionId);
  }, (bastionId) => (jumpserverService as { removeBastion: (bastionId: string) => unknown }).removeBastion(bastionId));
  registerHandler(IPC_CHANNELS.jumpserverListBastions, (v: unknown) => v, () => (jumpserverService as { listBastions: () => unknown }).listBastions());
  registerHandler(IPC_CHANNELS.jumpserverGetSyncLog, (v: unknown) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("JumpServer 同步日志参数无效");
    const obj = v as Record<string, unknown>;
    return validateJumpserverBastionId(obj.bastionId);
  }, (bastionId) => (jumpserverService as { getSyncLog: (bastionId: string) => unknown }).getSyncLog(bastionId));

  registerHandlerMulti(IPC_CHANNELS.graphStatus, [
    (v) => validateWorkflowGraphWorkspace(v),
    (v) => validateWorkflowGraphTemplateId(v),
  ], ([workspace, templateId]) => workflowGraphService.status(workspace, templateId));
  registerHandler(IPC_CHANNELS.graphGenerate, parseWorkflowGraphGenerateRequest, (request) => workflowGraphService.generate(request));

  registerHandlerMulti(IPC_CHANNELS.backlogList, [
    (v) => backlogWorkspace(v, "backlog.list"),
    (v) => parseBacklogListOptions(v),
  ], ([workspace, options]) => backlogService.list(workspace, options));
  registerHandlerMulti(IPC_CHANNELS.backlogShow, [
    (v) => backlogWorkspace(v, "backlog.show"),
    (v) => { if (typeof v !== "string" || !v) throw new Error("backlog.show: id 必须是字符串"); return v; },
  ], ([workspace, id]) => backlogService.show(workspace, id));
  registerHandlerMulti(IPC_CHANNELS.backlogCreate, [
    (v) => backlogWorkspace(v, "backlog.create"),
    parseBacklogCreateInput,
  ], ([workspace, input]) => backlogService.create(workspace, input));
  registerHandlerMulti(IPC_CHANNELS.backlogStop, [
    (v) => backlogWorkspace(v, "backlog.stop"),
    parseBacklogId,
  ], ([workspace, backlogId]) => backlogControlService.stop(workspace, backlogId));
  registerHandlerMulti(IPC_CHANNELS.backlogRecover, [
    (v) => backlogWorkspace(v, "backlog.recover"),
    parseBacklogId,
  ], ([workspace, backlogId]) => backlogControlService.recover(workspace, backlogId));
  registerHandlerMulti(IPC_CHANNELS.backlogConfirmMerge, [
    (v) => backlogWorkspace(v, "backlog.confirmMerge"),
    parseBacklogId,
  ], ([workspace, backlogId]) => backlogControlService.confirmMerge(workspace, backlogId));
  registerHandlerMulti(IPC_CHANNELS.backlogSummary, [
    (v) => backlogWorkspace(v, "backlog.summary"),
    (v) => { if (typeof v !== "string" || !v) throw new Error("backlog.summary: backlogId 必须是字符串"); return v; },
  ], ([workspace, backlogId]) => backlogRuntimeService.summary(workspace, backlogId));
  registerHandlerMulti(IPC_CHANNELS.backlogTagAdd, [
    (v) => backlogWorkspace(v, "backlog.tag.add"),
    (v) => { if (typeof v !== "string" || !v) throw new Error("backlog.tag.add: id 必须是字符串"); return v; },
    (v) => { if (typeof v !== "string" || !v) throw new Error("backlog.tag.add: tag 必须是字符串"); return v; },
  ], ([workspace, id, tag]) => backlogService.addTag(workspace, id, tag));
  registerHandlerMulti(IPC_CHANNELS.backlogTagRemove, [
    (v) => backlogWorkspace(v, "backlog.tag.remove"),
    (v) => { if (typeof v !== "string" || !v) throw new Error("backlog.tag.remove: id 必须是字符串"); return v; },
    (v) => { if (typeof v !== "string" || !v) throw new Error("backlog.tag.remove: tag 必须是字符串"); return v; },
  ], ([workspace, id, tag]) => backlogService.removeTag(workspace, id, tag));
}
