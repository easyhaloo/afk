import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [runtime, sshConfig, guest, root] = process.argv.slice(2);
assert.ok(runtime && sshConfig && /^[\w.-]+$/.test(guest) && /^\/tmp\/afk-w10-remote-[\w.-]+$/.test(root),
  'Usage: node remote-container-guest.mjs <installed runtime module> <SSH config> <guest host> <guest fixture path>');
const { createRemoteContainerHttpTransport, RemoteContainerSandboxProvider } = await import(pathToFileURL(runtime));
const ssh = ['-S', 'none', '-o', 'ConnectTimeout=5', '-F', sshConfig];
const docker = '/usr/bin/docker --host unix:///var/run/docker.sock';
const label = `afk.w10.remote=${root.split('/').at(-1)}`;
const guestExec = command => execFileSync('ssh', [...ssh, guest, command], { encoding: 'utf8', timeout: 12000 }).trim();
const owned = () => guestExec(`${docker} container ls -aq --no-trunc --filter label=${label}`).split('\n').filter(Boolean);
assert.deepEqual(owned(), []);
assert.equal(guestExec(`test ! -e ${root}/container.id && test ! -e ${root}/service.pid && echo fresh`), 'fresh');

const socket = createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const clientPort = socket.address().port;
await new Promise(resolve => socket.close(resolve));
const baseUrl = `http://127.0.0.1:${clientPort}`;
const token = randomBytes(36).toString('hex');
const transport = createRemoteContainerHttpTransport({ baseUrl, token, timeoutMs: 10000 });
const provider = new RemoteContainerSandboxProvider(transport);
const invalid = new RemoteContainerSandboxProvider(createRemoteContainerHttpTransport({ baseUrl, token: randomBytes(36).toString('hex') }));
const options = { worktreePath: `${root}/workspace/checkout`, session: 'qualification' };
const server = spawn('ssh', [...ssh, guest, `bash ${root}/guest.sh ${root}`], { stdio: ['pipe', 'pipe', 'inherit'] });
const serverExit = once(server, 'exit');
let output = '';
server.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
server.stdin.end(`${token}\n`);
let tunnel;
let tunnelExit;
let containerId;
let failure;
const checks = {};

async function connect(serverPort) {
  tunnel = spawn('ssh', [...ssh, '-o', 'ExitOnForwardFailure=yes', '-N', '-L',
    `127.0.0.1:${clientPort}:127.0.0.1:${serverPort}`, guest], { stdio: ['ignore', 'ignore', 'inherit'] });
  tunnelExit = once(tunnel, 'exit');
  for (let i = 0; i < 60 && tunnel.exitCode === null; i++) {
    try {
      if (await transport.health()) return;
    } catch (error) {
      if (error.message !== 'remote container health request failed') throw error;
    }
    await delay(100);
  }
  assert.fail('SSH forward did not reach remote service');
}

async function disconnect() {
  if (!tunnel) return;
  tunnel.kill('SIGTERM');
  await tunnelExit;
  tunnel = undefined;
}

try {
  const readiness = /Remote container service ready at 127\.0\.0\.1:(\d+)/;
  for (let i = 0; i < 100 && !readiness.test(output) && server.exitCode === null; i++) await delay(100);
  const serverPort = readiness.exec(output)?.[1];
  assert.ok(serverPort, `guest service did not become ready (exit ${server.exitCode})`);
  await connect(serverPort);
  await assert.rejects(invalid.create(options), /sandbox\.create returned HTTP 401/);
  assert.deepEqual(owned(), []);
  assert.equal(guestExec(`test ! -e ${root}/container.id && echo absent`), 'absent');
  checks.invalidTokenNoAllocation = true;

  const sandbox = await provider.create(options);
  containerId = guestExec(`cat ${root}/container.id`);
  assert.match(containerId, /^[a-f0-9]{64}$/);
  assert.deepEqual(owned(), [containerId]);
  const inspect = () => JSON.parse(guestExec(`${docker} container inspect ${containerId}`))[0];
  const running = inspect();
  assert.equal(running.Id, containerId);
  assert.equal(running.Image, 'sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f');
  assert.equal(running.Config.Labels['afk.w10.remote'], label.split('=')[1]);
  assert.equal(running.HostConfig.NetworkMode, 'none');
  assert.equal(running.State.Running, true);
  checks.runningContainerOwnedByFixture = true;

  await disconnect();
  await assert.rejects(sandbox.close(), /sandbox\.close request failed/);
  assert.equal(inspect().State.Running, true);
  checks.closeFailedDuringTunnelLossAndContainerRemained = true;
  await connect(serverPort);
  await sandbox.close();
  checks.originalHandleClosedAfterReconnect = true;
  await assert.rejects(transport.request('sandbox.close', { sandboxId: sandbox.id }), /sandbox\.close returned HTTP 404/);
  checks.serviceRejectedOldHandle = true;
  assert.deepEqual(owned(), []);
  assert.equal(guestExec(`${docker} info >/dev/null && if ${docker} container inspect ${containerId} >/dev/null 2>&1; then echo present; else echo absent; fi`), 'absent');
  checks.containerIdAndLabelAbsentAfterClose = true;
} catch (error) {
  failure = error;
  throw error;
} finally {
  try {
    await disconnect();
  } finally {
    transport.dispose();
    if (server.exitCode === null) {
      try {
        guestExec(`if test -f ${root}/service.pid; then kill -TERM $(cat ${root}/service.pid); fi`);
        const [code] = await Promise.race([serverExit, delay(6000, [], { ref: false })]);
        if (code !== 0) {
          throw new AggregateError(failure ? [failure] : [], `guest service did not stop cleanly (exit ${code})`);
        }
      } finally {
        if (server.exitCode === null) server.kill('SIGTERM');
      }
    }
  }
}
assert.deepEqual(owned(), []);
console.log(JSON.stringify({ passed: true, clientNode: process.version, checks, containerId }, null, 2));
