"""Qualify Gitea Issue Event or Git Push with an installed AFK CLI."""

import argparse
import base64
import hashlib
import hmac
import http.client
import http.cookiejar
import json
import os
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from contextlib import ExitStack
from pathlib import Path


def request(port, method, path, body=None, headers=None):
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
    try:
        connection.request(method, path, body, headers or {})
        response = connection.getresponse()
        return response.status, response.read()
    finally:
        connection.close()


def wait_for(check):
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.15)
    raise TimeoutError(check.__name__)


def qualify(afk, gitea, root, *, git_push=False):
    secret = secrets.token_hex(32)
    env = dict(HOME=str(root), TMPDIR=str(root), PATH=os.pathsep.join([str(Path(shutil.which(tool)).parent) for tool in ('node', 'git')] + ['/usr/bin', '/bin']), GIT_CONFIG_NOSYSTEM='1', GIT_TERMINAL_PROMPT='0')
    listener_env = {**env, 'ISSUE_AUTH': secret}
    def run(*args, environment=env):
        return subprocess.check_output(args, env=environment, cwd=root, text=True, timeout=30).strip()

    def configure(name, settings, *args):
        config = root / (name + '.json')
        config.write_text(json.dumps(settings))
        run(afk, 'plugin', 'configure', name, '--builtin', '--file', config, *args)

    version = run(afk, '--version')
    effects = root / 'action.txt'
    bare = root / 'data/gitea-repositories/qualifier/parcel.git'
    if git_push:
        provider, trigger_id, match = 'trigger.git-push', 'native-main', {'branch': 'main'}
        verifier = ('import subprocess, sys; '
                    'tip = subprocess.check_output(["git", "--git-dir", sys.argv[2], "rev-parse", "refs/heads/main"], text=True); '
                    'open(sys.argv[1], "a").write(tip)')
    else:
        provider, trigger_id, match = 'trigger.issue-event', 'opened-ready', {'action': 'opened', 'label': 'ready'}
        verifier = 'import sys; open(sys.argv[1], "a").write("verified\\n")'
    verifier_arguments = [str(effects), str(bare)] if git_push else [str(effects)]
    configure('verification.test-runner', {'command': [sys.executable, '-c', verifier, *verifier_arguments]})
    configure(provider, {'triggers': [{'id': trigger_id, 'kind': 'webhook', 'payload': match,
        'input': {'capability': 'verification.provider', 'provider': 'test-runner', 'operation': 'verify', 'input': {'target': str(root)}}}]}, '--action', 'capability.invoke')

    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    base = f'http://127.0.0.1:{port}'
    database = root / 'gitea.sqlite'
    config = root / 'app.ini'
    config.write_text(f'''RUN_MODE = prod
[server]
HTTP_ADDR = 127.0.0.1
HTTP_PORT = {port}
ROOT_URL = {base}/
DISABLE_SSH = true
OFFLINE_MODE = true
[database]
DB_TYPE = sqlite3
PATH = {database}
[security]
INSTALL_LOCK = true
[webhook]
ALLOWED_HOST_LIST = 127.0.0.1
[actions]
ENABLED = false
''')
    service = [gitea, '--work-path', str(root), '--config', str(config)]
    run(*service, 'migrate')
    admin = run(*service, 'admin', 'user', 'create', '--username', 'qualifier', '--email', 'qa@example.invalid', '--random-password', '--must-change-password=false', '--access-token')
    token = re.search(r'(?i)access token[^\n]*?\b([a-f0-9]{40,})\b', admin).group(1)

    def redeliver(project, hook, source_id):
        client = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        def web(path, form=None):
            data = urllib.parse.urlencode(form).encode() if form is not None else None
            req = urllib.request.Request(base + path, data=data, headers={'Origin': base, 'Referer': base + path})
            with client.open(req, timeout=5) as response:
                return response.read().decode()

        web('/user/login')
        password = re.search(r"generated random password is '([^']+)'", admin).group(1)
        web('/user/login', {'user_name': 'qualifier', 'password': password})
        history = f'/{project}/settings/hooks/{hook["id"]}'
        replay = history + '/replay/' + source_id
        assert f'action="{replay}"' in web(history)
        web(replay, {})

    with ExitStack() as stack:
        def start(name, command, environment):
            logfile = root / (name + '.log')
            output = stack.enter_context(logfile.open('w'))
            proc = subprocess.Popen(command, cwd=root, env=environment, stdout=output, stderr=subprocess.STDOUT)
            def stop():
                proc.terminate()
                try:
                    proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
            stack.callback(stop)
            return logfile, stop

        def start_listener(name, port):
            log, stop = start(name, [afk, 'plugin', 'listen', '--host', '127.0.0.1', '--port', str(port), '--queue', str(root/'queue.sqlite'), '--token-env', 'ISSUE_AUTH'], listener_env)
            address = wait_for(lambda: re.search(r'listener ready at 127\.0\.0\.1:(\d+)', log.read_text()))
            return int(address.group(1)), stop

        listener_port, stop_listener = start_listener('listener', 0)
        listener = f'http://127.0.0.1:{listener_port}'
        endpoint = '/triggers/' + provider
        start('gitea', [*service, 'web'], env)
        def ready():
            try:
                return request(port, 'GET', '/api/v1/version')[0] == 200
            except OSError:
                return False
        wait_for(ready)
        def api(method, path, data=None):
            status, raw = request(port, method, '/api/v1'+path, json.dumps(data) if data is not None else None, {'Authorization': 'token '+token, 'Content-Type': 'application/json'})
            assert 200 <= status < 300, (method, path, status)
            return json.loads(raw) if raw else None

        if git_push:
            repo = api('POST', '/user/repos', {'name': 'parcel', 'private': True, 'auto_init': True, 'default_branch': 'main'})
            project = repo['full_name']
            assert project == 'qualifier/parcel'
            route = '/repos/' + project
            remote = f'{base}/{project}.git'
            before = api('GET', route + '/branches/main')['commit']['id']
            auth = base64.b64encode(f'qualifier:{token}'.encode()).decode()
            git_env = {**env, 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_CONFIG_COUNT': '1',
                       'GIT_CONFIG_KEY_0': 'http.extraHeader', 'GIT_CONFIG_VALUE_0': 'Authorization: Basic ' + auth,
                       'GIT_ALLOW_PROTOCOL': 'http'}
            work = root / 'work'
            run('git', 'clone', remote, str(work), environment=git_env)
            (work / 'parcel.txt').write_text('accepted main tip\n')
            run('git', '-C', str(work), 'add', 'parcel.txt')
            run('git', '-C', str(work), '-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '-m', 'record parcel')
            after = run('git', '-C', str(work), 'rev-parse', 'HEAD')
            hook = api('POST', route + '/hooks', {'type': 'gitea', 'active': True, 'events': ['push'],
                'config': {'url': listener + endpoint, 'content_type': 'json', 'secret': secret}})

            def history():
                with sqlite3.connect(f'file:{database}?mode=ro', uri=True) as connection:
                    return connection.execute('SELECT uuid, request_content, response_content FROM hook_task WHERE hook_id=? AND is_delivered=1 ORDER BY id', (hook['id'],)).fetchall()

            def deliveries_at(expected_count):
                state = json.loads(run(afk, 'plugin', 'deliveries', '--url', listener, '--token-env', 'ISSUE_AUTH', environment=listener_env))['deliveries']
                if len(state) == expected_count and all(
                    item['status'] == 'delivered' and item['attempts'] == 1 and item['providerId'] == provider
                    for item in state
                ):
                    return state

            sent = []
            for index, branch in enumerate(('preview', 'main'), 1):
                ref = 'refs/heads/' + branch
                run('git', '-C', str(work), 'push', 'origin', 'HEAD:' + ref, environment=git_env)
                assert run('git', '--git-dir', str(bare), 'rev-parse', ref) == after
                def next_delivery():
                    rows = history()
                    return rows[-1] if len(rows) == index else None
                source, req_raw, rsp_raw = wait_for(next_delivery)
                req = json.loads(req_raw)
                rsp = json.loads(rsp_raw)
                assert req['url'] == listener + endpoint and req['http_method'] == 'POST'
                headers = {name.lower(): value[0] if isinstance(value, list) else value
                           for name, value in req['headers'].items()}
                assert 'authorization' not in headers and 'x-gitlab-token' not in headers
                body = req['body'].encode()
                payload = json.loads(body)
                assert headers['x-gitea-delivery'] == headers['x-github-delivery'] == source
                assert headers['x-gitea-event'] == 'push'
                signature = 'sha256=' + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
                assert hmac.compare_digest(headers['x-hub-signature-256'], signature)
                prior_tip = before if branch == 'main' else '0' * len(after)
                assert (payload['ref'], payload['before'], payload['after']) == (ref, prior_tip, after)
                assert payload['repository']['id'] == repo['id'] and payload['repository']['full_name'] == project
                assert rsp['status'] == 202, rsp['status']
                accepted = json.loads(rsp['body'])
                assert accepted['duplicate'] is False
                assert accepted['deliveryId'] in {row['deliveryId'] for row in wait_for(lambda: deliveries_at(index))}
                action_tips = effects.read_text().splitlines() if effects.exists() else []
                assert action_tips == ([after] if branch == 'main' else [])
                sent.append((body, headers, dict(branch=branch, ref=ref, before=prior_tip, after=after,
                    sourceId=source, bodySha256=hashlib.sha256(body).hexdigest(), accepted=accepted,
                    actionTips=action_tips)))
            stop_listener()
            assert start_listener('restarted', listener_port)[0] == listener_port
            receipts = []
            for body, headers, receipt in sent:
                signed = {name: headers[name] for name in (
                    'x-hub-signature-256', 'x-github-delivery', 'x-gitea-delivery', 'content-type')}
                modified_status, _ = request(listener_port, 'POST', endpoint, body + b' ', signed)
                assert modified_status == 401
                status, raw = request(listener_port, 'POST', endpoint, body, signed)
                replayed = json.loads(raw)
                assert status == 202 and replayed['duplicate']
                assert replayed['deliveryId'] == receipt['accepted']['deliveryId']
                receipts.append(dict(receipt, replay=replayed, modifiedBodyStatus=modified_status))
            assert len(history()) == 2 and len({item['sourceId'] for item in receipts}) == 2
            main = receipts[-1]
            redeliver(project, hook, main['sourceId'])
            def redelivered():
                rows = history()
                return rows[-1] if len(rows) == 3 else None
            source_id, sent, response = wait_for(redelivered)
            outgoing = json.loads(sent)
            upstream = json.loads(response)
            assert upstream['status'] == 202
            replay = json.loads(upstream['body'])
            body_digest = hashlib.sha256(outgoing['body'].encode()).hexdigest()
            headers = {name.lower(): value[0] if isinstance(value, list) else value
                       for name, value in outgoing['headers'].items()}
            assert source_id not in {item['sourceId'] for item in receipts}
            assert headers['x-gitea-delivery'] == headers['x-github-delivery'] == source_id
            assert body_digest == main['bodySha256']
            original_ids = {item['accepted']['deliveryId'] for item in receipts}
            assert len(original_ids) == 2
            duplicate = replay['duplicate']
            if duplicate:
                assert replay['deliveryId'] == main['accepted']['deliveryId']
            else:
                assert replay['deliveryId'] not in original_ids
            expected_ids = original_ids | {replay['deliveryId']}
            deliveries = wait_for(lambda: deliveries_at(len(expected_ids)))
            assert expected_ids == {item['deliveryId'] for item in deliveries}
            action_tips = effects.read_text().splitlines()
            assert action_tips == ([after] if duplicate else [after, after])
            native_replay = dict(sourceId=source_id, bodySha256=body_digest, receipt=replay)
            return dict(afk=version, gitea=run(gitea, '--version'), repository=project, repositoryId=repo['id'],
                        events=receipts, queue=deliveries, replayAfterListenerRestart=True,
                        upstreamReplay=native_replay, actionTips=action_tips)

        repo = api('POST', '/user/repos', {'name': 'parcel', 'private': True})
        project = repo['full_name']
        assert project == 'qualifier/parcel'
        route = '/repos/'+project
        label = api('POST', route+'/labels', {'name':'ready', 'color':'#007700'})
        hook = api('POST', route+'/hooks', {'type':'gitea', 'active':True, 'events':['issues'], 'config':{'url':listener+endpoint, 'content_type':'json', 'secret':secret}})
        issue = api('POST', route+'/issues', {'title':'signed issue qualification', 'labels':[label['id']]})
        number = issue['number']
        wait_for(lambda: effects.exists() and effects.read_text().splitlines() == ['verified'])
        api('PATCH', f'{route}/issues/{number}', {'state':'closed'})
        assert api('GET', f'{route}/issues/{number}')['state'] == 'closed'

        def completed_tasks():
            with sqlite3.connect(f'file:{database}?mode=ro', uri=True) as connection:
                connection.row_factory = sqlite3.Row
                rows = connection.execute('SELECT * FROM hook_task WHERE hook_id=? AND is_delivered=1 ORDER BY id', (hook['id'],)).fetchall()
                return rows if len(rows) == 3 else None
        tasks = wait_for(completed_tasks)
        def settled():
            rows = json.loads(run(afk, 'plugin', 'deliveries', '--url', listener, '--token-env', 'ISSUE_AUTH', environment=listener_env))['deliveries']
            return rows if len(rows) == len(tasks) and all(row['status'] == 'delivered' for row in rows) else None
        before_restart = wait_for(settled)
        stop_listener()
        restarted_port, stop_restarted = start_listener('restarted-listener', listener_port)
        assert restarted_port == listener_port
        receipts = []
        for row in tasks:
            outgoing = json.loads(row['request_content'])
            incoming = json.loads(row['response_content'])
            assert outgoing['url'] == listener+endpoint and outgoing['http_method'] == 'POST'
            body = outgoing['body'].encode()
            payload = json.loads(body)
            headers = {name.lower(): value for name, value in outgoing['headers'].items()}
            assert 'authorization' not in headers and 'x-gitlab-token' not in headers
            signature = headers['x-hub-signature-256']
            assert hmac.compare_digest(signature, 'sha256='+hmac.new(secret.encode(), body, hashlib.sha256).hexdigest())
            assert payload['repository']['id'] == repo['id'] and payload['repository']['full_name'] == project
            assert payload['issue']['number'] == number and 'ready' in [entry['name'] for entry in payload['issue']['labels']]
            assert incoming['status'] == 202, incoming['status']
            accepted = json.loads(incoming['body'])
            assert accepted['duplicate'] is False
            delivery = headers['x-github-delivery']
            assert delivery == row['uuid']
            replay_headers = {'X-Hub-Signature-256':signature, 'X-GitHub-Delivery':delivery, 'Content-Type':'application/json'}
            assert request(listener_port, 'POST', endpoint, body+b' ', replay_headers)[0] == 401
            status, raw = request(listener_port, 'POST', endpoint, body, replay_headers)
            repeated = json.loads(raw)
            assert status == 202 and repeated['duplicate'] and repeated['deliveryId'] == accepted['deliveryId']
            receipts.append(dict(action=payload['action'], sourceId=delivery, bodySha256=hashlib.sha256(body).hexdigest(), accepted=accepted, replay=repeated, tamperedStatus=401))
        assert sorted(item['action'] for item in receipts) == ['closed', 'label_updated', 'opened']
        deliveries = wait_for(settled)
        assert {row['deliveryId']: row['attempts'] for row in before_restart} == {row['deliveryId']: row['attempts'] for row in deliveries}
        assert {row['deliveryId'] for row in deliveries} == {event['accepted']['deliveryId'] for event in receipts}
        assert all(row['providerId'] == 'trigger.issue-event' and row['attempts'] == 1 for row in deliveries)
        assert effects.read_text().splitlines() == ['verified']

        opened = next(event for event in receipts if event['action'] == 'opened')
        redeliver(project, hook, opened['sourceId'])

        def upstream_result():
            with sqlite3.connect(f'file:{database}?mode=ro', uri=True) as connection:
                return connection.execute('SELECT uuid, request_content, response_content FROM hook_task WHERE hook_id=? AND id>? AND is_delivered=1', (hook['id'], tasks[-1]['id'])).fetchone()
        source_id, sent, response = wait_for(upstream_result)
        body = json.loads(sent)['body'].encode()
        assert hashlib.sha256(body).hexdigest() == opened['bodySha256']
        accepted = json.loads(response)
        assert accepted['status'] == 202
        upstream = json.loads(accepted['body'])
        assert upstream['duplicate'] and upstream['deliveryId'] == opened['accepted']['deliveryId'], (source_id == opened['sourceId'], upstream)
        assert source_id != opened['sourceId']
        stop_restarted()
        assert start_listener('alias-restart', listener_port)[0] == listener_port
        changed = body + b' '
        def signed(payload):
            return {'X-GitHub-Delivery':source_id, 'X-Gitea-Delivery':source_id, 'Content-Type':'application/json',
                    'X-Hub-Signature-256':'sha256='+hmac.new(secret.encode(), payload, hashlib.sha256).hexdigest()}
        conflict, _ = request(listener_port, 'POST', endpoint, changed, signed(changed))
        assert conflict == 409, conflict
        status, raw = request(listener_port, 'POST', endpoint, body, signed(body))
        assert status == 202 and json.loads(raw)['deliveryId'] == upstream['deliveryId'] and json.loads(raw)['duplicate']
        assert len(settled()) == 3 and effects.read_text().splitlines() == ['verified']
        return dict(afk=version, gitea=run(gitea,'--version'), repository=project, repositoryId=repo['id'], issue=number, label='ready', hookId=hook['id'], events=receipts, deliveries=deliveries, replayAfterListenerRestart=True, upstreamReplay={'sourceId': source_id, 'receipt': upstream, 'conflictAfterRestart': conflict}, actionCount=1)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('afk', type=Path)
    parser.add_argument('gitea', type=Path)
    parser.add_argument('--git-push', action='store_true', help='qualify Git Push instead of Issue Event')
    args = parser.parse_args()
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix='w10-issue-event.') as temporary:
        result = qualify(str(args.afk.resolve(strict=True)), str(args.gitea.resolve(strict=True)),
                         Path(temporary), git_push=args.git_push)
        print(json.dumps(result, indent=2))
