import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { parseAgentConfigId, parseAgentConfigSave, type AgentConfig, type AgentConfigSaveInput } from "../../shared/agent-config-contract.js";

type SecureStorage = { isEncryptionAvailable: () => boolean; encryptString: (value: string) => Buffer };
type FileSystem = Pick<typeof fs, "chmod" | "mkdir" | "readFile" | "rename" | "rm" | "writeFile">;
type StoredAgentConfig = Omit<AgentConfig, "hasApiKey"> & { encryptedApiKey?: string };
type Document = { version: 1; agents: Record<string, StoredAgentConfig> };

type AgentConfigServiceOptions = { home: string; safeStorage: SecureStorage; fileSystem?: FileSystem };

const FILE = [".config", "afk", "agent-configs.json"];

function validDocument(value: unknown): value is Document {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  return input.version === 1 && !!input.agents && typeof input.agents === "object" && !Array.isArray(input.agents);
}

function publicConfig(value: StoredAgentConfig): AgentConfig {
  const { encryptedApiKey, ...config } = value;
  return { ...config, hasApiKey: typeof encryptedApiKey === "string" && encryptedApiKey.length > 0 };
}

export function createAgentConfigService({ home, safeStorage, fileSystem = fs }: AgentConfigServiceOptions) {
  const file = path.join(home, ...FILE);
  const directory = path.dirname(file);
  let mutationQueue = Promise.resolve();

  async function readDocument(): Promise<Document> {
    let content: string;
    try {
      content = await fileSystem.readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, agents: {} };
      throw new Error("Agent 配置文件无法读取");
    }
    try {
      const parsed: unknown = JSON.parse(content);
      if (!validDocument(parsed)) throw new Error();
      return parsed;
    } catch {
      throw new Error("Agent 配置文件损坏");
    }
  }

  async function writeDocument(document: Document) {
    await fileSystem.mkdir(directory, { recursive: true, mode: 0o700 });
    await fileSystem.chmod(directory, 0o700);
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await fileSystem.writeFile(temporary, `${JSON.stringify(document)}\n`, { encoding: "utf8", mode: 0o600 });
      await fileSystem.chmod(temporary, 0o600);
      await fileSystem.rename(temporary, file);
      await fileSystem.chmod(file, 0o600);
    } catch (error) {
      await fileSystem.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  function mutate<T>(operation: () => Promise<T>) {
    const next = mutationQueue.then(operation, operation);
    mutationQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  return {
    async list(): Promise<AgentConfig[]> {
      const document = await readDocument();
      return Object.values(document.agents).sort((left, right) => left.label.localeCompare(right.label, "zh-CN")).map(publicConfig);
    },
    save(input: AgentConfigSaveInput): Promise<AgentConfig> {
      return mutate(async () => {
        const parsed = parseAgentConfigSave(input);
        if (parsed.apiKey !== undefined && !safeStorage.isEncryptionAvailable()) throw new Error("当前系统不支持安全存储，无法保存 API Key");
        const document = await readDocument();
        const existing = document.agents[parsed.id];
        const next: StoredAgentConfig = {
          id: parsed.id,
          label: parsed.label,
          provider: parsed.provider,
          model: parsed.model,
          ...(parsed.baseUrl ? { baseUrl: parsed.baseUrl } : {}),
          updatedAt: new Date().toISOString(),
          ...(existing?.encryptedApiKey ? { encryptedApiKey: existing.encryptedApiKey } : {}),
        };
        if (parsed.apiKey !== undefined) next.encryptedApiKey = safeStorage.encryptString(parsed.apiKey).toString("base64");
        if (parsed.clearApiKey) delete next.encryptedApiKey;
        document.agents[parsed.id] = next;
        await writeDocument(document);
        return publicConfig(next);
      });
    },
    remove(id: string): Promise<boolean> {
      return mutate(async () => {
        const configId = parseAgentConfigId(id);
        const document = await readDocument();
        if (!document.agents[configId]) return false;
        delete document.agents[configId];
        await writeDocument(document);
        return true;
      });
    },
  };
}
