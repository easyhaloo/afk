import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultPluginRuntime, PluginRuntime } from "@afk/runtime/plugin-sdk";
import { exec, executable, firstLine } from "../adapters/process-executor.js";
import { detectAgentRuntimes, listRegisteredAgentProviders, withPluginRuntime } from "./runtime-service.js";

vi.mock("@afk/runtime/plugin-sdk", async importOriginal => ({
  ...await importOriginal<typeof import("@afk/runtime/plugin-sdk")>(),
  createDefaultPluginRuntime: vi.fn(),
}));

vi.mock("../adapters/process-executor.js", () => ({
  executable: vi.fn(async () => undefined),
  exec: vi.fn(),
  firstLine: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("runtime-service", () => {
  it("caches detectAgentRuntimes for 30s TTL and supports force refresh", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T00:00:00.000Z"));
    vi.mocked(executable).mockResolvedValue("");

    const first = await detectAgentRuntimes({ force: true });
    expect(first).toHaveLength(6);
    expect(executable).toHaveBeenCalledTimes(6);

    // Within 30s TTL: returns cached result without probing subprocesses again
    vi.advanceTimersByTime(15_000);
    const second = await detectAgentRuntimes();
    expect(second).toBe(first);
    expect(executable).toHaveBeenCalledTimes(6);

    // Force refresh bypasses TTL cache
    vi.mocked(executable).mockResolvedValueOnce("/usr/local/bin/claude");
    vi.mocked(exec).mockResolvedValueOnce({ ok: true, stdout: "claude 2.0.0", stderr: "" });
    vi.mocked(firstLine).mockReturnValueOnce("claude 2.0.0");

    const forced = await detectAgentRuntimes({ force: true });
    expect(forced[0]).toMatchObject({ id: "claude", available: true, summary: "claude 2.0.0" });
    expect(executable).toHaveBeenCalledTimes(12);

    // After 30s TTL expires: re-probes automatically
    vi.advanceTimersByTime(30_001);
    await detectAgentRuntimes();
    expect(executable).toHaveBeenCalledTimes(18);
  });

  it("deduplicates concurrent detectAgentRuntimes calls", async () => {
    let resolveProbe!: (value: string) => void;
    const gate = new Promise<string>(resolve => { resolveProbe = resolve; });
    vi.mocked(executable).mockImplementation(() => gate);

    // Expire any prior cache first by using force on one call, or advance time
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T01:00:00.000Z"));

    const p1 = detectAgentRuntimes();
    const p2 = detectAgentRuntimes();
    resolveProbe("");

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);
    expect(executable).toHaveBeenCalledTimes(6);
  });

  it("preserves withPluginRuntime disposal safety and uncached provider snapshots", async () => {
    const runtime1 = new PluginRuntime();
    await runtime1.activate({
      id: "runtime-test-1",
      version: "1.0.0",
      setup(context) {
        context.registerAgentProvider("p1", { name: "p1", capabilities: new Set(), createExecution: vi.fn() });
      },
    });
    vi.spyOn(runtime1, "dispose");

    const runtime2 = new PluginRuntime();
    await runtime2.activate({
      id: "runtime-test-2",
      version: "1.0.0",
      setup(context) {
        context.registerAgentProvider("p2", { name: "p2", capabilities: new Set(), createExecution: vi.fn() });
      },
    });
    vi.spyOn(runtime2, "dispose");

    vi.mocked(createDefaultPluginRuntime).mockResolvedValueOnce(runtime1).mockResolvedValueOnce(runtime2);
    expect(await listRegisteredAgentProviders("/workspace/a")).toEqual(["p1"]);
    expect(await listRegisteredAgentProviders("/workspace/a")).toEqual(["p2"]);
    expect(runtime1.dispose).toHaveBeenCalledOnce();
    expect(runtime2.dispose).toHaveBeenCalledOnce();

    const failingRuntime = new PluginRuntime();
    vi.spyOn(failingRuntime, "dispose");
    await expect(withPluginRuntime({ createRuntime: async () => failingRuntime }, async () => {
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect(failingRuntime.dispose).toHaveBeenCalledOnce();
  });
});
