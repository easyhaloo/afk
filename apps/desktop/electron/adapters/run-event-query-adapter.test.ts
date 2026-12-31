import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRunEventQueryAdapter } from "./run-event-query-adapter.js";

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(entry => entry === undefined ? "null" : stableJson(entry)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
    entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function makeSignedEvent(runId: string, sequence: number, prevHash?: string) {
  const draft = {
    id: `event-${sequence}`,
    schemaVersion: 1,
    type: sequence === 1 ? "run.requested" : "run.progressed",
    sequence,
    occurredAt: "2026-09-29T00:00:00.000Z",
    observedAt: "2026-09-29T00:00:00.000Z",
    correlationId: runId,
    context: {
      traceId: "trace-1",
      runId,
      workItemId: "github:team/repo#1",
      profileId: "default",
      attempt: 1,
      actor: { kind: "cli", id: "user" },
    },
    data: {
      kind: "run.requested",
      run: { id: runId, workItemId: "github:team/repo#1", profileId: "default", attempt: 1, status: "pending" },
    },
  };
  const hash = createHash("sha256")
    .update(stableJson({ ...draft, integrity: { prevHash } }))
    .digest("hex");
  return {
    event: { ...draft, integrity: { ...(prevHash ? { prevHash } : {}), hash } },
    hash,
  };
}

describe("createRunEventQueryAdapter incremental tail & cache", () => {
  it("performs full read once, reuses cache when unchanged, and tails appended events incrementally", async () => {
    const directory = await mkdtemp(join(tmpdir(), "afk-event-tail-"));
    directories.push(directory);
    const runId = "run:tail-1";
    const filePath = join(directory, `${Buffer.from(runId).toString("base64url")}.jsonl`);

    const e1 = makeSignedEvent(runId, 1);
    const e2 = makeSignedEvent(runId, 2, e1.hash);
    await writeFile(filePath, `${JSON.stringify(e1.event)}\n${JSON.stringify(e2.event)}\n`);

    const adapter = createRunEventQueryAdapter(directory);
    const readFileSpy = vi.spyOn(fs, "readFile");
    const openSpy = vi.spyOn(fs, "open");

    // 1. First verify: full read via fs.readFile
    expect(await adapter.verify(runId)).toEqual({ valid: true, lastSequence: 2, lastHash: e2.hash });
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).not.toHaveBeenCalled();

    // 2. Unchanged file: read() reuses cache without calling readFile or open
    const initialEvents = [];
    for await (const event of adapter.read(runId)) initialEvents.push(event);
    expect(initialEvents).toHaveLength(2);
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).not.toHaveBeenCalled();

    // 3. Append a new event: incremental tail via fs.open, no fs.readFile
    const e3 = makeSignedEvent(runId, 3, e2.hash);
    await appendFile(filePath, `${JSON.stringify(e3.event)}\n`);

    expect(await adapter.verify(runId)).toEqual({ valid: true, lastSequence: 3, lastHash: e3.hash });
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledTimes(1);

    const deltaEvents = [];
    for await (const event of adapter.read(runId, { afterSequence: 2 })) deltaEvents.push(event);
    expect(deltaEvents).toHaveLength(1);
    expect(deltaEvents[0]).toMatchObject({ sequence: 3, id: "event-3" });
    expect(readFileSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  it("falls back to full read when the file is truncated or replaced with a new inode", async () => {
    const directory = await mkdtemp(join(tmpdir(), "afk-event-fallback-"));
    directories.push(directory);
    const runId = "run:fallback-1";
    const filePath = join(directory, `${Buffer.from(runId).toString("base64url")}.jsonl`);

    const e1 = makeSignedEvent(runId, 1);
    const e2 = makeSignedEvent(runId, 2, e1.hash);
    await writeFile(filePath, `${JSON.stringify(e1.event)}\n${JSON.stringify(e2.event)}\n`);

    const adapter = createRunEventQueryAdapter(directory);
    const readFileSpy = vi.spyOn(fs, "readFile");

    expect(await adapter.verify(runId)).toEqual({ valid: true, lastSequence: 2, lastHash: e2.hash });
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // Truncate / overwrite with fewer bytes (only e1)
    await writeFile(filePath, `${JSON.stringify(e1.event)}\n`);
    expect(await adapter.verify(runId)).toEqual({ valid: true, lastSequence: 1, lastHash: e1.hash });
    expect(readFileSpy).toHaveBeenCalledTimes(2);

    // Replace via atomic rename (new inode) even with larger content
    const e2Replacement = makeSignedEvent(runId, 2, e1.hash);
    const tempPath = join(directory, "replacement.tmp");
    await writeFile(tempPath, `${JSON.stringify(e1.event)}\n${JSON.stringify(e2Replacement.event)}\n`);
    await rename(tempPath, filePath);

    expect(await adapter.verify(runId)).toEqual({ valid: true, lastSequence: 2, lastHash: e2Replacement.hash });
    expect(readFileSpy).toHaveBeenCalledTimes(3);

    // Tampered file triggers full read and integrity_mismatch
    await writeFile(filePath, `${JSON.stringify({ ...e1.event, integrity: { hash: "tampered" } })}\n`);
    expect(await adapter.verify(runId)).toMatchObject({ valid: false, reason: "integrity_mismatch" });
  });
});
