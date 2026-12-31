import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RunEventQueryPort } from "@afk/application";
import type { RunEvent } from "@afk/core";

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(entry => entry === undefined ? "null" : stableJson(entry)).join(",")}]`;
  if (!value || typeof value !== "object") return JSON.stringify(value);
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
  entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(",")}}`;
}

type CachedRunFile = {
  size: number;
  ino: number;
  mtimeMs: number;
  events: RunEvent[];
  lastSequence: number;
  lastHash?: string;
  valid: boolean;
  reason?: string;
};

type IntegrityResult = {
  valid: boolean;
  lastSequence: number;
  lastHash?: string;
  reason?: string;
};

function parseEventLines(lines: readonly string[], runId: string, startIndex = 0): RunEvent[] {
  return lines.map((line, index) => {
    try {
      const event = JSON.parse(line) as RunEvent;
      if (!event || typeof event.sequence !== "number" || !event.integrity?.hash) throw new Error("invalid event shape");
      return event;
    } catch {
      throw new Error(`cannot parse event ${startIndex + index + 1} for run '${runId}'`);
    }
  });
}

function verifyEvents(
  runId: string,
  events: readonly RunEvent[],
  initialCount = 0,
  initialPrevious?: RunEvent,
): IntegrityResult {
  let previous = initialPrevious;
  let count = initialCount;
  try {
    for (const event of events) {
      if (event.context.runId !== runId) return { valid: false, lastSequence: count, lastHash: previous?.integrity.hash, reason: "run_id_mismatch" };
      if (event.sequence !== count + 1) return { valid: false, lastSequence: count, lastHash: previous?.integrity.hash, reason: "sequence_gap" };
      const { integrity, ...draft } = event;
      const hash = createHash("sha256").update(stableJson({ ...draft, integrity: { prevHash: previous?.integrity.hash } })).digest("hex");
      if (integrity.prevHash !== previous?.integrity.hash || integrity.hash !== hash) {
        return { valid: false, lastSequence: count, lastHash: previous?.integrity.hash, reason: "integrity_mismatch" };
      }
      previous = event;
      count += 1;
    }
    return { valid: true, lastSequence: count, lastHash: previous?.integrity.hash };
  } catch (error) {
    return { valid: false, lastSequence: count, lastHash: previous?.integrity.hash, reason: error instanceof Error ? error.message : "unknown_error" };
  }
}

export function createRunEventQueryAdapter(root = join(homedir(), ".afk", "events")): RunEventQueryPort {
  const fileCache = new Map<string, CachedRunFile>();

  async function readAppendedBytes(filePath: string, offset: number, length: number): Promise<{ text: string; bytesRead: number }> {
    const handle = await fs.open(filePath, "r");
    try {
      const buffer = Buffer.allocUnsafe(length);
      let totalRead = 0;
      while (totalRead < length) {
        const { bytesRead } = await handle.read(buffer, totalRead, length - totalRead, offset + totalRead);
        if (bytesRead === 0) break;
        totalRead += bytesRead;
      }
      return { text: buffer.subarray(0, totalRead).toString("utf8"), bytesRead: totalRead };
    } finally {
      await handle.close();
    }
  }

  async function loadAndVerify(runId: string): Promise<{ events: readonly RunEvent[]; integrity: IntegrityResult }> {
    const filePath = join(root, `${Buffer.from(runId).toString("base64url")}.jsonl`);
    let stats: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stats = await fs.stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        fileCache.delete(filePath);
        return { events: [], integrity: { valid: true, lastSequence: 0 } };
      }
      throw error;
    }

    const cached = fileCache.get(filePath);
    if (cached && cached.ino === stats.ino && stats.size >= cached.size) {
      if (stats.size === cached.size) {
        return {
          events: cached.events,
          integrity: { valid: cached.valid, lastSequence: cached.lastSequence, lastHash: cached.lastHash, reason: cached.reason },
        };
      }
      if (!cached.valid) {
        return {
          events: cached.events,
          integrity: { valid: false, lastSequence: cached.lastSequence, lastHash: cached.lastHash, reason: cached.reason },
        };
      }
      const delta = stats.size - cached.size;
      const { text, bytesRead } = await readAppendedBytes(filePath, cached.size, delta);
      const newLines = text.split("\n").filter(Boolean);
      const newEvents = parseEventLines(newLines, runId, cached.events.length);
      const tailIntegrity = verifyEvents(runId, newEvents, cached.lastSequence, cached.events.at(-1));
      const events = tailIntegrity.valid ? [...cached.events, ...newEvents] : cached.events;
      const nextEntry: CachedRunFile = {
        size: cached.size + bytesRead,
        ino: stats.ino,
        mtimeMs: stats.mtimeMs,
        events,
        lastSequence: tailIntegrity.lastSequence,
        lastHash: tailIntegrity.lastHash,
        valid: tailIntegrity.valid,
        reason: tailIntegrity.reason,
      };
      fileCache.set(filePath, nextEntry);
      return { events, integrity: tailIntegrity };
    }

    // Full read fallback: first read, file truncated (size < cached.size), or file replaced (ino changed).
    let content: string;
    try {
      content = await fs.readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        fileCache.delete(filePath);
        return { events: [], integrity: { valid: true, lastSequence: 0 } };
      }
      throw error;
    }

    const events = parseEventLines(content.split("\n").filter(Boolean), runId, 0);
    const integrity = verifyEvents(runId, events, 0, undefined);
    fileCache.set(filePath, {
      size: stats.size,
      ino: stats.ino,
      mtimeMs: stats.mtimeMs,
      events,
      lastSequence: integrity.lastSequence,
      lastHash: integrity.lastHash,
      valid: integrity.valid,
      reason: integrity.reason,
    });
    return { events, integrity };
  }

  async function verify(runId: string) {
    try {
      return (await loadAndVerify(runId)).integrity;
    } catch (error) {
      return { valid: false, lastSequence: 0, reason: error instanceof Error ? error.message : "unknown_error" };
    }
  }

  return {
    async listRuns() {
      let names: string[];
      try {
        names = await fs.readdir(root);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
      return names.filter(name => name.endsWith(".jsonl"))
        .map(name => Buffer.from(name.slice(0, -6), "base64url").toString("utf8"))
        .filter(Boolean).sort();
    },
    async *read(runId, options) {
      const { events, integrity } = await loadAndVerify(runId);
      if (!integrity.valid) throw new Error(`run '${runId}' event integrity: ${integrity.reason}`);
      for (const event of events) {
        if (event.sequence > (options?.afterSequence ?? 0)) yield event;
      }
    },
    verify,
  };
}
