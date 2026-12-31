/**
 * Check whether a process with the given PID exists.
 * Distinguishes `ESRCH` (process does not exist -> `false`) from `EPERM`
 * (process exists but belongs to another user -> `true`).
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

/**
 * Probe whether a process with the given PID exists without treating
 * permission errors or unexpected failures as definitive liveness.
 * Returns `true` if alive, `false` on `ESRCH`, and `undefined` otherwise.
 */
export function probeProcessAlive(pid: number): boolean | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? false : undefined;
  }
}
