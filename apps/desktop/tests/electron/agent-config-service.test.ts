import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentConfigService } from "../../electron/services/agent-config-service.js";
import { parseAgentConfigSave } from "../../shared/agent-config-contract.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("agent config service", () => {
  it("stores API keys encrypted and only returns a presence flag", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "afk-agent-config-"));
    roots.push(root);
    const service = createAgentConfigService({ home: root, safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(`encrypted:${value}`) } });

    const saved = await service.save({ id: "codex-main", label: "Codex 主账号", provider: "codex", model: "gpt-5", baseUrl: "https://api.example.com/v1", apiKey: "secret-key" });
    expect(saved).toMatchObject({ id: "codex-main", model: "gpt-5", baseUrl: "https://api.example.com/v1", hasApiKey: true });
    expect(saved).not.toHaveProperty("apiKey");
    expect(await service.list()).toEqual([saved]);

    const raw = await readFile(path.join(root, ".config", "afk", "agent-configs.json"), "utf8");
    expect(raw).toContain("ZW5jcnlwdGVkOnNlY3JldC1rZXk=");
    expect(raw).not.toContain("secret-key");
  });

  it("preserves a saved key when updating other fields and can clear it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "afk-agent-config-"));
    roots.push(root);
    const service = createAgentConfigService({ home: root, safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value) } });

    await service.save({ id: "claude", label: "Claude", provider: "claude-code", model: "sonnet", apiKey: "secret" });
    expect((await service.save({ id: "claude", label: "Claude 更新", provider: "claude-code", model: "opus" })).hasApiKey).toBe(true);
    expect((await service.save({ id: "claude", label: "Claude 更新", provider: "claude-code", model: "opus", clearApiKey: true })).hasApiKey).toBe(false);
    expect(await service.remove("claude")).toBe(true);
    expect(await service.list()).toEqual([]);
  });

  it("rejects unsafe endpoints and invalid IDs", () => {
    expect(() => parseAgentConfigSave({ id: "Codex", label: "Codex", provider: "codex", model: "gpt", baseUrl: "https://example.com?token=secret" })).toThrow();
    expect(() => parseAgentConfigSave({ id: "codex/main", label: "Codex", provider: "codex", model: "gpt" })).toThrow();
  });
});
