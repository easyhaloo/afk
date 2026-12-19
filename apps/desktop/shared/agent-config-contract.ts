export type AgentConfigProvider = "claude-code" | "codex" | "custom";

export type AgentConfig = {
  id: string;
  label: string;
  provider: AgentConfigProvider;
  model: string;
  baseUrl?: string;
  hasApiKey: boolean;
  updatedAt: string;
};

export type AgentConfigSaveInput = {
  id: string;
  label: string;
  provider: AgentConfigProvider;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
};

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_API_KEY_BYTES = 4096;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Agent 配置格式无效");
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string") throw new Error(`${field} 必须是文本`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength || /[\u0000-\u001f]/.test(normalized)) throw new Error(`${field} 格式无效`);
  return normalized;
}

export function parseAgentConfigId(value: unknown): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) throw new Error("Agent ID 只能包含小写字母、数字、点、下划线和连字符");
  return value;
}

export function parseAgentConfigSave(value: unknown): AgentConfigSaveInput {
  const input = record(value);
  const provider = input.provider;
  if (provider !== "claude-code" && provider !== "codex" && provider !== "custom") throw new Error("Agent 类型无效");
  const id = parseAgentConfigId(input.id);
  const label = text(input.label, "Agent 名称", 80);
  const model = text(input.model, "模型", 160);
  let baseUrl: string | undefined;
  if (input.baseUrl !== undefined && input.baseUrl !== "") {
    const raw = text(input.baseUrl, "Base URL", 320);
    try {
      const url = new URL(raw);
      if (!(["http:", "https:"].includes(url.protocol)) || url.search || url.hash) throw new Error();
    } catch {
      throw new Error("Base URL 必须是 http(s) 地址，且不能包含查询参数或片段");
    }
    baseUrl = raw.replace(/\/+$/, "");
  }
  let apiKey: string | undefined;
  if (input.apiKey !== undefined && input.apiKey !== "") {
    if (typeof input.apiKey !== "string" || /[\u0000\r\n]/.test(input.apiKey) || Buffer.byteLength(input.apiKey, "utf8") > MAX_API_KEY_BYTES) throw new Error("API Key 格式无效");
    apiKey = input.apiKey;
  }
  if (input.clearApiKey !== undefined && typeof input.clearApiKey !== "boolean") throw new Error("API Key 清除标记无效");
  return { id, label, provider, model, ...(baseUrl ? { baseUrl } : {}), ...(apiKey !== undefined ? { apiKey } : {}), ...(input.clearApiKey ? { clearApiKey: true } : {}) };
}
