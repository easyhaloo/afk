import { createDefaultPluginRuntime } from '@afk/runtime/plugin-sdk';
import { listStoredBootstrapCredentialKeys, persistBootstrapEnvToStore } from './bootstrapCredentials.js';
import { readInventory, taskDetails } from './inventory.js';
import { readRepositoryAsset, readRepositoryDetails } from './repository.js';
import { readWorkspace, readWorkspaceArtifact } from './workspace.js';
import { readContent } from './content.js';
import { openConversation } from './conversation.js';
import { startConsole } from './http.js';

try {
  const persisted = persistBootstrapEnvToStore(process.env);
  if (persisted.length > 0) {
    console.log(`已将启动凭据加密写入 afk.sqlite：${persisted.join(', ')}`);
  }
  const storedKeys = listStoredBootstrapCredentialKeys();
  if (storedKeys.length > 0) {
    console.log(`已从 afk.sqlite 加载启动凭据键：${storedKeys.join(', ')}`);
  }
} catch {
  console.warn('启动凭据初始化失败，将仅使用当前进程环境变量。');
}

// The Web console aggregates all local connectors. Conversation state is separate
// from inventory mirrors, so adding another account does not change the session.
const pluginRuntime = await createDefaultPluginRuntime().catch(() => {
  console.warn('插件运行时初始化失败，Connector 元数据不可用。');
  return undefined;
});
const listProviderCatalogs = () => pluginRuntime?.listProviderCatalogs() ?? [];
const conversation = openConversation('aggregate', { listProviderCatalogs });
const namespace = process.env.AFK_INVENTORY_NAMESPACE;
const port = Number(process.env.AFK_WEB_PORT ?? 48731);
const skipAuth = process.env.AFK_WEB_SKIP_AUTH !== '0';
const { url, server } = await startConsole({
  namespace,
  workflowPlugins: pluginRuntime,
  taskDetails: task => taskDetails(task),
  repositoryDetails: async id => {
    const snap = await readInventory();
    const project = snap.projects.find(item => item.id === id);
    return project ? readRepositoryDetails(project) : undefined;
  },
  repositoryAsset: async (id, path) => {
    const snap = await readInventory();
    const project = snap.projects.find(item => item.id === id);
    return project ? readRepositoryAsset(project, path) : undefined;
  },
  snapshot: readInventory,
  workspace: readWorkspace,
  workspaceArtifact: readWorkspaceArtifact,
  content: readContent,
  conversation,
}, port, { skipAuth });
server.on('close', () => {
  conversation.close();
  void pluginRuntime?.dispose();
});
console.log(skipAuth
  ? `AFK 本机控制台 · 已跳过本机授权\n${url}`
  : `AFK 本机控制台 · 请在 5 分钟内打开一次性链接，请勿分享\n${url}`);
