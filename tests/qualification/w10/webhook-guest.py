"""Run a signed sender in a running Colima guest against an installed AFK CLI."""
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time


SENDER = '''
import hashlib, hmac, http.client, json, platform
settings = json.loads(SETTINGS)
body = json.dumps({"event": "qualified", "payload": {"marker": settings["id"]}}).encode()
connection = http.client.HTTPConnection("host.lima.internal", settings["port"], timeout=8)
headers = {"Authorization": "Bearer " + settings["token"], "Idempotency-Key": settings["id"],
           "Content-Type": "application/json"}
if settings["signed"]:
    headers["X-Hub-Signature-256"] = "sha256=" + hmac.new(settings["secret"].encode(), body, hashlib.sha256).hexdigest()
connection.request("POST", "/triggers/trigger.webhook", body, headers)
source = connection.sock.getsockname()[0]
response = connection.getresponse()
print(json.dumps({"http": response.status, "body": json.load(response), "source": source,
                  "sender": platform.system() + " " + platform.machine(),
                  "payloadSha256": hashlib.sha256(body).hexdigest()}))
connection.close()
'''


def qualify(cli, archive, colima_profile, root):
    with archive.open('rb') as stream:
        archive_sha = hashlib.file_digest(stream, 'sha256').hexdigest()
    package = cli.resolve(strict=True).parents[1]
    runtime = (package / 'node_modules/@afk/runtime').resolve(strict=True).relative_to(package)
    members = ['dist/index.js', 'dist/commands/plugin.js', 'release.json',
               str(runtime / 'dist/application/plugins/listener.js'),
               str(runtime / 'dist/infrastructure/providers/triggers.js')]
    with tarfile.open(archive) as source:
        for member in members:
            assert source.extractfile(f'afk/{member}').read() == (package / member).read_bytes(), member

    target = root / 'target'
    target.mkdir()
    profile = root / 'profile'
    profile.mkdir()
    effects = root / 'effects'
    env = {'PATH': str(Path(shutil.which('node')).parent) + os.pathsep + os.defpath,
           'HOME': str(profile), 'W10_LISTENER_TOKEN': secrets.token_hex(32),
           'W10_WEBHOOK_SECRET': secrets.token_hex(32)}
    marker = secrets.token_hex(16)
    token_flag = ['--token-env', 'W10_LISTENER_TOKEN']

    def afk(*args):
        return subprocess.run([cli, *args], cwd=root, env=env, capture_output=True,
                              text=True, timeout=10, check=True).stdout

    def configure(name, config, *args):
        settings = root / (name + '.json')
        settings.write_text(json.dumps(config))
        afk('plugin', 'configure', name, '--builtin', '--file', settings, *args)

    @contextlib.contextmanager
    def listener(name):
        log = root / (name + '.log')
        with log.open('w') as output:
            process = subprocess.Popen([cli, 'plugin', 'listen', '--host', '127.0.0.1', '--port', '0',
                                        '--queue', root / 'deliveries.sqlite', *token_flag], cwd=root, env=env,
                                       stdout=output, stderr=subprocess.STDOUT)
            try:
                for _ in range(40):
                    address = re.search(r'Plugin listener ready at (127\.0\.0\.1:(\d+))', log.read_text())
                    if address:
                        yield address[1], int(address[2])
                        return
                    if process.poll() is not None:
                        break
                    time.sleep(0.1)
                raise AssertionError(log.read_text())
            finally:
                if process.poll() is None:
                    process.terminate()
                try:
                    assert process.wait(timeout=8) == 0, log.read_text()
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=4)
                    raise

    def deliver(port, signed):
        settings = {'port': port, 'id': marker, 'signed': signed, 'token': env['W10_LISTENER_TOKEN'],
                    'secret': env['W10_WEBHOOK_SECRET']}
        result = subprocess.run(['colima', '--profile', colima_profile, 'ssh', '--', 'python3', '-'],
                                input=f'SETTINGS = {json.dumps(json.dumps(settings))}\n{SENDER}',
                                text=True, capture_output=True, check=True, timeout=15)
        receipt = json.loads(result.stdout)
        assert receipt['sender'].startswith('Linux ') and not receipt['source'].startswith('127.'), receipt
        return receipt

    def deliveries(address):
        return json.loads(afk('plugin', 'deliveries', '--url', f'http://{address}', *token_flag))['deliveries']

    configure('verification.test-runner', {'command': ['/bin/sh', '-c', 'echo "$1" >> "$2"',
                                                        'sh', marker, str(effects)]})
    configure('trigger.webhook', {'secret': {'env': 'W10_WEBHOOK_SECRET'}, 'triggers': [
        {'id': 'guest', 'kind': 'webhook', 'payload': {'event': 'qualified'},
         'input': {'capability': 'verification.provider', 'provider': 'test-runner',
                   'operation': 'verify', 'input': {'target': str(target)}}}]}, '--action', 'capability.invoke')

    with listener('first') as (address, port):
        denied = deliver(port, signed=False)
        assert denied['http'] == 401 and deliveries(address) == [] and not effects.exists(), denied
        accepted = deliver(port, signed=True)
        assert accepted['http'] == 202 and accepted['body']['duplicate'] is False, accepted
        for _ in range(20):
            rows = deliveries(address)
            if len(rows) == 1 and rows[0]['status'] == 'delivered':
                break
            time.sleep(0.15)
        else:
            raise AssertionError(rows)
        row = rows[0]
        assert row['deliveryId'] == accepted['body']['deliveryId'] and row['attempts'] == 1, row
        assert effects.read_text().splitlines() == [marker]

    with listener('second') as (address, port):
        duplicate = deliver(port, signed=True)
        assert duplicate['http'] == 202 and duplicate['body']['duplicate'] is True, duplicate
        assert duplicate['body']['deliveryId'] == row['deliveryId'], duplicate
        assert duplicate['payloadSha256'] == accepted['payloadSha256'], duplicate
        assert deliveries(address) == [row] and effects.read_text().splitlines() == [marker]

    return {'version': afk('--version').strip(), 'archiveSha256': archive_sha, 'boundMembers': members,
            'receiverHost': 'macOS loopback', 'senderRoute': 'Colima Linux guest to host.lima.internal',
            'sourceId': marker, 'unsigned': denied, 'accepted': accepted, 'duplicateAfterRestart': duplicate,
            'finalDelivery': row, 'effects': effects.read_text().splitlines()}


if __name__ == '__main__':
    if not __debug__:
        raise RuntimeError('Enable Python assertions')
    with tempfile.TemporaryDirectory(prefix='afk-w10-webhook-') as directory:
        print(json.dumps(qualify(Path(sys.argv[1]).absolute(), Path(sys.argv[2]).absolute(), sys.argv[3],
                                 Path(directory).resolve()), indent=2))
