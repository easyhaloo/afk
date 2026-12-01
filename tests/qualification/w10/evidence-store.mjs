import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export async function qualify(sdk, cli, scratch, expectedVersion) {
  const run = (...args) => execFileSync(cli, args, { cwd: scratch, encoding: 'utf8', timeout: 15000 }).trim();
  const version = run('--version');
  assert.equal(version, expectedVersion);
  const { HOME: homeDir, W10_DB: dbPath } = process.env;
  const project = 'github:w10/parcel';
  const events = join(scratch, 'events');
  run('plugin', 'install', fileURLToPath(new URL('./evidence-store/', import.meta.url)));
  const config = sdk.readPluginConfiguration(homeDir);
  config.evidenceStore = { provider: 'sqlite', scopes: [project] };
  writeFileSync(join(homeDir, '.afk/plugins.yml'), JSON.stringify(config));
  const sqliteVersion = execFileSync('sqlite3', [dbPath, `
    CREATE TABLE records(id TEXT PRIMARY KEY, mediaType TEXT, classification TEXT, bytes BLOB NOT NULL);
    CREATE TABLE calls(operation TEXT, id TEXT, receivedBytes INTEGER);
    SELECT sqlite_version();`], { encoding: 'utf8' }).trim();
  const runtime = await sdk.createDefaultPluginRuntime({ homeDir, workspaceRoot: scratch });
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const observer = sdk.createPluginRunObserver(runtime, events);
    const record = async (runId, workItemId) => {
      const context = { runId, workItemId, traceId: runId, profileId: 'test', attempt: 1, actor: { kind: 'cli', id: 'w10' } };
      await observer.record(context, { kind: 'run.requested', run: { id: runId, workItemId, profileId: 'test', attempt: 1, status: 'pending' } });
      await observer.record(context, { kind: 'run.started' });
      await observer.record(context, { kind: 'qa.passed' });
      const timeline = JSON.parse(run('observe', 'timeline', runId, '--root', events, '--json'));
      assert.equal(timeline.integrity.valid, true);
      assert.deepEqual(timeline.events.slice(0, 3).map(event => event.data.kind), ['run.requested', 'run.started', 'qa.passed']);
      assert.equal(timeline.events[2].context.workItemId, workItemId);
      return timeline.events;
    };
    const [, , source, effect, ...extra] = await record('w10-allowed', `${project}#1`);
    assert.equal(extra.length, 0);
    assert.equal(effect.data.effectKind, 'evidence.mirror');
    assert.equal(effect.data.outcome, 'succeeded');
    const summary = JSON.parse(effect.data.summary);
    const [ref] = source.evidence;
    const store = await sdk.createLocalEncryptedEvidenceStore(homeDir);
    const local = await store.get(ref);
    const snapshot = () => ({ records: reader.prepare('SELECT * FROM records ORDER BY id').all(),
      calls: reader.prepare('SELECT * FROM calls ORDER BY rowid').all() });
    const before = snapshot();
    assert.equal(before.records.length, 1);
    const [row] = before.records;
    const digest = hash(row.bytes);
    assert.equal(digest, summary.sha256);
    assert.equal(hash(local), summary.localSha256);
    assert.equal(ref.sha256, summary.localSha256);
    assert.deepEqual(Buffer.from(row.bytes), Buffer.from(local));
    assert.equal(row.id, hash(JSON.stringify([project, source.context.workItemId, source.context.runId, source.id, ref.sha256, digest])));
    assert.equal(row.id, summary.recordId);
    assert.equal(row.mediaType, 'application/json');
    assert.equal(row.classification, 'internal');
    const payload = JSON.parse(Buffer.from(row.bytes));
    assert.equal(payload.sourceEventId, source.id);
    assert.equal(payload.kind, source.data.kind);
    assert.equal(payload.occurredAt, source.occurredAt);
    assert.deepEqual(before.calls.map(call => [call.operation, call.id, call.receivedBytes]),
      [['put', row.id, row.bytes.length], ['get', row.id, 0]]);
    const denied = await record('w10-denied', 'github:w10/parcel-other#1');
    assert.equal(denied.length, 3);
    assert.equal(denied[2].evidence?.length ?? 0, 0);
    assert.deepEqual(snapshot(), before);

    const corruptBytes = Buffer.from('w10-corrupted');
    const mirrorRun = async (runId, expectedOutcome) => {
      const [, , event, mirror, ...extra] = await record(runId, `${project}#2`);
      assert.equal(extra.length, 0);
      assert.equal(mirror.causationId, event.id);
      assert.equal(mirror.data.effectKind, 'evidence.mirror');
      assert.equal(mirror.data.outcome, expectedOutcome);
      const [sourceRef] = event.evidence;
      const sourceBytes = Buffer.from(await store.get(sourceRef));
      const { recordId, localSha256, sha256, reason, sourceEventId } = JSON.parse(mirror.data.summary);
      assert.equal(sourceEventId, event.id);
      assert.equal(JSON.parse(sourceBytes).sourceEventId, event.id);
      assert.equal(hash(sourceBytes), sourceRef.sha256);
      assert.equal(localSha256, sourceRef.sha256);
      assert.equal(sha256, sourceRef.sha256);
      const { bytes } = reader.prepare('SELECT bytes FROM records WHERE id = ?').get(recordId);
      const calls = reader.prepare('SELECT operation, receivedBytes FROM calls WHERE id = ? ORDER BY rowid').all(recordId);
      assert.deepEqual(calls.map(call => [call.operation, call.receivedBytes]), [['put', sourceBytes.length], ['get', 0]]);
      return {
        bytes: Buffer.from(bytes), sourceBytes, sourceRef,
        receipt: { recordId, sourceEventId, reason, outcome: mirror.data.outcome, localSha256, backendSha256: hash(bytes) },
      };
    };
    execFileSync('sqlite3', [dbPath, `CREATE TRIGGER corrupt_readback AFTER INSERT ON records BEGIN
      UPDATE records SET bytes = X'${corruptBytes.toString('hex')}' WHERE id = NEW.id;
    END;`]);
    const mismatch = await mirrorRun('w10-mismatch', 'failed');
    assert.equal(mismatch.receipt.reason, 'provider_failed');
    assert.deepEqual(mismatch.bytes, corruptBytes);
    assert.notDeepEqual(mismatch.sourceBytes, mismatch.bytes);
    execFileSync('sqlite3', [dbPath, 'DROP TRIGGER corrupt_readback;']);
    const recovery = await mirrorRun('w10-recovered', 'succeeded');
    assert.deepEqual(recovery.bytes, recovery.sourceBytes);
    assert.deepEqual(Buffer.from(await store.get(mismatch.sourceRef)), mismatch.sourceBytes);
    assert.deepEqual(Buffer.from(await store.get(ref)), Buffer.from(local));

    const receipt = { version, cli, writerPid: process.pid, cliSha256: hash(readFileSync(cli)), sqliteVersion, node: process.version,
      project, runId: source.context.runId, sourceEventId: source.id, recordId: row.id,
      backendBytes: row.bytes.length, backendSha256: digest, localSha256: ref.sha256, mirror: effect.data.outcome,
      calls: before.calls, negative: { workItemId: denied[0].context.workItemId, auditEvents: denied.length, calls: 0, bytes: 0 },
      mismatch: mismatch.receipt, recovery: recovery.receipt };
    const path = join(scratch, 'receipt.json');
    writeFileSync(path, JSON.stringify(receipt, null, 2) + '\n');
  } finally {
    reader.close();
    await runtime.dispose();
  }
}

export async function verifyRestart(sdk, cli, scratch) {
  const path = join(scratch, 'receipt.json');
  const receipt = JSON.parse(readFileSync(path, 'utf8'));
  assert.notEqual(process.pid, receipt.writerPid);
  const store = await sdk.createLocalEncryptedEvidenceStore(process.env.HOME);
  const reader = new DatabaseSync(process.env.W10_DB, { readOnly: true });
  try {
    const records = [];
    for (const [runId, expected] of [[receipt.runId, receipt],
      ['w10-mismatch', receipt.mismatch], ['w10-recovered', receipt.recovery]]) {
      const timeline = JSON.parse(execFileSync(cli, ['observe', 'timeline', runId, '--root', join(scratch, 'events'), '--json'],
        { cwd: scratch, encoding: 'utf8', timeout: 15000 }));
      assert.equal(timeline.integrity.valid, true);
      const [, , source, effect] = timeline.events;
      assert.equal(source.id, expected.sourceEventId);
      assert.equal(effect.data.outcome, expected.outcome ?? expected.mirror);
      assert.equal(JSON.parse(effect.data.summary).recordId, expected.recordId);
      const local = Buffer.from(await store.get(source.evidence[0]));
      const { bytes } = reader.prepare('SELECT bytes FROM records WHERE id = ?').get(expected.recordId);
      assert.equal(hash(local), expected.localSha256);
      assert.equal(hash(bytes), expected.backendSha256);
      if (effect.data.outcome === 'succeeded') {
        assert.deepEqual(Buffer.from(bytes), local);
      } else {
        assert.notDeepEqual(Buffer.from(bytes), local);
      }
      records.push({ runId, recordId: expected.recordId, localSha256: hash(local), backendSha256: hash(bytes) });
    }
    receipt.restart = { readerPid: process.pid, records };
    writeFileSync(path, JSON.stringify(receipt, null, 2) + '\n');
    console.log(path);
  } finally {
    reader.close();
  }
}
