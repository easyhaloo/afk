import { afterEach, describe, expect, it, vi } from "vitest";
import { isProcessAlive, probeProcessAlive } from "../../electron/lib/process-alive.js";

describe("process-alive", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns false for non-positive or non-integer pids without calling process.kill", () => {
    const kill = vi.spyOn(process, "kill");
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
    expect(isProcessAlive(1.5)).toBe(false);
    expect(probeProcessAlive(0)).toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });

  it("returns true when process.kill(pid, 0) succeeds", () => {
    vi.spyOn(process, "kill").mockReturnValue(true);
    expect(isProcessAlive(1234)).toBe(true);
    expect(probeProcessAlive(1234)).toBe(true);
  });

  it("distinguishes ESRCH and EPERM", () => {
    const esrch = Object.assign(new Error("no such process"), { code: "ESRCH" });
    vi.spyOn(process, "kill").mockImplementation(() => { throw esrch; });
    expect(isProcessAlive(1234)).toBe(false);
    expect(probeProcessAlive(1234)).toBe(false);

    const eperm = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    vi.spyOn(process, "kill").mockImplementation(() => { throw eperm; });
    expect(isProcessAlive(1234)).toBe(true);
    expect(probeProcessAlive(1234)).toBeUndefined();
  });

  it("rethrows unexpected errors from isProcessAlive and returns undefined from probeProcessAlive", () => {
    const einval = Object.assign(new Error("invalid"), { code: "EINVAL" });
    vi.spyOn(process, "kill").mockImplementation(() => { throw einval; });
    expect(() => isProcessAlive(1234)).toThrow(einval);
    expect(probeProcessAlive(1234)).toBeUndefined();
  });
});
