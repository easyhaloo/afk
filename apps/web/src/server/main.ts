import { inventoryNamespace, readInventory, taskDetails } from './inventory.js';
import { readWorkspace } from './workspace.js';
import { readContent } from './content.js';
import { openConversation } from './conversation.js';
import { startConsole } from './http.js';

const namespace = await inventoryNamespace().catch(() => undefined);
// Keep the session on its original mirror, even if a new account signs in later.
if (namespace) process.env.AFK_INVENTORY_NAMESPACE = namespace;
const conversation = namespace ? openConversation(namespace) : undefined;
const port = Number(process.env.AFK_WEB_PORT ?? 48731);
const { url, server } = await startConsole({ namespace, taskDetails, snapshot: readInventory, workspace: readWorkspace, content: readContent, conversation }, port);
server.on('close', () => conversation?.close());
console.log(`AFK 本机控制台 · 请在 5 分钟内打开一次性链接，请勿分享\n${url}`);
